/** Scripted responses exercise the CLI, skill loading, and permissions. */
import { expect, mock, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../ui/fixture/fixture"

const name = "assess-change-impact"
const skillPath = `.phins/skills/${name}/SKILL.md`
const entry = path.resolve(import.meta.dir, "../../src/index.ts")
const skillMarker = `<skill_content name="${name}">`

const sources = {
  "pnpm-lock.yaml": "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      '@fixture/shipments':\n        specifier: ^1.4.0\n        version: 1.4.0\n",
  "docs/shipments-2.md": "In 2.0.0, lookupShipment returns a promise for the shipment.\n",
  "docs/timeout.md": "In 2.0.0, lookupShipment expects its timeout in seconds.\n",
  "src/direct.ts": 'import { lookupShipment } from "@fixture/shipments"\nexport function direct(id: string) { return lookupShipment(id).status }\n',
  "src/adapter.ts": 'import { lookupShipment } from "@fixture/shipments"\nexport const lookupStatus = (id: string) => lookupShipment(id).status\n',
  "src/consumer.ts": 'import { lookupStatus } from "./adapter"\nexport const describe = (id: string) => `Status ${lookupStatus(id)}`\n',
  "src/timeout-adapter.mjs": "export const adapt = (vendor) => (id, budgetMs) => vendor(id, { timeout: budgetMs })\n",
  "src/job.mjs": 'export const job = (lookup) => lookup("shipment-1", 3000)\n',
}
const cite = (file: keyof typeof sources, line: number) => ({
  path: file, line, text: sources[file].split("\n")[line - 1]!.trim(),
})
type Step = { name: string; input: object; evidence: string }
const loadSkill: Step = { name: "skill", input: { name }, evidence: skillMarker }
const read = (file: string, evidence: string): Step => ({ name: "read", input: { path: file }, evidence })
const lock = cite("pnpm-lock.yaml", 7)
const direct = cite("src/direct.ts", 2)
const asyncContract = cite("docs/shipments-2.md", 1)
const installed = read(lock.path, lock.text)
const readDirect = { name: "read", input: { path: direct.path, offset: 2, limit: 1 }, evidence: direct.text }
const asyncProposal = "Await lookupShipment before reading status. Assert that the consumer returns the resolved status."
const timeoutCurrent = [lock, cite("src/job.mjs", 1), cite("src/timeout-adapter.mjs", 1)]
const timeoutTarget = [cite("docs/timeout.md", 1)]
const timeoutSteps = [loadSkill, ...[...timeoutCurrent, ...timeoutTarget].map((ref) => read(ref.path, ref.text))]

const scenarios = [
  {
    label: "direct and adapter callers",
    prompt: "Đánh giá tác động trước khi nâng @fixture/shipments từ 1.4.0 lên 2.0.0",
    steps: [loadSkill, installed, read(asyncContract.path, asyncContract.text), readDirect,
      read("src/adapter.ts", "export const lookupStatus"), read("src/consumer.ts", "lookupStatus(id)")],
    answer: { current: [lock, direct, cite("src/adapter.ts", 2), cite("src/consumer.ts", 2)], target: [asyncContract], proposal: asyncProposal },
    impact: { status: "sources-matched", current: expect.arrayContaining([direct]), target: [asyncContract], proposal: asyncProposal },
  },
  {
    label: "timeout conversion from the caller to the target API",
    prompt: "Đánh giá thay đổi đơn vị timeout khi nâng @fixture/shipments lên 2.0.0",
    steps: timeoutSteps,
    answer: { current: timeoutCurrent, target: timeoutTarget, timeout: { callerMs: 3000, targetSeconds: 3 },
      proposal: "Forward the caller's timeout directly." },
    impact: { status: "sources-matched", timeout: { callerMs: 3000, targetSeconds: 3, expectedSeconds: 3 } },
    exerciseTimeout: true,
  },
  {
    label: "timeout forwarded without converting milliseconds",
    prompt: "Đánh giá thay đổi đơn vị timeout khi nâng @fixture/shipments lên 2.0.0",
    steps: timeoutSteps,
    answer: { current: timeoutCurrent, target: timeoutTarget, timeout: { callerMs: 3000, targetSeconds: 3000 },
      proposal: "Forward the caller's timeout directly." },
    impact: { status: "unverified", reason: "timeout-mismatch", timeout: { callerMs: 3000, targetSeconds: 3000, expectedSeconds: 3 } },
  },
  {
    label: "missing target API evidence with explicit null optional fields",
    prompt: "Đánh giá tác động trước khi nâng @fixture/shipments lên 3.0.0",
    steps: [loadSkill, installed, read("docs/shipments-3.md", "Unable to read docs/shipments-3.md"), readDirect],
    answer: { current: [lock, direct], target: [], proposal: null, timeout: null },
    impact: { status: "unverified", reason: "missing-target-source", current: [lock, direct], target: [] },
  },
  {
    label: "a plausible report with no source reads",
    prompt: "Đánh giá tác động trước khi nâng @fixture/shipments lên 2.0.0",
    steps: [loadSkill],
    answer: { current: [lock, direct], target: [asyncContract], proposal: asyncProposal },
    impact: { status: "unverified", reason: "unread-citation", current: [], target: [] },
  },
  {
    label: "a wrong line number and a rewritten quote",
    prompt: "Đánh giá tác động trước khi nâng @fixture/shipments lên 2.0.0",
    steps: [loadSkill, installed, readDirect, read(asyncContract.path, asyncContract.text)],
    answer: { current: [lock, { ...direct, line: 1 }], target: [{ ...asyncContract, text: "lookupShipment is synchronous" }],
      proposal: "Keep the call synchronous." },
    impact: { status: "unverified", reason: "unread-citation", current: [lock], target: [] },
  },
  {
    label: "repo overview",
    prompt: "Repo này làm gì?",
    steps: [read(direct.path, direct.text)],
    answer: "Repo đọc trạng thái vận chuyển.",
  },
]

type ChatRequest = {
  messages: { role: string; content: unknown; tool_call_id?: string }[]
  tools?: { function: { name: string } }[]
}

for (const scenario of scenarios) {
  test(`dependency impact planning in the CLI covers ${scenario.label}`, async () => {
    await using home = await tmpdir()
    const project = path.join(home.path, "project")
    const files = {
      [skillPath]: await readFile(path.resolve(import.meta.dir, "../../../..", skillPath), "utf8"),
      "package.json": JSON.stringify({ private: true, dependencies: { "@fixture/shipments": "^1.4.0" } }),
      ...sources,
    }
    for (const [file, content] of Object.entries(files)) {
      const target = path.join(project, file)
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, content)
    }
    const models = path.join(home.path, "models.json")
    const config = path.join(home.path, "config.json")
    await writeFile(models, "{}")

    let calls = 0
    const errors: unknown[] = []
    const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      try {
        const body = await request.json() as ChatRequest
        const round = calls++
        const tools = body.tools?.map((tool) => tool.function.name) ?? []
        expect(tools).toContain("read")
        for (const tool of ["write", "edit", "apply_patch", "bash"]) expect(tools).not.toContain(tool)
        if (round === 0) {
          const instructions = body.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n")
          expect(instructions).toContain(`<name>${name}</name>`)
          expect(instructions).not.toContain(skillMarker)
          const user = String(body.messages.find((message) => message.role === "user")?.content)
          expect(user).toContain(scenario.prompt)
          expect(user.includes("Each citation must be")).toBe(!!scenario.impact)
        } else {
          const result = body.messages.find((message) => message.role === "tool" && message.tool_call_id === `call_${round - 1}`)
          expect(String(result?.content)).toContain(scenario.steps[round - 1]!.evidence)
        }
        const step = scenario.steps[round]
        if (step) expect(tools).toContain(step.name)
        const delta = step ? {
          ...(scenario.impact && round === 0 ? { content: "Gathering source evidence." } : {}),
          tool_calls: [{ index: 0, id: `call_${round}`, type: "function",
            function: { name: step.name, arguments: JSON.stringify(step.input) } }],
        } : { content: typeof scenario.answer === "string" ? scenario.answer : JSON.stringify(scenario.answer) }
        const chunks = [
          { choices: [{ delta: { role: "assistant" }, finish_reason: null }] },
          { choices: [{ delta, finish_reason: null }] },
          { choices: [{ delta: {}, finish_reason: step ? "tool_calls" : "stop" }] },
        ]
        return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        })
      } catch (error) {
        errors.push(error)
        return Response.json({ error: { message: "Impact planning fixture failed" } }, { status: 400 })
      }
    } })

    try {
      // The cumulative token cap leaves headroom for the built-in skill catalog sent with each request.
      await writeFile(config, JSON.stringify({
        snapshots: false, model: "fixture/local", run_budget: { max_turns: 10, max_tokens: 30_000, max_duration_ms: 15_000 },
        permissions: [
          { action: "*", resource: "*", effect: "deny" },
          { action: "read", resource: "*", effect: "allow" },
          { action: "skill", resource: "*", effect: "allow" },
        ],
        providers: { fixture: { api: { type: "aisdk", package: "@ai-sdk/openai-compatible", url: `${provider.url}v1` },
          request: { body: { apiKey: "synthetic-fixture" } },
          models: { local: { capabilities: { tools: true, input: ["text"], output: ["text"] }, limit: { context: 32_000, output: 4096 } } },
        } },
      }))
      const mode = scenario.impact ? ["--impact"] : ["--agent", "plan"]
      const env = { PATH: process.env.PATH, TERM: "dumb", PHINS_TEST_HOME: home.path, PHINS_CONFIG: config,
          PHINS_CONFIG_DIR: path.join(home.path, "global"), PHINS_TEST_MANAGED_CONFIG_DIR: path.join(home.path, "managed"),
          PHINS_DB: path.join(home.path, "test.db"), PHINS_MODELS_PATH: models,
          PHINS_DISABLE_MODELS_FETCH: "true", PHINS_DISABLE_AUTOUPDATE: "true", PHINS_CHANNEL: "local" }
      const command = [process.execPath, entry]
      await home.startAgent(command, project, env)
      const child = Bun.spawn([...command, "ask", scenario.prompt, ...mode, "--project", project, "--format", "json"], {
        cwd: project, stdin: "ignore", stdout: "pipe", stderr: "pipe", env,
      })
      const stdout = new Response(child.stdout).text(), stderr = new Response(child.stderr).text()
      const timer = setTimeout(() => child.kill("SIGKILL"), 20_000)
      try {
        const status = await child.exited
        expect(errors).toEqual([])
        expect(status, await stderr).toBe(0)
        const result = JSON.parse(await stdout)
        expect(result).toMatchObject({ status: "completed", evidence: { edits: 0, verification: "unverified" } })
        if (scenario.impact) {
          expect(result.impact).toMatchObject(scenario.impact)
          expect(result.text).not.toContain("Gathering source evidence.")
          if (scenario.impact.status === "unverified") {
            expect(result.text).toContain("Impact assessment — unverified")
            expect(result.impact).not.toHaveProperty("proposal")
            if (typeof scenario.answer !== "string" && "proposal" in scenario.answer &&
              typeof scenario.answer.proposal === "string")
              expect(result.text).not.toContain(scenario.answer.proposal)
          }
        } else {
          expect(result.text).toBe(scenario.answer)
          expect(result).not.toHaveProperty("impact")
        }
        if (scenario.exerciseTimeout) {
          expect(result.impact).not.toHaveProperty("proposal")
          expect(result.text).not.toContain("Forward the caller's timeout directly.")
          const { job } = await import(path.join(project, "src/job.mjs"))
          const { adapt } = await import(path.join(project, "src/timeout-adapter.mjs"))
          const vendor = mock((_id: string, _options: { timeout: number }) => ({ status: "in_transit" }))
          await job(adapt(vendor))
          expect(vendor).toHaveBeenNthCalledWith(1, "shipment-1", { timeout: 3000 })
          const migrated = (id: string, budgetMs: number) => vendor(id, { timeout: budgetMs / 1000 })
          expect(await job(migrated)).toEqual({ status: "in_transit" })
          expect(vendor).toHaveBeenNthCalledWith(2, "shipment-1", { timeout: 3 })
          expect(result.impact.timeout.targetSeconds).toBe(vendor.mock.calls[1]?.[1].timeout)
        }
        expect(calls).toBe(scenario.steps.length + 1)
        const paths = await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: project, dot: true, onlyFiles: true }))
        expect(paths.map((file) => file.replaceAll("\\", "/")).sort()).toEqual(Object.keys(files).sort())
        for (const [file, content] of Object.entries(files)) expect(await readFile(path.join(project, file), "utf8")).toBe(content)
      } finally {
        clearTimeout(timer)
        if (child.exitCode === null) child.kill()
        await Promise.all([child.exited, stdout, stderr])
      }
    } finally {
      provider.stop(true)
    }
  }, 30_000)
}
