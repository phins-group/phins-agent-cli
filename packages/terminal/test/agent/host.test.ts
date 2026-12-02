import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { createHash, randomUUID } from "node:crypto"
import { link, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { createConnection } from "node:net"
import os from "node:os"
import path from "node:path"
import type { SessionSnapshotResponse } from "@phins/engine/transport/client/generated/types.gen"
import type { PermissionProfile } from "@phins/engine/contracts/security/profile"
import { digest } from "@phins/engine/security/profiles/codec"

async function withHost(
  check: (host: {
    home: string
    directory: string
    url: string
    headers: Record<string, string>
    exited: Promise<number>
    request: (
      pathname: string,
      body?: object,
      clientID?: string,
      extra?: Record<string, string>,
    ) => Promise<Response>
  }) => Promise<void>,
  setup?: (home: string) => Promise<Record<string, string> | void>,
  options?: { home: string; binary?: string },
) {
  const home = options?.home ?? await realpath(await mkdtemp(path.join(os.tmpdir(), "phins-host-fence-")))
  const environment = await setup?.(home)
  const directory = environment?.PHINS_LOCAL_PROJECT_ROOT ?? home
  const nonce = randomUUID()
  const binary = options ? options.binary : process.env.PHINS_CONTRACT_BINARY
  const child = Bun.spawn([
    ...(binary ? [binary] : [process.execPath, path.resolve(import.meta.dir, "../../src/index.ts")]),
    "agent-host", "--directory", directory, "--nonce", nonce,
  ], {
    cwd: home,
    env: {
      PATH: process.env.PATH,
      PHINS_TEST_HOME: home,
      PHINS_DB: path.join(home, "runtime.db"),
      PHINS_DISABLE_MODELS_FETCH: "true",
      PHINS_MODELS_PATH: path.resolve(
        import.meta.dir, "../../../engine/test/plugin/fixtures/models-dev.json",
      ),
      ...environment,
    },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  })
  const stderr = new Response(child.stderr).text()
  try {
    const reader = child.stdout.getReader()
    const ready = await Promise.race([
      (async () => {
        const decoder = new TextDecoder()
        let line = ""
        while (line.length <= 8192) {
          const { value, done } = await reader.read()
          if (done) throw new Error(`QA host exited ${await child.exited}: ${line}\n${await stderr}`)
          line += decoder.decode(value, { stream: true })
          const ready = line.split("\n").slice(0, -1).find((item) => item.startsWith('{"kind":"phins-agent-ready"'))
          if (ready) return JSON.parse(ready)
        }
        throw new Error("Unexpected QA host output exceeded the startup bound")
      })(),
      Bun.sleep(15_000).then(() => { throw new Error("QA host not ready") }),
    ])
    expect(ready.nonce).toBe(nonce)
    expect(ready.directory).toBe(directory)
    const key = createHash("sha256").update(directory).digest("hex")
    const registration = JSON.parse(await readFile(
      path.join(home, ".phins/state/agents", `${key}.json`), "utf8",
    ))
    const headers = {
      authorization: `Basic ${Buffer.from(`phins:${registration.password}`).toString("base64")}`,
      "x-phins-service-generation": registration.id,
      "content-type": "application/json",
    }
    await check({
      home, directory, url: registration.url, headers, exited: child.exited,
      request: (pathname, body, clientID, extra) => fetch(registration.url + pathname, {
        method: body ? "POST" : "GET",
        headers: {
          ...headers, ...extra,
          ...(clientID ? { "x-phins-agent-client": clientID } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(3000),
      }),
    })
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM")
    await child.exited
    await stderr
    if (!options) await rm(home, { recursive: true, force: true })
  }
}

const baselineBinary = process.env.PHINS_CONTRACT_BASELINE_BINARY
test.skipIf(!baselineBinary)("candidate reopens SQLite from the pinned Orbit binary", async () => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "phins-orbit-upgrade-")))
  const candidateBinary = process.env.PHINS_CONTRACT_CANDIDATE_BINARY
  const inputID = "msg_orbit_continue_upgrade_fixture"
  const prompt = { text: "Giữ nguyên bản nháp kiểm thử." }
  let sessionID = ""
  let admission: unknown
  let previousGeneration = ""
  try {
    await withHost(async ({ request, directory, headers }) => {
      previousGeneration = headers["x-phins-service-generation"]!
      const owner = await (await request("/api/agent/client/open", { kind: "headless" })).json()
      const created = await request("/api/session", { location: { directory }, title: "Orbit upgrade" }, owner.clientID)
      expect(created.status).toBe(200)
      sessionID = (await created.json()).data.id
      const submitted = await request(`/api/session/${sessionID}/prompt`,
        { id: inputID, prompt, resume: false }, owner.clientID)
      expect(submitted.status).toBe(200)
      admission = (await submitted.json()).data
      expect(admission).toMatchObject({ id: inputID, prompt })
    }, undefined, { home, binary: baselineBinary })

    await withHost(async ({ request, headers }) => {
      const generation = headers["x-phins-service-generation"]!
      expect(generation).not.toBe(previousGeneration)
      const base = `/api/session/${sessionID}`
      const session = await request(base)
      expect(session.status).toBe(200)
      expect((await session.json()).data).toMatchObject({ id: sessionID, title: "Orbit upgrade" })
      expect((await request(`${base}/snapshot?view=activity&generation=${previousGeneration}`)).status).toBe(409)
      const recovered = await request(`${base}/input/${inputID}`)
      expect(recovered.status).toBe(200)
      expect((await recovered.json()).data).toEqual(admission)
    }, undefined, { home, binary: candidateBinary })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}, 40_000)

