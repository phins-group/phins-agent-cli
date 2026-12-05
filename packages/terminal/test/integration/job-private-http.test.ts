/** Real private-network GETs through durable CLI jobs; isolated fixture network only. */
import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { createHash, randomUUID } from "node:crypto"
import { createServer } from "node:http"
import type { Socket } from "node:net"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const hostname = "phins-private-http.invalid" // Explicit /etc/hosts entry in the isolated qualification container.
const entry = path.resolve(import.meta.dir, "../../src/index.ts")
const command = (args: string[]) => process.env.PHINS_TEST_CLI_BINARY
  ? [process.env.PHINS_TEST_CLI_BINARY, ...args] : [process.execPath, entry, ...args]
async function until<T>(read: (signal: AbortSignal) => Promise<T | undefined>, label: string) {
  const signal = AbortSignal.timeout(30_000)
  while (!signal.aborted) { const value = await read(signal); if (value !== undefined) return value; await Bun.sleep(50) }
  throw new Error(`Timed out: ${label}`)
}

for (const { address, ipv6 } of [
  { address: process.env.PHINS_TEST_PRIVATE_HTTP_ADDRESS, ipv6: false },
  { address: process.env.PHINS_TEST_PRIVATE_HTTP_IPV6_ADDRESS, ipv6: true },
]) test.skipIf(!address || !["darwin", "linux"].includes(process.platform))(
  `private HTTP ${ipv6 ? "IPv6" : "IPv4"} jobs pin grants across approval/restart, deny wider targets and cancel sockets`, async () => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "phins-job-private-http-")))
  const project = path.join(home, "project"), children: Bun.Subprocess[] = [], errors: string[] = []
  const sockets = new Set<Socket>(), seen: { url: string; host?: string; auth?: string; cookie?: string }[] = []
  let hangingClosed = false
  const web = createServer((request, response) => {
    seen.push({ url: request.url!, host: request.headers.host, auth: request.headers.authorization, cookie: request.headers.cookie })
    if (request.url === "/docs/redirect") { response.writeHead(302, { location: "/unexpected" }); response.end(); return }
    response.writeHead(200, { "content-type": "text/plain" })
    if (request.url === "/docs/hang") {
      response.write("waiting"); request.socket.once("close", () => { hangingClosed = true }); return
    }
    response.end("PRIVATE-FIXTURE-CONTENT")
  }).on("connection", (socket) => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)) })
  await new Promise<void>((accept, reject) => { web.once("error", reject); web.listen(0, address, accept) })
  const port = (web.address() as { port: number }).port
  const origin = `http://${hostname}:${port}`
  const literal = `http://${ipv6 ? `[${address}]` : address}:${port}/docs/page`
  const paths: Record<string, string> = { ALLOW: "/docs/page", DENY: "/docs/secret", REDIRECT: "/docs/redirect",
    WRONG_CIDR: "/docs/page", UNMATCHED: "/unmatched", CANCEL: "/docs/hang" }
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    try {
      const body = await request.json() as { messages: { role: string; content: unknown }[]; tools: { function: { name: string } }[] }
      expect(body.tools.some((tool) => tool.function.name === "webfetch")).toBe(true)
      const task = String(body.messages.find((message) => message.role === "user")?.content)
      const outputs = body.messages.filter((message) => message.role === "tool")
      const tool = outputs.length === 0
      if (!tool) expect(JSON.stringify(outputs)).toContain("PRIVATE-FIXTURE-CONTENT")
      const delta = tool ? { tool_calls: [{ index: 0, id: "fetch_once", type: "function", function: {
        name: "webfetch", arguments: JSON.stringify({ url: task === "UNMATCHED_LITERAL" ? literal : origin + paths[task], format: "text", timeout: 30 }),
      } }] } : { content: "Fixture complete" }
      return new Response([
        { choices: [{ delta: { role: "assistant" }, finish_reason: null }] },
        { choices: [{ delta, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] },
      ].map((part) => `data: ${JSON.stringify({ id: "fixture", ...part })}\n\n`).join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } })
    } catch (error) { errors.push(String(error)); return Response.json({ error: { message: "Fixture failed" } }, { status: 400 }) }
  } })
  const env = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), TERM: "dumb", PHINS_TEST_HOME: home,
    PHINS_TEST_MANAGED_CONFIG_DIR: path.join(home, "managed"), PHINS_CONFIG_DIR: path.join(home, "config"),
    PHINS_CONFIG: path.join(home, "provider.json"), PHINS_DB: path.join(home, "jobs.db"), PHINS_CHANNEL: "local",
    PHINS_DISABLE_MODELS_FETCH: "true", PHINS_DISABLE_AUTOUPDATE: "true", PHINS_MODELS_PATH: path.join(home, "models.json"),
    NEBIUS_API_KEY: "fixture-never-forwarded", PHINS_SAFE_MODE: "0", PHINS_CODING_WORKFLOW: "0" }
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
    expect(code, `${args.join(" ")}\n${stdout}\n${stderr}\n${errors.join("\n")}`).toBe(0)
    return JSON.parse(stdout)
  }
  const host = async () => {
    const proc = spawn(["agent-host", "--directory", project, "--nonce", randomUUID()])
    const registration = await until(async (signal) => {
      if (proc.child.exitCode !== null) throw new Error(await proc.stderr)
      const value = await readFile(path.join(home, ".phins/state/agents", `${createHash("sha256").update(project).digest("hex")}.json`),
        { encoding: "utf8", signal }).then((raw) => JSON.parse(raw) as { id: string; pid: number; url: string; password: string }).catch(() => undefined)
      return value?.pid === proc.child.pid ? value : undefined
    }, "host registration")
    return { ...proc, registration, headers: { authorization: `Basic ${Buffer.from(`phins:${registration.password}`).toString("base64")}`,
      "x-phins-service-generation": registration.id } }
  }
  const stored = (id: string) => {
    using db = new Database(env.PHINS_DB, { readonly: true })
    return JSON.parse((db.query("SELECT state_json FROM job_execution WHERE job_id = ?").get(id) as { state_json: string }).state_json)
  }
  try {
    await mkdir(project)
    await writeFile(env.PHINS_MODELS_PATH, "{}")
    const config = JSON.parse(await readFile(path.resolve(import.meta.dir, "../../../../configs/nebius.example.json"), "utf8"))
    await writeFile(env.PHINS_CONFIG, JSON.stringify({ ...config, snapshots: false,
      permissions: [{ action: "*", resource: "*", effect: "allow" }, { action: "webfetch", resource: "*", effect: "ask" }],
      providers: { nebius: { ...config.providers.nebius, api: { ...config.providers.nebius.api, url: `${provider.url}v1` } } } }))
    let runtime = await host()
    const wait = (id: string, desired: string) => until(async (signal) => {
      const response = await fetch(`${runtime.registration.url}/api/job/${id}/execution`, { headers: runtime.headers, signal })
      expect(response.status).toBe(200)
      const state = await response.json() as any
      if (state.status === desired && stored(id).owner === null) return state
      if (["blocked", "failed"].includes(state.status) && desired !== state.status) throw new Error(JSON.stringify(state))
      return undefined
    }, desired)
    const document = await cli(["profile", "export", "builtin.inspect"])
    document.schemaVersion = ipv6 ? 7 : 6; document.name = "Private fixture HTTP"
    document.execution.processFilesystem = "read-only"
    const grant = { id: "docs", type: "http", effect: "allow", method: "GET", origin,
      pathPrefix: "/docs", addressSpace: "private", cidrs: [`${address}/${ipv6 ? 128 : 32}`],
      ...(ipv6 ? { addressFamily: "ipv6" } : {}) }
    document.permissions.rules.push(grant, { ...grant, id: "secret", effect: "deny", pathPrefix: "/docs/secret" })
    const file = path.join(home, "profile.json")
    await writeFile(file, JSON.stringify(document))
    const profile = await cli(["profile", "import", file, "--apply"])
    const submit = (task: string, revision = 1) => cli(["job", "run", task, "--name", task,
      "--profile", profile.profile.id, "--revision", String(revision)])
    const approve = async (id: string) => {
      const state = await wait(id, "waiting_approval"), approval = state.approvals.find((item: any) => item.decision === "pending")
      expect(approval.tool).toBe("webfetch")
      await cli(["job", "approve", id, approval.id, "--digest", approval.digest])
      return approval
    }
    const allowed = await submit("ALLOW")
    await wait(allowed.jobID, "waiting_approval")
    expect(seen).toHaveLength(0)
    // Revise the template while the old grant waits. Only a new job may use the new CIDR.
    const excluded = ipv6 ? "fd99::/16" : address!.startsWith("10.") ? "192.168.254.0/24" : "10.254.0.0/16"
    const changed = { ...document, permissions: { ...document.permissions,
      rules: document.permissions.rules.map((rule: any) => rule.type === "http" ? { ...rule, cidrs: [excluded] } : rule) } }
    await writeFile(file, JSON.stringify(changed))
    await cli(["profile", "revise", profile.profile.id, "--file", file, "--expected-version", String(profile.profile.version)])
    runtime.child.kill("SIGTERM"); await finish(runtime.child); runtime = await host()
    const reviewed = await approve(allowed.jobID)
    const completed = await wait(allowed.jobID, "completed")
    expect(completed.usage.modelCalls).toBe(2)
    await cli(["job", "approve", allowed.jobID, reviewed.id, "--digest", reviewed.digest])
    expect(seen.map((item) => item.url)).toEqual(["/docs/page"])
    for (const task of ["DENY", "WRONG_CIDR", "UNMATCHED", "UNMATCHED_LITERAL", "REDIRECT"]) {
      const job = await submit(task, task === "WRONG_CIDR" ? 2 : 1)
      if (task !== "DENY") await approve(job.jobID)
      const blocked = await wait(job.jobID, "blocked")
      expect(blocked.usage.modelCalls).toBe(1)
      if (task === "DENY") expect(blocked.approvals).toHaveLength(0)
    }
    expect(seen.map((item) => item.url)).toEqual(["/docs/page", "/docs/redirect"])
    const cancelled = await submit("CANCEL")
    await approve(cancelled.jobID)
    await until(async () => seen.some((item) => item.url === "/docs/hang") ? true : undefined, "active HTTP request")
    await cli(["job", "cancel", cancelled.jobID, "--reason", "Stop private fixture request"])
    await wait(cancelled.jobID, "cancelled")
    await until(async () => hangingClosed ? true : undefined, "HTTP socket closed")
    expect(seen.every((item) => item.host === new URL(origin).host && !item.auth && !item.cookie)).toBe(true)
    expect(errors).toEqual([])
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill("SIGTERM")
    await Promise.all(children.map(finish))
    provider.stop(true)
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((accept) => web.close(() => accept()))
    await rm(home, { recursive: true, force: true })
  }
}, 180_000)
