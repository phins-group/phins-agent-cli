/** Launcher-only constraints for reviewed autonomous demo projects. */
import path from "node:path"
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs"
import { createHash } from "node:crypto"
import { Effect } from "effect"
import { ToolFailure } from "../inference/tools/failure"

export const enabled = process.env.PHINS_SAFE_MODE === "1"
export const launcherContainer = enabled && process.platform === "linux" && process.env.PHINS_LAUNCHER_CONTAINER === "1"
// A private launcher may grant file tools for a single user-selected directory.
const selectedRoot = enabled ? process.env.PHINS_LOCAL_PROJECT_ROOT : undefined
const selectedIdentity = selectedRoot === undefined ? undefined : statSync(selectedRoot, { bigint: true })
if (selectedRoot !== undefined && (!selectedIdentity?.isDirectory() || realpathSync(selectedRoot) !== selectedRoot))
  throw new Error("Local project editing requires a canonical directory")
export const localProjectEditing = selectedRoot !== undefined
export function selectedProject(root: string) {
  if (!selectedIdentity) return false
  if (selectedRoot !== root || realpathSync(root) !== root) return false
  const current = statSync(root, { bigint: true })
  return current.isDirectory() && current.dev === selectedIdentity.dev && current.ino === selectedIdentity.ino
}
const commandJSON = process.env.PHINS_ALLOWED_COMMANDS ?? "[]"
const protectedJSON = process.env.PHINS_PROTECTED_PATHS ?? "[]"
const sensitive = /^(?:\.env(?:\..*)?|\.ssh|\.aws|\.phins|\.codex|\.agents|credentials?(?:\..*)?|.*\.(?:pem|key|p12|pfx))$/i
export const inside = (root: string, target: string) => {
  const relative = path.relative(root, target)
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
}
function strings(value: string) {
  const items: unknown = JSON.parse(value)
  if (!Array.isArray(items) || items.some((x) => typeof x !== "string" || !x.length))
    throw new Error("Invalid launcher policy")
  return items as string[]
}
const selectedWritePaths = (() => {
  const raw = process.env.PHINS_LOCAL_WRITE_PATHS
  if (raw === undefined) return
  if (!selectedRoot) throw new Error("File scope requires a selected project")
  const names = strings(raw)
  if (!names.length || names.length > 128 || names.some(name =>
    name.length > 4096 || /[\\\x00-\x1f\x7f]/.test(name) ||
    name.split("/").some(part => !part || part === "." || part === "..")))
    throw new Error("Invalid project file scope")
  return new Set(names.map(name => path.join(selectedRoot, name)))
})()
export const fileScoped = selectedWritePaths !== undefined
const folderCommands = new Map([
  ["npm test", ["npm-cli.js", "test"]],
  ["npx tsc --noEmit", ["npx-cli.js", "--no-install", "tsc", "--noEmit"]],
])
const folderGrant = (() => {
  const raw = process.env.PHINS_FOLDER_SHELL_GRANT
  if (!selectedRoot || process.platform !== "darwin" || raw === undefined) return
  const value = JSON.parse(raw) as { commands?: unknown; packageSha256?: unknown } | null
  if (!value || !Array.isArray(value.commands) || value.commands.length === 0 ||
    new Set(value.commands).size !== value.commands.length ||
    !value.commands.every((command): command is string => typeof command === "string" && folderCommands.has(command)) ||
    typeof value.packageSha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.packageSha256))
    throw new Error("Invalid Folder shell grant")
  return { commands: value.commands, packageSha256: value.packageSha256 }
})()
export const folderShell = folderGrant !== undefined
export function commands() { return localProjectEditing ? [...(folderGrant?.commands ?? [])] : strings(commandJSON) }

export function folderCommand(command: string) {
  const entry = folderCommands.get(command)
  const node = Bun.which("node")
  if (!folderGrant?.commands.includes(command) || !entry || !node)
    throw new Error("Reviewed Folder command runtime is unavailable")
  const runtime = realpathSync(node)
  const npmCli = process.env.PHINS_FOLDER_NPM_CLI ??
    path.resolve(path.dirname(runtime), "../lib/node_modules/npm/bin/npm-cli.js")
  const npm = path.dirname(path.dirname(realpathSync(npmCli)))
  return { command: runtime, args: [path.join(npm, "bin", entry[0]!), ...entry.slice(1)], npm }
}

function currentFolderManifestMatches() {
  if (!folderGrant || !selectedRoot || !selectedProject(selectedRoot)) return false
  const fd = openSync(path.join(selectedRoot, "package.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.nlink !== 1 || info.size > 128 * 1024) return false
    return createHash("sha256").update(readFileSync(fd)).digest("hex") === folderGrant.packageSha256
  } finally { closeSync(fd) }
}
function resolveCanonical(target: string) {
  let anchor = path.resolve(target)
  const suffix: string[] = []
  while (true) {
    try { anchor = realpathSync(anchor); break } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      suffix.unshift(path.basename(anchor))
      const parent = path.dirname(anchor)
      if (parent === anchor) throw error
      anchor = parent
    }
  }
  return path.join(anchor, ...suffix)
}
export function protectedPaths(root: string) {
  const canonicalRoot = realpathSync(root)
  return strings(protectedJSON).flatMap((item) => {
    const target = path.resolve(canonicalRoot, item)
    const canonical = resolveCanonical(target)
    if (!inside(canonicalRoot, target) || !inside(canonicalRoot, canonical))
      throw new Error("Protected path escapes project")
    return target === canonical ? [target] : [target, canonical]
  })
}
function isSharedFile(target: string) {
  try {
    const info = statSync(target)
    return info.isFile() && info.nlink > 1
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    return false
  }
}
/** Includes realpath containment, so a symlink cannot reveal an external file. */
export function permitted(root: string, target: string, write = false) {
  try {
    const canonicalRoot = realpathSync(root)
    if (localProjectEditing && !selectedProject(canonicalRoot)) return false
    const canonical = resolveCanonical(target)
    return inside(canonicalRoot, canonical) &&
      !path.relative(canonicalRoot, canonical).split(path.sep).some((part) =>
        sensitive.test(part) || ((write || localProjectEditing) && part === ".git")) &&
      (!write || !localProjectEditing || !isSharedFile(canonical)) &&
      (!write || !selectedWritePaths ||
        (selectedWritePaths.has(path.resolve(target)) && canonical === path.resolve(target))) &&
      (!write || !protectedPaths(canonicalRoot).some((p) => inside(p, canonical)))
  } catch { return false }
}
export const assertPath = (root: string, target: string, write = false) =>
  !enabled || permitted(root, target, write) ? Effect.void : Effect.fail(new ToolFailure({ message: "Launcher policy denies this path" }))
export const assertCommand = (command: string, background = false) => Effect.try({
  try: () => {
    if (enabled && (background || !commands().includes(command) || (folderGrant && !currentFolderManifestMatches())))
      throw new Error()
  },
  catch: () => new ToolFailure({ message: "Command is outside the launcher's reviewed test-command list" }),
})
/** Never inherit credentials, loader hooks, shell startup hooks or proxy settings. */
export function childEnvironment(input: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env = Object.fromEntries(["PATH", "LANG", "LC_ALL", "TZ", "TERM", "NO_COLOR"].flatMap(
    (key) => input[key] === undefined ? [] : [[key, input[key]!]],
  ))
  if (folderShell) {
    env.npm_config_script_shell = "/bin/sh"
    env.npm_config_offline = "true"
    env.npm_config_update_notifier = "false"
  }
  return env
}
