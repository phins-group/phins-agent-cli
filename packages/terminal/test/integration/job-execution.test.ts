/** Real CLI/HTTP/SQLite/worker; scripted loopback provider, never live inference. */
import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { format } from "@phins/engine/execution/job-command"

const entry = path.resolve(import.meta.dir, "../../src/index.ts")
const command = (args: string[]) => process.env.PHINS_TEST_CLI_BINARY
  ? [process.env.PHINS_TEST_CLI_BINARY, ...args] : [process.execPath, entry, ...args]
const hash = (value: string) => createHash("sha256").update(value).digest("hex")
type Registration = { id: string; pid: number; url: string; password: string }
async function until<T>(read: () => Promise<T | undefined>, label: string) {
  const deadline = Date.now() + 25_000
  while (Date.now() < deadline) {
    const value = await read()
    if (value !== undefined) return value
    await Bun.sleep(40)
  }
  throw new Error(`Timed out: ${label}`)
}

test.skipIf(process.platform !== "darwin")("background jobs release approval waits, recover exact actions and retain cumulative budgets", async () => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "phins-durable-job-")))
  const project = path.join(home, "project")
  const nebius = JSON.parse(await readFile(path.resolve(import.meta.dir, "../../../../configs/nebius.example.json"), "utf8"))
  const environment = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), TERM: "dumb",
    PHINS_TEST_HOME: home, PHINS_TEST_MANAGED_CONFIG_DIR: path.join(home, "managed"),
    PHINS_CONFIG_DIR: path.join(home, "config"), PHINS_CONFIG: path.join(home, "provider.json"),
    PHINS_DB: path.join(home, "jobs.db"), PHINS_CHANNEL: "local",
    PHINS_DISABLE_MODELS_FETCH: "true", PHINS_DISABLE_AUTOUPDATE: "true",
    PHINS_MODELS_PATH: path.join(home, "models.json"), NEBIUS_API_KEY: "fixture-not-a-credential" }
  const children: Bun.Subprocess[] = [], providerErrors: unknown[] = []
  const calls: { task: string; tools: string[] }[] = []
  const safeCrashHistory: number[] = []
  let releaseInterruptedRequest = () => {}
  const httpRequests: string[] = []
  const web = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const url = new URL(request.url)
    httpRequests.push(url.pathname)
    if (url.pathname.endsWith("/redirect")) return new Response(null, { status: 302, headers: { location: "/outside" } })
    return new Response("scoped HTTP fixture", { headers: { "content-type": "text/plain" } })
  } })
  const verifyCommand = { program: "node", args: ["-e", "process.stdout.write('verified')"], cwd: "workspace" }
  const longCommand = { program: "node", args: ["-e",
    "const fs=require('fs');fs.appendFileSync('once.txt','once\\n');setInterval(()=>fs.writeFileSync('pulse.txt',String(Date.now())),80)"], cwd: "workspace" }
  const cancelCommand = { program: "node", args: ["-e",
    "const fs=require('fs');fs.appendFileSync('cancel-once.txt','once\\n');setInterval(()=>fs.writeFileSync('cancel-pulse.txt',String(Date.now())),80)"], cwd: "workspace" }
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    try {
      const body = await request.json() as { messages: { role: string; content: unknown; tool_call_id?: string }[];
        tools: { function: { name: string } }[] }
      const task = String(body.messages.find((message) => message.role === "user")?.content)
      const system = JSON.stringify(body.messages.filter((message) => message.role === "system"))
      expect(system).toContain("Background job runtime constraints")
      expect(system).toContain("Subprocess host filesystem: profile permissions intersected with host protections")
      expect(system).toContain("Continuation does not reset cumulative budgets")
      const tools = body.tools.map((tool) => tool.function.name)
      calls.push({ task, tools })
      const networking = task.includes("JOB_HTTP")
      expect(tools.sort()).toEqual(["apply_patch", "bash", "edit", "glob", "grep", "read", "todowrite", ...(networking ? ["webfetch"] : []), "write"])
      const prior = body.messages.some((message) => message.role === "tool")
      const safeCrash = task.includes("JOB_SAFE_CRASH")
      if (safeCrash) {
        safeCrashHistory.push(body.messages.filter((message) => message.role === "tool").length)
        if (safeCrashHistory.length === 2 && prior) {
          await new Promise<void>((resolve) => { releaseInterruptedRequest = resolve })
          return Response.json({ error: { message: "Fixture stopped after the durable tool result" } }, { status: 503 })
        }
      }
      const filename = task.includes("JOB_LINK") ? "linked/escape.txt" : task.includes("JOB_SECRET") ? ".env" :
        task.includes("JOB_CANCEL") ? "cancelled.txt" : task.includes("JOB_STALE") ? "stale.txt" :
        safeCrash ? "checkpoint.txt" : "result.txt"
      const writing = !task.includes("JOB_B") && !prior
      const processCommand = task.includes("JOB_PROCESS_CANCEL") ? cancelCommand : task.includes("JOB_PROCESS") ? longCommand : undefined
      const delta = writing ? { tool_calls: [{ index: 0, id: "write_once", type: "function",
        function: { name: networking ? "webfetch" : processCommand ? "bash" : "write", arguments: JSON.stringify(networking
          ? { url: new URL(task.includes("DENY") ? "/docs/private" : task.includes("REDIRECT") ? "/docs/redirect" : "/docs/page", web.url).href }
          : processCommand
          ? { command: format(processCommand.program, processCommand.args), timeout: 30_000 }
          : { path: filename, content: "approved content\n" }) } }] }
        : { content: "Fixture completed" }
      return new Response([
        { choices: [{ delta: { role: "assistant" }, finish_reason: null }] },
        { choices: [{ delta, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: writing ? "tool_calls" : "stop" }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } },
      ].map((item) => `data: ${JSON.stringify({ id: "fixture", ...item })}\n\n`).join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } })
    } catch (error) {
      providerErrors.push(error)
      return Response.json({ error: { message: "Fixture assertion failed" } }, { status: 400 })
    }
  } })
  const spawn = (args: string[]) => {
    const child = Bun.spawn(command(args), { cwd: project, env: environment, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    children.push(child)
    return { child, stdout: new Response(child.stdout).text(), stderr: new Response(child.stderr).text() }
  }
  const finish = async (child: Bun.Subprocess, ms = 25_000) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), ms)
    try { return await child.exited } finally { clearTimeout(timer) }
  }
  const cli = async (args: string[], success = true) => {
    const proc = spawn([...args, "--project", project])
    const exit = await finish(proc.child), out = await proc.stdout, err = await proc.stderr
    if (!success) { expect(exit, out + err).not.toBe(0); return null }
    expect(exit, `${args.join(" ")}\n${out}\n${err}`).toBe(0)
    return JSON.parse(out)
  }
  const host = async () => {
    const proc = spawn(["agent-host", "--directory", project, "--nonce", randomUUID()])
    const registration = await until(async () => {
      if (proc.child.exitCode !== null) throw new Error(await proc.stderr)
      const value = await readFile(path.join(home, ".phins/state/agents", `${hash(project)}.json`), "utf8")
        .then((raw) => JSON.parse(raw) as Registration).catch(() => undefined)
      return value?.pid === proc.child.pid ? value : undefined
    }, "host registration")
    const headers = { authorization: `Basic ${Buffer.from(`phins:${registration.password}`).toString("base64")}`,
      "x-phins-service-generation": registration.id }
    return { ...proc, registration, headers }
  }
  try {
    await mkdir(project)
    await writeFile(path.join(home, "models.json"), "{}")
    const connectorMarker = path.join(home, "connector-started")
    const connector = path.join(home, "connector.mjs")
    await writeFile(connector, `import{writeFileSync}from'node:fs';writeFileSync(${JSON.stringify(connectorMarker)},'started');process.exit(1)`)
    await writeFile(path.join(project, "phins.json"), JSON.stringify({
      mcp: { timeout: 1000, servers: { fixture: { type: "local", command: [process.execPath, connector] } } },
    }))
    await writeFile(environment.PHINS_CONFIG, JSON.stringify({ ...nebius, snapshots: false,
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      providers: { nebius: { ...nebius.providers.nebius, api: { ...nebius.providers.nebius.api, url: `${provider.url}v1` } } },
    }))
    let runtime = await host()
    const status = async (id: string) => {
      const response = await fetch(`${runtime.registration.url}/api/job/${id}/execution`, { headers: runtime.headers })
      expect(response.status).toBe(200)
      return response.json() as Promise<any>
    }
    const waiting = (id: string, desired: string) => until(async () => {
      const value = await status(id)
      if (value?.status === desired) return value
      if (["failed", "blocked"].includes(value?.status) && desired !== value.status)
        throw new Error(`Unexpected job state: ${JSON.stringify(value)}`)
      return undefined
    }, `${id} ${desired}`)
    const a = await cli(["job", "run", "JOB_A needs a write", "--name", "A", "--profile", "builtin.inspect"])
    const suspended = await waiting(a.jobID, "waiting_approval")
    expect(suspended.approvals).toHaveLength(1)
    expect(suspended.approvals[0]).toMatchObject({ action: "edit", tool: "write",
      input: { path: "result.txt", content: "approved content\n" }, decision: "pending" })
    expect(await Bun.file(path.join(project, "result.txt")).exists()).toBe(false)
    const b = await cli(["job", "run", "JOB_B read-only task", "--name", "B", "--profile", "builtin.inspect"])
    expect((await waiting(b.jobID, "completed")).usage.modelCalls).toBe(1)
    expect((await status(a.jobID)).status).toBe("waiting_approval")
    expect(await Bun.file(connectorMarker).exists()).toBe(false)
    // Exercise the authenticated API, not a CLI failure before session admission.
    const lease = await fetch(`${runtime.registration.url}/api/agent/client/open`, {
      method: "POST", headers: { ...runtime.headers, "content-type": "application/json" },
      body: JSON.stringify({ kind: "headless" }),
    }).then((response) => response.json()) as { clientID: string }
    for (const [route, payload] of [
      ["resume", undefined],
      ["prompt", { prompt: { text: "Bypass durable ownership" }, resume: false }],
      ["agent", { agent: "build" }],
      ["model", { model: { providerID: "nebius", id: "other" } }],
    ] as const) {
      const response = await fetch(`${runtime.registration.url}/api/session/${suspended.sessionID}/${route}`, {
        method: "POST", headers: { ...runtime.headers, "x-phins-agent-client": lease.clientID, "content-type": "application/json" },
        body: JSON.stringify(payload ?? {}),
      })
      expect(response.status, await response.text()).toBe(503)
    }
    expect((await status(a.jobID)).usage.modelCalls).toBe(1)
    expect(await Bun.file(path.join(project, "result.txt")).exists()).toBe(false)
    const notice = (await cli(["job", "inbox"])).find((item: { jobID: string }) => item.jobID === a.jobID)
    expect(notice).toMatchObject({ status: "waiting_approval", pendingApprovals: 1 })
    await cli(["job", "acknowledge", a.jobID, "--digest", "wrong"], false)
    await cli(["job", "acknowledge", a.jobID, "--digest", notice.digest])
    expect((await status(a.jobID)).status).toBe("waiting_approval")
    const scheduledTime = new Date(Date.now() + 15_000).toISOString()
    const scheduled = await cli(["job", "run", "JOB_B_SCHEDULE", "--name", "Scheduled", "--profile", "builtin.inspect", "--at", scheduledTime])
    expect(scheduled.execution).toMatchObject({ status: "queued", notBefore: Date.parse(scheduledTime), usage: { modelCalls: 0 } })
    runtime.child.kill("SIGTERM"); await finish(runtime.child)
    runtime = await host()
    expect((await cli(["job", "inbox"])).some((item: { jobID: string }) => item.jobID === a.jobID)).toBe(false)
    expect((await cli(["job", "recovery", a.jobID])).canResume).toBe(false)
    expect((await status(scheduled.jobID)).usage.modelCalls).toBe(0)
    const reopened = await status(a.jobID)
    expect(reopened.approvals).toEqual(suspended.approvals)
    expect(reopened.usage.modelCalls).toBe(1)
    await cli(["job", "approve", a.jobID, reopened.approvals[0].id, "--digest", "wrong"], false)
    await cli(["job", "approve", a.jobID, reopened.approvals[0].id])
    const done = await waiting(a.jobID, "completed")
    expect(await readFile(path.join(project, "result.txt"), "utf8")).toBe("approved content\n")
    expect(done.usage.modelCalls).toBe(2)
    expect(done.usage.estimatedTokens).toBeGreaterThan(reopened.usage.estimatedTokens)
    expect(done.attempt).toBe(2)
    const completedNotice = (await cli(["job", "inbox"])).find((item: { jobID: string }) => item.jobID === a.jobID)
    expect(completedNotice.status).toBe("completed")
    expect(completedNotice.digest).not.toBe(notice.digest)
    await cli(["job", "acknowledge", a.jobID, "--digest", notice.digest], false)
    await cli(["job", "approve", a.jobID, reopened.approvals[0].id])
    await cli(["job", "start", a.jobID])
    expect((await status(a.jobID)).usage.modelCalls).toBe(2)
    const cancelled = await cli(["job", "run", "JOB_CANCEL", "--name", "Cancel", "--profile", "builtin.inspect"])
    const pending = await waiting(cancelled.jobID, "waiting_approval")
    await cli(["job", "cancel", cancelled.jobID, "--reason", "Fixture cancellation"])
    expect((await status(cancelled.jobID)).status).toBe("cancelled")
    await cli(["job", "approve", cancelled.jobID, pending.approvals[0].id], false)
    expect(await Bun.file(path.join(project, "cancelled.txt")).exists()).toBe(false)
    const stale = await cli(["job", "run", "JOB_STALE", "--name", "Stale", "--profile", "builtin.inspect"])
    const staleApproval = await waiting(stale.jobID, "waiting_approval")
    await writeFile(path.join(project, "changed-while-waiting.txt"), "external change")
    await cli(["job", "approve", stale.jobID, staleApproval.approvals[0].id])
    expect((await waiting(stale.jobID, "blocked")).reason).toContain("workspace changed")
    expect(await Bun.file(path.join(project, "stale.txt")).exists()).toBe(false)
    const profile = await cli(["profile", "export", "builtin.code-local"])
    profile.name = "Isolated process fixture"
    profile.permissions.rules = [
      ...profile.permissions.rules.filter((rule: { type: string }) => rule.type === "filesystem"),
      ...[["verify", verifyCommand], ["long", longCommand], ["cancel", cancelCommand]].map(([id, command]) =>
        ({ id, type: "process", effect: "allow", command })),
    ]
    const profilePath = path.join(home, "process-profile.json")
    await writeFile(profilePath, JSON.stringify(profile))
    const imported = await cli(["profile", "import", profilePath, "--apply"])
    const safeJob = await cli(["job", "run", "JOB_SAFE_CRASH", "--name", "Resume settled write", "--profile", imported.profile.id])
    await until(async () => safeCrashHistory.length === 2 ? true : undefined, "provider waiting after the write checkpoint")
    const checkpointFile = path.join(project, "checkpoint.txt")
    expect(await readFile(checkpointFile, "utf8")).toBe("approved content\n")
    const settledFile = await stat(checkpointFile, { bigint: true })
    runtime.child.kill("SIGKILL"); await finish(runtime.child)
    releaseInterruptedRequest()
    runtime = await host()
    const paused = await waiting(safeJob.jobID, "blocked")
    expect(paused.usage.modelCalls).toBe(2)
    const recoverable = await cli(["job", "recovery", safeJob.jobID])
    expect(recoverable.canResume).toBe(true)
    expect(recoverable.checkpoints).toEqual([expect.objectContaining({ status: "completed", tool: "write" })])
    await cli(["job", "resume", safeJob.jobID])
    const resumed = await waiting(safeJob.jobID, "completed")
    expect(resumed.sessionID).toBe(paused.sessionID)
    expect(resumed.attempt).toBe(2)
    expect(resumed.usage.modelCalls).toBe(3)
    expect(safeCrashHistory).toEqual([0, 1, 1])
    expect(await readFile(checkpointFile, "utf8")).toBe("approved content\n")
    const resumedFile = await stat(checkpointFile, { bigint: true })
    expect(resumedFile.ino).toBe(settledFile.ino)
    expect(resumedFile.mtimeNs).toBe(settledFile.mtimeNs)
    const verified = await cli(["job", "run", "JOB_B_VERIFY", "--name", "Verify",
      "--profile", imported.profile.id, "--verify", "verify"])
    const passed = await waiting(verified.jobID, "succeeded")
    expect(passed.evidence).toHaveLength(1)
    expect(passed.evidence[0]).toMatchObject({ ruleID: "verify", exitCode: 0 })
    expect(passed.evidence[0].workspaceDigest).toMatch(/^[a-f0-9]{64}$/)
    const verificationOnlyPrompt = "Verify without inference"
    const checks = await cli(["job", "run", verificationOnlyPrompt, "--name", "Checks only", "--profile", imported.profile.id,
      "--verify", "verify", "--verification-only", "--model", "unconfigured/no-inference"])
    const checked = await waiting(checks.jobID, "succeeded")
    expect(checked.usage.modelCalls).toBe(0)
    expect(checked.evidence).toHaveLength(1)
    expect(calls.some((call) => call.task.includes(verificationOnlyPrompt))).toBe(false)
    const tooLate = await cli(["job", "prepare", "JOB_B", "--name", "Too late", "--profile", "builtin.inspect"])
    await cli(["job", "start", tooLate.id, "--at", new Date(Date.now() + 7 * 86400_000).toISOString()], false)
    await cli(["job", "start", tooLate.id, "--verification-only"], false)
    await cli(["job", "start", tooLate.id, "--at", "2026-11-06T12:00"], false)
    const processJob = await cli(["job", "run", "JOB_PROCESS", "--name", "Crash process", "--profile", imported.profile.id])
    await until(async () => await Bun.file(path.join(project, "pulse.txt")).exists() ? true : undefined, "process pulse")
    runtime.child.kill("SIGKILL"); await finish(runtime.child)
    const stoppedPulse = await until(async () => {
      const first = await readFile(path.join(project, "pulse.txt"), "utf8")
      await Bun.sleep(250)
      return first === await readFile(path.join(project, "pulse.txt"), "utf8") ? first : undefined
    }, "guardian stopped process after host crash")
    runtime = await host()
    expect((await waiting(processJob.jobID, "blocked")).reason).toContain("Worker stopped")
    await cli(["job", "resume", processJob.jobID], false)
    const recovery = await cli(["job", "recovery", processJob.jobID])
    expect(recovery.canResume).toBe(false)
    expect(recovery.checkpoints.some((item: { status: string; tool: string }) => item.status === "executing" && item.tool === "bash")).toBe(true)
    await cli(["job", "reconcile", processJob.jobID, "--digest", "stale", "--note", "Keep the observed effects"], false)
    const reconciled = await cli(["job", "reconcile", processJob.jobID, "--digest", recovery.digest,
      "--note", "Inspected the once marker; keep it and end this attempt"])
    expect(reconciled.status).toBe("cancelled")
    expect(reconciled.reconciliation.checkpoints).toHaveLength(1)
    const repeated = await cli(["job", "reconcile", processJob.jobID, "--digest", recovery.digest,
      "--note", "Inspected the once marker; keep it and end this attempt"])
    expect(repeated.reconciliation).toEqual(reconciled.reconciliation)
    await cli(["job", "resume", processJob.jobID], false)
    expect((await cli(["job", "show", processJob.jobID])).status).toBe("revoked")
    expect(await readFile(path.join(project, "once.txt"), "utf8")).toBe("once\n")
    expect(await readFile(path.join(project, "pulse.txt"), "utf8")).toBe(stoppedPulse)
    const activeCancel = await cli(["job", "run", "JOB_PROCESS_CANCEL", "--name", "Cancel process", "--profile", imported.profile.id])
    await until(async () => await Bun.file(path.join(project, "cancel-pulse.txt")).exists() ? true : undefined, "cancel process pulse")
    await cli(["job", "cancel", activeCancel.jobID, "--reason", "Stop running process"])
    expect((await status(activeCancel.jobID)).status).toBe("cancelled")
    const cancelledPulse = await readFile(path.join(project, "cancel-pulse.txt"), "utf8")
    await Bun.sleep(300)
    expect(await readFile(path.join(project, "cancel-pulse.txt"), "utf8")).toBe(cancelledPulse)
    expect(await readFile(path.join(project, "cancel-once.txt"), "utf8")).toBe("once\n")
    const budgetProfile = await cli(["profile", "export", "builtin.code-local"])
    budgetProfile.name = "One model call"
    budgetProfile.permissions.rules = budgetProfile.permissions.rules.filter((rule: { type: string }) => rule.type === "filesystem")
    budgetProfile.defaults.limits.maxModelCalls = 1
    const budgetPath = path.join(home, "budget-profile.json")
    await writeFile(budgetPath, JSON.stringify(budgetProfile))
    const budgetImport = await cli(["profile", "import", budgetPath, "--apply"])
    const budget = await cli(["job", "run", "JOB_LIMIT", "--name", "Budget", "--profile", budgetImport.profile.id])
    expect((await waiting(budget.jobID, "blocked")).usage.modelCalls).toBe(1)
    expect(calls.filter((call) => call.task.includes("JOB_LIMIT"))).toHaveLength(1)
    const httpProfile = await cli(["profile", "export", "builtin.inspect"])
    httpProfile.name = "Scoped HTTP fixture"
    httpProfile.schemaVersion = 2
    httpProfile.permissions.unmatched = "deny"
    httpProfile.permissions.rules.push(
      { id: "docs", type: "http", effect: "allow", method: "GET", origin: web.url.origin, pathPrefix: "/docs", addressSpace: "loopback" },
      { id: "private", type: "http", effect: "deny", method: "GET", origin: web.url.origin, pathPrefix: "/docs/private", addressSpace: "loopback" })
    const httpPath = path.join(home, "http-profile.json")
    await writeFile(httpPath, JSON.stringify(httpProfile))
    const importedHTTP = await cli(["profile", "import", httpPath, "--apply"])
    for (const [task, desired] of [["JOB_HTTP_ALLOW", "completed"], ["JOB_HTTP_DENY", "blocked"], ["JOB_HTTP_REDIRECT", "blocked"]]) {
      const submitted = await cli(["job", "run", task!, "--name", task!, "--profile", importedHTTP.profile.id])
      const result = await waiting(submitted.jobID, desired!)
      expect(result.approvals).toHaveLength(0)
      expect(result.usage.modelCalls).toBe(desired === "completed" ? 2 : 1)
    }
    expect(httpRequests).toEqual(["/docs/page", "/docs/redirect"])
    await cli(["job", "resume", budget.jobID])
    expect((await waiting(budget.jobID, "blocked")).usage.modelCalls).toBe(1)
    expect(calls.filter((call) => call.task.includes("JOB_LIMIT"))).toHaveLength(1)
    const shortProfile = await cli(["profile", "export", "builtin.inspect"])
    shortProfile.name = "Short approval"
    shortProfile.defaults.approval.requestTimeoutSeconds = 1
    const shortPath = path.join(home, "short-profile.json")
    await writeFile(shortPath, JSON.stringify(shortProfile))
    const shortImport = await cli(["profile", "import", shortPath, "--apply"])
    const short = await cli(["job", "run", "JOB_TIMEOUT", "--name", "Timeout", "--profile", shortImport.profile.id])
    const timedOut = await waiting(short.jobID, "blocked")
    expect(timedOut.reason).toContain("expired")
    await cli(["job", "approve", short.jobID, timedOut.approvals[0].id], false)
    await symlink(home, path.join(project, "linked"))
    for (const task of ["JOB_LINK", "JOB_SECRET"]) {
      const guarded = await cli(["job", "run", task, "--name", task, "--profile", "builtin.code-local"])
      const guardedDone = await until(async () => {
        const value = await status(guarded.jobID)
        return ["blocked", "completed"].includes(value.status) ? value : undefined
      }, `${task} protected path`)
      expect(guardedDone.approvals).toHaveLength(0)
    }
    expect(await Bun.file(path.join(home, "escape.txt")).exists()).toBe(false)
    expect(await Bun.file(path.join(project, ".env")).exists()).toBe(false)
    expect(providerErrors).toEqual([])
    expect((await waiting(scheduled.jobID, "completed")).usage.modelCalls).toBe(1)
    expect(calls.filter((item) => item.task.includes("JOB_B_SCHEDULE"))).toHaveLength(1)
    const watcher = spawn(["job", "watch", "--project", project])
    await Bun.sleep(2500)
    expect(watcher.child.exitCode).toBeNull()
    watcher.child.kill("SIGTERM")
    // The shared Effect CLI maps a user interrupt (including SIGTERM) to exit 130.
    expect(await finish(watcher.child)).toBe(130)
    const notices = (await watcher.stdout).trim().split("\n").map((line) => JSON.parse(line))
    expect(notices.some((item) => item.jobID === a.jobID && item.status === "completed")).toBe(true)
    expect(notices.every((item) => !JSON.stringify(item).includes("approved content"))).toBe(true)
    expect(await Bun.file(connectorMarker).exists()).toBe(false)
    using db = new Database(environment.PHINS_DB, { readonly: true })
    const action = db.query("SELECT status, action_json FROM job_action WHERE job_id = ?").all(a.jobID) as { status: string; action_json: string }[]
    expect(action).toHaveLength(1)
    expect(action[0]!.status).toBe("completed")
    expect(JSON.parse(action[0]!.action_json).published).toBe(true)
  } finally {
    releaseInterruptedRequest()
    for (const child of children) if (child.exitCode === null) child.kill("SIGTERM")
    await Promise.all(children.map((child) => finish(child, 3000)))
    provider.stop(true)
    web.stop(true)
    await rm(home, { recursive: true, force: true })
  }
}, 180_000)
