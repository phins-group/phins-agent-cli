/** Writable inode mounts; directory entries and all unselected files stay read-only. */
import fs from "node:fs/promises"
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs"
import path from "node:path"
import type { Job } from "../contracts/jobs/job"
import type { PermissionProfile as Profile } from "../contracts/security/profile"
import { matches } from "../security/grants/identity"
import { profileDecision, protectedComponent } from "../security/grants/policy"
import { inside } from "../security/launcher-policy"
import { DANGEROUS_FILES, getDangerousDirectories } from "@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js"
import { GUARDIAN_FD } from "./job-process"

const mandatory = [...DANGEROUS_FILES, ...getDangerousDirectories()].map((entry) => entry.toLowerCase())

export interface Selection {
  readonly definition: Profile.Definition
  readonly roots: Readonly<Record<"workspace" | "scratch", Job.Identity>>
  readonly denied: readonly string[]
}

export async function prepare(input: Selection) {
  const files: { path: string; fd: number; device: bigint; inode: bigint }[] = []
  const denied = new Set(input.denied)
  const inspected = new Set<string>()
  let entries = 0, closed = false
  const count = () => { if (++entries > 100_000) throw new Error("Writable file scan exceeds 100,000 entries") }
  // Read metadata only. A protected tree can contain a symlink back into an
  // otherwise writable root; protect its target without ingesting its contents.
  const inspectProtected = async (directory: string) => {
    if (inspected.has(directory)) return
    inspected.add(directory)
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      count()
      const target = path.join(directory, entry.name)
      if (entry.isSymbolicLink()) await protect(target)
      else if (entry.isDirectory()) {
        if (await fs.realpath(target) !== target) throw new Error("Protected directory changed during scan")
        await inspectProtected(target)
      }
    }
  }
  const protect = async (target: string) => {
    denied.add(target)
    const canonical = await fs.realpath(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ELOOP") return undefined
      throw error
    })
    if (canonical) {
      denied.add(canonical)
      if (Object.values(input.roots).some((root) => inside(root.directory, canonical)) && (await fs.lstat(canonical)).isDirectory())
        await inspectProtected(canonical)
    }
  }
  const excluded = (target: string) => [...denied].some((entry) => inside(entry, target))
  const cleanup = () => { if (!closed) { closed = true; for (const file of files) closeSync(file.fd) } }
  const validate = () => {
    if (closed) throw new Error("Writable file mounts have been released")
    for (const file of files) {
      const current = lstatSync(file.path, { bigint: true }), pinned = fstatSync(file.fd, { bigint: true })
      if (realpathSync(file.path) !== file.path || !current.isFile() || !pinned.isFile() ||
        current.dev !== file.device || current.ino !== file.inode || current.nlink !== 1n || pinned.nlink !== 1n)
        throw new Error("Writable file identity changed before process launch")
    }
  }
  try {
    for (const target of input.denied) await protect(target)
    for (const [root, identity] of Object.entries(input.roots) as ["workspace" | "scratch", Job.Identity][]) {
      if (!(await matches(identity))) throw new Error("Writable filesystem root changed")
      // Read rules in this mode are whole-root only. Never expose a write-only or hidden file via a bind mount.
      if (profileDecision(input.definition, { type: "filesystem", root, path: "", access: "read" }) !== "allow") continue
      const walk = async (directory: string) => {
        if (excluded(directory)) return
        for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
          count()
          const target = path.join(directory, entry.name)
          const relative = path.relative(identity.directory, target).replaceAll(path.sep, "/")
          const lower = relative.toLowerCase()
          if (protectedComponent(entry.name, true) || mandatory.some((entry) => lower === entry || lower.endsWith(`/${entry}`))) {
            await protect(target); continue
          }
          if (excluded(target)) continue
          const stat = await fs.lstat(target, { bigint: true })
          if (stat.isSymbolicLink()) continue
          if (await fs.realpath(target) !== target) throw new Error("Writable file path changed during scan")
          if (stat.isDirectory()) { await walk(target); continue }
          if (!stat.isFile() || stat.nlink !== 1n) continue
          if (profileDecision(input.definition, { type: "filesystem", root, path: relative, access: "write" }) !== "allow") continue
          if (files.some((file) => file.path === target)) continue
          if (files.length >= 512) throw new Error("Existing-files subprocess writes support at most 512 files; narrow the write rules")
          const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
          const pinned = fstatSync(fd, { bigint: true })
          if (!pinned.isFile() || pinned.nlink !== 1n || pinned.dev !== stat.dev || pinned.ino !== stat.ino) {
            closeSync(fd); throw new Error("Writable file changed while pinning its inode")
          }
          files.push({ path: target, fd, device: pinned.dev, inode: pinned.ino })
        }
      }
      await walk(identity.directory)
      if (!(await matches(identity))) throw new Error("Writable filesystem root changed")
    }
    // A protected symlink encountered later can refer to an earlier candidate.
    // Do not re-expose the target of a read mask or a protected directory alias.
    for (let index = files.length - 1; index >= 0; index--) {
      if (!excluded(files[index]!.path)) continue
      closeSync(files[index]!.fd); files.splice(index, 1)
    }
    validate()
    // The runner passes these descriptors directly to bwrap, which consumes them
    // with --bind-fd. No /proc parent access or path reopening is needed.
    // fd 3 belongs to the lifetime guardian. File mounts start at fd 4.
    return { args: files.flatMap((file, index) => ["--bind-fd", String(index + GUARDIAN_FD + 1), file.path]),
      descriptors: ["ignore" as const, ...files.map((file) => file.fd)], validate, cleanup }
  } catch (error) { cleanup(); throw error }
}
