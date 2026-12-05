/** Scripted provider fixture: verifies the real prompt/tool/diff path, not model quality. */
import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../ui/fixture/fixture"
import { skillFeedbackDraft } from "../../src/tui/transport/skills"
import { Skill } from "@phins/engine/contracts/agents/skill"
import { AbsolutePath } from "@phins/engine/contracts/schema"

test("feedback draft produces an applicable review diff through the local agent without editing the skill", async () => {
  await using tmp = await tmpdir()
  const project = path.join(tmp.path, "project"), relative = ".phins/skills/review/SKILL.md"
  const file = path.join(project, relative)
  const original = "---\nname: review\ndescription: Review a patch\n---\n## Done means\n- [ ] Findings cite file locations\n"
  const patch = `--- a/${relative}\n+++ b/${relative}\n@@ -6,1 +6,4 @@\n - [ ] Findings cite file locations\n+- [ ] Each finding includes a reproduction step\n+## Changelog\n+- Add reproduction evidence to the review checklist.\n`
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, original)
  const hash = createHash("sha256").update(original).digest("hex")
  const info: Skill.Info = { name: "review", location: AbsolutePath.make(file), content: original, inspection: {
    status: "warning", source: project, sourceID: "fixture", scope: "project", priority: 1, kind: "local", format: "standard",
    active: true, executable: true, fingerprint: hash, shadowed: 0, metadata: {}, diagnostics: [], files: ["SKILL.md"],
    triggerCases: { shouldLoad: [], shouldStayOff: [] },
  } }
  const draft = skillFeedbackDraft(info, "Always include a reproduction step in each finding")
  let calls = 0
  const errors: unknown[] = []
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    try {
      const body = await request.json() as { messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] }
      const round = calls++
      expect(JSON.stringify(body.messages)).toContain(hash)
      expect(JSON.stringify(body.messages)).toContain("propose a unified diff only")
      const names = body.tools?.map((item) => item.function.name) ?? []
      expect(names).not.toContain("edit"); expect(names).not.toContain("bash")
      if (round === 1) expect(JSON.stringify(body.messages.filter((message) => message.role === "tool"))).toContain("Findings cite file locations")
      expect(round).toBeLessThan(2)
      const delta = round === 0 ? { tool_calls: [{ index: 0, id: "call_read", type: "function",
        function: { name: "read", arguments: JSON.stringify({ path: file }) } }] } : {
        content: `Checklist correction proposed. Apply only after review.\n\n\`\`\`diff\n${patch}\`\`\`\n\nValidation: pnpm skills:check`,
      }
      return new Response([
        { choices: [{ delta: { role: "assistant" }, finish_reason: null }] },
        { choices: [{ delta, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: round === 0 ? "tool_calls" : "stop" }] },
      ].map((part) => `data: ${JSON.stringify(part)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
    } catch (error) { errors.push(error); return Response.json({ error: { message: "Fixture failed" } }, { status: 400 }) }
  } })
  const config = path.join(tmp.path, "config.json")
  await writeFile(path.join(tmp.path, "models.json"), "{}")
  await writeFile(config, JSON.stringify({
    model: "fixture/local", snapshots: false, run_budget: { max_turns: 4, max_tokens: 20000, max_duration_ms: 15000 },
    permissions: [{ action: "*", resource: "*", effect: "deny" }, { action: "read", resource: "*", effect: "allow" }],
    providers: { fixture: { api: { type: "aisdk", package: "@ai-sdk/openai-compatible", url: `${provider.url}v1` },
      request: { body: { apiKey: "synthetic-fixture" } }, models: { local: { capabilities: { tools: true, input: ["text"], output: ["text"] }, limit: { context: 32000, output: 4096 } } } } },
  }))
  const command = [process.execPath, path.resolve(import.meta.dir, "../../src/index.ts")]
  const env = {
      PATH: process.env.PATH, TERM: "dumb", PHINS_TEST_HOME: tmp.path, PHINS_CONFIG: config,
      PHINS_CONFIG_DIR: path.join(tmp.path, "global"), PHINS_TEST_MANAGED_CONFIG_DIR: path.join(tmp.path, "managed"),
      PHINS_DB: path.join(tmp.path, "test.db"), PHINS_MODELS_PATH: path.join(tmp.path, "models.json"),
      PHINS_DISABLE_MODELS_FETCH: "true", PHINS_DISABLE_AUTOUPDATE: "true", PHINS_CHANNEL: "local",
  }
  await tmp.startAgent(command, project, env).catch((error) => { provider.stop(true); throw error })
  const child = Bun.spawn([...command, "ask", draft, "--project", project, "--format", "json"], {
    cwd: project, stdin: "ignore", stdout: "pipe", stderr: "pipe", env,
  })
  const output = new Response(child.stdout).text(), failure = new Response(child.stderr).text()
  const timer = setTimeout(() => child.kill("SIGKILL"), 20000)
  try {
    const status = await child.exited
    expect(errors).toEqual([])
    expect(status, await failure).toBe(0)
    const result = JSON.parse(await output) as { text: string }
    expect(calls).toBe(2)
    expect(result.text).toContain(patch)
    const candidate = result.text.match(/```diff\n([\s\S]*?)```/)?.[1]
    expect(candidate).toBe(patch)
    const check = Bun.spawn(["git", "apply", "--check", "-"], { cwd: project, stdin: new Response(candidate), stdout: "pipe", stderr: "pipe" })
    expect(await check.exited, await new Response(check.stderr).text()).toBe(0)
    expect(await readFile(file, "utf8")).toBe(original)
  } finally { clearTimeout(timer); child.kill(); await child.exited; provider.stop(true) }
}, 25000)
