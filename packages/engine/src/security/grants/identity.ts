/** Physical directory identity survives renames in metadata, never path replacement. */
import fs from "node:fs/promises"
import path from "node:path"
import type { Job } from "../../contracts/jobs/job"
import { AppPaths } from "../../runtime/paths"
import { inside } from "../launcher-policy"

/** Characters a sandbox path pattern would interpret; on Windows the backslash is the path separator. */
export const patternCharacter = process.platform === "win32" ? /[\[\]*?]/ : /[\[\]*?\\]/

export async function identity(directory: string): Promise<Job.Identity> {
  const canonical = await fs.realpath(directory)
  const stat = await fs.stat(canonical, { bigint: true })
  if (!stat.isDirectory()) throw new Error("Workspace must be a directory")
  return { directory: canonical, device: String(stat.dev), inode: String(stat.ino) }
}
export async function matches(value: Job.Identity) {
  try {
    const current = await identity(value.directory)
    return current.directory === value.directory && current.device === value.device && current.inode === value.inode
  } catch { return false }
}
export async function workspace(directory: string) {
  const result = await identity(directory)
  // A project may not enclose runtime credentials, grants, or scratch owned by the engine.
  for (const entry of [AppPaths.directories.data, AppPaths.directories.state, AppPaths.directories.config]) {
    const canonical = await fs.realpath(entry)
    if (inside(result.directory, canonical) || inside(canonical, result.directory))
      throw new Error("Workspace overlaps the engine runtime store")
  }
  return result
}
export async function scratch(jobID: string): Promise<Job.Identity> {
  const root = path.join(AppPaths.directories.data, "job-scratch")
  await fs.mkdir(root, { recursive: true, mode: 0o700 })
  const base = await fs.realpath(root)
  if (!inside(await fs.realpath(AppPaths.directories.data), base)) throw new Error("Scratch parent escapes the engine store")
  if (patternCharacter.test(base)) throw new Error("Scratch parent contains a sandbox pattern character")
  const directory = path.join(base, jobID)
  // Never reuse an existing path; a duplicate request resolves from SQLite first.
  await fs.mkdir(directory, { mode: 0o700 })
  return identity(directory)
}
