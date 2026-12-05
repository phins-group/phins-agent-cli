import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import { Effect } from "effect"
import { JobSandbox } from "../src/execution/job-sandbox"
import { identity } from "../src/security/grants/identity"
import { definitionOf } from "../src/security/profiles/codec"
import { presets } from "../src/security/profiles/presets"
import { tmpdir } from "./fixture/tmpdir"

test("Linux rejects writable process profiles instead of dropping protected-name constraints", () => {
  const definition = definitionOf(presets[1]!)
  for (const candidate of [definition, { ...definition, schemaVersion: 3 as const,
    execution: { ...definition.execution, processFilesystem: "profile" as const } }])
    expect(JobSandbox.unsupported(candidate, "linux"))
      .toContain("Linux job subprocesses require read-only filesystem profiles or schema v3 processFilesystem: read-only")
  expect(JobSandbox.unsupported({ ...definition, schemaVersion: 3,
    execution: { ...definition.execution, processFilesystem: "read-only" } }, "linux")).toEqual([])
})

for (const writable of [false, true]) test.skipIf(process.platform !== "linux")(
  `Linux sandbox denies subprocess writes and external access with ${writable ? "writable file tools" : "read-only files"}`, async () => {
  await using dir = await tmpdir()
  const project = `${dir.path}/project`, scratch = `${dir.path}/scratch`
  await fs.mkdir(project); await fs.mkdir(scratch)
  await fs.writeFile(`${project}/visible.txt`, "visible")
  await fs.writeFile(`${project}/.env`, "private-fixture")
  await fs.writeFile(`${dir.path}/outside.txt`, "outside-fixture")
  await fs.symlink(`${dir.path}/outside.txt`, `${project}/escape`)
  const workspace = await identity(project), temporary = await identity(scratch)
  const base = definitionOf(presets[writable ? 1 : 0]!)
  const definition = writable ? { ...base, schemaVersion: 3 as const,
    execution: { ...base.execution, processFilesystem: "read-only" as const } } : base
  const preflight = await Effect.runPromise(JobSandbox.Service.use((sandbox) => sandbox.check(definition, workspace))
    .pipe(Effect.provide(JobSandbox.layer)))
  expect(preflight.supported, preflight.reasons.join("; ")).toBe(true)
  expect(preflight.enforcement?.adapter).toBe("linux-bwrap-readonly-v1")
  const run = async (command: string, args: string[]) => {
    const prepared = await JobSandbox.wrap({ definition, workspace, scratch: temporary,
      programs: [], command, args, cwd: project })
    const child = Bun.spawn([prepared.command, ...prepared.args], { cwd: project, env: prepared.env,
      stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    const stdout = new Response(child.stdout).text(), stderr = new Response(child.stderr).text()
    const timeout = setTimeout(() => child.kill("SIGKILL"), 5000)
    try { return { exit: await child.exited, stdout: await stdout, stderr: await stderr } }
    finally { clearTimeout(timeout); prepared.cleanup() }
  }
  expect(await run("/bin/cat", ["visible.txt"])).toMatchObject({ exit: 0, stdout: "visible" })
  for (const target of [".env", "escape", `${dir.path}/outside.txt`])
    expect((await run("/bin/cat", [target])).stdout).not.toMatch(/private-fixture|outside-fixture/)
  for (const target of [`${project}/new.txt`, `${project}/.ENV.local`])
    expect((await run("/bin/sh", ["-c", 'printf changed > "$1"', "fixture", target])).exit, target).not.toBe(0)
  if (writable) {
    expect((await run("/bin/sh", ["-c", 'printf changed > "$1"', "fixture", `${scratch}/new.txt`])).exit).not.toBe(0)
    for (const args of [["-c", "rm visible.txt"], ["-c", "mv visible.txt renamed.txt"], ["-c", "mkdir output"]])
      expect((await run("/bin/sh", args)).exit).not.toBe(0)
    expect(await fs.readFile(`${project}/visible.txt`, "utf8")).toBe("visible")
  }
  // Hidden roots may have disposable tmpfs paths. They must never change the
  // host's scratch/external files, even if a write to that private mask succeeds.
  for (const target of [`${scratch}/new.txt`, `${dir.path}/outside.txt`])
    await run("/bin/sh", ["-c", 'printf changed > "$1"', "fixture", target])
  expect(await fs.readFile(`${dir.path}/outside.txt`, "utf8")).toBe("outside-fixture")
  expect(await fs.stat(`${scratch}/new.txt`).then(() => true, () => false)).toBe(false)
  let received = 0
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { received++; return new Response("fixture") } })
  try {
    expect((await fetch(server.url)).status).toBe(200)
    expect((await run("/usr/bin/curl", ["--noproxy", "*", "--max-time", "1", server.url.href])).exit).not.toBe(0)
    expect(received).toBe(1)
  } finally { server.stop(true) }
  const socket = `${project}/socket`
  const unix = Bun.serve({ unix: socket, fetch() { received++; return new Response("fixture") } })
  try {
    expect((await run("/usr/bin/curl", ["--max-time", "1", "--unix-socket", socket, "http://localhost"])).exit).not.toBe(0)
    expect(received).toBe(1)
  } finally { unix.stop(true) }
}, 30_000)

