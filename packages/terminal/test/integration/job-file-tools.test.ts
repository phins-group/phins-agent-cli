/** Real job leaves, durable batch approvals and partial-effect recovery; no live inference. */
import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const entry = path.resolve(import.meta.dir, "../../src/index.ts")
const command = (args: string[]) => process.env.PHINS_TEST_CLI_BINARY
  ? [process.env.PHINS_TEST_CLI_BINARY, ...args] : [process.execPath, entry, ...args]
const patch = (...hunks: string[]) => ({ name: "apply_patch", input: { patchText: `*** Begin Patch\n${hunks.join("\n")}\n*** End Patch` } })
const add = (name: string, content = "created") => `*** Add File: ${name}\n+${content}`
const update = (name: string, before: string, after: string) => `*** Update File: ${name}\n@@\n-${before}\n+${after}`
const script = (task: string) => task === "PATCH" ? [
  { name: "glob", input: { pattern: "src/*.txt" } },
  { name: "grep", input: { pattern: "needle", include: "src/*.txt" } },
  patch(add("created.txt"), update("src/open.txt", "needle public", "updated"), "*** Delete File: remove.txt"),
  { name: "edit", input: { path: "created.txt", oldString: "created", newString: "edited once" } },
] : task === "PATCH_REPAIR" ? [
    patch(add("repair-prefix.txt"), update("src/open.txt", "missing", "repaired")),
    patch(add("repair-prefix.txt"), update("src/open.txt", "updated", "repaired")),
  ] : task === "PARTIAL" ? [patch(add("prefix.txt"), add("exists.txt"))]
  : task === "DUPLICATE" ? [patch(add("duplicate-prefix.txt"), add("./duplicate-prefix.txt"))]
  : task === "PATCH_WRITE_ONLY" ? [patch(add("write-only-prefix.txt"), update("src/open.txt", "repaired", "forbidden"))]
  : task === "CANCEL" || task === "STALE" ? [patch(add(`${task.toLowerCase()}.txt`))]
  : task === "WRITE_ONLY" ? [{ name: "edit", input: { path: "src/open.txt", oldString: "updated", newString: "forbidden" } }]
  : [patch(add(`${task.toLowerCase()}-prefix.txt`), update(task === "DENIED" ? "src/private.txt"
    : task === "PROTECTED" ? ".env" : task === "LINK" ? "src/link.txt" : "../outside.txt", "before", "after"))]
async function until<T>(read: () => Promise<T | undefined>, label: string) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) { const value = await read(); if (value !== undefined) return value; await Bun.sleep(50) }
  throw new Error(`Timed out: ${label}`)
}