type HostRequest = Parameters<Parameters<typeof withHost>[0]>[0]["request"]

async function replayRun(request: HostRequest,
  base: string, generation: string, after: number) {
  const response = await request(`${base}/event?after=${after}&generation=${generation}`, undefined, undefined,
    { accept: "text/event-stream" })
  expect(response.status).toBe(200)
  expect(response.headers.get("content-type")).toContain("text/event-stream")
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  const events: { seq: number; type: string; data: Record<string, unknown> }[] = []
  let buffer = ""
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) throw new Error("Event stream closed before run settlement")
      buffer += chunk.value
      const frames = buffer.split("\n\n")
      buffer = frames.pop()!
      for (const frame of frames) {
        const line = frame.split("\n").find((line) => line.startsWith("data:"))
        if (!line) continue
        const event = JSON.parse(line.slice(5))
        const seq = event.durable?.seq
        if (seq === undefined) continue
        expect(seq).toBeGreaterThan(events.at(-1)?.seq ?? after)
        events.push({ seq, type: event.type, data: event.data })
        if (event.type === "session.next.run.settled") return events
      }
    }
  } finally {
    await reader.cancel()
  }
}

test.each(["empty", "existing"])("selected project edits %s directories with the local file boundary", async (kind) => {
  const present = kind === "existing"
  const budgetV2 = process.env.PHINS_FIXTURE_BUDGET_V2 === "1"
  const workflowV2 = process.env.PHINS_FIXTURE_WORKFLOW_V2 === "1"
  const started = performance.now()
  const providerStarted = Promise.withResolvers<void>()
  const releaseFirstCall = Promise.withResolvers<void>()
  const calls = [
    present ? { name: "read", args: { path: "src/value.txt" } } : { name: "read", args: { path: "." } },
    ...(workflowV2 ? [
      { name: "write", args: { path: "premature.txt", content: "must be blocked" } },
      { name: "todowrite", args: { todos: [{ content: "Update the fixture", status: "in_progress", priority: "medium" }] } },
    ] : []),
    ...(present ? [{ name: "edit", args: { path: "src/value.txt", oldString: "missing text", newString: "after" } }] : []),
    ...(workflowV2 && present ? [{ name: "read", args: { path: "src/value.txt" } }] : []),
    present ? { name: "edit", args: { path: "src/value.txt", oldString: "before", newString: "after" } }
      : { name: "write", args: { path: "src/value.txt", content: "created" } },
    { name: "read", args: { path: "../outside.txt" } },
    ...(present ? [
      { name: "read", args: { path: "symlink.txt" } },
      { name: "write", args: { path: "symlink.txt", content: "denied" } },
      { name: "write", args: { path: "hardlink.txt", content: "denied" } },
      { name: "read", args: { path: ".env" } },
    ] : []),
  ]
  const failures: unknown[] = [], outputs: string[] = []
  let observedCalls = 0
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    observedCalls++
    try {
      const body = await request.json() as {
        max_tokens?: number
        tools: { function: { name: string } }[]
        messages: { role: string; content: string }[]
      }
      if (budgetV2) expect(body.max_tokens).toBe(512)
      if (workflowV2) {
        expect(JSON.stringify(body.messages)).toContain("Plan the smallest complete change")
        expect(JSON.stringify(body.messages)).toContain("Work in the selected project directory")
      }
      const advertised = body.tools.map(tool => tool.function.name)
      expect(advertised).toContain("read")
      expect(advertised).toContain("edit")
      expect(advertised).not.toContain("bash")
      const results = body.messages.filter(message => message.role === "tool")
      if (present && results.length === 0) {
        providerStarted.resolve()
        await releaseFirstCall.promise
      }
      if (present && results.length === 1)
        expect(body.messages.filter(message => message.content === "Keep the public API")).toHaveLength(1)
      if (results.length) outputs[results.length - 1] = JSON.stringify(results.at(-1)?.content)
      const call = calls[results.length]
      const delta = call ? { tool_calls: [{ index: 0, id: `call_${results.length}`, type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.args) } }] } : { content: "File work finished" }
      return new Response([
        { choices: [{ delta: { role: "assistant" }, finish_reason: null }] },
        { choices: [{ delta, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: call ? "tool_calls" : "stop" }] },
      ].map(data => `data: ${JSON.stringify(data)}\n\n`).join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } })
    } catch (error) {
      failures.push(error)
      return Response.json({}, { status: 400 })
    }
  } })
  try {
    await withHost(async ({ home, directory, headers, request }) => {
      const generation = headers["x-phins-service-generation"]!
      const status = await (await request("/api/agent/status")).json()
      expect(status).toMatchObject({
        protocol: "phins.agent-runtime.v1", id: generation, localProjectEditing: true, targetedSteer: true,
      })
      if (!process.env.PHINS_CONTRACT_BINARY) expect(status).toMatchObject({
        version: "local", contract: 3, capabilities: ["stop-reason-codes", "run-telemetry", "budget-v2", "build-prompt-v2", "coding-workflow-v2"],
      })
      const owner = await (await request("/api/agent/client/open", { kind: "headless" })).json()
      const created = await request("/api/session", { location: { directory } }, owner.clientID)
      expect(created.status).toBe(200)
      const base = "/api/session/" + (await created.json()).data.id
      const input = "msg_orbit_continue_fixture"
      const submitted = { id: input, prompt: { text: "Read and change the fixture" } }
      expect((await request(base)).status).toBe(200)
      expect((await request("/api/skill/inspection?agent=build")).status).toBe(200)
      expect((await request(base + "/prompt", submitted, owner.clientID)).status).toBe(200)
      expect((await (await request(base + "/input/" + input)).json()).data.id).toBe(input)
      expect((await request(base + "/snapshot?view=activity&generation=stale")).status).toBe(409)
      expect((await request(base + "/event?after=0&generation=stale")).status).toBe(409)
      if (present) {
        await Promise.race([providerStarted.promise, Bun.sleep(5000).then(() => { throw new Error("Provider did not start") })])
        try {
          const busy = (await (await request(`${base}/snapshot?limit=48&view=activity&generation=${generation}`)).json()).data
          expect(busy.runState.status).toBe("busy")
          const steer = {
            id: "msg_orbit_steer_fixture", prompt: { text: "Keep the public API" },
            targetRunID: busy.runState.runID, delivery: "steer", resume: false,
          }
          const first = (await (await request(base + "/prompt", steer, owner.clientID)).json()).data
          const duplicate = (await (await request(base + "/prompt", steer, owner.clientID)).json()).data
          expect(first).toMatchObject({ id: steer.id, targetRunID: steer.targetRunID, prompt: steer.prompt })
          expect(duplicate.admittedSeq).toBe(first.admittedSeq)
        } finally {
          releaseFirstCall.resolve()
        }
      }
      let snapshot: SessionSnapshotResponse["data"] | undefined
      const deadline = Date.now() + 15_000
      do {
        snapshot = (await (await request(base + "/snapshot", undefined, owner.clientID)).json()).data
        const run = snapshot?.runState
        if (run?.status === "terminal-failure" || (run?.status === "idle" &&
            JSON.stringify(snapshot?.messages.data)?.includes("File work finished"))) break
        await Bun.sleep(75)
      } while (Date.now() < deadline)
      expect(failures).toEqual([])
      const run = snapshot?.runState
      if (run?.status === "terminal-failure") throw new Error(JSON.stringify(run.error))
      expect(run?.status).toBe("idle")
      expect(JSON.stringify(snapshot?.messages.data)).toContain("File work finished")
      if (present) expect(outputs[0]).toContain("before")
      if (present) expect(outputs[workflowV2 ? 3 : 1]).toContain("oldString")
      if (workflowV2) {
        expect(outputs[1]).toContain("todowrite")
        expect(await Bun.file(path.join(directory, "premature.txt")).exists()).toBe(false)
      }
      expect(await readFile(path.join(directory, "src/value.txt"), "utf8")).toBe(present ? "after" : "created")
      expect(await readFile(path.join(home, "outside.txt"), "utf8")).toBe("outside fixture")
      const firstDenied = (present ? 3 : 2) + (workflowV2 ? present ? 3 : 2 : 0)
      const denied = outputs.slice(firstDenied)
      expect(denied).toHaveLength(calls.length - firstDenied)
      expect(JSON.stringify(denied)).not.toContain("outside fixture")
      expect(JSON.stringify(denied)).not.toContain("private fixture")
      expect(observedCalls).toBe(calls.length + 1)
      const events = await replayRun(request, base, generation, 0)
      const cursor = events.at(-2)!.seq
      expect(await replayRun(request, base, generation, cursor)).toEqual(events.slice(-1))
      const telemetry = events.at(-1)!.data.telemetry
      if (!process.env.PHINS_CONTRACT_BINARY || status.capabilities?.includes("run-telemetry")) {
        expect(telemetry).toEqual({
          modelCalls: observedCalls, editFailures: present ? 1 : 0, compactions: 0,
          maxContextTokens: expect.any(Number), inputTokensCumulative: expect.any(Number),
        })
        const metrics = telemetry as { inputTokensCumulative: number; maxContextTokens: number }
        expect(metrics.maxContextTokens).toBeGreaterThan(0)
        expect(metrics.inputTokensCumulative).toBeGreaterThan(metrics.maxContextTokens)
      }
      if (process.env.PHINS_FIXTURE_EVAL === "1") console.log("PHINS_FIXTURE_RESULT " + JSON.stringify({
        task: `folder-${kind}`, pass: true, runs: 1, continuations: 0, stopReason: "idle",
        modelCallsObserved: observedCalls, telemetry: telemetry ?? null, wallMs: Math.round(performance.now() - started),
      }))
    }, async (home) => {
      const directory = path.join(home, "project"), config = path.join(home, "provider.json")
      await mkdir(directory)
      await writeFile(path.join(home, "outside.txt"), "outside fixture")
      if (present) {
        await mkdir(path.join(directory, "src"))
        await writeFile(path.join(directory, "src/value.txt"), "before")
        await writeFile(path.join(directory, ".env"), "private fixture")
        await symlink(path.join(home, "outside.txt"), path.join(directory, "symlink.txt"))
        await link(path.join(home, "outside.txt"), path.join(directory, "hardlink.txt"))
      }
      await writeFile(config, JSON.stringify({
        model: "orbit/fixture", autoupdate: false, share: "disabled", snapshots: false,
        run_budget: budgetV2
          ? { max_model_calls: 28, max_context_tokens: 32_768, max_output_tokens_total: 4_096, max_duration_ms: 420_000 }
          : { max_turns: 28, max_tokens: 120_000, max_duration_ms: 420_000 },
        agents: { build: { [workflowV2 ? "system_append" : "system"]:
          "Work in the selected project directory. Shell and build commands are unavailable to your file tools." } },
        permissions: [{ action: "*", resource: "*", effect: "deny" },
          ...["read", "edit", "write", "glob", "grep", "todowrite", "todoread"].map(action => ({ action, resource: "*", effect: "allow" }))],
        providers: { orbit: {
          api: { type: "aisdk", package: "@ai-sdk/openai-compatible", url: `${server.url}v1` },
          request: { body: { temperature: 0, ...(budgetV2 ? {} : { max_tokens: 512 }) } },
          models: { fixture: {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            limit: { context: 32768, output: 512 },
          } },
        } },
      }))
      return {
        PHINS_CONFIG: config, PHINS_SAFE_MODE: "1", PHINS_LOCAL_PROJECT_ROOT: directory,
        PHINS_LOCAL_HOME: home, PHINS_CONFIG_DIR: path.join(home, "config"),
        PHINS_DISABLE_PROJECT_CONFIG: "1", PHINS_DISABLE_AUTOUPDATE: "true",
        ...(workflowV2 ? { PHINS_CODING_WORKFLOW_V2: "1" } : {}),
      }
    })
  } finally {
    releaseFirstCall.resolve()
    server.stop(true)
  }
}, 30_000)