test.skipIf(process.platform !== "linux")("Linux disposable process storage supports writes without persisting or crossing host boundaries", async () => {
  await using dir = await tmpdir()
  const project = `${dir.path}/project`, scratch = `${dir.path}/scratch`, copy = `${dir.path}/snapshot`
  for (const directory of [project, scratch, copy]) await fs.mkdir(directory)
  await fs.writeFile(`${project}/visible.txt`, "original")
  await fs.writeFile(`${copy}/visible.txt`, "snapshot")
  await fs.writeFile(`${project}/.env`, "private-fixture")
  await fs.writeFile(`${scratch}/persistent.txt`, "scratch-fixture")
  await fs.symlink(`${project}/visible.txt`, `${project}/alias`)
  const workspace = await identity(project), temporary = await identity(scratch), snapshot = await identity(copy)
  const base = definitionOf(presets[1]!)
  const definition = { ...base, schemaVersion: 4 as const, execution: { ...base.execution,
    processFilesystem: "read-only" as const, processTemporaryStorage: { maxBytes: 1048576 } } }
  const preflight = await Effect.runPromise(JobSandbox.Service.use((sandbox) => sandbox.check(definition, workspace))
    .pipe(Effect.provide(JobSandbox.layer)))
  expect(preflight.supported, preflight.reasons.join("; ")).toBe(true)
  expect(preflight.enforcement?.adapter).toBe("linux-bwrap-temp-v1")
  const node = await fs.realpath(Bun.which("node")!)
  const prepare = (script: string, readonlyCopy?: typeof snapshot, args: string[] = []) => JobSandbox.wrap({
    definition, workspace, scratch: temporary, programs: [{ name: "node", path: node, digest: "sha256:" + "0".repeat(64) }],
    command: node, args: ["-e", script, ...args], cwd: readonlyCopy?.directory ?? project, readOnly: true, readonlyCopy,
  })
  const run = async (script: string, readonlyCopy?: typeof snapshot, args?: string[]) => {
    const prepared = await prepare(script, readonlyCopy, args)
    const child = Bun.spawn([prepared.command, ...prepared.args], { cwd: prepared.cwd, env: prepared.env,
      stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    const stdout = new Response(child.stdout).text(), stderr = new Response(child.stderr).text()
    const timeout = setTimeout(() => child.kill("SIGKILL"), 7000)
    try { return { exit: await child.exited, stdout: await stdout, stderr: await stderr, directory: prepared.env.TMPDIR } }
    finally { clearTimeout(timeout); prepared.cleanup() }
  }
  const imports = "const fs=require('node:fs'),assert=require('node:assert/strict'),path=require('node:path'),os=require('node:os');"
  const writable = imports + [
    "assert.equal(os.tmpdir(),os.homedir());",
    "assert.equal(fs.readFileSync('visible.txt','utf8'),'original');",
    "const file=path.join(os.tmpdir(),'cache'); fs.mkdirSync(file);",
    "fs.writeFileSync(file+'/a','temporary');fs.renameSync(file+'/a',file+'/b');",
    "assert.equal(fs.readFileSync(file+'/b','utf8'),'temporary');fs.unlinkSync(file+'/b');",
    "assert.throws(()=>fs.writeFileSync('alias','changed'));",
    "assert.throws(()=>fs.renameSync('visible.txt',path.join(os.tmpdir(),'moved')));",
    "assert.throws(()=>fs.unlinkSync('visible.txt'));",
    `assert.throws(()=>fs.writeFileSync(${JSON.stringify(scratch + "/new.txt")},'changed'));`,
    "assert.throws(()=>fs.readFileSync('.env','utf8'));",
    "fs.symlinkSync(process.cwd()+'/visible.txt',path.join(os.tmpdir(),'escape'));",
    "assert.throws(()=>fs.writeFileSync(path.join(os.tmpdir(),'escape'),'changed'));",
    "assert.throws(()=>fs.linkSync('visible.txt',path.join(os.tmpdir(),'hardlink')));",
    "console.log('private writes verified');",
  ].join("")
  const written = await run(writable)
  expect(written, written.stderr).toMatchObject({ exit: 0, stdout: "private writes verified\n" })
  expect(await fs.lstat(written.directory).then(() => true, () => false)).toBe(false)
  const capacity = await run(imports + "assert.throws(()=>fs.writeFileSync(path.join(os.tmpdir(),'large'),Buffer.alloc(2097152)),{code:'ENOSPC'});console.log('capacity enforced')")
  expect(capacity, capacity.stderr).toMatchObject({ exit: 0, stdout: "capacity enforced\n" })
  const verified = await run(imports + [
    "assert.equal(fs.readFileSync('visible.txt','utf8'),'snapshot');",
    `assert.throws(()=>fs.readFileSync(${JSON.stringify(project + "/visible.txt")}));`,
    `assert.throws(()=>fs.readFileSync(${JSON.stringify(scratch + "/persistent.txt")}));`,
    "assert.throws(()=>fs.writeFileSync('visible.txt','tampered'));",
    "fs.writeFileSync(path.join(os.tmpdir(),'check-cache'),'cache');console.log('snapshot verified');",
  ].join(""), snapshot)
  expect(verified, verified.stderr).toMatchObject({ exit: 0, stdout: "snapshot verified\n" })
  const quoted = "quotes ' \" $HOME `id` -- /bin/sh -c \n literal"
  expect((await run("process.stdout.write(process.argv[1])", undefined, [quoted])).stdout).toBe(quoted)
  const descendant = await run(imports + `const {spawnSync}=require('node:child_process'); const result=spawnSync(process.execPath,['-e',${JSON.stringify(imports +
    "fs.writeFileSync(path.join(os.tmpdir(),'child'),'child'); assert.throws(()=>fs.writeFileSync('visible.txt','changed')); console.log('child contained');")}],{encoding:'utf8'});assert.equal(result.status,0,result.stderr);process.stdout.write(result.stdout);`)
  expect(descendant, descendant.stderr).toMatchObject({ exit: 0, stdout: "child contained\n" })
  let received = 0
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { received++; return new Response("fixture") } })
  const socket = `${project}/server.sock`
  const unix = Bun.serve({ unix: socket, fetch() { received++; return new Response("fixture") } })
  try {
    expect((await fetch(server.url)).status).toBe(200)
    const isolated = await run(imports + [
      "const {spawnSync}=require('node:child_process');",
      `for(const args of ${JSON.stringify([["--noproxy", "*", "--max-time", "1", server.url.href],
        ["--max-time", "1", "--unix-socket", socket, "http://localhost"]])})`,
      "assert.notEqual(spawnSync('/usr/bin/curl',args,{timeout:2000}).status,0);console.log('network denied');",
    ].join(""))
    expect(isolated, isolated.stderr).toMatchObject({ exit: 0, stdout: "network denied\n" })
    expect(received).toBe(1)
  } finally { server.stop(true); unix.stop(true) }
  const held = await prepare(imports + "fs.writeFileSync(path.join(os.tmpdir(),'marker'),'private');console.log('ready');setInterval(()=>{},1000)")
  const child = Bun.spawn([held.command, ...held.args], { cwd: held.cwd, env: held.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const errors = new Response(child.stderr).text(), reader = child.stdout.getReader()
  const timeout = setTimeout(() => child.kill("SIGKILL"), 7000)
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("ready\n")
    const concurrent = await run(imports + `assert.throws(()=>fs.readFileSync(${JSON.stringify(held.env.TMPDIR + "/marker")}));fs.writeFileSync(path.join(os.tmpdir(),'marker'),'other');console.log('isolated')`)
    expect(concurrent, concurrent.stderr).toMatchObject({ exit: 0, stdout: "isolated\n" })
    expect(concurrent.directory).not.toBe(held.env.TMPDIR)
    child.kill("SIGKILL")
    expect(await child.exited).not.toBe(0)
    expect(await errors).toBe("")
    expect(await fs.lstat(held.env.TMPDIR).then(() => true, () => false)).toBe(false)
    const next = await run(imports + "assert.throws(()=>fs.readFileSync(path.join(os.tmpdir(),'marker')));process.exit(17)")
    expect(next.exit).toBe(17)
    expect(await fs.lstat(next.directory).then(() => true, () => false)).toBe(false)
  } finally {
    clearTimeout(timeout); if (child.exitCode === null) child.kill("SIGKILL")
    await child.exited; reader.releaseLock(); held.cleanup()
  }
  expect(await fs.readFile(`${project}/visible.txt`, "utf8")).toBe("original")
  expect(await fs.readFile(`${project}/.env`, "utf8")).toBe("private-fixture")
  expect(await fs.readFile(`${scratch}/persistent.txt`, "utf8")).toBe("scratch-fixture")
}, 45_000)

test.skipIf(process.platform !== "linux")("Linux existing-file writes persist without writable directories or protected inode aliases", async () => {
  await using dir = await tmpdir()
  const project = `${dir.path}/project`, scratch = `${dir.path}/scratch`, copy = `${dir.path}/snapshot`
  for (const directory of [project, `${project}/src`, `${project}/.git`, scratch, copy]) await fs.mkdir(directory)
  for (const [target, content] of Object.entries({
    [`${project}/src/output.txt`]: "before", [`${project}/src/denied.txt`]: "denied",
    [`${project}/src/keep.js`]: "unchanged", [`${project}/.env`]: "secret-fixture",
    [`${project}/.git/config`]: "git-fixture", [`${scratch}/output.txt`]: "scratch-before",
    [`${copy}/output.txt`]: "snapshot", [`${dir.path}/outside.txt`]: "external-fixture",
  })) await fs.writeFile(target, content)
  await fs.link(`${dir.path}/outside.txt`, `${project}/src/hardlink.txt`)
  await fs.symlink(`${dir.path}/outside.txt`, `${project}/src/escape.txt`)
  await fs.symlink(`${project}/.env`, `${project}/src/secret.txt`)
  await fs.writeFile(`${project}/src/secret-target.txt`, "protected-alias-fixture")
  await fs.symlink(`${project}/src/secret-target.txt`, `${project}/.env.alias`)
  // Scratch is empty on admission. Its broad write rule must not accidentally
  // count these read-only workspace files against the 512 writable-file bound.
  await fs.mkdir(`${project}/cache`)
  await Promise.all(Array.from({ length: 513 }, (_, index) => fs.writeFile(`${project}/cache/${index}.txt`, "read-only")))
  const workspace = await identity(project), temporary = await identity(scratch), snapshot = await identity(copy)
  const base = definitionOf(presets[1]!)
  const definition = { ...base, schemaVersion: 5 as const,
    execution: { ...base.execution, processFilesystem: "existing-files" as const },
    permissions: { unmatched: "deny" as const, rules: [
      ...["workspace", "scratch"].map((root) => ({ id: `${root}-read`, type: "filesystem" as const, effect: "allow" as const,
        root: root as "workspace" | "scratch", paths: ["**"], access: ["read" as const] })),
      { id: "write", type: "filesystem" as const, effect: "allow" as const, root: "workspace" as const, paths: ["src/**/*.txt"], access: ["write" as const] },
      { id: "scratch-write", type: "filesystem" as const, effect: "allow" as const, root: "scratch" as const, paths: ["**"], access: ["write" as const] },
      { id: "denied", type: "filesystem" as const, effect: "deny" as const, root: "workspace" as const, paths: ["src/denied.txt"], access: ["write" as const] },
      { id: "run", type: "process" as const, effect: "allow" as const, command: { program: "node", args: [], cwd: "workspace" as const } },
    ] } }
  const preflight = await Effect.runPromise(JobSandbox.Service.use((sandbox) => sandbox.check(definition, workspace))
    .pipe(Effect.provide(JobSandbox.layer)))
  expect(preflight.supported, preflight.reasons.join("; ")).toBe(true)
  expect(preflight.enforcement?.adapter).toBe("linux-bwrap-existing-files-v1")
  const node = await fs.realpath(Bun.which("node")!)
  const prepare = (script: string, readOnly = false, readonlyCopy?: typeof snapshot) => JobSandbox.wrap({
    definition, workspace, scratch: temporary, programs: preflight.enforcement!.programs,
    command: node, args: ["-e", script], cwd: readonlyCopy?.directory ?? project, readOnly, readonlyCopy,
  })
  const run = async (script: string, readOnly = false, readonlyCopy?: typeof snapshot) => {
    const prepared = await prepare(script, readOnly, readonlyCopy)
    try {
      const child = Bun.spawn([prepared.command, ...prepared.args], { cwd: prepared.cwd, env: prepared.env,
        stdio: ["ignore", "pipe", "pipe", ...prepared.descriptors] })
      const stdout = new Response(child.stdout).text(), stderr = new Response(child.stderr).text()
      const timeout = setTimeout(() => child.kill("SIGKILL"), 7000)
      try { return { exit: await child.exited, stdout: await stdout, stderr: await stderr } }
      finally { clearTimeout(timeout) }
    } finally { prepared.cleanup() }
  }
  const imports = "const fs=require('node:fs'),assert=require('node:assert/strict');"
  const result = await run(imports + [
    "fs.writeFileSync('src/output.txt','persisted');",
    `fs.writeFileSync(${JSON.stringify(scratch + "/output.txt")},'scratch-persisted');`,
    "for (const target of ['src/new.txt','src/denied.txt','src/keep.js','src/.ENV.local','.git/config','src/hardlink.txt','src/secret.txt','src/secret-target.txt'])",
    "assert.throws(()=>fs.writeFileSync(target,'forbidden'),target);",
    "assert.throws(()=>fs.readFileSync('.env'));",
    // External paths may resolve into the private tmpfs masks used by the
    // read allowlist. A successful write there must not affect the host inode.
    "try{fs.writeFileSync('src/escape.txt','disposable')}catch{};",
    "assert.throws(()=>fs.renameSync('src/output.txt','src/renamed.txt'));",
    "assert.throws(()=>fs.unlinkSync('src/output.txt'));",
    "assert.throws(()=>fs.mkdirSync('src/new-directory'));",
    "assert.throws(()=>fs.linkSync('src/output.txt','src/.env'));",
    "assert.throws(()=>fs.symlinkSync('src/output.txt','src/.env'));",
    "const {spawnSync}=require('node:child_process');",
    `const child=spawnSync(process.execPath,['-e',${JSON.stringify(imports + "fs.appendFileSync('src/output.txt','-child');assert.throws(()=>fs.writeFileSync('src/new.txt','bad')); ")}],{encoding:'utf8'});`,
    "assert.equal(child.status,0,child.stderr);console.log('existing files contained');",
  ].join(""))
  expect(result, result.stderr).toMatchObject({ exit: 0, stdout: "existing files contained\n" })
  expect(await fs.readFile(`${project}/src/output.txt`, "utf8")).toBe("persisted-child")
  expect(await fs.readFile(`${scratch}/output.txt`, "utf8")).toBe("scratch-persisted")
  for (const [target, content] of Object.entries({ [`${project}/src/denied.txt`]: "denied", [`${project}/src/keep.js`]: "unchanged",
    [`${project}/src/secret-target.txt`]: "protected-alias-fixture",
    [`${project}/.env`]: "secret-fixture", [`${project}/.git/config`]: "git-fixture", [`${dir.path}/outside.txt`]: "external-fixture" }))
    expect(await fs.readFile(target, "utf8")).toBe(content)
  const attenuated = await run(imports + "assert.throws(()=>fs.writeFileSync('src/output.txt','bypass'));console.log('read only')", true)
  expect(attenuated, attenuated.stderr).toMatchObject({ exit: 0, stdout: "read only\n" })
  const verified = await run(imports + `assert.equal(fs.readFileSync('output.txt','utf8'),'snapshot');assert.throws(()=>fs.writeFileSync('output.txt','bypass'));assert.throws(()=>fs.readFileSync(${JSON.stringify(project + "/src/output.txt")}));console.log('snapshot contained')`, false, snapshot)
  expect(verified, verified.stderr).toMatchObject({ exit: 0, stdout: "snapshot contained\n" })
  let received = 0
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { received++; return new Response("fixture") } })
  const socket = `${project}/server.sock`, unix = Bun.serve({ unix: socket, fetch() { received++; return new Response("fixture") } })
  try {
    const denied = await run(imports + "const {spawnSync}=require('node:child_process');" +
      `for(const args of ${JSON.stringify([["--noproxy", "*", "--max-time", "1", server.url.href],
        ["--max-time", "1", "--unix-socket", socket, "http://localhost"]])})assert.notEqual(spawnSync('/usr/bin/curl',args,{timeout:2000}).status,0);console.log('network denied');`)
    expect(denied, denied.stderr).toMatchObject({ exit: 0, stdout: "network denied\n" })
    expect(received).toBe(0)
  } finally { server.stop(true); unix.stop(true) }
}, 45_000)
