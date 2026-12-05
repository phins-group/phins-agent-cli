/**
 * Windows job subprocesses through sandbox-runtime's srt-win: the child runs as the dedicated `srt-sandbox` user,
 * whose egress the installed WFP filter blocks. The user has no rights on the real user's files, so each command
 * grants read on exactly its roots and pinned programs, denies protected names inside them, and revokes everything
 * when it ends. Grants are held per engine process, so sandboxed commands run one at a time: one job's grants are
 * never visible to another job's command. PHINs never installs the sandbox; `phins sandbox install` does, on request.
 */
import fs from "node:fs/promises"
import { realpathSync } from "node:fs"
import path from "node:path"
import { protectedComponent } from "../security/grants/policy"
import { addAce, removeAce } from "./windows-dacl"

const runtime = () => import("@anthropic-ai/sandbox-runtime")
// The argv wrapper is not re-exported by the package index; SandboxManager's own wrapper needs its session singleton.
const windowsUtilities = () => import("@anthropic-ai/sandbox-runtime/dist/sandbox/windows-sandbox-utils.js")

/** The vendored helper, pinned by digest in each grant like any other program. */
export async function helperPath() {
  // Binary releases do not ship srt-win.exe; only source installs have the vendored helper.
  return fs.realpath((await runtime()).VENDORED_SRT_WIN_EXE).catch(() => {
    throw new Error(missingHelper)
  })
}

const missingHelper = "This PHINs build does not include the Windows sandbox helper (srt-win.exe). " +
  "Run PHINs from source to use job commands on Windows; jobs without commands still work"

async function spawner() {
  const sandbox = await runtime()
  return { sandbox, srtWin: sandbox.resolveSrtWin({ path: await helperPath() }) }
}

let fenceVerified = false
/** Reasons the sandbox cannot run commands now; empty when the user and egress fence are in place. */
export async function readiness(): Promise<string[]> {
  // srt-win keeps its state under LOCALAPPDATA and cannot run without it.
  if (!process.env.LOCALAPPDATA) return ["The Windows sandbox needs LOCALAPPDATA in the host environment"]
  if (!(await helperPath().catch(() => undefined))) return [missingHelper]
  const { sandbox, srtWin } = await spawner()
  const user = await sandbox.getWindowsSandboxUserStatusAsync({ srtWin })
  if (!user.provisioned || !user.credPresent || !user.sid)
    return ["The Windows sandbox is not installed; run `phins sandbox install` once (it asks for administrator approval)"]
  if (!fenceVerified) {
    await verifyFence(sandbox, srtWin)
    fenceVerified = true
  }
  return []
}

/** Proves the WFP filter blocks the sandbox user's direct egress; fails closed when it does not. */
async function verifyFence(sandbox: Awaited<ReturnType<typeof runtime>>, srtWin: Awaited<ReturnType<typeof spawner>>["srtWin"]) {
  // The first sandboxed launch creates the user's profile and can outlast srt-win's 30 s budget.
  for (let attempt = 1; ; attempt++) {
    try { return await sandbox.verifyWindowsWfpEgress({ srtWin }) }
    catch (error) {
      if (attempt >= 3 || !(error instanceof sandbox.WindowsSandboxError && error.code === "srt_win_timeout")) throw error
    }
  }
}

// cmd.exe rereads its command line, so for cmd, .cmd and .bat programs arguments it would reinterpret are refused,
// never escaped. Other programs start directly and srt-win quotes each argument (MSVCRT rules).
const CMD_SPECIAL = /["%!^&|<>\r\n]/
const argument = (value: string) => {
  if (CMD_SPECIAL.test(value)) throw new Error(`Windows job arguments for cmd scripts cannot contain " % ! ^ & | < or >: ${value}`)
  return /[\s()]/.test(value) || value === "" ? `"${value}"` : value
}
const readsCommandLine = (program: string) =>
  /\.(bat|cmd)$/i.test(program) || /^cmd(\.exe)?$/i.test(path.win32.basename(program))

/** Protected names inside the roots, as literal paths (srt-win accepts no patterns). */
async function protectedEntries(roots: readonly string[]) {
  const found: string[] = []
  let entries = 0
  const inspect = async (directory: string) => {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (++entries > 100_000) throw new Error("Windows protected-path scan exceeds 100,000 entries")
      const target = path.join(directory, entry.name)
      if (protectedComponent(entry.name, false)) { found.push(target); continue }
      if (entry.isDirectory() && !entry.isSymbolicLink() && entry.name !== ".git") await inspect(target)
    }
  }
  for (const root of new Set(roots)) await inspect(root)
  return found
}