test("a pinned interactive profile registers only its tool and enforces the adapter refusal", async () => {
  const capability = "fixture.summary"
  const name = "fixture_summary"
  const definition = {
    schemaVersion: 9,
    permissions: { unmatched: "deny", rules: [], applicationTools: [capability] },
    execution: { sandbox: "required", processNetwork: "deny", environment: "minimal", processFilesystem: "read-only" },
    defaults: {
      limits: { maxModelCalls: 5, maxEstimatedTokens: 10000, maxActiveSeconds: 12, maxElapsedSeconds: 20, maxProcessSeconds: 1 },
      approval: { onRequired: "suspend-job", requestTimeoutSeconds: 1 },
    },
  } satisfies PermissionProfile.Definition
  const profile = { profileID: "assistant.read", revision: 3, digest: digest(definition) }
  const token = "a".repeat(64)
  const skillName = "fixture-report"
  const skillContent = "Include the fixture report code WAREHOUSE-31."
  const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgaPj/HwAEggJ/59habAAAAABJRU5ErkJggg=="
  const calls: unknown[] = []
  const failures: unknown[] = []
  const modelResults: string[] = []
  let allow = true
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      try {
        if (new URL(request.url).pathname === "/tool") {
          expect(request.headers.get("authorization")).toBe(`Bearer ${token}`)
          const body = await request.json() as { capability: string; profile: unknown; input: unknown; callID: string; sessionID: string }
          expect(body.capability).toBe(capability)
          expect(body.profile).toEqual(profile)
          expect(body.input).toEqual({})
          calls.push(body)
          if (!allow) return Response.json({}, { status: 403 })
          allow = false
          return Response.json({ count: 17 })
        }
        const body = await request.json() as {
          tools: { function: { name: string } }[]
          messages: { role: string; content: string }[]
        }
        expect(body.tools.map((tool) => tool.function.name)).toEqual([name])
        expect(JSON.stringify(body.messages)).toContain(skillContent)
        expect(JSON.stringify(body.messages)).toContain(image)
        const results = body.messages.filter((message) => message.role === "tool")
        const step = results.length
        const attempt = step < 3
        if (step) modelResults.push(results.at(-1)!.content)
        const delta = attempt ? { tool_calls: [{ index: 0, id: `call_${step}`, type: "function",
          function: { name, arguments: step === 0 ? '{"site":"unexpected"}' : "{}" } }] }
          : { content: "Verified refusal in the same run" }
        return new Response([
          { choices: [{ delta: { role: "assistant" }, finish_reason: null }] },
          { choices: [{ delta, finish_reason: null }] },
          { choices: [{ delta: {}, finish_reason: attempt ? "tool_calls" : "stop" }] },
        ].map((data) => `data: ${JSON.stringify(data)}\n\n`).join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } })
      } catch (error) {
        failures.push(error)
        return Response.json({}, { status: 400 })
      }
    },
  })
  const setup = async (home: string) => {
    const config = path.join(home, "provider.json")
    await writeFile(config, JSON.stringify({
      model: "fixture/fixture", snapshots: false,
      agents: { build: { system: "Inspect the fixture summary" } },
      permissions: [{ action: "*", resource: "*", effect: "deny" }, { action: name, resource: "*", effect: "allow" },
        { action: "skill", resource: skillName, effect: "allow" }],
      providers: { fixture: {
        api: { type: "aisdk", package: "@ai-sdk/openai-compatible", url: `${server.url}v1` },
        models: { fixture: {
          capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
          limit: { context: 32000, output: 512 },
        } },
      } },
    }), { mode: 0o600 })
    return {
      PHINS_CONFIG: config, PHINS_SAFE_MODE: "1", PHINS_INTERACTIVE_TOKEN: token,
      PHINS_INTERACTIVE_PROFILE: JSON.stringify({
        profile: { ...profile, definition },
        endpoint: `${server.url}tool`,
        tools: [{ id: capability, description: "Read the fixture summary",
          inputSchema: { type: "object", properties: {}, additionalProperties: false } }],
        input: { images: true, skills: [{ name: skillName, description: "Summarize the fixture", content: skillContent }] },
      }),
    }
  }
  try {
    await withHost(async ({ home, request }) => {
      const status = await (await request("/api/agent/status")).json()
      expect(status.profile).toEqual(profile)
      const owner = await (await request("/api/agent/client/open", { kind: "headless" })).json()
      const client = owner.clientID as string
      const created = await (await request("/api/session", { location: { directory: home } }, client)).json()
      const session = created.data.id as string
      const base = `/api/session/${session}`
      for (const endpoint of [`${base}/shell`, `${base}/resume`, `${base}/model`, "/api/job"]) {
        expect((await request(endpoint, {}, client)).status).toBe(403)
      }
      const inspected = await (await request("/api/skill/inspection?agent=build", undefined, client)).json()
      const selected = inspected.data.find((item: { name: string }) => item.name === skillName)
      expect(selected.content).toBe("")
      const { sourceID, fingerprint, permission } = selected.inspection
      expect(permission.effect).toBe("allow")
      const skill = { skill: skillName, selection: { sourceID, fingerprint }, resume: false }
      expect((await request(`${base}/skill`, { ...skill, resume: true }, client)).status).toBe(403)
      const stale = await request(`${base}/skill`, { ...skill, selection: { sourceID, fingerprint: "0".repeat(64) } }, client)
      expect(stale.ok).toBe(false)
      expect((await request(`${base}/skill`, skill, client)).status).toBe(204)
      const file = { name: "count.png", mime: "image/png", uri: image }
      expect((await request(`${base}/prompt`, { prompt: { text: "Read", files: [{ ...file, uri: "https://example.test/count.png" }] } }, client)).status).toBe(403)
      expect((await request(`${base}/prompt`, { prompt: { text: "Read the authorized summary", files: [file] } }, client)).status).toBe(200)
      let snapshot: SessionSnapshotResponse['data'] | undefined
      const deadline = Date.now() + 15_000
      do {
        snapshot = (await (await request(`${base}/snapshot`, undefined, client)).json()).data
        if (snapshot?.runState?.status === "idle" || snapshot?.runState?.status === "terminal-failure") break
        await Bun.sleep(75)
      } while (Date.now() < deadline)
      expect(failures).toEqual([])
      if (snapshot?.runState?.status === "terminal-failure")
        throw new Error(JSON.stringify(snapshot.runState.error))
      expect(snapshot?.runState?.status).toBe("idle")
      expect(calls).toEqual([1, 2].map((step) => ({
        capability, profile, input: {}, sessionID: session, callID: `call_${step}`,
      })))
      expect(modelResults[0]).toContain("Invalid application tool arguments")
      expect(modelResults[1]).toContain('"count":17')
      expect(modelResults[2]).toContain("Application tool was denied")
      expect(JSON.stringify(snapshot?.messages.data)).toContain("Verified refusal in the same run")
    }, setup)
    await expect(withHost(async () => {
      throw new Error("An invalid profile must never open a host")
    }, async (home) => {
      const env = await setup(home)
      const config = JSON.parse(env.PHINS_INTERACTIVE_PROFILE)
      config.profile.digest = `sha256:${"0".repeat(64)}`
      return { ...env, PHINS_INTERACTIVE_PROFILE: JSON.stringify(config) }
    })).rejects.toThrow("Interactive profile digest or version is invalid")
  } finally {
    server.stop(true)
  }
}, 45_000)