test.skipIf(!["darwin", "linux"].includes(process.platform))(
  "job file tools scope search, approve complete patches and never replay a partial mutation", async () => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "phins-job-file-tools-")))
  const project = path.join(home, "project"), children: Bun.Subprocess[] = [], errors: unknown[] = []
  const observed: { task: string; step: number; tools: string }[] = []
  const env = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), TERM: "dumb",
    PHINS_TEST_HOME: home, PHINS_TEST_MANAGED_CONFIG_DIR: path.join(home, "managed"),
    PHINS_CONFIG_DIR: path.join(home, "config"), PHINS_CONFIG: path.join(home, "provider.json"),
    PHINS_DB: path.join(home, "jobs.db"), PHINS_CHANNEL: "local", PHINS_DISABLE_MODELS_FETCH: "true",
    PHINS_DISABLE_AUTOUPDATE: "true", PHINS_MODELS_PATH: path.join(home, "models.json"), NEBIUS_API_KEY: "fixture",
    PHINS_SAFE_MODE: "0", PHINS_CODING_WORKFLOW: "0" }
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    try {
      const body = await request.json() as { messages: { role: string; content: unknown }[]; tools: { function: { name: string } }[] }
      const task = String(body.messages.find((message) => message.role === "user")?.content)
      const outputs = body.messages.filter((message) => message.role === "tool")
      observed.push({ task, step: outputs.length, tools: JSON.stringify(outputs) })
      expect(body.tools.map((tool) => tool.function.name).sort()).toEqual(["apply_patch", "bash", "edit", "glob", "grep", "read", "todowrite", "write"])
      const tool = script(task)[outputs.length]
      const delta = tool ? { tool_calls: [{ index: 0, id: `step_${outputs.length}`, type: "function",
        function: { name: tool.name, arguments: JSON.stringify(tool.input) } }] } : { content: "Fixture complete" }
      return new Response([
        { choices: [{ delta: { role: "assistant" }, finish_reason: null }] },
        { choices: [{ delta, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] },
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
  const cli = async (args: string[], okay = true) => {
    const proc = spawn([...args, "--project", project]), code = await finish(proc.child)
    const stdout = await proc.stdout, stderr = await proc.stderr
    if (!okay) { expect(code, stdout + stderr).not.toBe(0); return }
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
  const exists = (name: string) => Bun.file(path.join(project, name)).exists()
  try {
    await mkdir(path.join(project, "src"), { recursive: true })
    for (const [name, content] of Object.entries({ "src/open.txt": "needle public\n", "src/private.txt": "DENIED-CONTENT-needle\n",
      "remove.txt": "remove\n", "exists.txt": "keep\n", ".env": "SECRET-CONTENT-needle\n" }))
      await writeFile(path.join(project, name), content)
    await writeFile(path.join(home, "outside.txt"), "OUTSIDE-CONTENT-needle\n")
    await symlink(path.join(home, "outside.txt"), path.join(project, "src/link.txt"))
    const config = JSON.parse(await readFile(path.resolve(import.meta.dir, "../../../../configs/nebius.example.json"), "utf8"))
    await writeFile(env.PHINS_MODELS_PATH, "{}")
    await writeFile(env.PHINS_CONFIG, JSON.stringify({ ...config,
      permissions: [{ action: "*", resource: "*", effect: "allow" }, { action: "edit", resource: "*", effect: "ask" }],
      providers: { nebius: { ...config.providers.nebius, api: { ...config.providers.nebius.api, url: `${provider.url}v1` } } } }))
    let runtime = await host()
    const wait = (id: string, desired: string) => until(async () => {
      const response = await fetch(`${runtime.registration.url}/api/job/${id}/execution`, { headers: runtime.headers })
      expect(response.status).toBe(200)
      const state = await response.json() as any
      if (state.status === desired && stored(id).owner === null) return state
      if (["blocked", "failed"].includes(state.status) && desired !== state.status)
        throw new Error(`${JSON.stringify(state)}\n${JSON.stringify(errors)}`)
      return undefined
    }, desired)
    const definition = await cli(["profile", "export", "builtin.inspect"])
    definition.name = "File tools fixture"
    definition.permissions.rules.push({ id: "private", type: "filesystem", effect: "deny", root: "workspace",
      paths: ["src/private.txt"], access: ["read", "write"] })
    const profileFile = path.join(home, "profile.json")
    await writeFile(profileFile, JSON.stringify(definition))
    const profile = await cli(["profile", "import", profileFile, "--apply"])
    const submit = (task: string, profileID = profile.profile.id) => cli(["job", "run", task, "--name", task, "--profile", profileID])
    const approve = async (id: string) => {
      const state = await wait(id, "waiting_approval"), pending = state.approvals.find((item: any) => item.decision === "pending")
      await cli(["job", "approve", id, pending.id, "--digest", pending.digest])
      return pending
    }
    const job = await submit("PATCH")
    const first = await wait(job.jobID, "waiting_approval")
    expect(first.usage.modelCalls).toBe(3)
    expect(first.approvals).toHaveLength(1)
    expect(first.approvals[0].resources.sort()).toEqual(["created.txt", "remove.txt", "src/open.txt"])
    expect(await exists("created.txt")).toBe(false)
    expect(await exists("remove.txt")).toBe(true)
    runtime.child.kill("SIGTERM"); await finish(runtime.child); runtime = await host()
    await approve(job.jobID)
    const second = await wait(job.jobID, "waiting_approval")
    expect(second.approvals.at(-1).tool).toBe("edit")
    expect(await readFile(path.join(project, "created.txt"), "utf8")).toBe("created\n")
    expect(await readFile(path.join(project, "src/open.txt"), "utf8")).toBe("updated\n")
    expect(await exists("remove.txt")).toBe(false)
    await approve(job.jobID)
    expect((await wait(job.jobID, "completed")).usage.modelCalls).toBe(5)
    expect(await readFile(path.join(project, "created.txt"), "utf8")).toBe("edited once\n")
    expect(journal(job.jobID)).toHaveLength(4)
    expect(journal(job.jobID).every((action: any) => action.status === "completed" && action.published)).toBe(true)
    const outputs = observed.filter((call) => call.task === "PATCH").map((call) => call.tools).join("\n")
    for (const secret of ["DENIED-CONTENT", "SECRET-CONTENT", "OUTSIDE-CONTENT", "src/private.txt", "src/link.txt"])
      expect(outputs).not.toContain(secret)

    const repaired = await submit("PATCH_REPAIR")
    await approve(repaired.jobID)
    await wait(repaired.jobID, "waiting_approval")
    expect(await exists("repair-prefix.txt")).toBe(false)
    expect(journal(repaired.jobID).filter((action: any) => action.status === "completed" &&
      action.settlement.result.type === "error")).toHaveLength(1)
    await approve(repaired.jobID)
    expect((await wait(repaired.jobID, "completed")).usage.modelCalls).toBe(3)
    expect(await readFile(path.join(project, "src/open.txt"), "utf8")).toBe("repaired\n")
    expect(await exists("repair-prefix.txt")).toBe(true)

    for (const task of ["DENIED", "PROTECTED", "LINK", "ESCAPE", "DUPLICATE"]) {
      const rejected = await submit(task)
      expect((await wait(rejected.jobID, "blocked")).approvals).toHaveLength(0)
      expect(await exists(`${task.toLowerCase()}-prefix.txt`)).toBe(false)
    }
    const partial = await submit("PARTIAL")
    await approve(partial.jobID)
    expect((await wait(partial.jobID, "blocked")).reason).toContain("reconcile")
    expect(await readFile(path.join(project, "prefix.txt"), "utf8")).toBe("created\n")
    expect(await readFile(path.join(project, "exists.txt"), "utf8")).toBe("keep\n")
    expect(journal(partial.jobID)[0].status).toBe("executing")
    runtime.child.kill("SIGTERM"); await finish(runtime.child); runtime = await host()
    await cli(["job", "resume", partial.jobID], false)
    expect(journal(partial.jobID)[0].status).toBe("executing")
    expect(observed.filter((call) => call.task === "PARTIAL")).toHaveLength(1)

    const cancelled = await submit("CANCEL"), cancelApproval = await wait(cancelled.jobID, "waiting_approval")
    await cli(["job", "cancel", cancelled.jobID, "--reason", "Fixture cancellation"])
    await cli(["job", "approve", cancelled.jobID, cancelApproval.approvals[0].id], false)
    expect(await exists("cancel.txt")).toBe(false)
    const stale = await submit("STALE")
    const staleApproval = await wait(stale.jobID, "waiting_approval")
    await writeFile(path.join(project, "external-change.txt"), "external")
    await cli(["job", "approve", stale.jobID, staleApproval.approvals[0].id])
    expect((await wait(stale.jobID, "blocked")).reason).toContain("workspace changed")
    expect(await exists("stale.txt")).toBe(false)

    definition.name = "Write without read"
    definition.permissions = { unmatched: "deny", rules: [{ id: "write", type: "filesystem", effect: "allow",
      root: "workspace", paths: ["**"], access: ["write"] }] }
    await writeFile(profileFile, JSON.stringify(definition))
    const writeOnly = await cli(["profile", "import", profileFile, "--apply"])
    for (const task of ["WRITE_ONLY", "PATCH_WRITE_ONLY"]) {
      const deniedRead = await submit(task, writeOnly.profile.id)
      expect((await wait(deniedRead.jobID, "blocked")).approvals).toHaveLength(0)
    }
    expect(await exists("write-only-prefix.txt")).toBe(false)
    expect(await readFile(path.join(project, "src/open.txt"), "utf8")).toBe("repaired\n")
    expect(errors).toEqual([])
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill("SIGTERM")
    await Promise.all(children.map(finish)); provider.stop(true)
    await rm(home, { recursive: true, force: true })
  }
}, 180_000)
