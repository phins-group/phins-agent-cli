import { createHash, randomUUID } from "node:crypto"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import path from "node:path"
import os from "node:os"

export async function tmpdir() {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "phins-tui-test-")))
  const hosts: Bun.Subprocess[] = []
  return {
    path: directory,
    async startAgent(command: string[], project: string, env: NodeJS.ProcessEnv) {
      const child = Bun.spawn([...command, "agent-host", "--directory", project, "--nonce", randomUUID()], {
        cwd: project, env, stdin: "ignore", stdout: "ignore", stderr: "ignore",
      })
      hosts.push(child)
      const id = createHash("sha256").update(project).digest("hex")
      const registration = Bun.file(path.join(directory, ".phins", "state", "agents", id + ".json"))
      const deadline = Date.now() + 15_000
      while (child.exitCode === null && Date.now() < deadline) {
        if ((await registration.json().catch(() => undefined))?.pid === child.pid) return
        await Bun.sleep(25)
      }
      throw new Error("Isolated fixture Agent Host did not register")
    },
    async [Symbol.asyncDispose]() {
      await Promise.all(hosts.map(async (child) => {
        if (child.exitCode === null) child.kill("SIGTERM")
        const timer = setTimeout(() => child.kill("SIGKILL"), 3_000)
        try { await child.exited } finally { clearTimeout(timer) }
      }))
      await rm(directory, { recursive: true, force: true })
    },
  }
}
