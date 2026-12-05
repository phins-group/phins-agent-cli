import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { JobSandbox } from "../src/execution/job-sandbox"
import { identity } from "../src/security/grants/identity"
import { definitionOf } from "../src/security/profiles/codec"
import { presets } from "../src/security/profiles/presets"
import { tmpdir } from "./fixture/tmpdir"

const codeLocal = definitionOf(presets[1]!)
const readOnly = { ...codeLocal, schemaVersion: 3 as const, execution: { ...codeLocal.execution, processFilesystem: "read-only" as const } }

test("Windows job subprocesses need read-only profiles, like Linux", () => {
  expect(JobSandbox.unsupported(codeLocal, "win32"))
    .toContain("Windows job subprocesses require read-only filesystem profiles or schema v3 processFilesystem: read-only")
  expect(JobSandbox.unsupported(readOnly, "win32")).toEqual([])
})

// Needs `phins sandbox install` (administrator); the Windows CI runner installs it and sets this switch.
test.skipIf(process.platform !== "win32" || process.env.PHINS_TEST_WINDOWS_SANDBOX !== "1")(
  "Windows sandbox runs job commands as srt-sandbox: workspace read-only, outside and protected files hidden, no network", async () => {
  await using dir = await tmpdir()
  const project = path.join(dir.path, "project"), scratch = path.join(dir.path, "scratch")
  await fs.mkdir(project); await fs.mkdir(scratch)
  await fs.writeFile(path.join(project, "visible.txt"), "visible")
  await fs.writeFile(path.join(project, ".env"), "private-fixture")
  await fs.writeFile(path.join(dir.path, "outside.txt"), "outside-fixture")
  const workspace = await identity(project), temporary = await identity(scratch)
  const preflight = await Effect.runPromise(JobSandbox.Service.use((sandbox) => sandbox.check(readOnly, workspace))
    .pipe(Effect.provide(JobSandbox.layer)))
  expect(preflight.supported, preflight.reasons.join("; ")).toBe(true)
  expect(preflight.enforcement?.adapter).toBe("windows-srt-v1")

  const system = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32")
  const start = async (command: string, args: string[]) => {
    const prepared = await JobSandbox.wrap({ definition: readOnly, workspace, scratch: temporary,
      programs: [], command, args, cwd: project })
    const child = Bun.spawn([prepared.command, ...prepared.args], { cwd: project, env: prepared.env,
      stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    return { child, prepared, stdout: new Response(child.stdout).text(), stderr: new Response(child.stderr).text() }
  }
  const run = async (command: string, args: string[]) => {
    const { child, prepared, stdout, stderr } = await start(command, args)
    const timeout = setTimeout(() => child.kill(), 30_000)
    try { return { exit: await child.exited, stdout: await stdout, stderr: await stderr } }
    finally { clearTimeout(timeout); prepared.cleanup() }
  }
  const cmd = path.join(system, "cmd.exe")
  const read = await run(cmd, ["/d", "/c", "type", "visible.txt"])
  expect(read, read.stderr).toMatchObject({ exit: 0 })
  expect(read.stdout).toContain("visible")
  expect((await run(cmd, ["/d", "/c", "whoami"])).stdout.toLowerCase()).toContain("srt-sandbox")
  for (const target of [".env", path.join(dir.path, "outside.txt")])
    expect((await run(cmd, ["/d", "/c", "type", target])).stdout).not.toMatch(/private-fixture|outside-fixture/)
  for (const target of [path.join(project, "new.txt"), path.join(scratch, "new.txt")])
    expect((await run(cmd, ["/d", "/c", "copy", "visible.txt", target])).exit, target).not.toBe(0)
  expect(await fs.readdir(project)).toEqual([".env", "visible.txt"])
  expect(await fs.readdir(scratch)).toEqual([])
  expect((await run(path.join(system, "curl.exe"), ["-s", "-m", "10", "https://example.com"])).exit).not.toBe(0)
  // Programs other than cmd scripts start directly: quotes and shell characters reach them unchanged.
  const node = Bun.which("node")!
  const tricky = ['say "hi" & exit', "100% ^ok^ | <x>", "trailing\\"]
  const echoed = await run(node, ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", ...tricky])
  expect(echoed, echoed.stderr).toMatchObject({ exit: 0 })
  expect(JSON.parse(echoed.stdout)).toEqual(tricky)
  // Node's own checks must work in the sandbox: realpath walks ancestors, and --test resolves its arguments.
  await fs.mkdir(path.join(project, "test"))
  await fs.writeFile(path.join(project, "test", "ok.test.mjs"), "import assert from 'node:assert'; assert.equal(1, 1)\n")
  const probes = {
    realpath: await run(node, ["-e", "console.log(require('fs').realpathSync('.'))"]),
    direct: await run(node, ["test/ok.test.mjs"]),
    runner: await run(node, ["--test", "--test-reporter=tap", "test/ok.test.mjs"]),
  }
  expect(Object.fromEntries(Object.entries(probes).map(([name, result]) => [name, result.exit === 0 ? "ok" : result.stderr.slice(0, 600)])))
    .toEqual({ realpath: "ok", direct: "ok", runner: "ok" })
  await fs.rm(path.join(project, "test"), { recursive: true })
  // Ancestors only gain read-attributes for the command: no listing, and nothing is left behind.
  expect((await run(cmd, ["/d", "/c", "dir", "/b", dir.path])).stdout).not.toContain("outside.txt")
  const acl = Bun.spawnSync([path.join(system, "icacls.exe"), dir.path], { stdout: "pipe" }).stdout.toString()
  expect(acl.toLowerCase()).not.toContain("srt-sandbox")
  // Arguments cmd.exe would reinterpret are refused before anything runs.
  await expect(JobSandbox.wrap({ definition: readOnly, workspace, scratch: temporary, programs: [],
    command: cmd, args: ["/d", "/c", "type visible.txt & whoami"], cwd: project })).rejects.toThrow("cannot contain")

  // Ending the broker ends the sandboxed process it started.
  const powershell = path.join(system, "WindowsPowerShell", "v1.0", "powershell.exe")
  const sleeper = await start(powershell, ["-NoProfile", "-Command", "Start-Sleep", "60"])
  await Bun.sleep(3000)
  sleeper.child.kill()
  await sleeper.child.exited
  sleeper.prepared.cleanup()
  await Bun.sleep(2000)
  const owners = Bun.spawnSync([powershell, "-NoProfile", "-Command",
    "@(Get-Process powershell -IncludeUserName | Where-Object UserName -like '*srt-sandbox*').Count"], { stdout: "pipe" })
  expect(owners.stdout.toString().trim()).toBe("0")
}, 180_000)
