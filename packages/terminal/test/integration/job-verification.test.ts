/** Real snapshot/OS/SQLite boundary with a scripted provider; no live inference. */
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
async function until<T>(read: () => Promise<T | undefined>, label: string) {
  const deadline = Date.now() + 25_000
  while (Date.now() < deadline) { const value = await read(); if (value !== undefined) return value; await Bun.sleep(50) }
  throw new Error(`Timed out: ${label}`)
}

// Windows needs the srt-win sandbox, which the Windows CI runner installs (phins sandbox install).
const sandboxed = ["darwin", "linux"].includes(process.platform) ||
  (process.platform === "win32" && process.env.PHINS_TEST_WINDOWS_SANDBOX === "1")
test.skipIf(!sandboxed)("independent job checks use read-only snapshots and durable approval/receipt boundaries", async () => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "phins-job-verification-")))
  const project = path.join(home, "project"), children: Bun.Subprocess[] = []
  const nebius = JSON.parse(await readFile(path.resolve(import.meta.dir, "../../../../configs/nebius.example.json"), "utf8"))
  const env = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), TERM: "dumb",
    PHINS_TEST_HOME: home,
    // A Windows user shell always has these; srt-win keeps its state under LOCALAPPDATA.
    ...(process.platform === "win32" ? { LOCALAPPDATA: process.env.LOCALAPPDATA, SystemRoot: process.env.SystemRoot } : {}),
    PHINS_TEST_MANAGED_CONFIG_DIR: path.join(home, "managed"),
    PHINS_CONFIG_DIR: path.join(home, "config"), PHINS_CONFIG: path.join(home, "provider.json"),
    PHINS_DB: path.join(home, "jobs.db"), PHINS_CHANNEL: "local", PHINS_DISABLE_MODELS_FETCH: "true",
    PHINS_DISABLE_AUTOUPDATE: "true", PHINS_MODELS_PATH: path.join(home, "models.json"), NEBIUS_API_KEY: "fixture" }
  let calls = 0
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    calls++
    const input = await request.json() as { messages: { role: string }[] }
    const first = process.platform === "darwin" && !input.messages.some((message) => message.role === "tool")
    const delta = first ? { tool_calls: [{ index: 0, id: "fixture_write", type: "function",
      function: { name: "write", arguments: JSON.stringify({ path: "result.txt", content: "after\n" }) } }] }
      : { content: "Fixture complete" }
    return new Response([
      { choices: [{ delta: { role: "assistant" }, finish_reason: null }] },
      { choices: [{ delta, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: first ? "tool_calls" : "stop" }] },
    ].map((part) => `data: ${JSON.stringify({ id: "fixture", ...part })}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } })
  } })
  const finish = async (child: Bun.Subprocess) => {
    const timeout = setTimeout(() => child.kill("SIGKILL"), 25_000)
    try { return await child.exited } finally { clearTimeout(timeout) }
  }
  const cli = async (args: string[]) => {
    const child = Bun.spawn(command([...args, "--project", project]), { cwd: project, env, stdout: "pipe", stderr: "pipe" })
    children.push(child)
    const stdout = new Response(child.stdout).text(), stderr = new Response(child.stderr).text()
    expect(await finish(child), await stderr).toBe(0)
    return JSON.parse(await stdout)
  }
  try {
    await mkdir(project)
    await writeFile(path.join(home, "gitconfig"), "")
    // Linux and Windows need read-only process profiles, so the fixture starts with the result the model would write.
    await writeFile(path.join(project, "result.txt"), process.platform !== "darwin" ? "after\n" : "before\n")
    for (const args of [["init", "-q"], ["add", "result.txt"],
      ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture"]]) {
      const git = Bun.spawn(["git", ...args], { cwd: project,
        env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(home, "gitconfig") }, stdout: "ignore", stderr: "pipe" })
      expect(await git.exited, await new Response(git.stderr).text()).toBe(0)
    }
    await writeFile(env.PHINS_MODELS_PATH, "{}")
    await writeFile(env.PHINS_CONFIG, JSON.stringify({ ...nebius, snapshots: false,
      permissions: [{ action: "*", resource: "*", effect: "allow" }, { action: "bash", resource: "*", effect: "ask" }],
      providers: { nebius: { ...nebius.providers.nebius, api: { ...nebius.providers.nebius.api, url: `${provider.url}v1` } } } }))
    const host = Bun.spawn(command(["agent-host", "--directory", project, "--nonce", randomUUID()]), {
      cwd: project, env, stdin: "ignore", stdout: "ignore", stderr: "pipe",
    })
    children.push(host)
    const errors = new Response(host.stderr).text()
    const registration = await until(async () => {
      if (host.exitCode !== null) throw new Error(await errors)
      return readFile(path.join(home, ".phins/state/agents", `${createHash("sha256").update(project).digest("hex")}.json`), "utf8")
        .then((raw) => JSON.parse(raw) as { id: string; url: string; password: string }).catch(() => undefined)
    }, "host")
    const headers = { authorization: `Basic ${Buffer.from(`phins:${registration.password}`).toString("base64")}`,
      "x-phins-service-generation": registration.id, "content-type": "application/json" }
    const get = (id: string) => fetch(`${registration.url}/api/job/${id}/execution`, { headers }).then((r) => r.json()) as Promise<any>
    const wait = (id: string, desired: string) => until(async () => {
      const state = await get(id)
      if (state.status === desired) return state
      if (["blocked", "failed"].includes(state.status) && desired !== state.status) throw new Error(JSON.stringify(state))
      return undefined
    }, desired)
    const definition = await cli(["profile", "export", "builtin.code-local"])
    definition.name = "Independent fixture"
    const readOnlyCheck = [
      "const fs=require('node:fs'),assert=require('node:assert/strict');",
      "assert.equal(fs.readFileSync('result.txt','utf8'),'after\\n');",
      `assert.notEqual(process.cwd(),${JSON.stringify(project)});`,
      "assert.throws(()=>fs.writeFileSync('result.txt','tampered'));",
      `assert.throws(()=>fs.readFileSync(${JSON.stringify(path.join(project, "result.txt"))}));`,
      "console.log('read-only snapshot verified')",
    ].join("")
    definition.permissions.rules = [
      ...definition.permissions.rules.filter((rule: { type: string }) => rule.type === "filesystem")
        .map((rule: object) => process.platform !== "darwin" ? { ...rule, access: ["read"] } : rule),
      { id: "oracle", type: "process", effect: "allow",
        command: { program: "node", args: ["-e", readOnlyCheck], cwd: "workspace" } },
      { id: "bad-check", type: "process", effect: "allow",
        command: { program: "node", args: ["-e", "require('fs').writeFileSync('result.txt','tampered')"], cwd: "workspace" } },
    ]
    const file = path.join(home, "profile.json")
    await writeFile(file, JSON.stringify(definition))
    const profile = await cli(["profile", "import", file, "--apply"])
    const submit = (check: string) => cli(["job", "run", "Check the fixture result", "--name", check,
      "--profile", profile.profile.id, "--verify", check, "--verification-mode", "snapshot-read-only"])
    const job = await submit("oracle")
    const pending = await wait(job.jobID, "waiting_approval")
    expect(pending.approvals[0].tool).toBe("bash")
    expect(await readFile(path.join(project, "result.txt"), "utf8")).toBe("after\n")
    await cli(["job", "approve", job.jobID, pending.approvals[0].id])
    const done = await wait(job.jobID, "succeeded")
    expect(done.independentVerification.snapshot).toMatch(/^[a-f0-9]{40,64}$/)
    expect(done.independentVerification.workspaceDigest).toBe(done.evidence[0].workspaceDigest)
    expect(done.usage.modelCalls).toBe(process.platform === "darwin" ? 2 : 1)
    expect(calls).toBe(process.platform === "darwin" ? 2 : 1)
    using db = new Database(env.PHINS_DB, { readonly: true })
    const receipt = db.query("SELECT verdict, subject_snapshot FROM verification_receipt WHERE id = ?")
      .get(done.independentVerification.receiptID) as { verdict: string; subject_snapshot: string }
    expect(receipt).toMatchObject({ verdict: "passed", subject_snapshot: done.independentVerification.snapshot })
    const actions = db.query("SELECT action_json FROM job_action WHERE job_id = ?").all(job.jobID) as { action_json: string }[]
    const verification = actions.map((row) => JSON.parse(row.action_json)).filter((action) => action.verificationSnapshot)
    expect(verification).toHaveLength(1)
    expect(verification[0].verificationSnapshot).toBe(done.independentVerification.snapshot)
    expect(verification[0].status).toBe("completed")
    const failed = await submit("bad-check")
    const failingApproval = await wait(failed.jobID, "waiting_approval")
    await cli(["job", "approve", failed.jobID, failingApproval.approvals[0].id])
    expect((await wait(failed.jobID, "blocked")).independentVerification).toBeUndefined()
    expect(await readFile(path.join(project, "result.txt"), "utf8")).toBe("after\n")
    const stale = await submit("oracle")
    const staleApproval = await wait(stale.jobID, "waiting_approval")
    await writeFile(path.join(project, "external.txt"), "changed while waiting")
    await cli(["job", "approve", stale.jobID, staleApproval.approvals[0].id])
    expect((await wait(stale.jobID, "blocked")).reason).toContain("Workspace changed")
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill("SIGTERM")
    await Promise.all(children.map(finish))
    provider.stop(true)
    await removeTree(home)
  }
}, 120_000)
