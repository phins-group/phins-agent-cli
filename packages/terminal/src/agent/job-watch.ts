/** Optional user-session supervisor. Never prepares jobs, renews grants or installs services. */
import path from "node:path"
import { createHash } from "node:crypto"
import { spawn } from "node:child_process"
import { setTimeout as delay } from "node:timers/promises"
import { jobClient } from "@phins/engine/transport/client/jobs"
import { connectLocalService } from "@phins/engine/transport/client/connection"
import { ensureAgent, openAgentClient } from "./process"

const xml = (value: string) => value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[char]!)
const unit = (value: string) => `"${value.replace(/[%\\"\n\r\t]/g, (char) => ({ "%": "%%", "\\": "\\\\", '"': '\\"', "\n": "\\n", "\r": "\\r", "\t": "\\t" })[char]!)}"`

export const startupEnvironment = ["PATH", "PHINS_LOCAL_HOME", "PHINS_TEST_HOME", "PHINS_TEST_MANAGED_CONFIG_DIR",
  "PHINS_CONFIG_DIR", "PHINS_CONFIG", "PHINS_DB", "PHINS_MODELS_PATH", "PHINS_CHANNEL",
  "PHINS_DISABLE_MODELS_FETCH", "PHINS_DISABLE_AUTOUPDATE"] as const

export function startupDefinition(platform: "darwin" | "linux", directory: string, executable: readonly string[], notify = false,
  environment: Readonly<Record<string, string>> = {}) {
  if (!path.isAbsolute(directory) || !executable.length || !path.isAbsolute(executable[0]!) ||
    [...executable, directory].some((value) => !value || /[\x00-\x1f\x7f]/.test(value)))
    throw new Error("Startup requires absolute paths without control characters")
  if (Object.entries(environment).some(([key, value]) => !startupEnvironment.some((allowed) => allowed === key) || /[\x00-\x1f\x7f]/.test(value)))
    throw new Error("Startup accepts only explicit non-secret profile paths and runtime settings")
  const id = `com.phins.jobs.${createHash("sha256").update(directory).digest("hex").slice(0, 16)}`
  const args = [...executable, "job", "watch", "--project", directory, ...(notify ? ["--notify"] : [])]
  if (platform === "darwin") return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${id}</string>
<key>ProgramArguments</key><array>${args.map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>
<key>EnvironmentVariables</key><dict>${Object.entries(environment).map(([key, value]) => `<key>${xml(key)}</key><string>${xml(value)}</string>`).join("")}</dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>
<key>SoftResourceLimits</key><dict><key>NumberOfFiles</key><integer>8192</integer></dict>
<key>HardResourceLimits</key><dict><key>NumberOfFiles</key><integer>65536</integer></dict>
</dict></plist>
`
  // ':' disables ExecStart environment expansion. Environment= has no dollar expansion.
  // https://www.freedesktop.org/software/systemd/man/devel/systemd.service.html
  // The watcher passes --project explicitly; the host owns its project working directory.
  return `[Unit]
Description=PHINs Agent background jobs (${id})

[Service]
Type=simple
ExecStart=:${args.map(unit).join(" ")}
${Object.entries(environment).map(([key, value]) => `Environment=${unit(`${key}=${value}`)}`).join("\n")}
Restart=on-failure
RestartSec=10
KillMode=process

[Install]
WantedBy=default.target
`
}

export async function desktopNotice(message: string): Promise<void> {
  const command = process.platform === "darwin"
    ? ["/usr/bin/osascript", "-e", 'on run argv\ndisplay notification (item 1 of argv) with title "PHINs Agent"\nend run', message]
    : process.platform === "linux" ? ["notify-send", "PHINs Agent", message] : undefined
  if (!command) throw new Error("Desktop notifications are supported on macOS and Linux")
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command[0]!, command.slice(1), { stdio: "ignore" })
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("Desktop notification timed out")) }, 5000)
    child.once("error", (error) => { clearTimeout(timer); reject(error) })
    child.once("exit", (code) => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error("Desktop notification unavailable")) })
  })
}

export async function watchJobs(directory: string, notify: boolean, signal: AbortSignal) {
  let owner: Awaited<ReturnType<typeof openAgentClient>> | undefined
  const seen = new Set<string>()
  try {
    while (!signal.aborted) {
      try {
        if (!owner) { owner = await openAgentClient(await ensureAgent(directory), "headless"); await connectLocalService(owner.connection) }
        for (const item of await jobClient(owner.connection).inbox()) {
          if (seen.has(item.digest)) continue
          const message = `Job ${item.jobID}: ${item.status} · ${item.pendingApprovals} pending approvals`
          process.stdout.write(JSON.stringify(item) + "\n")
          if (notify) await desktopNotice(message).catch(() => process.stderr.write("Desktop notification unavailable; job remains in inbox.\n"))
          seen.add(item.digest)
        }
      } catch {
        await owner?.close().catch(() => {}); owner = undefined
        process.stderr.write("Job watcher disconnected; reconnecting without replaying uncertain actions.\n")
      }
      await delay(2000, undefined, { signal }).catch(() => {})
    }
  } finally { await owner?.close() }
}
