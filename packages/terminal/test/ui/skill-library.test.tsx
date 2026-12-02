/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRender, useRenderer } from "@opentui/solid"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { onCleanup, onMount } from "solid-js"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "./fixture/fixture"
import { TestTuiContexts } from "./fixture/tui-environment"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"
import { AgentClientProvider } from "../../src/tui/state/agent-client"
import { DialogProvider, useDialog } from "../../src/tui/components/dialog"
import { ToastProvider } from "../../src/tui/components/toast"
import { KVProvider } from "../../src/tui/state/kv"
import { ThemeProvider } from "../../src/tui/theme/provider"
import { TuiConfigProvider } from "../../src/tui/config/settings"
import { PHINsKeymapProvider, registerPHINsKeymap } from "../../src/tui/state/keymap"
import { SkillPickerDialog } from "../../src/tui/dialogs/skill"
import type { Skill } from "@phins/engine/contracts/agents/skill"
import { AbsolutePath } from "@phins/engine/contracts/schema"
import { InputRenderable } from "@opentui/core"

test("skill library supports keyboard inspection, narrow layout, failed refresh and feedback drafts", async () => {
  await using tmp = await tmpdir()
  const state = path.join(tmp.path, "state")
  await mkdir(state)
  await writeFile(path.join(state, "kv.json"), "{}")
  const inspection: Skill.Inspection = {
    status: "warning", source: "https://example.test/skills/", sourceID: "fixture-source", kind: "remote", scope: "configured", priority: 1,
    format: "standard", active: true, executable: true, fingerprint: "a".repeat(64), shadowed: 0, metadata: {},
    diagnostics: [{ code: "remote.review", severity: "warning", message: "Review scripts before use" }],
    files: ["SKILL.md", "scripts/check.ts"], triggerCases: { shouldLoad: ["Review a patch"], shouldStayOff: ["Write new code"] },
  }
  const skill: Skill.Info = { name: "review-code", location: AbsolutePath.make(path.join(tmp.path, "SKILL.md")), content: "",
    description: "Review repository changes", inspection }
  const selected: string[] = [], drafts: string[] = [], requests: string[] = []
  const fetcher = (async (request: Request) => {
    const url = new URL(request.url)
    requests.push(`${request.method} ${url.pathname}`)
    if (url.pathname.endsWith("/inspection")) return Response.json({ data: [skill, { ...skill, name: "local-review", inspection: { ...inspection, kind: "local", source: tmp.path } }] })
    if (url.pathname.endsWith("/refresh")) return Response.json({ message: "Digest mismatch" }, { status: 400 })
    if (url.pathname.endsWith("/reload")) return new Response(null, { status: 204 })
    return Response.json({}, { status: 404 })
  }) as typeof fetch
  const config = createTuiResolvedConfig()
  function Launcher() {
    const dialog = useDialog()
    onMount(() => dialog.replace(() => <SkillPickerDialog onSelect={(value) => selected.push(value)} onDraft={(value) => drafts.push(value)} />))
    return <text>Skill fixture</text>
  }
  function Harness() {
    const renderer = useRenderer(), keymap = createDefaultOpenTuiKeymap(renderer)
    const off = registerPHINsKeymap(keymap, renderer, config)
    onCleanup(off)
    return <TestTuiContexts directory={tmp.path} paths={{ home: tmp.path, state, worktree: tmp.path }}>
      <PHINsKeymapProvider keymap={keymap}><TuiConfigProvider config={config}><KVProvider><ThemeProvider mode="dark">
        <AgentClientProvider url="http://fixture" directory={tmp.path} fetch={fetcher} events={{ subscribe: async () => () => {} }}>
          <ToastProvider><DialogProvider><Launcher /></DialogProvider></ToastProvider>
        </AgentClientProvider>
      </ThemeProvider></KVProvider></TuiConfigProvider></PHINsKeymapProvider>
    </TestTuiContexts>
  }
  const app = await testRender(() => <Harness />, { width: 120, height: 40, kittyKeyboard: true })
  async function frame(text: string) {
    for (let attempt = 0; attempt < 100; attempt++) {
      await app.renderOnce()
      const captured = app.captureCharFrame()
      if (captured.includes(text)) return captured
      await Bun.sleep(10)
    }
    throw new Error(`Missing ${text}:\n${app.captureCharFrame()}`)
  }
  async function choose(text: string) {
    // Dialog replacement focuses its new input on the next event-loop turn.
    await Bun.sleep(20)
    const input = app.renderer.currentFocusedEditor
    expect(input).toBeInstanceOf(InputRenderable)
    ;(input as InputRenderable).value = ""
    await app.mockInput.typeText(text)
    expect((input as InputRenderable).value).toBe(text)
    await app.renderOnce()
    app.mockInput.pressEnter()
  }
  try {
    const wide = await frame("Skill details · review-code")
    expect(wide).toContain("configured · priority 1")
    app.resize(80, 28)
    const list = await frame("Skill Library")
    expect(list).not.toContain("Skill details ·")
    app.resize(120, 40)
    await frame("Skill details · review-code")
    await choose("review-code")
    await frame("Use skill")
    app.resize(55, 28)
    const narrow = await frame("Use skill")
    expect(narrow).toContain("Back to library")
    if (process.env.PHINS_SKILL_QA === "1") console.log(narrow)
    app.resize(120, 40)
    await choose("Refresh configured")
    await frame("Digest mismatch")
    expect(selected).toEqual([])
    expect(requests).toContain("POST /api/skill/refresh")
    await choose("Back to library")
    await frame("Skill Library")
    await Bun.sleep(20)
    expect((app.renderer.currentFocusedEditor as InputRenderable).value).toBe("review-code")
    await choose("local-review")
    await frame("Propose improvement")
    await choose("Validate and reload")
    await frame("Skill Library")
    await Bun.sleep(20)
    expect((app.renderer.currentFocusedEditor as InputRenderable).value).toBe("local-review")
    expect(requests).toContain("POST /api/skill/reload")
    await choose("local-review")
    await frame("Propose improvement")
    await choose("Propose improvement")
    await frame("Skill feedback")
    await app.mockInput.typeText("Keep the review short")
    app.mockInput.pressEnter()
    for (let attempt = 0; attempt < 50 && !drafts.length; attempt++) await Bun.sleep(10)
    expect(drafts).toHaveLength(1)
    expect(drafts[0]).toContain("unified diff only")
    expect(selected).toEqual([])
  } finally { app.renderer.destroy() }
})
