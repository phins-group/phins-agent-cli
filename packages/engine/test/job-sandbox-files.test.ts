import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import { fstatSync } from "node:fs"
import { prepare } from "../src/execution/job-sandbox-linux-files"
import { withArguments } from "../src/execution/job-sandbox-linux-command"
import { JobSandbox } from "../src/execution/job-sandbox"
import { identity } from "../src/security/grants/identity"
import { definitionOf } from "../src/security/profiles/codec"
import { presets } from "../src/security/profiles/presets"
import { tmpdir } from "./fixture/tmpdir"

// POSIX only: Linux bubblewrap file mounts.
const posixOnly = process.platform === "win32"

const base = definitionOf(presets[1]!)
const definition = { ...base, schemaVersion: 5 as const, execution: { ...base.execution, processFilesystem: "existing-files" as const },
  permissions: { unmatched: "deny" as const, rules: [
    { id: "read", type: "filesystem" as const, effect: "allow" as const, root: "workspace" as const, paths: ["**"], access: ["read" as const] },
    { id: "write", type: "filesystem" as const, effect: "allow" as const, root: "workspace" as const, paths: ["**/*.txt"], access: ["write" as const] },
    { id: "denied", type: "filesystem" as const, effect: "deny" as const, root: "workspace" as const, paths: ["denied.txt"], access: ["write" as const] },
    { id: "run", type: "process" as const, effect: "allow" as const, command: { program: "node", args: [], cwd: "workspace" as const } },
  ] } }

test.skipIf(posixOnly)("existing-files is Linux-only and supports scoped writes while keeping whole-root read constraints", () => {
  expect(JobSandbox.unsupported(definition, "linux")).toEqual([])
  for (const platform of ["darwin", "win32"] as const)
    expect(JobSandbox.unsupported(definition, platform)).toContain("Existing-files subprocess writes are only qualified on Linux")
  const scopedRead = { ...definition, permissions: { ...definition.permissions, rules: [
    ...definition.permissions.rules, { id: "read-deny", type: "filesystem" as const, effect: "deny" as const,
      root: "workspace" as const, paths: ["some.txt"], access: ["read" as const] },
  ] } }
  expect(JobSandbox.unsupported(scopedRead, "linux").join(" ")).toContain("whole-root")
})

test.skipIf(posixOnly)("file mounts pin only allowed, readable single-link regular files and release their descriptors", async () => {
  await using dir = await tmpdir()
  const workspace = await identity(dir.path)
  await fs.mkdir(`${dir.path}/nested`)
  await fs.mkdir(`${dir.path}/.git`)
  for (const name of ["allowed.txt", "nested/allowed.txt", "denied.txt", "host-denied.txt", "read-only.js", ".env", ".git/config", "hard.txt"])
    await fs.writeFile(`${dir.path}/${name}`, "fixture")
  await fs.link(`${dir.path}/hard.txt`, `${dir.path}/hard-copy.txt`)
  await fs.symlink(`${dir.path}/allowed.txt`, `${dir.path}/alias.txt`)
  const selected = await prepare({ definition, roots: { workspace, scratch: workspace }, denied: [`${dir.path}/host-denied.txt`] })
  try {
    expect(selected.args.filter((_, i) => i % 3 === 2).sort()).toEqual([`${dir.path}/allowed.txt`, `${dir.path}/nested/allowed.txt`])
    selected.validate()
    const fd = selected.descriptors[1] as number
    expect(fstatSync(fd).isFile()).toBe(true)
    selected.cleanup()
    expect(() => fstatSync(fd)).toThrow()
    expect(() => selected.validate()).toThrow("released")
  } finally { selected.cleanup() }
  const hidden = await prepare({ definition, roots: { workspace, scratch: workspace }, denied: [dir.path] })
  expect(hidden.args).toEqual([]); hidden.cleanup()
})

test.skipIf(posixOnly)("replacement and new hard links invalidate pinned writes before launch", async () => {
  await using dir = await tmpdir()
  const workspace = await identity(dir.path), file = `${dir.path}/file.txt`
  await fs.writeFile(file, "fixture")
  const selected = await prepare({ definition, roots: { workspace, scratch: workspace }, denied: [] })
  try {
    await fs.link(file, `${dir.path}/.env`)
    expect(() => selected.validate()).toThrow("identity changed")
    await fs.unlink(`${dir.path}/.env`)
    await fs.rename(file, `${dir.path}/old.txt`)
    await fs.writeFile(file, "replacement")
    expect(() => selected.validate()).toThrow("identity changed")
  } finally { selected.cleanup() }
})

test.skipIf(posixOnly)("mount argument insertion preserves shell quoting and bounds command size", () => {
  const wrapped = "bwrap --ro-bind / / -- /bin/sh -c 'echo -- /bin/sh -c untouched'"
  const actual = withArguments(wrapped, ["--bind", "/proc/123/fd/5", "/workspace/quotes ' $HOME `id`\n.txt"])
  expect(actual).toEndWith(" -- /bin/sh -c 'echo -- /bin/sh -c untouched'")
  expect(actual).toContain("/proc/123/fd/5")
  expect(() => withArguments(wrapped, ["--bind", "x".repeat(65536), "dest"])).toThrow("64 KiB")
})

test.skipIf(posixOnly)("protected and host-denied symlinks cannot re-expose otherwise allowed inode mounts", async () => {
  await using dir = await tmpdir()
  const workspace = await identity(dir.path)
  for (const name of ["secret.txt", "host.txt", "git.txt", "startup.txt", "visible.txt"]) await fs.writeFile(`${dir.path}/${name}`, "fixture")
  await fs.mkdir(`${dir.path}/.git`)
  await fs.symlink(`${dir.path}/git.txt`, `${dir.path}/.git/config`)
  await fs.symlink(`${dir.path}/startup.txt`, `${dir.path}/.bashrc`)
  await fs.symlink(`${dir.path}/secret.txt`, `${dir.path}/.ENV.local`)
  await fs.symlink(`${dir.path}/host.txt`, `${dir.path}/host-denial`)
  const selected = await prepare({ definition, roots: { workspace, scratch: workspace }, denied: [`${dir.path}/host-denial`] })
  try { expect(selected.args.filter((_, index) => index % 3 === 2)).toEqual([`${dir.path}/visible.txt`]) }
  finally { selected.cleanup() }
})
