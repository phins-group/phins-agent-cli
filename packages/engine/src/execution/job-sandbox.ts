/** Per-job sandbox qualification. Never changes the launcher's global sandbox policy. */
export * as JobSandbox from "./job-sandbox"
import fs from "node:fs/promises"
import path from "node:path"
import { createHash } from "node:crypto"
import { Context, Effect, Layer } from "effect"
import { Job } from "../contracts/jobs/job"
import type { PermissionProfile as Profile } from "../contracts/security/profile"
import { hash } from "../security/grants/codec"
import * as Launcher from "../security/launcher-policy"
import { ProcessSandbox } from "./sandbox"
import { protectedComponent, profileDecision } from "../security/grants/policy"
import * as Identity from "../security/grants/identity"

const launcherJSON = process.env.PHINS_SANDBOX_POLICY
const launcherPath = process.env.PATH ?? "/usr/bin:/bin"
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
const fileHash = async (file: string) => `sha256:${createHash("sha256").update(await fs.readFile(file)).digest("hex")}`
const macRuntimePaths = ["/bin", "/sbin", "/usr", "/System", "/Library/Apple/System", "/Library/Apple/usr/libexec/oah",
  "/private/var/db/oah", "/Library/Developer/CommandLineTools",
  "/opt/homebrew", "/dev", "/private/var/db/dyld", "/private/var/select", "/private/etc/localtime"]
const linuxRuntimePaths = ["/bin", "/sbin", "/usr", "/lib", "/lib64", "/dev", "/proc", "/etc/ld.so.cache", "/etc/alternatives"]
const casePattern = (value: string) => value.replace(/[a-z]/gi, (letter) => `[${letter.toLowerCase()}${letter.toUpperCase()}]`)
const protectedPatterns = [".env", ".env.*", ".ssh", ".aws", ".phins", ".codex", ".agents", "credential", "credential.*",
  "credentials", "credentials.*", "*.pem", "*.key", "*.p12", "*.pfx"].map(casePattern)
export interface Checked { readonly supported: boolean; readonly reasons: readonly string[]; readonly enforcement?: Job.Enforcement }
export interface Interface {
  readonly check: (definition: Profile.Definition, workspace: Job.Identity) => Effect.Effect<Checked, Job.Error>
}
export class Service extends Context.Service<Service, Interface>()("@phins/JobSandbox") {}

/** Different pattern engines must not silently grant different subprocess capabilities. */
export function unsupported(definition: Profile.Definition, platform: NodeJS.Platform = process.platform): string[] {
  const filesystem = definition.permissions.rules.filter((rule) => rule.type === "filesystem")
  const process = definition.permissions.rules.some((rule) => rule.type === "process" && rule.effect === "allow")
  const reasons: string[] = []
  const existing = definition.execution.processFilesystem === "existing-files"
  const build = definition.execution.processFilesystem === "build-tree"
  if (build && platform !== "linux") reasons.push("Build-tree subprocesses are only qualified on Linux")
  if (build && definition.permissions.rules.some((r) => r.type === "process" && r.effect === "allow" && r.command.cwd !== "workspace"))
    reasons.push("Build-tree commands require the workspace root")
  if (build && definition.execution.buildTree?.inputs.some((name) =>
    profileDecision(definition, { type: "filesystem", root: "workspace", path: name, access: "read" }) !== "allow"))
    reasons.push("Build-tree inputs require explicit profile read permission")
  if (existing && platform !== "linux") reasons.push("Existing-files subprocess writes are only qualified on Linux")
  if (definition.execution.processTemporaryStorage && platform !== "linux")
    reasons.push("Disposable process temporary storage is only qualified on Linux")
  if (filesystem.some((rule) => rule.paths.some((pattern) => /[\[\]{}!()]/.test(pattern))))
    reasons.push("Profile v1 admission supports literal paths, *, ** and ? only")
  if (process && filesystem.some((rule) => ((!existing && !build) || rule.access.includes("read")) && rule.paths.some((pattern) => pattern !== "**")))
    reasons.push("Process execution currently requires whole-root filesystem rules (**); scoped process filesystem rules are not qualified")
  if ((platform === "linux" || platform === "win32") && process && !existing && !build && definition.execution.processFilesystem !== "read-only" &&
    filesystem.some((rule) => rule.effect === "allow" && rule.access.includes("write")))
    reasons.push(`${platform === "linux" ? "Linux" : "Windows"} job subprocesses require read-only filesystem profiles or schema v3 processFilesystem: read-only`)
  if (new Set(definition.permissions.rules.flatMap((rule) => rule.type === "process" && rule.effect === "allow"
    ? [rule.command.program] : [])).size > 16) reasons.push("A job can pin at most 16 executable programs")
  return reasons
}

