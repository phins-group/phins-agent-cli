/** Real Linux job/namespace/SQLite/local transport with a scripted provider, never live inference. */
import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { createHash, randomUUID } from "node:crypto"
import { jobClient } from "@phins/engine/transport/client/jobs"
import { profileClient } from "@phins/engine/transport/client/profiles"
import type { PermissionProfile as Profile } from "@phins/engine/contracts/security/profile"

const entry = path.resolve(import.meta.dir, "../../src/index.ts")
async function until<A>(read: () => Promise<A | undefined>, label: string) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) { const value = await read(); if (value !== undefined) return value; await Bun.sleep(30) }
  throw new Error(`Build-job fixture timed out: ${label}`)
}
async function descendant(root: number, script: string) {
  const queue = [root], seen = new Set<number>()
  for (let n = 0; n < queue.length && n < 128; n++) {
    const pid = queue[n]!
    if (seen.has(pid)) continue
    seen.add(pid)
    const cmd = await fs.readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")
    if (cmd.split("\0").includes(script)) {
      const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8").catch(() => "")
      if (stat) return { pid, start: stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] }
    }
    const children = await fs.readFile(`/proc/${pid}/task/${pid}/children`, "utf8").catch(() => "")
    queue.push(...children.trim().split(/\s+/).filter(Boolean).map(Number))
  }
}
async function gone(child: { pid: number; start: string | undefined }) {
  const stat = await fs.readFile(`/proc/${child.pid}/stat`, "utf8").catch(() => "")
  return !stat || stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] !== child.start ? true : undefined
}

