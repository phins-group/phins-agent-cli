/** Bounded job search: enumerate names, authorize each file, then search only its bytes. */
import fs from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { minimatch } from "minimatch"
import type { Job } from "../contracts/jobs/job"
import { JobContext } from "./context"
import * as Workspace from "./workspace"
import * as Policy from "../security/grants/policy"
import * as Launcher from "../security/launcher-policy"
import { ToolFailure } from "../inference/api"
import { FileSystem } from "../workspace/files/service"
import type { Ripgrep } from "../workspace/search/ripgrep"
import { RelativePath } from "../shared/schema"
import { JobSandbox } from "../execution/job-sandbox"

export const available = (grant: Job.Grant) => grant.definition.permissions.rules.some((rule) =>
  rule.type === "filesystem" && rule.effect === "allow" && rule.root === "workspace" && rule.access.includes("read"))
export async function target(grant: Job.Grant, raw: unknown) {
  if (raw !== undefined && typeof raw !== "string") throw new Error("Search path must be a string")
  const checked = await Workspace.fileTarget(grant, (raw as string | undefined) ?? ".", false)
  if (checked.root !== "workspace") throw new Error("Job search stays inside the workspace")
  return checked
}
export const prepare = (raw: unknown) => Effect.gen(function* () {
  const job = yield* JobContext.Current
  if (!job) return undefined
  yield* job.check
  return yield* Effect.tryPromise({ try: () => target(job.grant, raw),
    catch: () => new ToolFailure({ message: "Search path is outside the job's readable workspace" }) })
})

type Input = { path?: string; pattern: string; include?: string; limit?: number }
const failure = (cause: unknown) => new ToolFailure({ message: cause instanceof Error ? cause.message : "Job search failed" })
const io = <A>(work: (signal: AbortSignal) => Promise<A>) => Effect.tryPromise({ try: work, catch: failure })
const limit = (input: Input) => Math.min(input.limit ?? 200, 1000)
const matches = (name: string, pattern: string) => minimatch(name, pattern, {
  dot: true, nocase: process.platform === "darwin", nonegate: true, nocomment: true, noext: true,
  matchBase: !pattern.includes("/"),
})
const readable = (grant: Job.Grant, name: string) => Policy.profileDecision(grant.definition, {
  type: "filesystem", root: "workspace", path: name, access: "read",
}) === "allow" && (!Launcher.enabled || Launcher.permitted(grant.workspace.directory, path.join(grant.workspace.directory, name)))

const candidates = (job: JobContext.Active, input: Input, kind: "glob" | "grep") => io(async (signal) => {
  if (input.pattern.length > 4096 || (input.include?.length ?? 0) > 512 || (kind === "glob" && input.pattern.length > 512))
    throw new Error("Job search pattern is too long")
  const root = (await target(job.grant, input.path)).absolute
  const info = await fs.lstat(root)
  if (kind === "glob" && !info.isDirectory()) throw new Error("Glob requires a directory")
  const base = info.isDirectory() ? root : path.dirname(root)
  const files: string[] = []
  let entries = 0
  const visit = async (absolute: string) => {
    signal.throwIfAborted()
    if (++entries > 100_000) throw new Error("Job search exceeds 100,000 entries; narrow its path")
    const name = path.relative(job.grant.workspace.directory, absolute).replaceAll(path.sep, "/")
    if (name.split("/").some((part) => Policy.protectedComponent(part, true))) return
    const info = await fs.lstat(absolute)
    if (info.isSymbolicLink()) return
    if (info.isDirectory()) {
      for await (const child of await fs.opendir(absolute)) await visit(path.join(absolute, child.name))
      return
    }
    if (!info.isFile() || !readable(job.grant, name)) return
    const relative = path.relative(base, absolute).replaceAll(path.sep, "/")
    if (!matches(relative, kind === "glob" ? input.pattern : input.include ?? "**")) return
    if (files.length >= 1000) throw new Error("Job search exceeds 1,000 eligible files; narrow its path or pattern")
    await Workspace.fileTarget(job.grant, absolute, false)
    files.push(name)
  }
  await visit(root)
  return files.sort()
})
const active = JobContext.Current.pipe(Effect.flatMap((job) => job ? Effect.succeed(job) : Effect.die("Job search requires worker authority")))
const entry = (name: string) => FileSystem.Entry.make({ path: RelativePath.make(name), type: "file" })
export const glob = (input: Input) => Effect.gen(function* () {
  const job = yield* active
  yield* job.check
  const files = yield* candidates(job, input, "glob")
  yield* job.check
  return files.slice(0, limit(input)).map(entry)
}).pipe(Effect.timeout("30 seconds"), Effect.mapError(failure))

export const grep = (input: Input, ripgrep: Ripgrep.Interface) => Effect.gen(function* () {
  const job = yield* active
  yield* job.check
  const files = yield* candidates(job, input, "grep")
  const program = yield* io(() => JobSandbox.searchUtility(job.grant.workspace))
  const found: FileSystem.Match[] = []
  let total = 0
  for (const name of files) {
    yield* job.check
    const content = yield* io(async (signal) => {
      const checked = await Workspace.fileTarget(job.grant, name, false)
      if (!readable(job.grant, name)) throw new Error("Job search file authorization changed")
      const handle = await fs.open(checked.absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
      try {
        const before = await handle.stat()
        if (!before.isFile() || before.size > 8 * 1024 * 1024) throw new Error("Job grep supports regular files up to 8 MiB")
        total += before.size
        if (total > 32 * 1024 * 1024) throw new Error("Job grep exceeds 32 MiB; narrow its path or include pattern")
        const bytes = await handle.readFile({ signal })
        const after = await handle.stat()
        if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new Error("File changed during job search")
        return bytes
      } finally { await handle.close() }
    })
    if (content.includes(0)) continue
    try { new TextDecoder("utf-8", { fatal: true }).decode(content) } catch { continue }
    // The existing ripgrep adapter gets only approved bytes on stdin, with no
    // file arguments, repository configuration or inherited credentials.
    const rows = yield* ripgrep.grep({ cwd: "/", program: program.path,
      pattern: input.pattern, content, limit: limit(input) - found.length })
    found.push(...rows.map((row) => FileSystem.Match.make({ ...row, entry: entry(name) })))
    if (found.length >= limit(input)) break
  }
  yield* job.check
  if (!(yield* io(() => JobSandbox.programsUnchanged([program]))))
    return yield* new ToolFailure({ message: "Search executable changed" })
  return found
}).pipe(Effect.timeout("30 seconds"), Effect.mapError(failure))