async function host(workspace: Job.Identity) {
  const policy = ProcessSandbox.parse(launcherJSON)
  const directories: string[] = []
  for (const entry of launcherPath.split(path.delimiter)) {
    if (!path.isAbsolute(entry)) continue
    const resolved = await fs.realpath(entry).catch(() => undefined)
    if (resolved && !Launcher.inside(workspace.directory, resolved)) directories.push(resolved)
  }
  const commands = Launcher.enabled ? Launcher.commands() : []
  const protectedPaths = Launcher.protectedPaths(workspace.directory)
  // The Windows sandbox broker is part of the host policy: a replaced srt-win.exe invalidates every grant.
  const windows = process.platform === "win32" ? await windowsHelper(workspace) : undefined
  return { policy, path: [...new Set(directories)].join(path.delimiter), safe: Launcher.enabled, commands, protectedPaths,
    ...(windows ? { windowsHelper: windows } : {}) }
}
export async function hostPolicyDigest(workspace: Job.Identity) { return hash(await host(workspace)) }
async function windowsHelper(workspace: Job.Identity) {
  const file = await (await import("./job-sandbox-windows")).helperPath().catch(() => undefined)
  if (!file) return undefined
  if (Launcher.inside(workspace.directory, file)) throw new Error("The Windows sandbox helper cannot live inside the workspace")
  return { path: file, digest: await fileHash(file) }
}

export async function resolvePrograms(definition: Profile.Definition, workspace: Job.Identity): Promise<readonly Job.Program[]> {
  const trusted = await host(workspace)
  const names = [...new Set(definition.permissions.rules.flatMap((rule) => rule.type === "process" && rule.effect === "allow"
    ? [rule.command.program] : []))]
  return Promise.all(names.map((name) => resolveProgram(name, trusted.path, workspace)))
}
async function resolveProgram(name: string, searchPath: string, workspace: Job.Identity): Promise<Job.Program> {
  const candidate = Bun.which(name, { PATH: searchPath })
  if (!candidate) throw new Error(`Executable is unavailable on the trusted launcher PATH: ${name}`)
  const executable = await fs.realpath(candidate)
  if (Launcher.inside(workspace.directory, executable)) throw new Error("Executables inside the workspace cannot be pinned")
  if (!(await fs.stat(executable)).isFile()) throw new Error(`Executable is not a regular file: ${name}`)
  return { name, path: executable, digest: await fileHash(executable) }
}
/** Fixed engine utility, never a grant for model-selected process execution. */
export async function searchUtility(workspace: Job.Identity) {
  return resolveProgram("rg", (await host(workspace)).path, workspace)
}
export async function programsUnchanged(programs: readonly Job.Program[]) {
  for (const program of programs) {
    if (await fs.realpath(program.path).catch(() => undefined) !== program.path ||
      await fileHash(program.path).catch(() => undefined) !== program.digest) return false
  }
  return true
}

