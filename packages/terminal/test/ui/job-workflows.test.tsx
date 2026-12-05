/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { Effect } from "effect"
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
import { CandidateImportDialog } from "../../src/tui/dialogs/job-artifacts"
import { JobRecoveryDialog } from "../../src/tui/dialogs/job-recovery"
import { JobInboxDialog } from "../../src/tui/dialogs/jobs"
import { JobState } from "@phins/engine/jobs/state"
import type { JobArtifacts } from "@phins/engine/contracts/jobs/artifacts"
import * as Fixture from "../../../engine/test/fixture/job-artifact"
import * as Attention from "@phins/engine/jobs/attention"

for (const workflow of ["import", "recovery", "inbox"] as const) test(`${workflow} uses keyboard review, narrow layout and explicit confirmation`, async () => {
  await using tmp = await tmpdir()
  const statePath = path.join(tmp.path, "state")
  await mkdir(statePath); await writeFile(path.join(statePath, "kv.json"), "{}")
  const fixture = await Effect.runPromise(Effect.gen(function* () {
    const job = yield* Fixture.admit(tmp.path), states = yield* JobState.Service
    const state = yield* states.change(job.id, (value) => ({ ...value, status: "blocked", owner: null }))
    return { job, state, candidate: Fixture.candidate(job) }
  }).pipe(Effect.provide(Fixture.layer(path.join(tmp.path, "jobs.db"))), Effect.scoped))
  const { job, state, candidate } = fixture
  const manifest = candidate.value.manifest
  const review: JobArtifacts.Review = { manifest, summary: { id: candidate.value.digest, jobID: job.id,
    attempt: 1, checkpointID: manifest.checkpointID, createdAt: manifest.createdAt, expiresAt: manifest.expiresAt,
    command: manifest.command, paths: manifest.changes.map(({ path, operation }) => ({ path, operation })),
    availability: "available", jobStatus: "prepared", executionStatus: "completed", currentAttempt: 1 },
    files: [{ path: "src/a.txt", operation: "update", before: "old\n", after: "new\n" }] }
  const report = Attention.recovery(state, [{ ...candidate.action, status: "executing", settlement: undefined }])
  const notice = Attention.notice(state)!
  const writes: { route: string; body: unknown }[] = []
  let failImport = true, finished = 0
  const fetcher = (async (request: Request) => {
    const route = new URL(request.url).pathname
    if (request.method === "POST") {
      writes.push({ route, body: await request.json() })
      if (route.endsWith("/import") && failImport) { failImport = false; return Response.json({ message: "Workspace changed; refresh candidate" }, { status: 400 }) }
      if (route.endsWith("/acknowledge")) return Response.json(true)
      return Response.json(JobState.publicInfo({ ...state, status: "cancelled" }))
    }
    if (route.endsWith("/recovery")) return Response.json(report)
    if (route === "/api/job-inbox") return Response.json([notice])
    if (route === "/api/job") return Response.json([job])
    return Response.json({}, { status: 404 })
  }) as typeof fetch
  const config = createTuiResolvedConfig()
  function Launcher() {
    const dialog = useDialog()
    onMount(() => dialog.replace(() => workflow === "import"
      ? <CandidateImportDialog job={job} review={review} onBack={() => { finished++; dialog.clear() }} />
      : workflow === "recovery" ? <JobRecoveryDialog job={job} onBack={() => { finished++; dialog.clear() }} /> : <JobInboxDialog />))
    return <text>Job workflow fixture</text>
  }
  function Harness() {
    const renderer = useRenderer(), keymap = createDefaultOpenTuiKeymap(renderer)
    onCleanup(registerPHINsKeymap(keymap, renderer, config))
    return <TestTuiContexts directory={tmp.path} paths={{ home: tmp.path, state: statePath, worktree: tmp.path }}>
      <PHINsKeymapProvider keymap={keymap}><TuiConfigProvider config={config}><KVProvider><ThemeProvider mode="dark">
        <AgentClientProvider url="http://fixture" directory={tmp.path} fetch={fetcher} events={{ subscribe: async () => () => {} }}>
          <ToastProvider><DialogProvider><Launcher /></DialogProvider></ToastProvider>
        </AgentClientProvider>
      </ThemeProvider></KVProvider></TuiConfigProvider></PHINsKeymapProvider>
    </TestTuiContexts>
  }
  const app = await testRender(() => <Harness />, { width: 120, height: 40, kittyKeyboard: true })
  async function frame(text: string) {
    for (let i = 0; i < 100; i++) { await app.renderOnce(); const value = app.captureCharFrame(); if (value.includes(text)) return value; await Bun.sleep(10) }
    throw new Error(`Missing ${text}:\n${app.captureCharFrame()}`)
  }
  async function select(index: number) {
    await Bun.sleep(30)
    app.mockInput.pressKey("HOME")
    for (let i = 0; i < index; i++) app.mockInput.pressArrow("down")
    await app.renderOnce(); app.mockInput.pressEnter(); await Bun.sleep(30)
  }
  try {
    if (workflow === "import") {
      await frame("Select candidate files")
      await select(0); await frame("1 selected")
      expect(writes).toEqual([])
      app.resize(64, 32); await frame("1 selected")
      await select(2); await frame("Confirm selected import")
      app.resize(80, 24); await frame("Import exactly these files")
      expect(writes).toEqual([])
      app.resize(120, 40)
      await select(0); await frame("Workspace changed")
      expect(finished).toBe(0)
      await select(0)
      for (let i = 0; i < 50 && !finished; i++) await Bun.sleep(10)
      expect(finished).toBe(1)
      expect(writes).toHaveLength(2)
      expect(writes[1]!.body).toEqual({ paths: ["src/a.txt"] })
    } else if (workflow === "recovery") {
      await frame("executing · bash")
      expect(app.captureCharFrame()).not.toContain("Confirm safe continuation")
      app.resize(64, 32); await frame("Recovery")
      await select(0); app.resize(120, 40); await frame("pnpm test")
      expect(writes).toEqual([])
      await select(1); await frame("Revoke this grant")
      app.resize(80, 24); await frame("Back to review")
      expect(writes).toEqual([])
      await select(0)
      for (let i = 0; i < 50 && !finished; i++) await Bun.sleep(10)
      expect(finished).toBe(1)
      expect(writes[0]!.route).toEndWith("/reconcile")
      expect(writes[0]!.body).toMatchObject({ expectedDigest: report.digest })
    } else {
      await frame("Artifact fixture")
      app.resize(64, 32); await frame("pending approvals")
      await select(0); await frame("Mark this update as read")
      expect(writes).toEqual([])
      await select(1); await frame("Approval and outcome inbox")
      expect(writes[0]!.route).toEndWith("/acknowledge")
      expect(writes[0]!.body).toEqual({ expectedDigest: notice.digest })
    }
  } finally { app.renderer.destroy() }
})