test("project scope validates every selector and denies browser/removed clients", () =>
  withHost(async ({ home, url, request }) => {
    const foreign = path.join(home, "foreign")
    const alias = path.join(home, "alias")
    await mkdir(foreign)
    await symlink(home, alias, "dir")
    const preflight = await fetch(url + "/api/session", {
      method: "OPTIONS",
      headers: {
        origin: "tauri://localhost",
        "access-control-request-method": "POST",
        "access-control-request-headers":
          "authorization,content-type,x-phins-service-generation,x-phins-agent-client,x-phins-directory",
      },
    })
    expect(preflight.status).toBe(401)
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull()
    expect((await request("/api/session", undefined, undefined, {
      origin: "tauri://localhost",
    })).status).toBe(403)
    for (const kind of ["desktop", "remote"])
      expect((await request("/api/agent/client/open", { kind })).status).toBe(400)
    const owner = await (await request("/api/agent/client/open", { kind: "headless" }))
      .json() as { clientID: string }
    for (const pathname of ["/api/node/account", "/api/agent/connector/start"])
      expect((await request(pathname, {}, owner.clientID)).status).toBe(404)
    const created = await request("/api/session", {
      location: { directory: alias }, title: "Scope fixture",
    }, owner.clientID, { "x-phins-directory": encodeURIComponent(alias) })
    expect(created.status).toBe(200)
    const session = (await created.json() as {
      data: { id: string; location: { directory: string } }
    }).data
    expect(session.location.directory).toBe(home)
    expect((await request("/api/session", {
      id: session.id, location: { directory: home },
    }, owner.clientID)).status).toBe(200)
    const second = (await (await request("/api/session", {
      location: { directory: home }, title: "Foreign scope fixture",
    }, owner.clientID)).json() as { data: { id: string } }).data
    const database = new Database(path.join(home, "runtime.db"))
    try {
      database.query("UPDATE session SET directory = ? WHERE id = ?")
        .run(foreign, second.id)
    } finally {
      database.close()
    }
    expect((await request("/api/session", {
      id: second.id, location: { directory: home },
    }, owner.clientID)).status).toBe(403)
    for (const query of [
      `location[directory]=${encodeURIComponent(home)}&directory=${encodeURIComponent(foreign)}`,
      `directory=${encodeURIComponent(home)}&directory=${encodeURIComponent(foreign)}`,
      `location[directory]=${encodeURIComponent(home)}&location[directory]=${encodeURIComponent(foreign)}`,
    ]) expect((await request(`/api/session?${query}`)).status).toBe(403)
    for (const value of [foreign, encodeURIComponent(foreign)])
      expect((await request("/api/session", undefined, undefined, {
        "x-phins-directory": value,
      })).status).toBe(403)
    const listed = await request("/api/session", undefined, undefined, {
      "x-phins-directory": encodeURIComponent(alias),
    })
    expect(listed.status).toBe(200)
    const page = await listed.json() as { cursor: { next: string } }
    const cursor = JSON.parse(Buffer.from(page.cursor.next, "base64url").toString())
    for (const scope of [{ directory: foreign }, { directory: undefined }]) {
      const value = Buffer.from(JSON.stringify({ ...cursor, ...scope })).toString("base64url")
      expect((await request(`/api/session?cursor=${encodeURIComponent(value)}`)).status).toBe(403)
    }
    expect((await request(`/api/session?cursor=${encodeURIComponent(page.cursor.next)}`))
      .status).toBe(200)
    expect((await request("/api/session?cursor=not-valid-base64!"))
      .status).not.toBe(200)
    await request("/api/agent/client/close", { background: false }, owner.clientID)
  }), 25_000)