/** Private build launcher: input copying is separately authorized; original roots are never mounted readable. */
export async function wrapBuild(input: { grant: Job.Grant; command: string; args: readonly string[]; directory: string; mountArguments: readonly string[] }) {
  if (process.platform !== "linux" || input.grant.enforcement.adapter !== "linux-bwrap-build-tree-v1")
    throw new Error("Build-tree adapter is not qualified for this job")
  const trusted = await host(input.grant.workspace), denied = trusted.policy.denyRead ?? []
  if (denied.some((p) => !path.isAbsolute(p) || /[\[\]*?\\]/.test(p))) throw new Error("Build-tree requires literal host read denials")
  for (const relative of input.grant.definition.execution.buildTree!.inputs) {
    const target = path.join(input.grant.workspace.directory, relative)
    if (denied.some((p) => Launcher.inside(p, target))) throw new Error("Host sandbox denies a build input")
  }
  const linux = await import("./job-sandbox-linux"), helper = await linux.helper()
  const { withArguments } = await import("./job-sandbox-linux-command")
  const allowed = [...linuxRuntimePaths, helper, ...input.grant.enforcement.programs.map((p) => p.path)]
    .filter((p) => !denied.some((d) => Launcher.inside(d, p)))
  const command = `exec 1>&2; cd ${quote(input.directory)}; exec ${[input.command, ...input.args].map(quote).join(" ")} </dev/null`
  const wrapped = await linux.wrap(command, helper, ["/", ...denied, input.grant.workspace.directory, input.grant.scratch.directory], allowed)
  return { command: `/bin/sh`, args: ["-c", `exec ${withArguments(wrapped.command, input.mountArguments)}`], cleanup: wrapped.cleanup,
    env: { PATH: trusted.path, LANG: "C.UTF-8", HOME: input.directory, TMPDIR: input.directory, NO_COLOR: "1" } }
}

/** Qualify the exact descriptor/mount handshake without running a profile-selected program. */
async function probeBuild(searchPath: string, signal: AbortSignal) {
  const tree = (await import("./job-build-tree")).probeMount()
  const linux = await import("./job-sandbox-linux"), helper = await linux.helper()
  const { withArguments } = await import("./job-sandbox-linux-command")
  const wrapped = await linux.wrap(`exec 1>&2; cd ${quote(tree.directory)}; exec /usr/bin/true </dev/null`, helper, ["/"], [...linuxRuntimePaths, helper])
  let child: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const kill = () => { if (child?.exitCode === null) { try { process.kill(-child.pid, "SIGKILL") } catch {} } }
  const timer = setTimeout(kill, 5000)
  signal.addEventListener("abort", kill, { once: true })
  try {
    signal.throwIfAborted()
    child = Bun.spawn(["/bin/sh", "-c", `exec ${withArguments(wrapped.command, tree.mountArguments)}`], { cwd: "/tmp", detached: true,
      env: { PATH: searchPath, LANG: "C.UTF-8", HOME: tree.directory, TMPDIR: tree.directory }, stdin: "pipe", stdout: "pipe", stderr: "pipe" })
    const errors = new Response(child.stderr).text()
    reader = child.stdout.getReader()
    let metadata = ""
    while (!metadata.includes("\n}")) {
      const chunk = await reader.read()
      if (chunk.done) throw new Error(`Build-tree probe did not report a namespace: ${(await errors).slice(0, 400)}`)
      metadata += Buffer.from(chunk.value).toString("utf8")
      if (Buffer.byteLength(metadata) > 16384) throw new Error("Build-tree probe metadata exceeds limit")
    }
    await tree.attach(JSON.parse(metadata)["child-pid"], child)
    signal.throwIfAborted()
    child.stdin.write("go"); child.stdin.end()
    if (await child.exited !== 0) throw new Error(`Build-tree probe failed: ${(await errors).slice(0, 400)}`)
    await errors
  } finally {
    clearTimeout(timer); signal.removeEventListener("abort", kill); kill()
    await child?.exited; await reader?.cancel().catch(() => {}); await tree.cleanup(); wrapped.cleanup()
  }
}

type WrapInput = {
  definition: Profile.Definition; workspace: Job.Identity; scratch: Job.Identity;
  programs: readonly Job.Program[]; command: string; args: readonly string[]; cwd: string;
  /** Trusted verification attenuation: original roots remain inaccessible and the copy is read-only. */
  readonlyCopy?: Job.Identity;
  /** Coding checks cannot bypass the mutation discipline by writing through a process. */
  readOnly?: boolean;
}