test.skipIf(process.platform !== "linux")("build-tree jobs atomically retain candidates, fence outputs and never replay after cancellation or host death", async () => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "phins-build-job-"))), project = `${home}/project`
  const children: Bun.Subprocess[] = [], heartbeats: ReturnType<typeof setInterval>[] = [], errors: string[] = []
  const seen: { task: string; step: number }[] = [], gate = Promise.withResolvers<void>()
  let held = false
  const scripts: Record<string, string> = { BUILD: "build.mjs", RECOVER: "build.mjs", FAIL: "fail.mjs", BAD: "bad.mjs",
    DENY: "deny.mjs", ASK: "ask.mjs", INPUT: "build.mjs", CANCEL: "slow.mjs", CRASH: "slow.mjs", ATOMIC: "build.mjs", IMPORT: "import.mjs" }
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    try {
      const body = await request.json() as { messages: { role: string; content: unknown }[] }
      const task = String(body.messages.find((m) => m.role === "user")?.content), step = body.messages.filter((m) => m.role === "tool").length
      seen.push({ task, step })
      if (task === "RECOVER" && step && !held) { held = true; await gate.promise }
      const delta = !step ? { tool_calls: [{ index: 0, id: "build_call", type: "function",
        function: task === "WRITE" ? { name: "write", arguments: JSON.stringify({ path: "src/a.txt", content: "forbidden" }) }
          : { name: "bash", arguments: JSON.stringify({ command: `node ${scripts[task]}` }) } }] } : { content: "Fixture completed; artifacts require owner review." }
      return new Response([{ choices: [{ delta: { role: "assistant" }, finish_reason: null }] },
        { choices: [{ delta, finish_reason: null }] }, { choices: [{ delta: {}, finish_reason: step ? "stop" : "tool_calls" }] }]
        .map((part) => `data: ${JSON.stringify({ id: "fixture", ...part })}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
    } catch (error) { errors.push(String(error)); return Response.json({ error: { message: "Fixture provider failure" } }, { status: 400 }) }
  } })
  const env = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), TERM: "dumb", PHINS_TEST_HOME: home,
    PHINS_TEST_MANAGED_CONFIG_DIR: `${home}/managed`, PHINS_CONFIG_DIR: `${home}/config`, PHINS_CONFIG: `${home}/provider.json`,
    PHINS_DB: `${home}/jobs.db`, PHINS_MODELS_PATH: `${home}/models.json`, PHINS_CHANNEL: "local", PHINS_DISABLE_MODELS_FETCH: "true",
    PHINS_DISABLE_AUTOUPDATE: "true", PHINS_SAFE_MODE: "0", PHINS_CODING_WORKFLOW: "0", NEBIUS_API_KEY: "fixture" }
  const actions = (id: string) => {
    using db = new Database(env.PHINS_DB, { readonly: true })
    return (db.query("SELECT action_json FROM job_action WHERE job_id=?").all(id) as { action_json: string }[]).map((r) => JSON.parse(r.action_json))
  }
  const start = async () => {
    const args = ["agent-host", "--directory", project, "--nonce", randomUUID()]
    const binary = process.env.PHINS_TEST_CLI_BINARY
    const child = Bun.spawn(binary ? [binary, ...args] : [process.execPath, entry, ...args], { cwd: project, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    children.push(child)
    const stderr = new Response(child.stderr).text(); void new Response(child.stdout).text()
    const registration = await until(async () => {
      if (child.exitCode !== null) throw new Error(await stderr)
      const raw = await fs.readFile(`${home}/.phins/state/agents/${createHash("sha256").update(project).digest("hex")}.json`, "utf8").catch(() => "null")
      const value = JSON.parse(raw)
      return value?.pid === child.pid ? value as { id: string; url: string; password: string } : undefined
    }, "host registration")
    const headers = { authorization: `Basic ${Buffer.from(`phins:${registration.password}`).toString("base64")}`,
      "x-phins-service-generation": registration.id, "content-type": "application/json" }
    const lease = await fetch(`${registration.url}/api/agent/client/open`, { method: "POST", headers, body: JSON.stringify({ kind: "headless" }) }).then((r) => r.json()) as { clientID: string }
    const ownedHeaders = { ...headers, "x-phins-agent-client": lease.clientID }
    const timer = setInterval(() => { void fetch(`${registration.url}/api/agent/client/heartbeat`, { method: "POST", headers: ownedHeaders }).catch(() => {}) }, 3000)
    heartbeats.push(timer)
    const connection = { url: registration.url, generation: registration.id, headers: ownedHeaders }
    return { child, jobs: jobClient(connection), profiles: profileClient(connection), timer }
  }
  try {
    await fs.mkdir(`${project}/src`, { recursive: true }); await fs.writeFile(`${project}/src/a.txt`, "old\n")
    const write = (file: string, content: string) => fs.writeFile(`${project}/${file}`, content)
    await write("build.mjs", `import fs from 'node:fs';try{fs.writeFileSync(${JSON.stringify(project + "/escape.txt")},'disposable mask')}catch{};let exposed=false;try{fs.readFileSync(${JSON.stringify(project + "/src/a.txt")});exposed=true}catch{};if(exposed)process.exit(98);fs.writeFileSync('src/a.txt','new\\n');fs.writeFileSync('src/new.txt','created\\n');console.log('built');`)
    await write("fail.mjs", "import fs from 'node:fs';fs.writeFileSync('src/a.txt','failed evidence');process.exit(7)")
    await write("bad.mjs", "import fs from 'node:fs';fs.writeFileSync('src/.env','private invalid output')")
    await write("deny.mjs", "import fs from 'node:fs';fs.writeFileSync('src/private.txt','denied output')")
    await write("ask.mjs", "import fs from 'node:fs';fs.writeFileSync('src/ask.txt','unapproved output')")
    await write("slow.mjs", "import fs from 'node:fs';setTimeout(()=>fs.writeFileSync('src/a.txt','late'),20000)")
    await write("denied.mjs", "not authorized for copying")
    const config = JSON.parse(await fs.readFile(path.resolve(import.meta.dir, "../../../../configs/nebius.example.json"), "utf8"))
    await fs.writeFile(env.PHINS_MODELS_PATH, "{}")
    await fs.writeFile(env.PHINS_CONFIG, JSON.stringify({ ...config,
      permissions: [{ action: "*", resource: "*", effect: "allow" }, { action: "read", resource: "denied.mjs", effect: "deny" },
        { action: "edit", resource: "src/private.txt", effect: "deny" }, { action: "edit", resource: "src/ask.txt", effect: "ask" }],
      providers: { nebius: { ...config.providers.nebius, api: { ...config.providers.nebius.api, url: `${provider.url}v1` } } } }))
    let runtime = await start()
    const base = await runtime.profiles.export("builtin.code-local")
    const definition: Profile.Definition = { schemaVersion: 8, defaults: base.defaults,
      execution: { sandbox: "required", processNetwork: "deny", environment: "minimal", processFilesystem: "build-tree",
        buildTree: { inputs: ["build.mjs", "fail.mjs", "bad.mjs", "deny.mjs", "ask.mjs", "slow.mjs", "src/a.txt"], outputs: [{ kind: "directory", path: "src" }] } },
      permissions: { unmatched: "deny", rules: [
        { id: "read", type: "filesystem", root: "workspace", paths: ["**"], effect: "allow", access: ["read"] },
        { id: "write", type: "filesystem", root: "workspace", paths: ["src/**"], effect: "allow", access: ["write"] },
        ...["build.mjs", "fail.mjs", "bad.mjs", "deny.mjs", "ask.mjs", "slow.mjs"].map((script, i) => ({ id: `run-${i}`, type: "process" as const,
          effect: "allow" as const, command: { program: "node", args: [script], cwd: "workspace" as const } })),
      ] } }
    const profile = await runtime.profiles.create({ name: "Build fixture", description: "Bounded private build", definition })
    const preflight = await runtime.jobs.preflight({ profile: { profileID: profile.profile.id, revision: profile.revision.revision,
      expectedDigest: profile.revision.digest } })
    expect(preflight.supported, preflight.reasons.join("; ")).toBe(true)
    expect(preflight.enforcement!.adapter).toBe("linux-bwrap-build-tree-v1")
    expect(seen).toEqual([])
    const submit = async (task: string, selected = profile) => {
      const job = await runtime.jobs.prepare({ name: task, task, requestID: randomUUID(), profile: {
        profileID: selected.profile.id, revision: selected.revision.revision, expectedDigest: selected.revision.digest } })
      await runtime.jobs.start(job.id, { verification: [] }); return job.id
    }
    const wait = (id: string, status: string) => until(async () => {
      const value = await runtime.jobs.execution(id)
      if (value?.status === status) return value
      if (value && ["failed", "blocked", "cancelled"].includes(value.status) && status !== value.status)
        throw new Error(JSON.stringify({ value, actions: actions(id), errors }))
      return undefined
    }, `${id}: ${status}`)
    const prepared = await runtime.jobs.prepare({ name: "BUILD", task: "BUILD", requestID: randomUUID(), profile: {
      profileID: profile.profile.id, revision: profile.revision.revision, expectedDigest: profile.revision.digest } })
    await expect(runtime.jobs.start(prepared.id, { verification: ["run-0"] })).rejects.toThrow()
    expect(await runtime.jobs.execution(prepared.id)).toBeNull()
    await runtime.jobs.start(prepared.id, { verification: [] })
    const build = prepared.id; await wait(build, "completed")
    const candidate = (await runtime.jobs.artifacts(build))[0]!
    expect(candidate, JSON.stringify({ actions: actions(build), seen, errors })).toBeDefined()
    const review = await runtime.jobs.artifact(build, candidate.id)
    expect(review.files.map((f) => [f.operation, f.path, f.after])).toEqual([["update", "src/a.txt", "new\n"], ["create", "src/new.txt", "created\n"]])
    expect(actions(build)[0].settlement.output.structured.artifactID).toBe(candidate.id)
    expect(actions(build)[0].status).toBe("completed")
    expect(await fs.readFile(`${project}/src/a.txt`, "utf8")).toBe("old\n")
    expect(await fs.stat(`${project}/escape.txt`).catch(() => null)).toBeNull()
    const failed = await submit("FAIL"); await wait(failed, "completed")
    expect((await runtime.jobs.artifacts(failed))[0]!.command.exitCode).toBe(7)
    const writeAttempt = await submit("WRITE"); await wait(writeAttempt, "blocked")
    expect(actions(writeAttempt)[0].status).toBe("pending")
    for (const task of ["BAD", "DENY", "ASK"]) {
      const id = await submit(task); const state = await wait(id, "blocked")
      expect(await runtime.jobs.artifacts(id)).toEqual([])
      expect(state.approvals).toEqual([])
      await expect(runtime.jobs.resume(id)).rejects.toThrow()
    }
    const inputProfile = await runtime.profiles.create({ name: "Denied input", description: "Fixture", definition: { ...definition,
      execution: { ...definition.execution, buildTree: { ...definition.execution.buildTree!, inputs: [...definition.execution.buildTree!.inputs, "denied.mjs"] } } } })
    const input = await submit("INPUT", inputProfile); await wait(input, "blocked")
    expect(actions(input)[0].status).toBe("pending")
    const atomic = await runtime.jobs.prepare({ name: "ATOMIC", task: "ATOMIC", requestID: randomUUID(), profile: {
      profileID: profile.profile.id, revision: profile.revision.revision, expectedDigest: profile.revision.digest } })
    { using db = new Database(env.PHINS_DB); db.run("CREATE TRIGGER fixture_fail_publish BEFORE INSERT ON job_artifact_payload BEGIN SELECT RAISE(ABORT,'fixture failure'); END") }
    await runtime.jobs.start(atomic.id, { verification: [] }); await wait(atomic.id, "blocked")
    expect(actions(atomic.id)[0].status).toBe("executing")
    expect(await runtime.jobs.artifacts(atomic.id)).toEqual([])
    { using db = new Database(env.PHINS_DB); db.run("DROP TRIGGER fixture_fail_publish") }
    await expect(runtime.jobs.resume(atomic.id)).rejects.toThrow()
    const cancel = await submit("CANCEL")
    const cancelProcess = await until(() => descendant(runtime.child.pid, "slow.mjs"), "running private command")
    await runtime.jobs.cancel(cancel, "Fixture cancel"); await until(() => gone(cancelProcess), "cancelled namespace process")
    expect((await runtime.jobs.execution(cancel))!.status).toBe("cancelled")
    expect(await runtime.jobs.artifacts(cancel)).toEqual([])
    const crash = await submit("CRASH")
    const crashProcess = await until(() => descendant(runtime.child.pid, "slow.mjs"), "private command before host death")
    clearInterval(runtime.timer); runtime.child.kill("SIGKILL"); await runtime.child.exited
    await until(() => gone(crashProcess), "host-death namespace process")
    runtime = await start(); await wait(crash, "blocked")
    await expect(runtime.jobs.resume(crash)).rejects.toThrow()
    expect(await runtime.jobs.artifacts(crash)).toEqual([])
    const recover = await submit("RECOVER")
    await until(async () => held && (await runtime.jobs.artifacts(recover)).length === 1 ? true : undefined, "committed candidate before restart")
    const originalID = (await runtime.jobs.artifacts(recover))[0]!.id
    clearInterval(runtime.timer); runtime.child.kill("SIGKILL"); await runtime.child.exited; gate.resolve()
    runtime = await start(); await wait(recover, "blocked"); await runtime.jobs.resume(recover); await wait(recover, "completed")
    expect((await runtime.jobs.artifacts(recover)).map((c) => c.id)).toEqual([originalID])
    expect(seen.filter((c) => c.task === "RECOVER" && c.step === 0)).toHaveLength(1)
    expect(seen.filter((c) => c.task === "CRASH" && c.step === 0)).toHaveLength(1)
    expect(await fs.readFile(`${project}/src/a.txt`, "utf8")).toBe("old\n")
    expect(await fs.readdir(`${project}/src`)).toEqual(["a.txt"])
    const failedCandidate = (await runtime.jobs.artifacts(failed))[0]!
    await expect(runtime.jobs.importCandidate(failed, failedCandidate.id, { paths: ["src/a.txt"] })).rejects.toThrow()
    await fs.writeFile(`${project}/import.mjs`, "import fs from 'node:fs';fs.writeFileSync('src/a.txt','\\ufeffexact\\r\\n');fs.writeFileSync('src/empty.txt','');fs.unlinkSync('src/remove.txt')")
    const reset = async () => { await fs.writeFile(`${project}/src/a.txt`, "old\n"); await fs.writeFile(`${project}/src/remove.txt`, "remove\n"); await fs.rm(`${project}/src/empty.txt`, { force: true }) }
    await reset()
    const importProfile = await runtime.profiles.create({ name: "Import fixture", description: "Exact text selection", definition: { ...definition,
      execution: { ...definition.execution, buildTree: { inputs: ["import.mjs", "src/a.txt", "src/remove.txt"], outputs: [{ kind: "directory", path: "src" }] } },
      permissions: { ...definition.permissions, rules: [...definition.permissions.rules.filter((r) => r.type === "filesystem"),
        { id: "import-build", type: "process", effect: "allow", command: { program: "node", args: ["import.mjs"], cwd: "workspace" } }] } } })
    const selectedPaths = ["src/a.txt", "src/empty.txt", "src/remove.txt"]
    const imports = await submit("IMPORT", importProfile); await wait(imports, "completed")
    const importCandidate = (await runtime.jobs.artifacts(imports))[0]!
    await expect(runtime.jobs.importCandidate(imports, importCandidate.id, { paths: ["src/unselected.txt"] })).rejects.toThrow()
    await fs.writeFile(`${project}/src/a.txt`, "user edit")
    await expect(runtime.jobs.importCandidate(imports, importCandidate.id, { paths: selectedPaths })).rejects.toThrow()
    await fs.writeFile(`${project}/src/a.txt`, "old\n")
    const modelCalls = (await runtime.jobs.execution(imports))!.usage.modelCalls
    await runtime.jobs.importCandidate(imports, importCandidate.id, { paths: selectedPaths })
    await runtime.jobs.importCandidate(imports, importCandidate.id, { paths: selectedPaths })
    const imported = await wait(imports, "completed")
    expect(imported.artifactImport!.applied).toEqual(selectedPaths)
    expect(imported.usage.modelCalls).toBe(modelCalls)
    expect(imported.evidence).toEqual([])
    expect(await fs.readFile(`${project}/src/a.txt`, "utf8")).toBe("\ufeffexact\r\n")
    expect(await fs.readFile(`${project}/src/empty.txt`, "utf8")).toBe("")
    expect(await fs.stat(`${project}/src/remove.txt`).catch(() => null)).toBeNull()
    const afterImport = await fs.stat(`${project}/src/a.txt`)
    clearInterval(runtime.timer); runtime.child.kill("SIGKILL"); await runtime.child.exited
    runtime = await start()
    await runtime.jobs.importCandidate(imports, importCandidate.id, { paths: selectedPaths })
    expect((await runtime.jobs.execution(imports))!.artifactImport!.applied).toEqual(selectedPaths)
    expect((await fs.stat(`${project}/src/a.txt`)).mtimeMs).toBe(afterImport.mtimeMs)
    await expect(runtime.jobs.importCandidate(imports, importCandidate.id, { paths: ["src/a.txt"] })).rejects.toThrow()
    await runtime.jobs.cancel(imports, "Fixture revokes completed import")
    await expect(runtime.jobs.importCandidate(imports, importCandidate.id, { paths: selectedPaths })).rejects.toThrow()
    await reset()
    const partial = await submit("IMPORT", importProfile); await wait(partial, "completed")
    const partialCandidate = (await runtime.jobs.artifacts(partial))[0]!
    { using db = new Database(env.PHINS_DB); db.run(`CREATE TRIGGER fixture_import_commit BEFORE UPDATE ON job_action WHEN NEW.job_id='${partial}' AND NEW.status='completed' AND json_extract(NEW.action_json,'$.invocation.call.id')='import_1_apply' BEGIN SELECT RAISE(ABORT,'fixture import completion failure'); END`) }
    await runtime.jobs.importCandidate(partial, partialCandidate.id, { paths: selectedPaths })
    const partialState = await wait(partial, "blocked")
    expect(partialState.artifactImport!.applied).toEqual(["src/a.txt"])
    expect(actions(partial).find((a) => a.invocation.call.id === "import_1_apply").status).toBe("executing")
    expect(await fs.readFile(`${project}/src/empty.txt`, "utf8")).toBe("")
    expect(await fs.readFile(`${project}/src/remove.txt`, "utf8")).toBe("remove\n")
    await expect(runtime.jobs.resume(partial)).rejects.toThrow()
    { using db = new Database(env.PHINS_DB); db.run("DROP TRIGGER fixture_import_commit") }
    clearInterval(runtime.timer); runtime.child.kill("SIGKILL"); await runtime.child.exited
    runtime = await start(); await wait(partial, "blocked")
    await expect(runtime.jobs.resume(partial)).rejects.toThrow()
    expect((await runtime.jobs.execution(partial))!.artifactImport!.applied).toEqual(["src/a.txt"])
    expect(await fs.readFile(`${project}/src/remove.txt`, "utf8")).toBe("remove\n")

    // Import failure matrix. SQLite triggers affect only this fixture database;
    // no production hook, checkpoint reset or grant rewrite is available to clients.
    const stored = (id: string) => {
      using db = new Database(env.PHINS_DB, { readonly: true })
      const row = db.query("SELECT state_json FROM job_execution WHERE job_id=?").get(id) as { state_json: string }
      return JSON.parse(row.state_json)
    }
    const dropImportGate = () => { using db = new Database(env.PHINS_DB); db.run("DROP TRIGGER IF EXISTS fixture_import_gate") }
    const importGate = (id: string, timing: "before-write" | "after-write", hold = false) => {
      using db = new Database(env.PHINS_DB)
      const condition = `NEW.job_id='${id}' AND json_extract(NEW.action_json,'$.invocation.call.id')='import_1_apply'`
      const event = timing === "before-write" ? "INSERT" : "UPDATE"
      const phase = timing === "after-write" ? " AND OLD.status='executing' AND NEW.status='completed'" : ""
      // Hold the worker inside its SQLite transaction until the parent kills it.
      // The parent observes actual file bytes / committed state, not a sleep race.
      const body = hold
        ? "SELECT sum(n) FROM (WITH RECURSIVE fixture_hold(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM fixture_hold WHERE n<1000000000) SELECT n FROM fixture_hold);"
        : "SELECT RAISE(ABORT,'fixture stops before second import effect');"
      db.run(`CREATE TRIGGER fixture_import_gate BEFORE ${event} ON job_action WHEN ${condition}${phase} BEGIN ${body} END`)
    }
    const prepareImport = async (name: string, elapsed?: number) => {
      await reset()
      const job = await runtime.jobs.prepare({ name: `Import matrix: ${name}`, task: "IMPORT", requestID: randomUUID(),
        profile: { profileID: importProfile.profile.id, revision: importProfile.revision.revision, expectedDigest: importProfile.revision.digest },
        ...(elapsed ? { limits: { ...definition.defaults.limits, maxActiveSeconds: elapsed, maxElapsedSeconds: elapsed, maxProcessSeconds: elapsed } } : {}) })
      await runtime.jobs.start(job.id, { verification: [] })
      const execution = await wait(job.id, "completed"), candidate = (await runtime.jobs.artifacts(job.id))[0]!
      return { id: job.id, candidate, modelCalls: execution.usage.modelCalls, providerCalls: seen.length, expiresAt: job.grant.expiresAt }
    }
    const prefix = async (name: string, elapsed?: number) => {
      const value = await prepareImport(name, elapsed)
      importGate(value.id, "before-write")
      await runtime.jobs.importCandidate(value.id, value.candidate.id, { paths: selectedPaths })
      const blocked = await wait(value.id, "blocked")
      expect(blocked.artifactImport!.applied).toEqual(["src/a.txt"])
      expect(actions(value.id).filter((action) => action.invocation.call.id.startsWith("import_")).map((action) => action.status)).toEqual(["completed"])
      expect(await fs.stat(`${project}/src/empty.txt`).catch(() => null)).toBeNull()
      dropImportGate()
      return { ...value, firstMtime: (await fs.stat(`${project}/src/a.txt`)).mtimeMs }
    }
    const unchanged = async (value: { id: string; modelCalls: number; providerCalls: number; firstMtime: number }, empty: boolean) => {
      const state = (await runtime.jobs.execution(value.id))!
      expect(state.artifactImport!.applied).toEqual(["src/a.txt"])
      expect(state.usage.modelCalls).toBe(value.modelCalls)
      expect(seen.length).toBe(value.providerCalls)
      expect(await fs.readFile(`${project}/src/a.txt`, "utf8")).toBe("\ufeffexact\r\n")
      expect((await fs.stat(`${project}/src/a.txt`)).mtimeMs).toBe(value.firstMtime)
      expect(Boolean(await fs.stat(`${project}/src/empty.txt`).catch(() => null))).toBe(empty)
    }

    const cancelledPrefix = await prefix("cancel after committed prefix")
    await runtime.jobs.cancel(cancelledPrefix.id, "Owner cancels the remaining import")
    expect((await runtime.jobs.execution(cancelledPrefix.id))!.status).toBe("cancelled")
    await expect(runtime.jobs.resume(cancelledPrefix.id)).rejects.toThrow()
    await expect(runtime.jobs.importCandidate(cancelledPrefix.id, cancelledPrefix.candidate.id, { paths: selectedPaths })).rejects.toThrow()
    await unchanged(cancelledPrefix, false)
    expect(await fs.readFile(`${project}/src/remove.txt`, "utf8")).toBe("remove\n")

    const safe = await prepareImport("host death before next effect")
    importGate(safe.id, "before-write", true)
    const safeRequest = runtime.jobs.importCandidate(safe.id, safe.candidate.id, { paths: selectedPaths }).catch(() => undefined)
    await until(async () => stored(safe.id).artifactImport?.applied.length === 1 ? true : undefined, "committed prefix before next checkpoint")
    const safeMtime = (await fs.stat(`${project}/src/a.txt`)).mtimeMs
    clearInterval(runtime.timer); runtime.child.kill("SIGKILL"); await runtime.child.exited; await safeRequest
    dropImportGate()
    expect(actions(safe.id).some((action) => action.status === "executing")).toBe(false)
    expect(await fs.stat(`${project}/src/empty.txt`).catch(() => null)).toBeNull()
    runtime = await start(); await wait(safe.id, "blocked")
    await runtime.jobs.resume(safe.id)
    const safeDone = await wait(safe.id, "completed")
    expect(safeDone.artifactImport!.applied).toEqual(selectedPaths)
    expect(safeDone.usage.modelCalls).toBe(safe.modelCalls)
    expect(seen.length).toBe(safe.providerCalls)
    expect((await fs.stat(`${project}/src/a.txt`)).mtimeMs).toBe(safeMtime)
    expect(actions(safe.id).filter((action) => action.invocation.call.id === "import_0_apply")).toHaveLength(1)
    expect(await fs.stat(`${project}/src/remove.txt`).catch(() => null)).toBeNull()

    const uncertain = await prepareImport("host death after effect before commit")
    importGate(uncertain.id, "after-write", true)
    const uncertainRequest = runtime.jobs.importCandidate(uncertain.id, uncertain.candidate.id, { paths: selectedPaths }).catch(() => undefined)
    await until(async () => await fs.stat(`${project}/src/empty.txt`).catch(() => null) ? true : undefined, "second file effect before completion commit")
    const firstMtime = (await fs.stat(`${project}/src/a.txt`)).mtimeMs, secondMtime = (await fs.stat(`${project}/src/empty.txt`)).mtimeMs
    clearInterval(runtime.timer); runtime.child.kill("SIGKILL"); await runtime.child.exited; await uncertainRequest
    dropImportGate()
    expect(stored(uncertain.id).artifactImport.applied).toEqual(["src/a.txt"])
    expect(actions(uncertain.id).find((action) => action.invocation.call.id === "import_1_apply").status).toBe("executing")
    runtime = await start(); await wait(uncertain.id, "blocked")
    await expect(runtime.jobs.resume(uncertain.id)).rejects.toThrow()
    expect((await runtime.jobs.importCandidate(uncertain.id, uncertain.candidate.id, { paths: selectedPaths })).status).toBe("blocked")
    await unchanged({ ...uncertain, firstMtime }, true)
    expect((await fs.stat(`${project}/src/empty.txt`)).mtimeMs).toBe(secondMtime)
    expect(await fs.readFile(`${project}/src/remove.txt`, "utf8")).toBe("remove\n")
    const recoveryReview = await runtime.jobs.recovery(uncertain.id)
    expect(recoveryReview.canResume).toBe(false)
    expect(recoveryReview.checkpoints.filter((checkpoint) => checkpoint.status === "executing")).toHaveLength(1)
    const resolution = { expectedDigest: recoveryReview.digest, note: "Fixture observed two files on disk; retain effects and end without replay" }
    const reconciled = await runtime.jobs.reconcile(uncertain.id, resolution)
    expect(reconciled.status).toBe("cancelled")
    expect(reconciled.reconciliation!.checkpoints).toHaveLength(1)
    expect((await runtime.jobs.reconcile(uncertain.id, resolution)).reconciliation).toEqual(reconciled.reconciliation)
    await expect(runtime.jobs.resume(uncertain.id)).rejects.toThrow()
    await unchanged({ ...uncertain, firstMtime }, true)

    const drift = await prefix("owner edit between files")
    await fs.writeFile(`${project}/src/remove.txt`, "owner edit\r\n")
    await runtime.jobs.resume(drift.id); await wait(drift.id, "blocked")
    await unchanged(drift, false)
    expect(await fs.readFile(`${project}/src/remove.txt`, "utf8")).toBe("owner edit\r\n")
    await runtime.jobs.cancel(drift.id, "Fixture retains owner edits")

    const revokedPrefix = await prefix("grant revocation between files")
    expect((await runtime.jobs.revoke(revokedPrefix.id, { reason: "Owner revokes remaining writes" })).status).toBe("revoked")
    await expect(runtime.jobs.resume(revokedPrefix.id)).rejects.toThrow()
    await expect(runtime.jobs.importCandidate(revokedPrefix.id, revokedPrefix.candidate.id, { paths: selectedPaths })).rejects.toThrow()
    await unchanged(revokedPrefix, false)
    expect(await fs.readFile(`${project}/src/remove.txt`, "utf8")).toBe("remove\n")

    const expiredPrefix = await prefix("deadline between files", 20)
    expect(Date.now()).toBeLessThan(expiredPrefix.expiresAt)
    await Bun.sleep(Math.max(0, expiredPrefix.expiresAt - Date.now() + 50))
    // Expiry is normalized by the host's next tick; blocked is the expected
    // intermediate state here, rather than a failed import observation.
    await until(async () => (await runtime.jobs.execution(expiredPrefix.id))?.status === "expired" ? true : undefined,
      "deadline expires the blocked import")
    await expect(runtime.jobs.resume(expiredPrefix.id)).rejects.toThrow()
    await expect(runtime.jobs.importCandidate(expiredPrefix.id, expiredPrefix.candidate.id, { paths: selectedPaths })).rejects.toThrow()
    await unchanged(expiredPrefix, false)
    expect(await fs.readFile(`${project}/src/remove.txt`, "utf8")).toBe("remove\n")
    expect(errors).toEqual([])
  } finally {
    gate.resolve(); heartbeats.forEach(clearInterval)
    for (const child of children) if (child.exitCode === null) child.kill("SIGKILL")
    await Promise.all(children.map((child) => child.exited)); provider.stop(true)
    await fs.rm(home, { recursive: true, force: true })
  }
}, 180_000)