test("a streamed request cannot admit a prompt after its client closes", () =>
  withHost(async ({ home, url, headers, request }) => {
    const owner = await (await request("/api/agent/client/open", { kind: "tui" }))
      .json() as { clientID: string }
    const created = await request("/api/session", {
      location: { directory: home }, title: "Exit fixture",
    }, owner.clientID)
    const session = (await created.json() as { data: { id: string } }).data
    const body = JSON.stringify({ prompt: { text: "must not be admitted" }, resume: false })
    const target = new URL(url)
    const socket = createConnection({ host: target.hostname, port: Number(target.port) })
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", resolve)
        socket.once("error", reject)
      })
      let reply = ""
      const completed = new Promise<string>((resolve, reject) => {
        socket.on("data", (chunk) => { reply += chunk.toString() })
        socket.once("end", () => resolve(reply))
        socket.once("error", reject)
      })
      socket.write([
        `POST /api/session/${session.id}/prompt HTTP/1.1`, `Host: ${target.host}`,
        ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`),
        `x-phins-agent-client: ${owner.clientID}`,
        `Content-Length: ${Buffer.byteLength(body)}`, "Connection: close", "", body.slice(0, 5),
      ].join("\r\n"))
      await Bun.sleep(20)
      expect((await request("/api/agent/client/close", { background: false }, owner.clientID))
        .status).toBe(200)
      socket.write(body.slice(5))
      const response = await Promise.race([
        completed,
        Bun.sleep(3000).then(() => { throw new Error("streamed request not settled") }),
      ])
      expect(response).toStartWith("HTTP/1.1 409 ")
      expect(response).toContain("mất kết nối")
      const status = await (await request("/api/agent/status")).json() as { owners: unknown[] }
      expect(status.owners).toEqual([])
      const snapshot = await (await request(`/api/session/${session.id}/snapshot`))
        .json() as { data: { messages: { data: unknown[] } } }
      expect(snapshot.data.messages.data).toEqual([])
    } finally {
      socket.destroy()
    }
  }), 25_000)

test("activity snapshots bound large tool logs and keep the result and input anchor", () =>
  withHost(async ({ home, headers, request }) => {
    const lease = (await (await request("/api/agent/client/open", { kind: "headless" })).json() as { clientID: string }).clientID
    const session = (await (await request("/api/session", {
      location: { directory: home },
      title: "Activity fixture",
    }, lease)).json() as { data: { id: string } }).data.id
    const now = Date.now()
    const database = new Database(path.join(home, "runtime.db"))
    try {
      const insert = database.query(
        "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      insert.run("msg_activity_request", session, "user", 1, now, now,
        JSON.stringify({ id: "msg_activity_request", type: "user", text: "Giữ bản sửa", time: { created: now } }))
      for (let seq = 2; seq < 7; seq++) {
        const id = `msg_activity_shell_${seq}`
        insert.run(id, session, "shell", seq, now, now, JSON.stringify({
          id, type: "shell", callID: id, command: "fixture test",
          output: "TAP version 13\n" + "X".repeat(600_000) + "\nCommand exited with code 0.\n",
          time: { created: now, completed: now },
        }))
      }
    } finally {
      database.close()
    }
    const pathForSession = `/api/session/${session}/snapshot?limit=48&generation=${headers["x-phins-service-generation"]}`
    const activity = await request(pathForSession + "&view=activity", undefined, lease)
    expect(activity.status).toBe(200)
    const json = await activity.text()
    expect(Buffer.byteLength(json)).toBeLessThan(100_000)
    expect(json).toContain("msg_activity_request")
    expect(json).toContain("Command exited with code 0.")
    const full = await request(pathForSession, undefined, lease)
    expect(Buffer.byteLength(await full.text())).toBeGreaterThan(2_000_000)
  }), 25_000)

test("exact-client close retries ACK without restoring work or background permission", () =>
  withHost(async ({ home, request }) => {
    const owner = await (await request("/api/agent/client/open", { kind: "tui" }))
      .json() as { clientID: string }
    const observer = await (await request("/api/agent/client/open", { kind: "headless" }))
      .json() as { clientID: string }
    expect((await request("/api/session", {
      location: { directory: home }, title: "Surviving owner",
    }, observer.clientID)).status).toBe(200)
    for (const background of [false, false, true])
      expect((await request("/api/agent/client/close", { background }, owner.clientID))
        .status).toBe(200)
    for (const [action, body] of [
      ["heartbeat", {}], ["background", { confirmed: true }],
    ] as const)
      expect((await request(`/api/agent/client/${action}`, body, owner.clientID))
        .status).toBe(409)
    expect((await request("/api/session", {
      location: { directory: home }, title: "Must not be admitted",
    }, owner.clientID)).status).toBe(409)
    expect((await request("/api/agent/client/close", {}, owner.clientID)).status)
      .toBe(400)
    expect((await request("/api/agent/client/close", { background: false })).status)
      .toBe(401)
    const status = await (await request("/api/agent/status")).json() as { owners: unknown[] }
    expect(status.owners).toEqual([])
    expect((await request("/api/agent/client/heartbeat", {}, observer.clientID)).status)
      .toBe(200)
    await request("/api/agent/client/close", { background: false }, observer.clientID)
  }), 25_000)

test("an observer cannot approve another client's shell, and closing its owner cancels the permission", () =>
  withHost(async ({ home, request }) => {
    const owner = await (await request("/api/agent/client/open", { kind: "headless" }))
      .json() as { clientID: string }
    const observer = await (await request("/api/agent/client/open", { kind: "tui" }))
      .json() as { clientID: string }
    const created = await request("/api/session", {
      location: { directory: home }, title: "Pending permission fixture",
    }, owner.clientID)
    const session = (await created.json() as { data: { id: string } }).data
    // The command is never approved, so no process or provider is invoked.
    const shell = request(`/api/session/${session.id}/shell`, {
      command: "pwd", resume: false,
    }, owner.clientID)
    let pending: string | undefined
    for (let attempt = 0; attempt < 100; attempt++) {
      const permissions = await (await request(`/api/session/${session.id}/permission`))
        .json() as { data: { id: string }[] }
      if (permissions.data.length) { pending = permissions.data[0]!.id; break }
      await Bun.sleep(10)
    }
    expect(pending).toBeDefined()
    expect((await request(`/api/session/${session.id}/permission/${pending}/reply`, {
      reply: "once",
    }, observer.clientID)).status).toBe(409)
    const unchanged = await (await request(`/api/session/${session.id}/permission`))
      .json() as { data: { id: string }[] }
    expect(unchanged.data.map((permission) => permission.id)).toEqual([pending!])
    const closes = await Promise.all([
      request("/api/agent/client/close", { background: false }, owner.clientID),
      request("/api/agent/client/close", { background: false }, owner.clientID),
    ])
    expect(closes.map((response) => response.status)).toEqual([200, 200])
    expect((await shell).status).not.toBe(204)
    const permissions = await (await request(`/api/session/${session.id}/permission`))
      .json() as { data: unknown[] }
    expect(permissions.data).toEqual([])
    const status = await (await request("/api/agent/status")).json() as { owners: unknown[] }
    expect(status.owners).toEqual([])
    expect((await request("/api/agent/client/heartbeat", {}, observer.clientID)).status).toBe(200)
    await request("/api/agent/client/close", { background: false }, observer.clientID)
  }, async (home) => {
    await writeFile(path.join(home, "phins.json"), JSON.stringify({
      agents: { build: { permissions: [{ action: "*", resource: "*", effect: "ask" }] } },
    }), { mode: 0o600 })
  }), 25_000)

test("TUI and headless CLI share HTTP history without concurrent claims or Stop transferring ownership", async () => {
  const calls: string[] = []
  const held: (() => void)[] = []
  let hold = true
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      expect(request.headers.get("authorization")).toBe("Bearer client-fixture")
      calls.push(JSON.stringify(await request.json()))
      const response = [
        { choices: [{ delta: { role: "assistant", content: "Shared result" }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
      ].map((value) => `data: ${JSON.stringify(value)}\n\n`).join("") + "data: [DONE]\n\n"
      return new Response(hold ? new ReadableStream<Uint8Array>({
        start(controller) {
          held.push(() => {
            controller.enqueue(new TextEncoder().encode(response))
            controller.close()
          })
        },
      }) : response, { headers: { "content-type": "text/event-stream" } })
    },
  })
  try {
    await withHost(async ({ home, request }) => {
      const open = async (kind: "tui" | "headless") =>
        (await (await request("/api/agent/client/open", { kind })).json() as {
          clientID: string
        }).clientID
      const tui = await open("tui"), headless = await open("headless")
      const observer = await open("tui")
      const create = async (title: string) =>
        (await (await request("/api/session", {
          location: { directory: home }, title,
        }, tui)).json() as { data: { id: string } }).data.id
      const session = await create("Shared TUI/headless CLI fixture")
      const other = await create("Independent local fixture")
      const snapshot = async (id: string, clientID = observer) => {
        const response = await request(`/api/session/${id}/snapshot`, undefined, clientID)
        expect(response.status).toBe(200)
        return (await response.json() as SessionSnapshotResponse).data
      }
      const until = async (read: () => Promise<boolean>) => {
        for (let attempt = 0; attempt < 250; attempt++) {
          if (await read()) return
          await Bun.sleep(10)
        }
        throw new Error("Shared client fixture did not settle")
      }
      const prompt = (id: string, clientID: string, text: string) =>
        request(`/api/session/${id}/prompt`, { prompt: { text }, resume: true }, clientID)
      const simultaneous = await Promise.all([
        prompt(session, tui, "TUI_FIRST"),
        prompt(session, headless, "HEADLESS_FIRST"),
      ])
      expect(simultaneous.map((response) => response.status).sort()).toEqual([200, 409])
      const winner = simultaneous[0]!.status === 200 ? tui : headless
      const loser = winner === tui ? headless : tui
      await until(async () => calls.length === 1)
      const busy = await snapshot(session)
      expect(busy.runState?.status).toBe("busy")
      expect((await snapshot(session, tui)).messages).toEqual(busy.messages)
      expect((await snapshot(session, headless)).messages).toEqual(busy.messages)
      expect(calls[0]).toContain(winner === tui ? "TUI_FIRST" : "HEADLESS_FIRST")
      expect(calls[0]).not.toContain(winner === tui ? "HEADLESS_FIRST" : "TUI_FIRST")

      expect((await request(`/api/session/${session}/interrupt`, {}, loser)).status).toBe(204)
      expect((await snapshot(session)).runState?.status).toBe("interrupted")
      // Stop is allowed to an observer but it does not release an open local owner.
      expect((await prompt(session, loser, "MUST_NOT_TAKE_OVER")).status).toBe(409)
      expect(calls).toHaveLength(1)
      expect((await prompt(other, loser, "INDEPENDENT_LOCAL_RUN")).status).toBe(200)
      await until(async () => calls.length === 2)
      expect((await prompt(session, winner, "OWNER_CONTINUES")).status).toBe(200)
      await until(async () => calls.length === 3)
      const neighbour = await snapshot(other)
      expect(neighbour.runState?.status).toBe("busy")

      expect((await request("/api/agent/client/close", { background: false }, observer)).status).toBe(200)
      expect((await snapshot(session, winner)).runState?.status).toBe("busy")
      expect((await request("/api/agent/client/close", { background: false }, winner)).status).toBe(200)
      expect((await snapshot(session, loser)).runState?.status).toBe("interrupted")
      expect((await snapshot(other, loser)).runState).toEqual(neighbour.runState)
      held[1]!()
      await until(async () => (await snapshot(other, loser)).runState?.status === "idle")
      expect(JSON.stringify((await snapshot(other, loser)).messages.data)).toContain("Shared result")

      // Only the explicit owner close makes this same durable session available.
      hold = false
      expect((await prompt(session, loser, "EXPLICIT_SUCCESSOR")).status).toBe(200)
      await until(async () => (await snapshot(session, loser)).runState?.status === "idle")
      expect(calls).toHaveLength(4)
      const history = JSON.stringify((await snapshot(session, loser)).messages.data)
      expect(history).toContain(winner === tui ? "TUI_FIRST" : "HEADLESS_FIRST")
      expect(history).toContain("EXPLICIT_SUCCESSOR")
      expect(history).not.toContain("MUST_NOT_TAKE_OVER")
      expect((await request("/api/agent/client/close", { background: false }, loser)).status).toBe(200)
    }, async (home) => {
      await writeFile(path.join(home, "phins.json"), JSON.stringify({
        model: "fixture/fixture", snapshots: false,
        providers: {
          fixture: {
            api: { type: "aisdk", package: "@ai-sdk/openai-compatible", url: `${provider.url}v1` },
            request: { body: { apiKey: "client-fixture" } },
            models: { fixture: {
              capabilities: { tools: false, input: ["text"], output: ["text"] },
              limit: { context: 100_000, output: 128 },
            } },
          },
        },
      }), { mode: 0o600 })
    })
  } finally {
    provider.stop(true)
  }
}, 25_000)

test("close-idle fences a successor before acknowledging shutdown", () =>
  withHost(async ({ request, exited, url, headers }) => {
    const owner = await (await request("/api/agent/client/open", { kind: "tui" }))
      .json() as { clientID: string }
    await request("/api/agent/client/close", { background: false }, owner.clientID)
    const target = new URL(url)
    const socket = createConnection({ host: target.hostname, port: Number(target.port) })
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", resolve)
        socket.once("error", reject)
      })
      let reply = ""
      const completed = new Promise<string>((resolve, reject) => {
        socket.on("data", (chunk) => { reply += chunk.toString() })
        socket.once("end", () => resolve(reply))
        socket.once("error", reject)
      })
      const body = JSON.stringify({ kind: "headless" })
      socket.write([
        "POST /api/agent/client/open HTTP/1.1", `Host: ${target.host}`,
        ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`),
        `Content-Length: ${Buffer.byteLength(body)}`, "Connection: close", "", body.slice(0, 5),
      ].join("\r\n"))
      await Bun.sleep(20)
      const closing = await request("/api/agent/close-idle", {}, owner.clientID)
      expect(closing.status).toBe(202)
      expect(await closing.json()).toEqual({ closed: true })
      socket.write(body.slice(5))
      expect(await completed).toStartWith("HTTP/1.1 503 ")
      expect((await request("/api/agent/client/open", { kind: "headless" })).status)
        .toBe(503)
      expect(await Promise.race([
        exited,
        Bun.sleep(3000).then(() => { throw new Error("reserved shutdown did not exit") }),
      ])).toBe(0)
    } finally {
      socket.destroy()
    }
  }), 25_000)
