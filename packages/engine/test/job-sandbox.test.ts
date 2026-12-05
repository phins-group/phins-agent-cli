/** Real OS evidence on the qualified adapter; no model or package scripts are executed. */
import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import { Effect, Schema } from "effect"
import { JobSandbox } from "../src/execution/job-sandbox"
import { PermissionProfile as Profile } from "../src/contracts/security/profile"
import { identity } from "../src/security/grants/identity"
import { definitionOf } from "../src/security/profiles/codec"
import { presets } from "../src/security/profiles/presets"
import { tmpdir } from "./fixture/tmpdir"

const definition = definitionOf(presets[1]!)
test.skipIf(process.platform !== "darwin")("job sandbox denies external files, protected resources, descendants and process networking", async () => {
  await using directory = await tmpdir()
  const project = `${directory.path}/project`, scratch = `${directory.path}/.phins/share/job-scratch/fixture`
  await fs.mkdir(project); await fs.mkdir(scratch, { recursive: true })
  await fs.mkdir(`${project}/.git`)
  await fs.writeFile(`${project}/visible.txt`, "visible")
  await fs.writeFile(`${project}/.env`, "private-fixture")
  await fs.writeFile(`${project}/.git/config`, "protected-fixture")
  await fs.writeFile(`${directory.path}/outside.txt`, "outside-fixture")
  await fs.symlink(`${directory.path}/outside.txt`, `${project}/escape.txt`)
  const workspace = await identity(project), temporary = await identity(scratch)
  let selected = definition
  const prepare = (command: string, args: string[]) => JobSandbox.wrap({ definition: selected, workspace, scratch: temporary,
    programs: [], command, args, cwd: project })
  const run = async (command: string, args: string[]) => {
    const prepared = await prepare(command, args)
    const child = Bun.spawn([prepared.command, ...prepared.args], { cwd: project, env: prepared.env,
      stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    const stdout = new Response(child.stdout).text(), stderr = new Response(child.stderr).text()
    const timer = setTimeout(() => child.kill("SIGKILL"), 7000)
    try { return { status: await child.exited, stdout: await stdout, stderr: await stderr } }
    finally { clearTimeout(timer) }
  }
  const preflight = await Effect.runPromise(JobSandbox.Service.use((sandbox) => sandbox.check(definition, workspace))
    .pipe(Effect.provide(JobSandbox.layer)))
  expect(preflight.supported, preflight.reasons.join("; ")).toBe(true)
  expect(await run("/bin/cat", [`${project}/visible.txt`])).toMatchObject({ status: 0, stdout: "visible" })
  expect((await run("/usr/bin/touch", [`${project}/result.txt`, `${scratch}/result.txt`])).status).toBe(0)
  expect((await run("/bin/cat", [`${scratch}/result.txt`])).status).toBe(0)
  for (const resource of [`${directory.path}/outside.txt`, `${project}/escape.txt`, `${project}/.env`])
    expect((await run("/bin/sh", ["-c", 'exec /bin/cat "$1"', "child", resource])).status).not.toBe(0)
  for (const resource of [`${directory.path}/external-write.txt`, `${project}/.git/config`, `${project}/.env`, `${project}/.ENV.local`])
    expect((await run("/bin/sh", ["-c", 'printf changed > "$1"', "child", resource])).status).not.toBe(0)
  expect((await run("/bin/rm", [`${project}/.env`])).status).not.toBe(0)
  expect(await fs.readFile(`${project}/.env`, "utf8")).toBe("private-fixture")
  expect(await fs.readFile(`${project}/.git/config`, "utf8")).toBe("protected-fixture")
  let requests = 0
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { requests++; return new Response("fixture") } })
  try {
    expect((await fetch(server.url)).status).toBe(200)
    expect(requests).toBe(1)
    expect((await run("/usr/bin/curl", ["--noproxy", "*", "--max-time", "2", server.url.toString()])).status).not.toBe(0)
    expect(requests).toBe(1)
  } finally { await server.stop(true) }
  const socket = `${project}/server.sock`
  const unix = Bun.serve({ unix: socket, fetch() { requests++; return new Response("socket-fixture") } })
  try {
    const control = Bun.spawn(["/usr/bin/curl", "--max-time", "2", "--unix-socket", socket, "http://localhost"],
      { env: { PATH: "/usr/bin:/bin" }, stdout: "ignore", stderr: "ignore" })
    expect(await control.exited).toBe(0)
    const count = requests
    expect((await run("/usr/bin/curl", ["--max-time", "2", "--unix-socket", socket, "http://localhost"])).status).not.toBe(0)
    expect(requests).toBe(count)
  } finally { await unix.stop(true) }
  const environment = await prepare("/usr/bin/true", [])
  expect(Object.keys(environment.env).sort()).toEqual(["HOME", "LANG", "NO_COLOR", "PATH", "TMPDIR"])
  expect(environment.env.PATH.split(":" )).not.toContain(project)
  selected = { ...definition, schemaVersion: 3, execution: { ...definition.execution, processFilesystem: "read-only" } }
  expect((await run("/bin/cat", [`${project}/visible.txt`])).stdout).toBe("visible")
  for (const resource of [`${project}/new.txt`, `${scratch}/new.txt`, `${project}/visible.txt`])
    expect((await run("/bin/sh", ["-c", 'printf changed > "$1"', "child", resource])).status).not.toBe(0)
  expect((await run("/bin/rm", [`${project}/visible.txt`])).status).not.toBe(0)
  expect(await fs.readFile(`${project}/visible.txt`, "utf8")).toBe("visible")
}, 30_000)

test("scoped process patterns are rejected instead of widened", () => {
  expect(JobSandbox.unsupported({ ...definition, permissions: { ...definition.permissions,
    rules: definition.permissions.rules.map((rule) => rule.type === "filesystem" ? { ...rule, paths: ["src/**"] } : rule),
  } })).toContain("Process execution currently requires whole-root filesystem rules (**); scoped process filesystem rules are not qualified")
})

test.skipIf(!["darwin", "linux"].includes(process.platform))("file-only jobs admit scoped file grants and reject process execution", async () => {
  await using directory = await tmpdir()
  const workspace = await identity(directory.path)
  const decode = Schema.decodeUnknownSync(Profile.Definition)
  const selected = {
    ...definition, schemaVersion: 10,
    permissions: { unmatched: "deny", rules: definition.permissions.rules.filter((rule) => rule.type === "filesystem") },
    execution: { ...definition.execution, processFilesystem: "disabled" },
  }
  const fileOnly = decode(selected)
  expect(() => decode({ ...selected, permissions: definition.permissions })).toThrow()
  expect(() => decode({ ...selected, schemaVersion: 8 })).toThrow()
  const preflight = await Effect.runPromise(JobSandbox.Service.use((sandbox) => sandbox.check(fileOnly, workspace))
    .pipe(Effect.provide(JobSandbox.layer)))
  expect(preflight).toMatchObject({ supported: true, enforcement: { adapter: "file-tools-v1", programs: [] } })
  await expect(JobSandbox.wrap({ definition: fileOnly, workspace, scratch: workspace, programs: [],
    command: "/usr/bin/true", args: [], cwd: workspace.directory })).rejects.toThrow("disables job subprocesses")
})
