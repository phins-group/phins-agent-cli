/** Leaf helpers; the tool registry never authorizes file access. */
import { Effect } from "effect"
import { JobContext } from "./context"
import * as Workspace from "./workspace"
import type { Job } from "../contracts/jobs/job"
import { Patch } from "../workspace/files/patch"
import fs from "node:fs/promises"
import { hash } from "../security/grants/codec"

export const check = (target: string, write: boolean) => Effect.gen(function* () {
  const job = yield* JobContext.Current
  if (!job) return undefined
  yield* job.check
  const resolved = yield* Effect.promise(() => Workspace.fileTarget(job.grant, target, write))
  const importing = yield* JobContext.Import
  if (importing) {
    const invocation = yield* JobContext.ToolCall
    if (!invocation || importing.invocationDigest !== hash(invocation) || resolved.root !== "workspace" || resolved.path !== importing.path)
      return yield* Effect.die("Import target or invocation changed")
    yield* importing.check
    const stat = yield* Effect.promise(() => fs.lstat(resolved.absolute).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined
      throw error
    }))
    if (stat && (!stat.isFile() || stat.nlink !== 1)) return yield* Effect.die("Import requires an unlinked regular file")
    if ((importing.before === null) !== !stat) return yield* Effect.die("Import target presence changed")
  }
  return resolved
})

/** Re-derived from the invocation at admission, never trusted from permission metadata. */
export async function patchTargets(grant: Job.Grant, text: string) {
  if (Buffer.byteLength(text) > 1024 * 1024) throw new Error("Job patches are limited to 1 MiB")
  const hunks = Patch.parse(text)
  if (!hunks.length || hunks.length > 128) throw new Error("Job patches require 1–128 file operations")
  const targets: Array<Awaited<ReturnType<typeof Workspace.fileTarget>> & { type: Patch.Hunk["type"] }> = []
  const seen = new Set<string>()
  for (const hunk of hunks) {
    if (hunk.type === "update" && hunk.movePath !== undefined) throw new Error("Job patch moves are unsupported")
    const target = await Workspace.fileTarget(grant, hunk.path, true)
    const key = process.platform === "darwin" ? target.absolute.toLowerCase() : target.absolute
    if (seen.has(key)) throw new Error("Job patch targets must be distinct")
    seen.add(key)
    targets.push({ ...target, type: hunk.type })
  }
  return targets
}
export const patch = (text: string) => Effect.gen(function* () {
  const job = yield* JobContext.Current
  if (!job) return undefined
  yield* job.check
  return yield* Effect.promise(() => patchTargets(job.grant, text))
})
export const startMutation = Effect.gen(function* () {
  const job = yield* JobContext.Current
  if (job) yield* job.startMutation
})
