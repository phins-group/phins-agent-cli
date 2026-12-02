/** Linux descriptor-relative reads. No traversal through symlinks, including parents. */
import fs from "node:fs/promises"
import type { FileHandle } from "node:fs/promises"
import { Schema } from "effect"
import { JobArtifacts as Artifact } from "../contracts/jobs/artifacts"

export const anchor = (handle: FileHandle) => `/proc/self/fd/${handle.fd}`
const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
export async function directory(root: FileHandle, relative: string) {
  let current = await fs.open(anchor(root), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY)
  try {
    if (relative) Schema.decodeUnknownSync(Artifact.Path)(relative)
    for (const component of relative.split("/").filter(Boolean)) {
      const next = await fs.open(`${anchor(current)}/${component}`, flags | fs.constants.O_DIRECTORY)
      await current.close(); current = next
    }
    return current
  } catch (error) { await current.close(); throw error }
}

export async function read(root: FileHandle, relative: string) {
  Schema.decodeUnknownSync(Artifact.Path)(relative)
  const parts = relative.split("/"), name = parts.pop()!
  const parent = await directory(root, parts.join("/"))
  try {
    const handle = await fs.open(`${anchor(parent)}/${name}`, flags)
    try {
      const before = await handle.stat({ bigint: true })
      if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(Artifact.limits.blobBytes) || (before.mode & 0o7000n))
        throw new Error("Build tree requires bounded single-link regular files without special mode bits")
      // Fixed-size reads avoid allocating an unbounded concurrently growing file.
      const bytes = Buffer.alloc(Number(before.size) + 1)
      let count = 0
      while (count < bytes.length) {
        const result = await handle.read(bytes, count, bytes.length - count, count)
        if (!result.bytesRead) break
        count += result.bytesRead
      }
      const after = await handle.stat({ bigint: true })
      if (count !== Number(before.size) || before.size !== after.size || before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs || before.mode !== after.mode || after.nlink !== 1n)
        throw new Error("Build input changed while reading")
      // Rewalk parents to detect replacement/rename during the read.
      const check = await directory(root, parts.join("/"))
      try {
        const actual = await fs.lstat(`${anchor(check)}/${name}`, { bigint: true })
        if (actual.dev !== before.dev || actual.ino !== before.ino) throw new Error("Build input path changed")
      } finally { await check.close() }
      return { bytes: bytes.subarray(0, count), mode: Number(before.mode & 0o777n) }
    } finally { await handle.close() }
  } finally { await parent.close() }
}

/** Quiescent output trees only. Required bad entries fail; none are silently skipped. */
export async function files(root: FileHandle, selectors: Artifact.Manifest["outputs"], maxEntries: number) {
  const result = new Set<string>()
  let visited = 0
  const walk = async (relative: string) => {
    const dir = await directory(root, relative)
    try {
      for (const name of await fs.readdir(anchor(dir))) {
        if (++visited > maxEntries) throw new Error("Build tree entry limit exceeded")
        const target = relative ? `${relative}/${name}` : name
        Schema.decodeUnknownSync(Artifact.Path)(target)
        const stat = await fs.lstat(`${anchor(dir)}/${name}`)
        if (stat.isDirectory()) await walk(target)
        else if (stat.isFile() && stat.nlink === 1) result.add(target)
        else throw new Error("Build outputs cannot contain symlinks, hard links or special files")
      }
    } finally { await dir.close() }
  }
  for (const selector of selectors) {
    if (selector.kind === "directory") {
      try { await walk(selector.path) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error }
    } else {
      Schema.decodeUnknownSync(Artifact.Path)(selector.path)
      const parts = selector.path.split("/"), name = parts.pop()!
      let parent: FileHandle | undefined
      try {
        parent = await directory(root, parts.join("/"))
        const stat = await fs.lstat(`${anchor(parent)}/${name}`)
        if (!stat.isFile() || stat.nlink !== 1) throw new Error("Selected output must be a single-link regular file")
        result.add(selector.path)
      }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error }
      finally { await parent?.close() }
    }
  }
  return [...result].sort()
}
