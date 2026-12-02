/** Bounded content fingerprint for approval continuation and verification evidence. */
import fs from "node:fs/promises"
import path from "node:path"
import { createHash } from "node:crypto"
import { protectedComponent } from "../security/grants/policy"
import type { Job } from "../contracts/jobs/job"
import * as Identity from "../security/grants/identity"

export async function fingerprint(grant: Job.Grant) {
  if (!(await Identity.matches(grant.workspace))) throw new Error("Workspace identity changed")
  const digest = createHash("sha256")
  let files = 0, bytes = 0
  async function walk(directory: string, relative: string) {
    const entries = (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      // Never ingest credentials or Git internals into a checkpoint.
      if (protectedComponent(entry.name, true)) continue
      if (++files > 100_000) throw new Error("Workspace checkpoint exceeds 100,000 entries")
      const name = relative ? `${relative}/${entry.name}` : entry.name
      const target = path.join(directory, entry.name)
      const stat = await fs.lstat(target)
      digest.update(JSON.stringify([name, stat.mode, stat.size]))
      if (stat.isSymbolicLink()) { digest.update(await fs.readlink(target)); continue }
      if (stat.isDirectory()) { await walk(target, name); continue }
      if (!stat.isFile()) throw new Error(`Unsupported workspace entry: ${name}`)
      bytes += stat.size
      if (bytes > 256 * 1024 * 1024) throw new Error("Workspace checkpoint exceeds 256 MiB")
      const handle = await fs.open(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
      try {
        const pinned = await handle.stat()
        if (pinned.ino !== stat.ino || pinned.dev !== stat.dev) throw new Error("Workspace changed during checkpoint")
        digest.update(await handle.readFile())
        const after = await handle.stat()
        if (after.mtimeMs !== pinned.mtimeMs || after.size !== pinned.size) throw new Error("Workspace changed during checkpoint")
      } finally { await handle.close() }
    }
  }
  await walk(grant.workspace.directory, "")
  if (!(await Identity.matches(grant.workspace))) throw new Error("Workspace identity changed")
  return digest.digest("hex")
}

/** Refuse all symlink components, even links whose current destination is inside the root. */
export async function fileTarget(grant: Job.Grant, target: string, write: boolean) {
  const absolute = path.resolve(grant.workspace.directory, target)
  const roots = [grant.workspace, grant.scratch] as const
  const root = roots.find((item) => absolute === item.directory || absolute.startsWith(item.directory + path.sep))
  if (!root || !(await Identity.matches(root))) throw new Error("File is outside the job's current roots")
  const relative = path.relative(root.directory, absolute)
  if (relative.split(path.sep).some((part) => protectedComponent(part, write))) throw new Error("Protected file")
  let current = root.directory
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    const info = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" && write) return undefined
      throw error
    })
    if (info?.isSymbolicLink()) throw new Error("Job file operations do not follow symlinks")
    if (info && !info.isFile() && !info.isDirectory()) throw new Error("Unsupported file type")
  }
  return { absolute, root: root === grant.workspace ? "workspace" as const : "scratch" as const,
    path: relative.replaceAll(path.sep, "/") }
}
