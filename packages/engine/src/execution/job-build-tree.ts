/** Private tmpfs lifecycle used by the owned Linux build runner and trusted preflight. */
import fs from "node:fs/promises"
import type { FileHandle } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { Schema } from "effect"
import { JobArtifacts as Artifact } from "../contracts/jobs/artifacts"
import type { Binding } from "../jobs/artifacts"
import { hash } from "../security/grants/codec"
import { fingerprint } from "../jobs/workspace"
import { profileDecision } from "../security/grants/policy"
import * as Identity from "../security/grants/identity"
import * as Files from "./job-build-tree-files"

export const limits = Object.freeze({ inputFiles: 128, inputBytes: 4 * 1024 * 1024, entries: 512, tmpfsBytes: 8 * 1024 * 1024 })
type File = Awaited<ReturnType<typeof Files.read>>
export interface Settled { readonly kind: "settled-build-tree" }
interface State {
  readonly root: FileHandle
  readonly before: ReadonlyMap<string, File>
  readonly outputs: Artifact.Manifest["outputs"]
  readonly command: Artifact.Command
  readonly binding: Omit<Binding, "command">
  readonly ensureActive: () => void
}
const settled = new WeakMap<Settled, State>()
/** Internal collector handoff. JSON and caller-created objects cannot manufacture a token. */
export function consume(tree: Settled): State {
  const state = settled.get(tree)
  if (!state) throw new Error("Collector requires an unused settled build tree")
  settled.delete(tree)
  state.ensureActive()
  return state
}

