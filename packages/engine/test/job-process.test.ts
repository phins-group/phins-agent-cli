import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import { owned } from "../src/execution/job-process"
import { tmpdir } from "./fixture/tmpdir"

for (const trigger of ["pipe EOF", "deadline"] as const) test.skipIf(process.platform === "win32")(
  `job process guardian stops the group and descendants on ${trigger}`, async () => {
    await using directory = await tmpdir()
    const parent = `${directory.path}/parent`, descendant = `${directory.path}/descendant`
    const prepared = owned("/bin/sh", ["-c", [
      '(while :; do printf c >> "$2"; /bin/sleep 0.05; done) &',
      'while :; do printf p >> "$1"; /bin/sleep 0.05; done',
    ].join("\n"), "fixture", parent, descendant], trigger === "deadline" ? 1000 : 30_000)
    const child = Bun.spawn([prepared.command, ...prepared.args], { cwd: directory.path, detached: true,
      stdin: "pipe", stdout: "ignore", stderr: "pipe" })
    const stderr = new Response(child.stderr).text()
    let forced = false
    const kill = () => { try { process.kill(-child.pid, "SIGKILL") } catch {} }
    const timeout = setTimeout(() => { forced = true; kill() }, 4000)
    try {
      const readyBy = Date.now() + 2500
      while (Date.now() < readyBy) {
        if (await fs.readFile(parent, "utf8").then((value) => value.length >= 2, () => false) &&
          await fs.readFile(descendant, "utf8").then((value) => value.length >= 2, () => false)) break
        await Bun.sleep(20)
      }
      expect((await fs.readFile(parent, "utf8")).length).toBeGreaterThanOrEqual(2)
      expect((await fs.readFile(descendant, "utf8")).length).toBeGreaterThanOrEqual(2)
      if (trigger === "pipe EOF") child.stdin.end()
      expect(await child.exited).not.toBe(0)
      expect(forced, (await stderr) || "Guardian failed to kill its process group within four seconds").toBe(false)
      const stopped = await Promise.all([fs.readFile(parent, "utf8"), fs.readFile(descendant, "utf8")])
      await Bun.sleep(200)
      expect(await Promise.all([fs.readFile(parent, "utf8"), fs.readFile(descendant, "utf8")])).toEqual(stopped)
    } finally {
      clearTimeout(timeout); kill(); child.stdin.end(); await child.exited
    }
  }, 10_000)
