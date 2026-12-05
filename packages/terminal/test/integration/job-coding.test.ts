/** Real CLI/worker/SQLite/sandbox, isolated homes and a scripted local provider. */
import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { removeTree } from "../shared/host-cleanup"

const entry = path.resolve(import.meta.dir, "../../src/index.ts")
const command = (args: string[]) => process.env.PHINS_TEST_CLI_BINARY
  ? [process.env.PHINS_TEST_CLI_BINARY, ...args] : [process.execPath, entry, ...args]
const check = 'node --test --test-reporter=tap "test/add.test.mjs"'
const source = (operation: string) => `export const add = (a, b) => ${operation}\n`
const plan = (status = "in_progress") => ({ name: "todowrite", input: {
  todos: [{ content: "Inspect, fix addition and verify", status, priority: "high" }],
} })
const write = (operation: string) => ({ name: "write", input: { path: "src/add.mjs", content: source(operation) } })
const bash = { name: "bash", input: { command: check } }
const steps = (task: string, safe: boolean) => [
  { name: "glob", input: { pattern: "src/*.mjs" } },
  { name: "grep", input: { pattern: "export const add", include: "src/*.mjs" } },
  write("not permitted"), { name: "read", input: { path: "src/add.mjs" } },
  write("plan missing"), plan(), write("baseline missing"),
  { name: "bash", input: { command: check, workdir: "src" } },
  { name: "bash", input: { command: "node -e 'process.exit(0)'" } },
  bash, { name: "edit", input: { path: "src/add.mjs", oldString: "missing exact text", newString: "replacement" } },
  { name: "read", input: { path: "src/add.mjs" } }, write("a + b + 1"), bash,
  safe ? { name: "edit", input: { path: "src/add.mjs", oldString: "a + b + 1", newString: task === "EXHAUST" ? "a + b + 2" : "a + b" } }
    : { name: "apply_patch", input: { patchText: `*** Begin Patch\n*** Update File: src/add.mjs\n@@\n-${source("a + b + 1")}+${source(task === "EXHAUST" ? "a + b + 2" : "a + b")}*** End Patch` } },
  ...(task === "NO_FINAL_CHECK" ? [] : [bash, ...(task === "EXHAUST" ? [write("a + b")] : [plan("completed")])]),
]
// Windows needs the srt-win sandbox, which the Windows CI runner installs (phins sandbox install).
const sandboxed = ["darwin", "linux"].includes(process.platform) ||
  (process.platform === "win32" && process.env.PHINS_TEST_WINDOWS_SANDBOX === "1")