export async function prepare(context: Omit<Binding, "command">, inputPaths: readonly string[], outputs: Artifact.Manifest["outputs"]) {
  const binding = structuredClone(context)
  const { job } = binding, { grant } = job
  if (job.status !== "prepared" || job.revocation || grant.expiresAt <= Date.now() || hash(grant) !== job.grantDigest)
    throw new Error("Inactive or inconsistent build grant")
  if (process.platform !== "linux") throw new Error("Build trees require Linux")
  if (!inputPaths.length || inputPaths.length > limits.inputFiles || new Set(inputPaths).size !== inputPaths.length)
    throw new Error("Build input file count or duplicate path")
  const paths = [...inputPaths], nodes = new Set<string>()
  for (const name of paths) {
    Schema.decodeUnknownSync(Artifact.Path)(name)
    let prefix = ""
    for (const part of name.split("/")) {
      prefix = prefix ? `${prefix}/${part}` : part
      nodes.add(prefix)
      if (nodes.size > limits.entries) throw new Error("Build input entry limit exceeded")
    }
  }
  // Validate selectors and their overlap with the same contract as candidates.
  const selected = Schema.decodeUnknownSync(Artifact.Manifest.fields.outputs)(structuredClone(outputs))
  for (let i = 0; i < selected.length; i++) for (const b of selected.slice(i + 1)) {
    const a = selected[i]!, ap = a.path.toLowerCase(), bp = b.path.toLowerCase()
    if (ap === bp || (a.kind === "directory" && (!ap || bp.startsWith(`${ap}/`))) ||
      (b.kind === "directory" && (!bp || ap.startsWith(`${bp}/`)))) throw new Error("Overlapping build output selectors")
  }
  if (await fingerprint(grant) !== binding.baseWorkspaceDigest) throw new Error("Build workspace baseline changed")
  if (!(await Identity.matches(grant.workspace))) throw new Error("Build workspace identity changed")
  const root = await fs.open(grant.workspace.directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
  const before = new Map<string, File>()
  try {
    const stat = await root.stat({ bigint: true })
    if (String(stat.dev) !== grant.workspace.device || String(stat.ino) !== grant.workspace.inode) throw new Error("Build root changed")
    let bytes = 0
    for (const name of paths) {
      Schema.decodeUnknownSync(Artifact.Path)(name)
      if (paths.some((other) => other !== name && other.toLowerCase() === name.toLowerCase())) throw new Error("Build input aliases")
      if (profileDecision(grant.definition, { type: "filesystem", root: "workspace", path: name, access: "read" }) !== "allow")
        throw new Error("Build input is not preauthorized for reading")
      const file = await Files.read(root, name)
      bytes += file.bytes.length
      if (bytes > limits.inputBytes) throw new Error("Build input byte limit exceeded")
      before.set(name, file)
    }
    for (const name of await Files.files(root, selected, limits.entries)) {
      if (!before.has(name)) throw new Error(`Existing output must be declared as a build input: ${name}`)
    }
    if (!(await Identity.matches(grant.workspace)) || await fingerprint(grant) !== binding.baseWorkspaceDigest)
      throw new Error("Build workspace changed during copy")
  } finally { await root.close() }

  return mount(before, binding, selected)
}

/** Empty trusted preflight mount. It can never mint a collection token. */
export const probeMount = () => mount(new Map())
function mount(before: ReadonlyMap<string, File>, binding?: Omit<Binding, "command">, selected: Artifact.Manifest["outputs"] = []) {
  const directory = `/tmp/phins-build-${randomUUID()}`
  let retained: FileHandle | undefined, released = false, attached = false, settling = false
  let exit: Promise<number> | undefined
  const cleanup = async () => {
    released = true
    const handle = retained; retained = undefined
    await handle?.close()
  }
  return {
    directory,
    mountArguments: Object.freeze(["--die-with-parent", "--info-fd", "1", "--block-fd", "0", "--size", String(limits.tmpfsBytes),
      "--perms", "0700", "--tmpfs", directory]),
    /** Read PID from the trusted Bubblewrap info pipe while --block-fd holds command startup.
     * The caller must use a direct exec launcher and own/interrupt its process scope.
     */
    async attach(containerPID: number, process: { readonly pid: number; readonly exited: Promise<number> }) {
      if (attached || released || !Number.isSafeInteger(containerPID) || containerPID <= 0) throw new Error("Invalid build tree attachment")
      attached = true; exit = process.exited
      try {
        const status = await fs.readFile(`/proc/${containerPID}/status`, "utf8")
        if (Number(status.match(/^PPid:\s+(\d+)$/m)?.[1]) !== process.pid) throw new Error("Build namespace is not owned by the attached launcher")
        // This name must not exist in the host namespace. A private tmpfs is required.
        try { await fs.lstat(directory); throw new Error("Build tree path exists on host") }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error }
        // --info-fd precedes completion of mount setup. Wait for this exact
        // sized mount, never copy into a not-yet-covered parent directory.
        let exited = false
        void exit.then(() => { exited = true })
        const deadline = Date.now() + 2000
        while (!retained) {
          if (released || exited || Date.now() >= deadline) throw new Error("Private build tmpfs did not become ready")
          const owner = await fs.readFile(`/proc/${containerPID}/status`, "utf8")
          if (Number(owner.match(/^PPid:\s+(\d+)$/m)?.[1]) !== process.pid) throw new Error("Build namespace owner changed")
          let candidate: FileHandle | undefined
          try {
            candidate = await fs.open(`/proc/${containerPID}/root${directory}`, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
            const stat = await candidate.stat(), filesystem = await fs.statfs(Files.anchor(candidate))
            if (filesystem.type === 0x01021994 && filesystem.blocks * filesystem.bsize === limits.tmpfsBytes &&
              (stat.mode & 0o777) === 0o700 && stat.uid === processUID()) {
              retained = candidate; candidate = undefined
            }
          } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error }
          finally { await candidate?.close() }
          if (!retained) await new Promise((resolve) => setTimeout(resolve, 10))
        }
        if (released) throw new Error("Build tree was released during attachment")
        if ((await fs.readdir(Files.anchor(retained))).length) throw new Error("Build tmpfs is not empty")
        for (const [name, file] of before) {
          if (released) throw new Error("Build tree was released during copy")
          const parts = name.split("/"), leaf = parts.pop()!
          let current = ""
          for (const part of parts) {
            current = current ? `${current}/${part}` : part
            await fs.mkdir(`${Files.anchor(retained)}/${current}`, { mode: 0o755 }).catch((error) => { if (error.code !== "EEXIST") throw error })
          }
          await fs.writeFile(`${Files.anchor(retained)}/${parts.length ? parts.join("/") + "/" : ""}${leaf}`, file.bytes, { flag: "wx", mode: file.mode })
          await fs.chmod(`${Files.anchor(retained)}/${name}`, file.mode)
        }
      } catch (error) { await cleanup(); throw error }
    },
    async settle(timedOut = false): Promise<Settled> {
      if (!binding) throw new Error("Preflight mounts cannot produce artifacts")
      if (!retained || !exit || released) throw new Error("Build tree is not attached")
      if (settling) throw new Error("Build tree settlement already started")
      settling = true
      const exitCode = await exit
      if (!retained || released) throw new Error("Build tree was released")
      const result: Settled = Object.freeze({ kind: "settled-build-tree" })
      const handle = retained
      settled.set(result, { root: handle, before, outputs: selected, binding, command: Object.freeze({ exitCode, timedOut }),
        ensureActive() { if (released || retained !== handle) throw new Error("Build tree was released") } })
      return result
    },
    cleanup,
  }
}
const processUID = () => process.geteuid!()