/** Windows: the sandbox user may read only the granted roots and pinned programs; no writes and no network. */
async function wrapWindows(input: WrapInput) {
  const trusted = await host(input.workspace)
  const read: string[] = []
  // Protected paths only forbid writes, which Windows job commands never have; checks must still read them.
  const denied: string[] = [...(trusted.policy.denyRead ?? [])]
  for (const rule of input.definition.permissions.rules) {
    if (rule.type !== "filesystem" || !rule.access.includes("read")) continue
    if (input.readonlyCopy && rule.root !== "workspace") continue
    const root = rule.root === "workspace" ? input.readonlyCopy?.directory ?? input.workspace.directory : input.scratch.directory
    for (const pattern of rule.paths) (rule.effect === "allow" ? read : denied).push(pattern === "**" ? root : path.join(root, pattern))
  }
  if (denied.some((entry) => !path.isAbsolute(entry) || /[*?]/.test(entry)))
    throw new Error("The Windows job sandbox requires literal absolute read denials")
  // The sandbox user has no rights outside its grants, so only existing denials inside a granted root matter.
  const inside: string[] = []
  for (const entry of new Set(denied))
    if (read.some((root) => Launcher.inside(root, entry)) && await fs.lstat(entry).then(() => true, () => false)) inside.push(entry)
  const wrapped = await (await import("./job-sandbox-windows")).wrap({ command: input.command, args: input.args, cwd: input.cwd,
    read: [...new Set(read)], programs: input.programs.map((program) => program.path), denied: inside })
  return { command: wrapped.command, args: wrapped.args, cwd: input.cwd, cleanup: wrapped.cleanup,
    descriptors: [] as readonly number[],
    env: Object.fromEntries(Object.entries(wrapped.env).filter((entry): entry is [string, string] => entry[1] !== undefined)) }
}

