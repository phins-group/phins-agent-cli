/** Linux persistent process effects through the real CLI, host and durable checkpoints; fixture inference only. */
import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const entry = path.resolve(import.meta.dir, "../../src/index.ts")
const command = (args: string[]) => process.env.PHINS_TEST_CLI_BINARY
  ? [process.env.PHINS_TEST_CLI_BINARY, ...args] : [process.execPath, entry, ...args]
async function until<T>(read: () => Promise<T | undefined>, label: string) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) { const value = await read(); if (value !== undefined) return value; await Bun.sleep(50) }
  throw new Error(`Timed out: ${label}`)
}

test.skipIf(process.platform !== "linux")("existing-file jobs persist approved writes, cancel descendants and refuse replay after host death", async () => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "phins-job-existing-files-")))
  const project = path.join(home, "project"), children: Bun.Subprocess[] = [], errors: unknown[] = []
  const observed: { task: string; steps: number; outputs: string }[] = []
  const env = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), TERM: "dumb",
    PHINS_TEST_HOME: home, PHINS_TEST_MANAGED_CONFIG_DIR: path.join(home, "managed"),
    PHINS_CONFIG_DIR: path.join(home, "config"), PHINS_CONFIG: path.join(home, "provider.json"),
    PHINS_DB: path.join(home, "jobs.db"), PHINS_CHANNEL: "local", PHINS_DISABLE_MODELS_FETCH: "true",
    PHINS_DISABLE_AUTOUPDATE: "true", PHINS_MODELS_PATH: path.join(home, "models.json"), NEBIUS_API_KEY: "fixture",
    PHINS_SAFE_MODE: "0", PHINS_CODING_WORKFLOW: "0" }
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    try {
      const body = await request.json() as { messages: { role: string; content: unknown }[] }
      const task = String(body.messages.find((item) => item.role === "user")?.content)
      const system = JSON.stringify(body.messages.filter((item) => item.role === "system"))
      expect(system).toContain("eligible existing regular files only")
      expect(system).toContain("No create, delete, rename or atomic replacement")
      const outputs = body.messages.filter((item) => item.role === "tool")
      observed.push({ task, steps: outputs.length, outputs: JSON.stringify(outputs) })
      const calls = [
        { name: "write", input: { path: `${task.toLowerCase()}.txt`, content: "initial\n" } },
        { name: "bash", input: { command: `node ${task.toLowerCase()}.mjs` } },
      ]
      const call = calls[outputs.length]
      const delta = call ? { tool_calls: [{ index: 0, id: `step_${outputs.length}`, type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.input) } }] } : { content: "Fixture complete" }
      return new Response([
        { choices: [{ delta: { role: "assistant" }, finish_reason: null }] },
        { choices: [{ delta, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: call ? "tool_calls" : "stop" }] },
      ].map((part) => `data: ${JSON.stringify({ id: "fixture", ...part })}\n\n`).join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } })
    } catch (error) { errors.push(String(error)); return Response.json({ error: { message: "Fixture failed" } }, { status: 400 }) }
  } })
  const finish = async (child: Bun.Subprocess) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 25_000)
    try { return await child.exited } finally { clearTimeout(timer) }
  }
  const spawn = (args: string[]) => {
    const child = Bun.spawn(command(args), { cwd: project, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    children.push(child)
    return { child, stdout: new Response(child.stdout).text(), stderr: new Response(child.stderr).text() }
  }
  const cli = async (args: string[], okay = true, reason?: RegExp) => {
    const proc = spawn([...args, "--project", project]), code = await finish(proc.child)
    const stdout = await proc.stdout, stderr = await proc.stderr
    if (!okay) {
      expect(code, stdout + stderr).not.toBe(0)
      expect(stdout + stderr).not.toContain("Missing required flag")
      if (reason) expect(stdout + stderr).toMatch(reason)
      return
    }
    expect(code, stdout + stderr + JSON.stringify(errors)).toBe(0)
    return JSON.parse(stdout)
  }
  const host = async () => {
    const proc = spawn(["agent-host", "--directory", project, "--nonce", randomUUID()])
    const registration = await until(async () => {
      if (proc.child.exitCode !== null) throw new Error(await proc.stderr)
      const value = await readFile(path.join(home, ".phins/state/agents", `${createHash("sha256").update(project).digest("hex")}.json`), "utf8")
        .then((raw) => JSON.parse(raw) as { id: string; pid: number; url: string; password: string }).catch(() => undefined)
      return value?.pid === proc.child.pid ? value : undefined
    }, "host registration")
    return { ...proc, registration, headers: { authorization: `Basic ${Buffer.from(`phins:${registration.password}`).toString("base64")}`,
      "x-phins-service-generation": registration.id } }
  }
  const stored = (id: string) => {
    using db = new Database(env.PHINS_DB, { readonly: true })
    return JSON.parse((db.query("SELECT state_json FROM job_execution WHERE job_id = ?").get(id) as { state_json: string }).state_json)
  }
  const journal = (id: string) => {
    using db = new Database(env.PHINS_DB, { readonly: true })
    return (db.query("SELECT action_json FROM job_action WHERE job_id = ?").all(id) as { action_json: string }[]).map((row) => JSON.parse(row.action_json))
  }
  const content = (name: string) => readFile(path.join(project, `${name}.txt`), "utf8")
  try {
    await mkdir(project)
    await writeFile(path.join(project, ".env"), "protected-fixture")
    await writeFile(path.join(project, "write.mjs"), [
      "import fs from 'node:fs';import assert from 'node:assert/strict';",
      "fs.appendFileSync('write.txt','approved-once'+String.fromCharCode(10));",
      "assert.throws(()=>fs.writeFileSync('new.txt','bypass'));",
      "assert.throws(()=>fs.writeFileSync('.env','bypass'));",
      "console.log('persistent write verified');",
    ].join(""))
    for (const name of ["cancel", "crash"]) await writeFile(path.join(project, `${name}.mjs`), [
      "import fs from 'node:fs';import {spawn} from 'node:child_process';",
      `fs.appendFileSync('${name}.txt','started|');`,
      `spawn(process.execPath,['-e',${JSON.stringify(`const fs=require('node:fs');setInterval(()=>fs.appendFileSync('${name}.txt','child|'),50)`)}],{stdio:'ignore'});`,
      `setInterval(()=>fs.appendFileSync('${name}.txt','parent|'),50);`,
    ].join(""))
    const config = JSON.parse(await readFile(path.resolve(import.meta.dir, "../../../../configs/nebius.example.json"), "utf8"))
    await writeFile(env.PHINS_MODELS_PATH, "{}")
    await writeFile(env.PHINS_CONFIG, JSON.stringify({ ...config,
      permissions: [{ action: "*", resource: "*", effect: "allow" }, { action: "bash", resource: "*", effect: "ask" }],
      providers: { nebius: { ...config.providers.nebius, api: { ...config.providers.nebius.api, url: `${provider.url}v1` } } } }))
    let runtime = await host()
    const wait = (id: string, desired: string) => until(async () => {
      const response = await fetch(`${runtime.registration.url}/api/job/${id}/execution`, { headers: runtime.headers, signal: AbortSignal.timeout(5000) })
      expect(response.status).toBe(200)
      const state = await response.json() as any
      if (state.status === desired && stored(id).owner === null) return state
      if (["blocked", "failed"].includes(state.status) && desired !== state.status)
        throw new Error(`${JSON.stringify(state)}\n${JSON.stringify(errors)}`)
      return undefined
    }, desired)
    const definition = await cli(["profile", "export", "builtin.inspect"])
    definition.name = "Existing-file fixture"; definition.schemaVersion = 5
    definition.execution.processFilesystem = "existing-files"
    definition.permissions.unmatched = "deny"
    definition.permissions.rules = [
      { id: "read", type: "filesystem", effect: "allow", root: "workspace", paths: ["**"], access: ["read"] },
      { id: "write", type: "filesystem", effect: "allow", root: "workspace", paths: ["write.txt", "cancel.txt", "crash.txt"], access: ["write"] },
      ...["write", "cancel", "crash"].map((name) => ({ id: name + "-command", type: "process", effect: "allow",
        command: { program: "node", args: [name + ".mjs"], cwd: "workspace" } })),
    ]
    const profileFile = path.join(home, "profile.json")
    await writeFile(profileFile, JSON.stringify(definition))
    const preview = await cli(["profile", "import", profileFile])
    expect(preview.summary.join("\n")).toContain("no create, delete or rename")
    const profile = await cli(["profile", "import", profileFile, "--apply"])
    const submit = (task: string) => cli(["job", "run", task, "--name", task, "--profile", profile.profile.id])
    const approve = async (id: string) => {
      const state = await wait(id, "waiting_approval"), pending = state.approvals.find((item: any) => item.decision === "pending")
      await cli(["job", "approve", id, pending.id, "--digest", pending.digest])
    }
    const written = await submit("WRITE")
    await wait(written.jobID, "waiting_approval")
    expect(await content("write")).toBe("initial\n")
    runtime.child.kill("SIGTERM"); await finish(runtime.child); runtime = await host()
    await approve(written.jobID)
    expect((await wait(written.jobID, "completed")).usage.modelCalls).toBe(3)
    expect(await content("write")).toBe("initial\napproved-once\n")
    expect(journal(written.jobID).every((item: any) => item.status === "completed" && item.published)).toBe(true)
    expect(observed.find((item) => item.task === "WRITE" && item.steps === 2)?.outputs).toContain("persistent write verified")
    expect(await readFile(path.join(project, ".env"), "utf8")).toBe("protected-fixture")

    for (const task of ["CANCEL", "CRASH"]) {
      const job = await submit(task), name = task.toLowerCase()
      await approve(job.jobID)
      await until(async () => (await content(name)).includes("child") ? true : undefined, `${name} descendants writing`)
      if (task === "CANCEL") {
        await cli(["job", "cancel", job.jobID, "--reason", "Stop fixture process"]); await wait(job.jobID, "cancelled")
      } else {
        runtime.child.kill("SIGKILL"); await finish(runtime.child)
        await Bun.sleep(250)
        const stopped = await content(name)
        await Bun.sleep(400)
        expect(await content(name)).toBe(stopped)
        runtime = await host()
        const state = await wait(job.jobID, "blocked")
        expect(state.reason).toMatch(/Worker stopped|uncertain|reconcil|restart/i)
        expect(journal(job.jobID).find((item: any) => item.invocation.call.name === "bash")?.status).toBe("executing")
      }
      const stopped = await content(name)
      await cli(["job", "resume", job.jobID], false, task === "CRASH" ? /Uncertain effects require reconciliation/ : /revoked|cancelled/i)
      await Bun.sleep(400)
      expect(await content(name)).toBe(stopped)
      expect(observed.filter((item) => item.task === task && item.steps === 1)).toHaveLength(1)
    }
    expect(errors).toEqual([])
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill("SIGTERM")
    await Promise.all(children.map(finish)); provider.stop(true)
    await rm(home, { recursive: true, force: true })
  }
}, 180_000)
