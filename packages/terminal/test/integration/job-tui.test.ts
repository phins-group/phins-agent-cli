/** Real PTY workflow with isolated configuration and a scripted local provider. */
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
  const deadline = Date.now() + 25_000
  while (Date.now() < deadline) {
    const value = await read()
    if (value !== undefined) return value
    await Bun.sleep(40)
  }
  throw new Error(`Timed out: ${label}`)
}

test.skipIf(process.platform !== "darwin")("TUI selects a profile, reviews a durable approval and closes without cancelling the job", async () => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "phins-job-tui-")))
  const project = path.join(home, "project"), children: Bun.Subprocess[] = []
  const nebius = JSON.parse(await readFile(path.resolve(import.meta.dir, "../../../../configs/nebius.example.json"), "utf8"))
  const env = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), TERM: "xterm-256color",
    PHINS_TEST_HOME: home, PHINS_TEST_MANAGED_CONFIG_DIR: path.join(home, "managed"),
    PHINS_CONFIG_DIR: path.join(home, "config"), PHINS_CONFIG: path.join(home, "provider.json"),
    PHINS_DB: path.join(home, "jobs.db"), PHINS_CHANNEL: "local",
    PHINS_DISABLE_MODELS_FETCH: "true", PHINS_DISABLE_AUTOUPDATE: "true", PHINS_REDUCED_MOTION: "true",
    PHINS_MODELS_PATH: path.join(home, "models.json"), NEBIUS_API_KEY: "tui-fixture-not-a-credential" }
  let calls = 0, finishResponse!: () => void
  const responseGate = new Promise<void>((resolve) => { finishResponse = resolve })
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as { messages: { role: string }[] }
    const complete = body.messages.some((message) => message.role === "tool")
    calls++
    if (complete) await responseGate
    const delta = complete ? { content: "TUI background task finished" } :
      { tool_calls: [{ index: 0, id: "write_tui", type: "function", function: { name: "write",
        arguments: JSON.stringify({ path: "tui-result.txt", content: "TUI approved\n" }) } }] }
    return new Response([
      { choices: [{ delta: { role: "assistant" }, finish_reason: null }] },
      { choices: [{ delta, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: complete ? "stop" : "tool_calls" }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } },
    ].map((item) => `data: ${JSON.stringify({ id: "fixture", ...item })}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } })
  } })
  try {
    await mkdir(project)
    await writeFile(env.PHINS_MODELS_PATH, "{}")
    await writeFile(env.PHINS_CONFIG, JSON.stringify({ ...nebius, snapshots: false,
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      providers: { nebius: { ...nebius.providers.nebius, api: { ...nebius.providers.nebius.api, url: `${provider.url}v1` } } } }))
    const host = Bun.spawn(command(["agent-host", "--directory", project, "--nonce", randomUUID()]), {
      cwd: project, env, stdin: "ignore", stdout: "ignore", stderr: "pipe",
    })
    children.push(host)
    const hostErrors = new Response(host.stderr).text()
    const registration = await until(async () => {
      if (host.exitCode !== null) throw new Error(await hostErrors)
      return readFile(path.join(home, ".phins/state/agents", `${createHash("sha256").update(project).digest("hex")}.json`), "utf8")
        .then((raw) => JSON.parse(raw) as { id: string; url: string; password: string }).catch(() => undefined)
    }, "host")
    const headers = { authorization: `Basic ${Buffer.from(`phins:${registration.password}`).toString("base64")}`,
      "x-phins-service-generation": registration.id }
    let screen = ""
    const decoder = new TextDecoder()
    const tui = Bun.spawn(command([project]), { cwd: project, env,
      terminal: { cols: 120, rows: 40, data(_terminal, bytes) { screen += decoder.decode(bytes, { stream: true }) } } })
    children.push(tui)
    let width = 120, redrawAfter = 0
    const shown = (label: string) => until(async () => {
      if (Bun.stripANSI(screen).includes(label)) return true
      // PTY output contains cursor-addressed deltas, not complete text frames.
      // Ask the real renderer for a full frame rather than interpreting deltas as lines.
      if (Date.now() >= redrawAfter) {
        width = width === 120 ? 121 : 120
        tui.terminal!.resize(width, 40)
        redrawAfter = Date.now() + 250
      }
      return undefined
    }, `TUI ${label}`).catch((error) => { throw new Error(`${error.message}\n${Bun.stripANSI(screen).slice(-6000)}`) })
    await shown("Ask Phins")
    tui.terminal!.write("/profile")
    await shown("Manage permission profiles")
    tui.terminal!.write("\r")
    await shown("Permission profiles")
    await shown("Inspect workspace")
    tui.terminal!.write("Inspect")
    await Bun.sleep(100)
    tui.terminal!.write("\r")
    await shown("View permissions")
    expect(screen).toContain("Calls 100")
    tui.terminal!.write("\r")
    await shown("Profile permissions")
    expect(screen).toContain("workspace-read")
    tui.terminal!.write("\r")
    await Bun.sleep(150)
    tui.terminal!.write("\u001b[B\u001b[B\r")
    await shown("Name the profile copy")
    tui.terminal!.write("\r")
    await shown("Rename profile")
    tui.terminal!.write("\u001b[B\r")
    await shown("default · r1")
    const selected = await fetch(`${registration.url}/api/profile-default`, { headers })
      .then((response) => response.json()) as { profileID: string; revision: number }
    const copy = await fetch(`${registration.url}/api/profile/${selected.profileID}`, { headers })
      .then((response) => response.json()) as { profile: { name: string; source: string }; revision: { revision: number } }
    expect(copy.profile).toMatchObject({ name: "Inspect workspace copy", source: "user" })
    expect(selected.revision).toBe(copy.revision.revision)
    tui.terminal!.write("\u001b")
    await Bun.sleep(150)
    tui.terminal!.write("/job")
    await shown("Start background job")
    tui.terminal!.write("\r")
    await shown("Choose a permission profile")
    await shown("workspace default · revision 1")
    tui.terminal!.write("\r")
    await shown("Task · Inspect workspace copy")
    tui.terminal!.write("Write the TUI fixture file\r")
    await shown("Acceptance check")
    tui.terminal!.write("\r")
    await shown("Start in background")
    expect(screen).toContain("Process network: denied")
    tui.terminal!.write("\r")
    await shown("Review permission: write")
    expect(await Bun.file(path.join(project, "tui-result.txt")).exists()).toBe(false)
    tui.terminal!.write("\r")
    await shown("Review one action")
    expect(screen).toContain("tui-result.txt")
    expect(screen).toContain("Approve once and continue")
    tui.terminal!.write("\r")
    await until(async () => calls === 2 ? true : undefined, "approved action and continuation")
    expect(await readFile(path.join(project, "tui-result.txt"), "utf8")).toBe("TUI approved\n")
    tui.terminal!.write("\u001b")
    await Bun.sleep(150)
    tui.terminal!.write("\u0004")
    await until(async () => tui.exitCode !== null ? true : undefined, "TUI exit")
    expect(await tui.exited).toBe(0)
    // The second provider turn is still in flight when the UI lease closes.
    finishResponse()
    const job = await until(async () => {
      const jobs = await fetch(`${registration.url}/api/job`, { headers }).then((response) => response.json()) as { id: string }[]
      if (jobs.length !== 1) return
      const state = await fetch(`${registration.url}/api/job/${jobs[0]!.id}/execution`, { headers })
        .then((response) => response.json()) as { status: string; usage: { modelCalls: number }; approvals: { decision: string }[] }
      if (["blocked", "failed", "cancelled"].includes(state.status)) throw new Error(JSON.stringify(state))
      return state.status === "completed" ? state : undefined
    }, "background completion after TUI exit")
    expect(job.usage.modelCalls).toBe(2)
    expect(job.approvals.map((request) => request.decision)).toEqual(["allow"])
    expect(screen).not.toContain(registration.password)
    expect(screen).not.toContain(env.NEBIUS_API_KEY)
    using db = new Database(env.PHINS_DB, { readonly: true })
    expect(db.query("SELECT count(*) AS count FROM job_action WHERE status = 'completed'").get()).toEqual({ count: 1 })
  } finally {
    finishResponse()
    for (const child of children) if (child.exitCode === null) child.kill("SIGTERM")
    await Promise.all(children.map(async (child) => {
      const timer = setTimeout(() => child.kill("SIGKILL"), 3000)
      try { await child.exited } finally { clearTimeout(timer); child.terminal?.close() }
    }))
    provider.stop(true)
    await rm(home, { recursive: true, force: true })
  }
}, 120_000)