/** Produces argv for the existing process runner; this module never executes a profile command. */
export async function wrap(input: WrapInput) {
  if (!["darwin", "linux", "win32"].includes(process.platform)) throw new Error("Job sandbox adapter is not qualified on this platform")
  if (input.definition.execution.processFilesystem === "disabled") throw new Error("Profile disables job subprocesses")
  if (unsupported(input.definition).length) throw new Error(unsupported(input.definition).join("; "))
  if (process.platform === "win32") return wrapWindows(input)
  const existing = input.definition.execution.processFilesystem === "existing-files"
  const build = input.definition.execution.processFilesystem === "build-tree"
  if (build && !input.readOnly && !input.readonlyCopy) throw new Error("Build-tree requires its owned private runner")
  if (input.definition.permissions.rules.some((rule) => rule.type === "filesystem" &&
    ((!existing && !build) || rule.access.includes("read")) && rule.paths.some((pattern) => pattern !== "**")))
    throw new Error("Scoped filesystem rules cannot be used for process execution by this adapter")
  const trusted = await host(input.workspace)
  const { SandboxManager, getDefaultWritePaths } = await import("@anthropic-ai/sandbox-runtime")
  const linux = process.platform === "linux" ? await import("./job-sandbox-linux") : undefined
  const seccomp = await linux?.helper()
  const temporary = input.definition.execution.processTemporaryStorage ? linux!.temporaryStorage(
    input.definition.execution.processTemporaryStorage,
    [input.workspace.directory, input.scratch.directory, ...(input.readonlyCopy ? [input.readonlyCopy.directory] : [])],
  ) : undefined
  const read: string[] = []
  const write: string[] = []
  const deniedRead: string[] = []
  const deniedWrite: string[] = []
  for (const rule of input.definition.permissions.rules) {
    if (rule.type !== "filesystem") continue
    if (input.readonlyCopy && rule.root !== "workspace") continue
    const root = rule.root === "workspace" ? input.readonlyCopy?.directory ?? input.workspace.directory : input.scratch.directory
    for (const pattern of rule.paths) {
      const target = pattern === "**" ? root : path.join(root, pattern)
      if (rule.access.includes("read")) (rule.effect === "allow" ? read : deniedRead).push(target)
      if (!input.readonlyCopy && rule.access.includes("write")) (rule.effect === "allow" ? write : deniedWrite).push(target)
    }
  }
  // Directory-level deny rules cannot be carved back out by allowRead entries.
  const hostDeniedRead = trusted.policy.denyRead ?? []
  if (hostDeniedRead.some((entry) => !path.isAbsolute(entry) || /[\[\]*?\\]/.test(entry)))
    throw new Error("Job adapter requires literal absolute host denyRead paths")
  const runtimePaths = process.platform === "linux" ? linuxRuntimePaths : macRuntimePaths
  const allowedRead = [...runtimePaths, ...(seccomp ? [seccomp] : []), ...input.programs.map((program) => program.path), ...read]
    .filter((entry) => ![...deniedRead, ...hostDeniedRead].some((denied) => Launcher.inside(denied, entry)))
  const allowedWrite = input.readOnly || input.definition.execution.processFilesystem === "read-only" ||
    trusted.policy.mode === "read-only" || process.platform === "linux" ? [] : write.filter((entry) =>
    !deniedWrite.some((denied) => Launcher.inside(denied, entry)))
  const sensitive: string[] = process.platform === "darwin" ? protectedPatterns.map((pattern) => `/**/${pattern}`) : []
  if (process.platform === "linux") {
    // Directory entries stay read-only even in existing-files mode. No process
    // can create/rename sensitive names; mask existing entries before launch.
    let entries = 0
    const inspect = async (directory: string) => {
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        if (++entries > 100_000) throw new Error("Linux protected-path scan exceeds 100,000 entries")
        const target = path.join(directory, entry.name)
        if (protectedComponent(entry.name, false)) { sensitive.push(target); continue }
        if (entry.isDirectory() && entry.name !== ".git") await inspect(target)
      }
    }
    for (const directory of new Set(input.readonlyCopy ? [input.readonlyCopy.directory]
      : [input.workspace.directory, input.scratch.directory])) await inspect(directory)
  }
  // Scratch lives under the engine's .phins directory. Protect descendants of
  // each writable root without denying that trusted parent (which is never writable).
  const writeSensitive = (process.platform === "darwin" ? [input.workspace.directory, input.scratch.directory] : [])
    .flatMap((root) => protectedPatterns.map((pattern) => `${root}/**/${pattern}`))
  const command = `exec ${[input.command, ...input.args].map(quote).join(" ")}`
  const denyRead = ["/", ...(process.platform === "darwin" ? ["/opt/homebrew/etc"] : []),
    ...sensitive, ...deniedRead, ...hostDeniedRead,
    ...(input.readonlyCopy ? [input.workspace.directory, input.scratch.directory] : [])]
  const preparedLinux = linux ? await linux.wrap(command, seccomp!, denyRead, allowedRead, temporary,
    existing && !input.readOnly && !input.readonlyCopy && trusted.policy.mode !== "read-only" ? {
      definition: input.definition, roots: { workspace: input.workspace, scratch: input.scratch },
      denied: [...deniedRead, ...hostDeniedRead, ...trusted.protectedPaths],
    } : undefined) : undefined
  const wrapped = preparedLinux?.command ?? await SandboxManager.wrapWithSandbox(command, "/bin/sh", {
    filesystem: {
      allowRead: allowedRead,
      denyRead,
      allowWrite: allowedWrite,
      denyWrite: [...getDefaultWritePaths().filter((entry) => !entry.startsWith("/dev/")),
        ...writeSensitive, ...(process.platform === "darwin" ? [`/**/${casePattern(".git")}`] : []), ...deniedWrite, ...trusted.protectedPaths],
    },
    network: { allowedDomains: [], deniedDomains: [], allowUnixSockets: [], allowAllUnixSockets: false, allowLocalBinding: false },
    enableWeakerNetworkIsolation: false,
    enableWeakerNestedSandbox: false,
    allowPty: false,
  })
  return { command: "/bin/sh", args: ["-c", wrapped], cwd: input.cwd, cleanup: preparedLinux?.cleanup ?? (() => {}),
    descriptors: preparedLinux?.descriptors ?? [],
    env: { PATH: trusted.path, LANG: "C.UTF-8", HOME: temporary?.directory ?? input.readonlyCopy?.directory ?? input.scratch.directory,
      TMPDIR: temporary?.directory ?? input.readonlyCopy?.directory ?? input.scratch.directory, NO_COLOR: "1" } }
}

