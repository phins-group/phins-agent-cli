/** MCP connectors through the real CLI: env-referenced secrets, and routine jobs that see only the MCP tools they were granted. */
import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { removeHostHome } from "../shared/host-cleanup"

const entry = path.resolve(import.meta.dir, "../../src/index.ts")
const fixture = path.resolve(import.meta.dir, "../../../engine/test/mcp/fixture-server.mjs")
const command = (args: string[]) => process.env.PHINS_TEST_CLI_BINARY
  ? [process.env.PHINS_TEST_CLI_BINARY, ...args] : [process.execPath, entry, ...args]
const TOKEN = "fixture-token-from-host-env"

test("routine jobs call only granted MCP tools and MCP secrets stay out of config", async () => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "phins-job-mcp-")))
  const project = path.join(home, "project"), control = path.join(home, "mcp.json"), trace = path.join(home, "mcp.jsonl")
  const errors: string[] = []
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    try {
      const body = await request.json() as { messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] }
      const tools = (body.tools ?? []).map((tool) => tool.function.name).filter((name) => name.startsWith("fixture_"))
      const task = JSON.stringify(body.messages.find((message) => message.role === "user")?.content ?? "")
      const outputs = body.messages.filter((message) => message.role === "tool")
      let delta: object = { content: "Fixture complete" }
      if (task.includes("UNGRANTED-RUN")) {
        expect(tools).toEqual([])
        // A model that calls an MCP tool it was not granted gets an error result; the server never sees the call.
        if (outputs.length === 0) delta = { tool_calls: [{ index: 0, id: "mcp_refused", type: "function",
          function: { name: "fixture_echo", arguments: "{}" } }] }
        else expect(JSON.stringify(outputs)).not.toContain("fixture result")
      }
      else if (task.includes("GRANTED-RUN")) {
        expect(tools).toEqual(["fixture_env"])
        if (outputs.length === 0) delta = { tool_calls: [{ index: 0, id: "mcp_once", type: "function",
          function: { name: "fixture_env", arguments: "{}" } }] }
        else expect(JSON.stringify(outputs)).toContain(TOKEN)
      }
      const call = "tool_calls" in delta
      return new Response([
        { choices: [{ delta: { role: "assistant" }, finish_reason: null }] },
        { choices: [{ delta, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: call ? "tool_calls" : "stop" }] },
      ].map((part) => `data: ${JSON.stringify({ id: "fixture", ...part })}\n\n`).join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } })
    } catch (error) { errors.push(String(error)); return Response.json({ error: { message: "Fixture failed" } }, { status: 400 }) }
  } })
  const env = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), TERM: "dumb", PHINS_TEST_HOME: home,
    PHINS_TEST_MANAGED_CONFIG_DIR: path.join(home, "managed"), PHINS_CONFIG_DIR: path.join(home, "config"),
    PHINS_CONFIG: path.join(home, "provider.json"), PHINS_DB: path.join(home, "phins.db"), PHINS_CHANNEL: "local",
    PHINS_DISABLE_MODELS_FETCH: "true", PHINS_DISABLE_AUTOUPDATE: "true", PHINS_MODELS_PATH: path.join(home, "models.json"),
    NEBIUS_API_KEY: "fixture-never-forwarded", PHINS_CODING_WORKFLOW: "0", PHINS_AGENT_IDLE_TIMEOUT_SECONDS: "2",
    PHINS_TEST_FIXTURE_TOKEN: TOKEN }
  const cli = async (args: string[]) => {
    const child = Bun.spawn(command([...args, "--project", project]), { cwd: project, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000)
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    clearTimeout(timer)
    expect(code, `${args.join(" ")}\n${stderr}\n${stdout}\n${errors.join("\n")}`).toBe(0)
    return JSON.parse(stdout)
  }
  const calls = async () => (await readFile(trace, "utf8").catch(() => "")).split("\n").filter(Boolean)
    .map((line) => JSON.parse(line)).filter((row) => row.method === "tools/call").map((row) => row.params.name)
  const settle = async (id: string) => {
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
      const [run] = await cli(["routine", "history", id])
      if (run?.outcome) return run
      await Bun.sleep(250)
    }
    throw new Error("Routine run did not settle")
  }
  try {
    await mkdir(project)
    await writeFile(env.PHINS_MODELS_PATH, "{}")
    await writeFile(control, JSON.stringify({ tools: ["echo", "notes", "env"].map((name) => ({ name, inputSchema: { type: "object" } })) }))
    const config = JSON.parse(await readFile(path.resolve(import.meta.dir, "../../../../configs/nebius.example.json"), "utf8"))
    await writeFile(env.PHINS_CONFIG, JSON.stringify({ ...config, snapshots: false,
      permissions: [{ action: "*", resource: "*", effect: "allow" }, { action: "external_directory", resource: "*", effect: "deny" }],
      providers: { nebius: { ...config.providers.nebius, api: { ...config.providers.nebius.api, url: `${provider.url}v1` } } } }))

    const added = await cli(["mcp", "add", "fixture", process.execPath, fixture, control, trace, "--env", "FIXTURE_ENV=PHINS_TEST_FIXTURE_TOKEN"])
    const stored = await readFile(added.file, "utf8")
    expect(stored).toContain("{env:PHINS_TEST_FIXTURE_TOKEN}")
    expect(stored).not.toContain(TOKEN)
    expect(await cli(["mcp", "list"])).toEqual({ fixture: { status: "connected", tools: ["fixture_echo", "fixture_notes", "fixture_env"] } })

    await cli(["profile", "default", "builtin.inspect", "--revision", "1"])
    const granted = await cli(["routine", "create", "GRANTED-RUN: read the token", "--name", "Granted", "--max-cost", "0.05", "--mcp-tools", "fixture_env"])
    expect(granted.mcpTools).toEqual(["fixture_env"])
    await cli(["routine", "approve", granted.id])
    await cli(["routine", "run", granted.id])
    expect((await settle(granted.id)).outcome).toStartWith("completed")
    expect(await calls()).toEqual(["env"])

    const ungranted = await cli(["routine", "create", "UNGRANTED-RUN: nothing", "--name", "Ungranted", "--max-cost", "0.05"])
    await cli(["routine", "approve", ungranted.id])
    await cli(["routine", "run", ungranted.id])
    expect((await settle(ungranted.id)).outcome).toStartWith("completed")
    expect(await calls()).toEqual(["env"])
    expect(errors).toEqual([])

    await cli(["mcp", "remove", "fixture"])
    expect(await readFile(added.file, "utf8")).not.toContain("fixture")
  } finally {
    provider.stop(true)
    await removeHostHome(home, project)
  }
}, 240_000)