/**
 * Runtimes resolve real paths by reading the attributes of every ancestor (Node's realpath lstat()s each one), and
 * the sandbox user cannot read those of directories inside the real user's profile. Each such ancestor of a granted
 * root that is not itself inside a root gets a read-attributes-only ACE for the command: no inheritance, no listing,
 * no file contents.
 */
function ancestorsInProfile(roots: readonly string[]) {
  // The real profile, not os.homedir(), which test and portable homes override; LOCALAPPDATA is required anyway.
  const profile = process.env.USERPROFILE || path.dirname(path.dirname(process.env.LOCALAPPDATA!))
  // Long names on both sides, so 8.3 short forms (C:\Users\RUNNER~1) still compare equal.
  const home = realpathSync.native(profile).toLowerCase(), found = new Set<string>()
  const granted = roots.map((root) => realpathSync.native(root).toLowerCase())
  for (const root of granted)
    for (let directory = path.dirname(root); directory !== path.dirname(directory); directory = path.dirname(directory)) {
      if (directory !== home && !directory.startsWith(home + path.sep)) break
      if (!granted.some((other) => directory === other || directory.startsWith(other + path.sep))) found.add(directory)
    }
  return [...found]
}
/** FILE_READ_ATTRIBUTES (0x80), in the alias SDDL prints it back with, so removal finds the same text. */
const attributesAce = (sid: string) => `(A;;LO;;;${sid})`

let tail: Promise<void> = Promise.resolve()
/** One sandboxed command at a time per engine process; resolves with the release function. */
async function exclusive() {
  const previous = tail
  let release!: () => void
  tail = new Promise<void>((resolve) => { release = resolve })
  await previous
  return release
}

export async function wrap(input: {
  readonly command: string; readonly args: readonly string[]; readonly cwd: string
  readonly read: readonly string[]; readonly programs: readonly string[]; readonly denied: readonly string[]
}) {
  // A direct launch needs a final argument; a program without arguments starts through cmd like a script.
  const viaCmd = readsCommandLine(input.command) || input.args.length === 0
  const line = viaCmd ? [argument(input.command), ...input.args.map(argument)].join(" ") : input.args.at(-1)!
  const release = await exclusive()
  const { sandbox, srtWin } = await spawner().catch((error) => { release(); throw error })
  let sid: string | undefined
  const traversed: string[] = []
  const cleanup = () => {
    if (sid) {
      sandbox.revokeWindowsAcl({ sandboxUserSid: sid, srtWin })
      sandbox.restoreWindowsAcl({ sandboxUserSid: sid, srtWin })
      for (const directory of traversed.splice(0)) {
        try { removeAce(directory, attributesAce(sid)) } catch {}
      }
      sid = undefined
    }
    release()
  }
  try {
    const user = await sandbox.getWindowsSandboxUserStatusAsync({ srtWin })
    if (!user.provisioned || !user.credPresent || !user.sid) throw new Error("The Windows sandbox is not installed")
    const denyRead = [...await protectedEntries(input.read), ...input.denied]
    sid = user.sid
    sandbox.grantWindowsAcl({ sandboxUserSid: sid, read: [...input.read, ...input.programs], write: [], srtWin })
    for (const directory of ancestorsInProfile(input.read)) {
      addAce(directory, attributesAce(sid))
      traversed.push(directory)
    }
    if (denyRead.length) sandbox.stampWindowsAcl({ sandboxUserSid: sid, denyRead, denyWrite: [], srtWin })
    const wrapped = (await windowsUtilities()).wrapCommandWithSandboxWindows({ command: line, cwd: input.cwd,
      binShell: viaCmd ? sandbox.parseWindowsBinShell("cmd") : { exe: input.command, args: input.args.slice(0, -1) }, srtWin })
    return { command: wrapped.argv[0]!, args: wrapped.argv.slice(1), env: wrapped.env, cleanup }
  } catch (error) {
    cleanup()
    throw error
  }
}

/** Administrator install, started only by the user: one UAC prompt provisions the user and the egress fence. */
export async function install() {
  const { sandbox, srtWin } = await spawner()
  const result = await sandbox.installWindowsSandboxAsync({ srtWin })
  if (result.cancelled) return result
  // Verifying here creates the sandbox user's profile and proves the network fence before any job relies on it.
  return { ...result, fence: await verifyFence(sandbox, srtWin) }
}
export async function uninstall() {
  const { sandbox, srtWin } = await spawner()
  return sandbox.uninstallWindowsSandbox({ srtWin })
}
export async function status() {
  const { sandbox, srtWin } = await spawner()
  return sandbox.checkWindowsSandboxStatusAsync({ srtWin })
}