export const layer = Layer.succeed(Service, Service.of({
  check: (definition, workspace) => Effect.tryPromise({
    try: async (signal) => {
      const reasons = unsupported(definition)
      // Windows profiles without process rules use the file-tools adapter and need no sandbox install.
      const windows = process.platform === "win32"
      const fileToolsOnly = definition.execution.processFilesystem === "disabled" || (windows &&
        !definition.permissions.rules.some((rule) => rule.type === "process" && rule.effect === "allow"))
      if (process.platform !== "darwin" && process.platform !== "linux" && !windows)
        reasons.push(`Job sandbox adapter is not qualified on ${process.platform}`)
      if (Identity.patternCharacter.test(workspace.directory) || workspace.directory.split(path.sep).some((part) => protectedComponent(part, true)))
        reasons.push("Workspace path contains a protected component or sandbox pattern character")
      if (reasons.length) return { supported: false, reasons }
      if (fileToolsOnly)
        return { supported: true, reasons: [], enforcement: { adapter: "file-tools-v1", programs: [],
          hostPolicyDigest: await hostPolicyDigest(workspace), checkedAt: Date.now() } }
      const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime")
      if (windows) reasons.push(...await (await import("./job-sandbox-windows")).readiness())
      else if (process.platform === "linux") reasons.push(...await (await import("./job-sandbox-linux")).dependencies(
        definition.execution.processFilesystem === "existing-files", (await host(workspace)).path, definition.execution.processFilesystem === "build-tree"))
      else {
        const dependencies = SandboxManager.checkDependencies()
        reasons.push(...dependencies.errors, ...dependencies.warnings)
      }
      if (reasons.length) return { supported: false, reasons }
      const programs = await resolvePrograms(definition, workspace)
      // An actual no-op launch detects disabled seatbelt or nested-sandbox failures.
      // It runs no profile-selected command and inherits no credentials.
      let probeDefinition: Profile.Definition = definition.permissions.rules.some((rule) => rule.type === "process" && rule.effect === "allow")
        ? definition : { ...definition, permissions: { unmatched: "deny", rules: [] } }
      // Admission has no scratch directory yet; it will be created empty. Do
      // not apply scratch write rules to the workspace borrowed by this no-op.
      if (definition.execution.processFilesystem === "existing-files") probeDefinition = { ...probeDefinition,
        permissions: { ...probeDefinition.permissions, rules: probeDefinition.permissions.rules.filter((rule) =>
          rule.type !== "filesystem" || rule.root !== "scratch") } }
      const prepared = await wrap({ definition: probeDefinition, workspace, scratch: workspace, programs,
        ...(windows ? { command: path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"), args: ["/d", "/c", "exit", "0"] }
          : { command: "/usr/bin/true", args: [] }),
        cwd: workspace.directory, readOnly: definition.execution.processFilesystem === "build-tree" })
      let child: Bun.Subprocess<"ignore", "ignore", "pipe">
      try { child = Bun.spawn([prepared.command, ...prepared.args], { cwd: prepared.cwd, env: prepared.env,
        stdio: ["ignore", "ignore", "pipe", ...prepared.descriptors] }) }
      catch (error) { prepared.cleanup(); throw error }
      const stderr = new Response(child.stderr).text()
      const abort = () => child.kill("SIGKILL")
      signal.addEventListener("abort", abort, { once: true })
      if (signal.aborted) abort()
      const timeout = setTimeout(() => child.kill("SIGKILL"), 5000)
      try {
        const exitCode = await child.exited
        const detail = (await stderr).trim().slice(0, 400)
        if (exitCode !== 0) return { supported: false, reasons: [`OS sandbox probe failed (exit ${exitCode})${detail ? `: ${detail}` : ""}`] }
      }
      finally { clearTimeout(timeout); signal.removeEventListener("abort", abort); prepared.cleanup() }
      if (definition.execution.processFilesystem === "build-tree") await probeBuild((await host(workspace)).path, signal)
      return { supported: true, reasons: [], enforcement: { adapter: windows ? "windows-srt-v1" as const : process.platform === "linux"
        ? definition.execution.processFilesystem === "build-tree" ? "linux-bwrap-build-tree-v1" as const
          : definition.execution.processFilesystem === "existing-files" ? "linux-bwrap-existing-files-v1" as const
          : definition.execution.processTemporaryStorage ? "linux-bwrap-temp-v1" as const : "linux-bwrap-readonly-v1" as const
        : "macos-seatbelt-v1" as const,
        hostPolicyDigest: await hostPolicyDigest(workspace), programs, checkedAt: Date.now() } }
    },
    catch: (cause) => new Job.Error({ code: "unsupported", message: `Sandbox preflight failed: ${cause instanceof Error ? cause.message : "unavailable"}` }),
  }),
}))
