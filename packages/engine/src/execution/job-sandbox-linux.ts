/// <reference path="../runtime/vendor.d.ts" />
/** Trusted helper asset for both source and standalone Linux job execution. */
import arm64 from "@anthropic-ai/sandbox-runtime/vendor/seccomp/arm64/apply-seccomp" with { type: "file" }
import x64 from "@anthropic-ai/sandbox-runtime/vendor/seccomp/x64/apply-seccomp" with { type: "file" }
import fs from "node:fs/promises"
import { rmSync } from "node:fs"
import path from "node:path"
import os from "node:os"
import { fileURLToPath } from "node:url"
import { createHash } from "node:crypto"
import { checkLinuxDependencies, wrapCommandWithSandboxLinux, cleanupBwrapMountPoints } from
  "@anthropic-ai/sandbox-runtime/dist/sandbox/linux-sandbox-utils.js"
import { withTemporaryStorage, type TemporaryStorage } from "./job-sandbox-linux-temp"
import { withArguments } from "./job-sandbox-linux-command"
import * as Files from "./job-sandbox-linux-files"
export { temporaryStorage } from "./job-sandbox-linux-temp"

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
let pending: Promise<{ file: string; digest: string }> | undefined

async function materialize() {
  const asset = process.arch === "arm64" ? arm64 : process.arch === "x64" ? x64 : undefined
  if (!asset) throw new Error("Linux jobs require ARM64 or x64 seccomp support")
  const bytes = new Uint8Array(await Bun.file(path.isAbsolute(asset) ? asset : fileURLToPath(new URL(asset, import.meta.url))).arrayBuffer())
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "phins-job-seccomp-")))
  const file = path.join(directory, "apply-seccomp")
  try { await fs.writeFile(file, bytes, { flag: "wx", mode: 0o500 }) }
  catch (error) { await fs.rm(directory, { recursive: true, force: true }); throw error }
  process.once("exit", () => rmSync(directory, { recursive: true, force: true }))
  return { file, digest: digest(bytes) }
}

export async function helper() {
  const asset = await (pending ??= materialize())
  if (await fs.realpath(asset.file) !== asset.file || digest(await fs.readFile(asset.file)) !== asset.digest)
    throw new Error("Linux sandbox helper changed")
  await fs.access(asset.file, fs.constants.X_OK)
  return asset.file
}

export async function dependencies(existingFiles = false, searchPath = process.env.PATH, buildTree = false) {
  const result = checkLinuxDependencies({ seccompConfig: { applyPath: await helper() } })
  const errors = [...result.errors, ...result.warnings, ...(!Bun.which("rg") ? ["Linux sandbox dependency is unavailable: rg"] : [])]
  if ((existingFiles || buildTree) && !errors.length) {
    const bwrap = Bun.which("bwrap", { PATH: searchPath })
    if (!bwrap) return [...errors, "Bubblewrap is unavailable on the trusted launcher PATH"]
    const child = Bun.spawn([bwrap, "--help"], { env: { PATH: searchPath, LANG: "C" },
      stdin: "ignore", stdout: "pipe", stderr: "ignore" })
    const output = new Response(child.stdout).text()
    const timeout = setTimeout(() => child.kill("SIGKILL"), 5000)
    try {
      const help = await output
      if (await child.exited !== 0 || !(buildTree ? ["--info-fd", "--block-fd", "--size"] : ["--bind-fd"]).every((flag) => help.includes(flag)))
        errors.push("Job subprocess mode requires additional Bubblewrap mount/descriptor support")
    } finally { clearTimeout(timeout) }
  }
  return errors
}

// The upstream manager's customConfig does not override seccomp/namespaces.
// Call its platform wrapper with explicit per-invocation controls; never mutate
// process-global manager configuration shared by foreground sessions.
export async function wrap(command: string, applyPath: string, denyOnly: string[], allowWithinDeny: string[],
  temporary?: TemporaryStorage, existing?: Files.Selection) {
  if (temporary) {
    if (await fs.realpath("/tmp") !== "/tmp" || await fs.lstat(temporary.directory).then(() => true, (error) => {
      if (error.code !== "ENOENT") throw error
      return false
    })) throw new Error("Process temporary storage needs an unused path under canonical /tmp")
  }
  const wrapped = await wrapCommandWithSandboxLinux({
    command, binShell: "/bin/sh", needsNetworkRestriction: true,
    allowAllUnixSockets: false, enableWeakerNestedSandbox: false,
    seccompConfig: { applyPath }, readConfig: { denyOnly, allowWithinDeny },
    writeConfig: { allowOnly: [], denyWithinAllow: [] },
  })
  let files: Awaited<ReturnType<typeof Files.prepare>> | undefined
  try {
    if (existing) files = await Files.prepare(existing)
    const result = temporary ? withTemporaryStorage(wrapped, temporary)
      : files?.args.length ? withArguments(wrapped, files.args) : wrapped
    files?.validate()
    return { command: result, descriptors: files?.descriptors ?? [], cleanup: () => { files?.cleanup(); cleanup() } }
  } catch (error) { files?.cleanup(); cleanup(); throw error }
}
export const cleanup = () => cleanupBwrapMountPoints()