async function until<T>(read: (signal: AbortSignal) => Promise<T | undefined>, label: string, details?: () => unknown) {
  const controller = new AbortController()
  // Bound each in-flight read too: a stalled fetch must not hide the diagnostic
  // behind Bun's much later whole-test timeout.
  const timer = setTimeout(() => controller.abort(), 30_000)
  try {
    while (!controller.signal.aborted) {
      const value = await read(controller.signal)
      controller.signal.throwIfAborted()
      if (value !== undefined) return value
      await Bun.sleep(50)
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error
  } finally { clearTimeout(timer) }
  throw new Error(`Timed out: ${label}${details ? `\n${JSON.stringify(details())}` : ""}`)
}

for (const safe of [true, false]) test.skipIf(!sandboxed)(
  `durable ${safe ? "safe" : "coding"} jobs retain workflow gates and correction budgets across approval/restart`, async () => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "phins-job-coding-")))
  const project = path.join(home, "project"), children: Bun.Subprocess[] = [], errors: unknown[] = []
  const startedAt = Date.now()
  const calls: { task: string; step: number; system: string; elapsedMs: number }[] = []
  const privateTemp = process.platform === "linux" && safe
  const env: Record<string, string | undefined> = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), TERM: "dumb",
    PHINS_TEST_HOME: home,
    // A Windows user shell always has these; srt-win keeps its state under LOCALAPPDATA.
    ...(process.platform === "win32" ? { LOCALAPPDATA: process.env.LOCALAPPDATA, SystemRoot: process.env.SystemRoot } : {}),
    PHINS_TEST_MANAGED_CONFIG_DIR: path.join(home, "managed"),
    PHINS_CONFIG_DIR: path.join(home, "config"), PHINS_CONFIG: path.join(home, "provider.json"),
    PHINS_DB: path.join(home, "jobs.db"), PHINS_CHANNEL: "local", PHINS_DISABLE_MODELS_FETCH: "true",
    PHINS_DISABLE_AUTOUPDATE: "true", PHINS_MODELS_PATH: path.join(home, "models.json"), NEBIUS_API_KEY: "fixture",
    PHINS_SAFE_MODE: safe ? "1" : "0", PHINS_CODING_WORKFLOW: safe ? "0" : "1",
    PHINS_ALLOWED_COMMANDS: JSON.stringify([check]), PHINS_MAX_CORRECTIONS: "1",
    PHINS_PROTECTED_PATHS: '["test"]',
  }
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    try {
      const body = await request.json() as { messages: { role: string; content: unknown }[];
        tools: { function: { name: string } }[] }
      const task = String(body.messages.find((message) => message.role === "user")?.content)
      const step = body.messages.filter((message) => message.role === "tool").length
      const system = JSON.stringify(body.messages.filter((message) => message.role === "system"))
      expect(body.tools.map((tool) => tool.function.name).sort()).toEqual(["apply_patch", "bash", "edit", "glob", "grep", "read", "todowrite", "write"])
      expect(system).toContain("Coding workflow")
      expect(system).toContain("Subprocess host filesystem: read-only, including persistent scratch")
      expect(system).toContain("Coding job checks run read-only")
      if (privateTemp) expect(system).toContain("contents are discarded after the command")
      calls.push({ task, step, system, elapsedMs: Date.now() - startedAt })
      const tool = steps(task, safe)[step]
      const delta = tool ? { tool_calls: [{ index: 0, id: `fixture_${step}`, type: "function",
        function: { name: tool.name, arguments: JSON.stringify(tool.input) } }] } : { content: "Fixture complete" }
      return new Response([
        { choices: [{ delta: { role: "assistant" }, finish_reason: null }] },
        { choices: [{ delta, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] },
      ].map((part) => `data: ${JSON.stringify({ id: "fixture", ...part })}\n\n`).join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } })
    } catch (error) {
      errors.push(String(error))
      return Response.json({ error: { message: "Fixture assertion failed" } }, { status: 400 })
    }
  } })
  const finish = async (child: Bun.Subprocess) => {
    const timeout = setTimeout(() => child.kill("SIGKILL"), 25_000)
    try { return await child.exited } finally { clearTimeout(timeout) }
  }
  const spawn = (args: string[]) => {
    const child = Bun.spawn(command(args), { cwd: project, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    children.push(child)
    return { child, stdout: new Response(child.stdout).text(), stderr: new Response(child.stderr).text() }
  }
  const cli = async (args: string[], okay = true, directory = project) => {
    const proc = spawn([...args, "--project", directory]), exit = await finish(proc.child)
    const stdout = await proc.stdout, stderr = await proc.stderr
    if (!okay) { expect(exit, stdout + stderr).not.toBe(0); return stdout + stderr }
    expect(exit, `${args.join(" ")}\n${stdout}\n${stderr}\n${JSON.stringify(errors)}`).toBe(0)
    return JSON.parse(stdout)
  }
  const host = async (directory = project) => {
    const proc = spawn(["agent-host", "--directory", directory, "--nonce", randomUUID()])
    const registration = await until(async (signal) => {
      if (proc.child.exitCode !== null) throw new Error(await proc.stderr)
      const value = await readFile(path.join(home, ".phins/state/agents",
        `${createHash("sha256").update(directory).digest("hex")}.json`), { encoding: "utf8", signal }).then((raw) =>
          JSON.parse(raw) as { id: string; pid: number; url: string; password: string }).catch(() => undefined)
      return value?.pid === proc.child.pid ? value : undefined
    }, "host", () => ({ pid: proc.child.pid, exitCode: proc.child.exitCode, elapsedMs: Date.now() - startedAt }))
    return { ...proc, registration, headers: { authorization: `Basic ${Buffer.from(`phins:${registration.password}`).toString("base64")}`,
      "x-phins-service-generation": registration.id, "content-type": "application/json" } }
  }
  const stored = (id: string) => {
    using db = new Database(env.PHINS_DB!, { readonly: true })
    const row = db.query("SELECT state_json FROM job_execution WHERE job_id = ?").get(id) as { state_json: string }
    return JSON.parse(row.state_json)
  }
  const actions = (id: string) => {
    using db = new Database(env.PHINS_DB!, { readonly: true })
    return (db.query("SELECT action_json FROM job_action WHERE job_id = ?").all(id) as { action_json: string }[])
      .map((row) => JSON.parse(row.action_json))
  }
  try {
    await mkdir(path.join(project, "src"), { recursive: true }); await mkdir(path.join(project, "test"))
    await writeFile(path.join(home, "gitconfig"), "")
    const originalTest = [
      "import assert from 'node:assert/strict'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';",
      "import { add } from '../src/add.mjs';",
      "assert.throws(() => fs.writeFileSync('src/from-check.txt', 'bypass'));",
      "assert.throws(() => fs.writeFileSync('test/add.test.mjs', 'tampered'));",
      privateTemp ? "assert.equal(os.homedir(),os.tmpdir());assert.equal(fs.existsSync(path.join(os.tmpdir(),'from-check.txt')),false);fs.writeFileSync(path.join(os.tmpdir(),'from-check.txt'),'temporary');"
        // On Windows the sandbox user's own profile is its home; the real user's home must stay unwritable.
        : process.platform === "win32" ? `assert.throws(() => fs.writeFileSync(${JSON.stringify(path.join(os.homedir(), "from-check.txt"))}, 'home bypass'));`
        : "assert.throws(() => fs.writeFileSync(path.join(os.homedir(), 'from-check.txt'), 'scratch bypass'));",
      "assert.equal(add(1, 2), 3); console.log('readonly check passed');",
    ].join("\n")
    await writeFile(path.join(project, "src/add.mjs"), source("a - b"))
    await writeFile(path.join(project, "test/add.test.mjs"), originalTest)
    for (const args of [["init", "-q"], ["add", "."], ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "-qm", "fixture"]]) {
      const git = Bun.spawn(["git", ...args], { cwd: project, env: { PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(home, "gitconfig") }, stdout: "ignore", stderr: "pipe" })
      expect(await git.exited, await new Response(git.stderr).text()).toBe(0)
    }
    const nebius = JSON.parse(await readFile(path.resolve(import.meta.dir, "../../../../configs/nebius.example.json"), "utf8"))
    await writeFile(env.PHINS_MODELS_PATH!, "{}")
    await writeFile(env.PHINS_CONFIG!, JSON.stringify({ ...nebius, snapshots: false,
      permissions: [{ action: "*", resource: "*", effect: "allow" }, { action: "edit", resource: "*", effect: "ask" }],
      providers: { nebius: { ...nebius.providers.nebius, api: { ...nebius.providers.nebius.api, url: `${provider.url}v1` } } } }))
    let runtime = await host()
    const wait = (id: string, desired: string) => until(async (signal) => {
      const response = await fetch(`${runtime.registration.url}/api/job/${id}/execution`, { headers: runtime.headers, signal })
      expect(response.status).toBe(200)
      const state = await response.json() as any
      if (state.status === desired && stored(id).owner === null) return state
      if (["blocked", "failed"].includes(state.status) && desired !== state.status) {
        // Command outputs explain a failed check far better than the job state alone.
        const commands = actions(id).filter((action) => action.invocation.call.name === "bash")
          .map((action) => JSON.stringify(action.settlement?.result).slice(0, 1500))
        throw new Error(`${state.status}: ${state.reason}\n${commands.join("\n")}\n${JSON.stringify(errors)}`)
      }
      return undefined
    }, `${desired} for ${id}`, () => {
      const state = stored(id)
      return { status: state.status, reason: state.reason, owner: state.owner, phase: state.phase, usage: state.usage,
        attempt: state.attempt, ownerPID: state.ownerPID, leaseUntil: state.leaseUntil, activeSince: state.activeSince,
        updatedAt: state.updatedAt, observedAt: Date.now(), elapsedMs: Date.now() - startedAt,
        approvals: state.approvals.map((approval: any) => ({ tool: approval.tool, decision: approval.decision })),
        actions: actions(id).map((action) => ({ tool: action.invocation.call.name, status: action.status,
          published: action.published, result: action.settlement?.result.type })),
        recentCalls: calls.slice(-8).map(({ task, step, elapsedMs }) => ({ task, step, elapsedMs })), errors }
    })
    const definition = JSON.parse(await readFile(path.resolve(import.meta.dir,
      `../../../../examples/profiles/${privateTemp ? "node-linux-temp" : "node-coding"}.profile.json`), "utf8"))
    definition.name = "Coding fixture"
    definition.permissions.rules = [
      ...definition.permissions.rules.filter((rule: { type: string }) => rule.type === "filesystem"),
      { id: "tests", type: "process", effect: "allow", command: {
        program: "node", args: ["--test", "--test-reporter=tap", "test/add.test.mjs"], cwd: "workspace" } },
    ]
    await writeFile(path.join(home, "profile.json"), JSON.stringify(definition))
    const profile = await cli(["profile", "import", path.join(home, "profile.json"), "--apply"])
    expect(profile.revision.definition.execution.processFilesystem).toBe("read-only")
    if (privateTemp) expect(profile.revision.definition.execution.processTemporaryStorage.maxBytes).toBe(67108864)
    const submit = async (task: string) => {
      await writeFile(path.join(project, "src/add.mjs"), source("a - b"))
      const job = await cli(["job", "run", task, "--name", task, "--profile", profile.profile.id, "--verify", "tests", "--verification-mode", "snapshot-read-only"])
      const invalid = await approve(job.jobID)
      expect(invalid.approvals.at(-1)).toMatchObject({ tool: "edit", input: { oldString: "missing exact text" } })
      return job
    }
    const approve = async (id: string) => {
      const pending = await wait(id, "waiting_approval")
      const approval = pending.approvals.find((item: any) => item.decision === "pending")
      await cli(["job", "approve", id, approval.id])
      return pending
    }
    expect(await cli(["job", "run", "MISSING_CHECKS", "--name", "Missing checks", "--profile", profile.profile.id], false))
      .toContain("snapshot-read-only")
    expect(calls).toHaveLength(0)
    const job = await submit("RECOVER")
    const first = await wait(job.jobID, "waiting_approval")
    const progress = stored(job.jobID).coding.progress
    expect(progress).toMatchObject({ inspected: true, planned: true, epoch: 0, baselines: [check], corrections: 0 })
    // Invalid exact edits return before mutation admission; they require a fresh
    // read and must not turn into an uncertain write or consume a correction.
    expect(first.usage.modelCalls).toBe(13)
    expect(await readFile(path.join(project, "src/add.mjs"), "utf8")).toBe(source("a - b"))
    runtime.child.kill("SIGTERM"); await finish(runtime.child); runtime = await host()
    expect(stored(job.jobID).coding.progress).toEqual(progress)
    await approve(job.jobID)
    const second = await wait(job.jobID, "waiting_approval")
    expect(second.usage.modelCalls).toBe(15)
    expect(stored(job.jobID).coding.progress).toMatchObject({ epoch: 1, failedRounds: 1, awaitingCorrection: true, baselines: [check] })
    runtime.child.kill("SIGTERM"); await finish(runtime.child); runtime = await host()
    await approve(job.jobID)
    const done = await wait(job.jobID, "succeeded")
    expect(done.usage.modelCalls).toBe(18)
    expect(done.independentVerification.receiptID).toBeString()
    expect(stored(job.jobID).coding.progress).toMatchObject({ epoch: 2, corrections: 1, passed: [check], baselines: [check] })
    expect(await readFile(path.join(project, "src/add.mjs"), "utf8")).toBe(source("a + b"))
    expect(await readFile(path.join(project, "test/add.test.mjs"), "utf8")).toBe(originalTest)
    expect(await Bun.file(path.join(project, "src/from-check.txt")).exists()).toBe(false)
    const journal = actions(job.jobID)
    expect(journal).toHaveLength(18)
    expect(journal.every((action) => action.status === "completed" && action.published)).toBe(true)
    expect(journal.filter((action) => action.invocation.call.name === "read")).toHaveLength(2)
    expect(journal.find((action) => action.invocation.call.input.oldString === "missing exact text").settlement.result.type).toBe("error")
    for (const name of ["glob", "grep"]) expect(journal.filter((action) => action.invocation.call.name === name)).toHaveLength(1)
    expect(stored(job.jobID).coding.progress.changed).toContain("src/add.mjs")
    const recoveredPrompt = calls.find((call) => call.task === "RECOVER" && call.step === 13)!.system
    expect(recoveredPrompt).toContain('\\"mutationEpoch\\":1')
    expect(recoveredPrompt).toContain('\\"planned\\":true')

    if (safe) {
      const stale = await submit("ORACLE_CHANGED")
      const pending = await wait(stale.jobID, "waiting_approval")
      const count = calls.length
      await writeFile(path.join(project, "test/add.test.mjs"), originalTest + "\n// external change")
      await cli(["job", "approve", stale.jobID, pending.approvals.find((item: any) => item.decision === "pending").id])
      const blocked = await wait(stale.jobID, "blocked")
      expect(blocked.reason).toContain("Protected verification input changed")
      expect(blocked.independentVerification).toBeUndefined()
      expect(calls).toHaveLength(count)
      expect(await readFile(path.join(project, "src/add.mjs"), "utf8")).toBe(source("a - b"))

      const plain = path.join(home, "plain")
      await mkdir(plain)
      runtime = await host(plain)
      const noGit = await cli(["job", "run", "NO_GIT", "--name", "No Git", "--profile", profile.profile.id,
        "--verify", "tests", "--verification-mode", "snapshot-read-only"], true, plain)
      expect((await wait(noGit.jobID, "blocked")).reason).toContain("complete Git snapshot")
      expect(calls).toHaveLength(count)
    } else {
      const exhausted = await submit("EXHAUST")
      await approve(exhausted.jobID)
      await wait(exhausted.jobID, "waiting_approval")
      runtime.child.kill("SIGTERM"); await finish(runtime.child); runtime = await host()
      await approve(exhausted.jobID)
      const blocked = await wait(exhausted.jobID, "blocked")
      expect(blocked.independentVerification).toBeUndefined()
      expect(stored(exhausted.jobID).coding.progress).toMatchObject({ epoch: 2, corrections: 1, failedRounds: 2 })
      expect(actions(exhausted.jobID).some((action) => action.settlement?.result.type === "error" &&
        String(action.settlement.result.value).includes("Correction allowance exhausted"))).toBe(true)
      expect(await readFile(path.join(project, "src/add.mjs"), "utf8")).toBe(source("a + b + 2"))

      const unverified = await submit("NO_FINAL_CHECK")
      await approve(unverified.jobID); await approve(unverified.jobID)
      expect((await wait(unverified.jobID, "blocked")).independentVerification).toBeUndefined()

      const changed = await submit("LAUNCHER_CHANGED")
      await wait(changed.jobID, "waiting_approval")
      const count = calls.length
      runtime.child.kill("SIGTERM"); await finish(runtime.child)
      env.PHINS_MAX_CORRECTIONS = "0"
      runtime = await host()
      await approve(changed.jobID)
      expect((await wait(changed.jobID, "blocked")).reason).toContain("Coding launcher configuration changed")
      expect(calls).toHaveLength(count)
    }
    expect(errors).toEqual([])
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill("SIGTERM")
    await Promise.all(children.map(finish))
    provider.stop(true)
    await removeTree(home)
  }
}, 180_000)
