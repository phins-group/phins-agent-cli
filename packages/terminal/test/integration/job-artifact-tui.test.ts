/** Real PTY, authenticated host and SQLite evidence. No model calls or build qualification. */
import { expect, test } from "bun:test"
import { Effect } from "effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import * as Fixture from "../../../engine/test/fixture/job-artifact"
import { validate } from "@phins/engine/jobs/artifacts"
import { JobArtifactStore } from "@phins/engine/jobs/artifact-store"
import { JobAdmission } from "@phins/engine/jobs/admission"
import { JobState } from "@phins/engine/jobs/state"

const entry = path.resolve(import.meta.dir, "../../src/index.ts")
const command = (args: string[]) => process.env.PHINS_TEST_CLI_BINARY ? [process.env.PHINS_TEST_CLI_BINARY, ...args] : [process.execPath, entry, ...args]
async function until<A>(read: () => Promise<A | undefined>, label: string) {
  const deadline = Date.now() + 25_000
  while (Date.now() < deadline) { const value = await read(); if (value !== undefined) return value; await Bun.sleep(40) }
  throw new Error(`Timed out: ${label}`)
}

test.skipIf(process.platform === "win32")("TUI reviews candidate metadata, diffs, exact text and expired evidence without importing", async () => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "phins-artifact-tui-"))), project = `${home}/project`
  const children: Bun.Subprocess[] = []
  const env = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), TERM: "xterm-256color", PHINS_TEST_HOME: home,
    PHINS_TEST_MANAGED_CONFIG_DIR: `${home}/managed`, PHINS_CONFIG_DIR: `${home}/config`, PHINS_DB: `${home}/jobs.db`,
    PHINS_DISABLE_MODELS_FETCH: "true", PHINS_DISABLE_AUTOUPDATE: "true", PHINS_MODELS_PATH: `${home}/models.json`,
    PHINS_REDUCED_MOTION: "true", PHINS_CHANNEL: "local" }
  try {
    await fs.mkdir(`${project}/src`, { recursive: true })
    await fs.writeFile(`${project}/src/a.txt`, "old\n"); await fs.writeFile(`${project}/src/deleted.txt`, "old\n")
    await fs.writeFile(env.PHINS_MODELS_PATH, "{}")
    await Effect.runPromise(Effect.gen(function* () {
      const job = yield* Fixture.admit(project), store = yield* JobArtifactStore.Service, states = yield* JobState.Service
      const { value, action } = Fixture.candidate(job, "review", { after: "\ufeffreviewed\r\n", exitCode: 7, expiresIn: 120_000 })
      const manifest = { ...value.manifest, changes: [...value.manifest.changes,
        { operation: "create", path: "src/empty.txt", before: null, after: { digest: `sha256:${createHash("sha256").update("").digest("hex")}`, bytes: 0 } },
        { operation: "delete", path: "src/deleted.txt", before: value.manifest.changes[0]!.before, after: null }] }
      const payloads = new Map(Object.entries(value.texts).map(([key, text]) => [key, Buffer.from(text)]))
      payloads.set(manifest.changes[1]!.after!.digest, Buffer.from(""))
      const candidate = validate(JSON.stringify(manifest), payloads, { job, attempt: 1, checkpointID: action.id,
        baseWorkspaceDigest: value.manifest.baseWorkspaceDigest, command: value.manifest.command })
      yield* Fixture.checkpoint(action)
      yield* store.record(Fixture.scope(project), Fixture.owner, candidate)
      const expired = Fixture.candidate(job, "expired", { after: "expired text must not render", expiresIn: 1000 })
      yield* Fixture.checkpoint(expired.action)
      yield* store.record(Fixture.scope(project), Fixture.owner, expired.value)
      yield* states.change(job.id, (state) => ({ ...state, status: "completed", owner: null, ownerPID: null, leaseUntil: 0, activeSince: null }))
      // Revocation blocks new effects but preserves historical review.
      yield* JobAdmission.Service.use((jobs) => jobs.revoke(Fixture.scope(project), job.id, { reason: "Historical review fixture" }))
    }).pipe(Effect.provide(Fixture.layer(env.PHINS_DB)), Effect.scoped))
    await Bun.sleep(1100)
    const host = Bun.spawn(command(["agent-host", "--directory", project, "--nonce", randomUUID()]), { cwd: project, env, stdin: "ignore", stdout: "ignore", stderr: "pipe" })
    children.push(host); const errors = new Response(host.stderr).text()
    const registration = await until(async () => {
      if (host.exitCode !== null) throw new Error(await errors)
      return fs.readFile(`${home}/.phins/state/agents/${createHash("sha256").update(project).digest("hex")}.json`, "utf8")
        .then((raw) => JSON.parse(raw) as { id: string; url: string; password: string }).catch(() => undefined)
    }, "host")
    let screen = "", rawOutput = "", width = 120, redrawAfter = 0
    const stages: string[] = []
    const decoder = new TextDecoder()
    const tui = Bun.spawn(command([project]), { cwd: project, env, terminal: { cols: 120, rows: 44,
      data(_terminal, bytes) { const text = decoder.decode(bytes, { stream: true }); screen += text; rawOutput += text } } })
    children.push(tui)
    const shown = (label: string) => until(async () => {
      if (Bun.stripANSI(screen).includes(label)) return true
      if (Date.now() >= redrawAfter) { width = width === 120 ? 121 : 120; tui.terminal!.resize(width, 44); redrawAfter = Date.now() + 250 }
    }, `TUI ${label}`).catch((error) => { throw new Error(`${error.message}\n${stages.slice(-4).join("\n")}\n${Bun.stripANSI(screen).slice(-6000)}`) })
    const press = async (keys: string, label: string) => { screen = ""; tui.terminal!.write(keys); await shown(label); await Bun.sleep(100); stages.push(`${label}: ${Bun.stripANSI(screen).slice(-3000)}`) }
    await shown("Ask Phins")
    await press("/jobs", "Background jobs and approvals")
    await press("\r", "Background jobs")
    await shown("Artifact fixture")
    await press("\u001b[B\r", "Review output candidates")
    await shown("completed")
    // Transcript is first for the completed fixture; candidates follow.
    await press("\u001b[B\r", "Output candidates")
    await shown("expired"); await shown("Exit 7")
    expect(screen).not.toContain("reviewed")
    // The store orders oldest first: review candidate, then expired candidate.
    await press("\u001b[B\r", "Candidate details")
    await shown("expired")
    expect(screen).not.toContain("expired text must not render")
    await press("\u001b[B\r", "Output candidates")
    await shown("Exit 7")
    await press("\r", "Candidate details")
    await shown("Exit 7"); await shown("grant revoked"); await shown("Expires:")
    await shown("update · src/a.txt"); await shown("create · src/empty.txt"); await shown("delete · src/deleted.txt")
    await press("\r", "Unified diff")
    await shown("reviewed"); await shown("old")
    await press("\u0004", "Review only")
    await press("\u0015", "Review only")
    expect(tui.exitCode).toBeNull()
    await press("\u001b[B\r", "before text (JSON escaped)")
    await shown('"old\\n"')
    await press("\u001b[B\r", "after text (JSON escaped)")
    await shown('\\uFEFFreviewed\\r\\n')
    await press("\u001b[B\r", "Candidate details")
    await shown("create · src/empty.txt")
    await press("\u001b[B\r", "create · src/empty.txt")
    await press("\u001b[B\r", "File absent")
    await press("\u001b[B\r", "after text (JSON escaped)")
    await shown('""')
    await press("\u001b[B\r", "Candidate details")
    await shown("delete · src/deleted.txt")
    await press("\u001b[B\u001b[B\r", "delete · src/deleted.txt")
    await press("\u001b[B\u001b[B\r", "File absent")
    await press("\u001b[B\r", "Candidate details")
    // Escape closes review; the next open fetches from storage again.
    await press("\u001b", "Ask Phins")
    tui.terminal!.write("\u0004")
    await until(async () => tui.exitCode !== null ? true : undefined, "TUI exit")
    expect(await tui.exited).toBe(0)
    expect(rawOutput).not.toContain(registration.password)
    expect(await fs.readFile(`${project}/src/a.txt`, "utf8")).toBe("old\n")
    expect(await fs.readFile(`${project}/src/deleted.txt`, "utf8")).toBe("old\n")
    expect((await fs.readdir(`${project}/src`)).toSorted()).toEqual(["a.txt", "deleted.txt"])
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill("SIGTERM")
    await Promise.all(children.map(async (child) => { const timer = setTimeout(() => child.kill("SIGKILL"), 3000)
      try { await child.exited } finally { clearTimeout(timer); child.terminal?.close() } }))
    await fs.rm(home, { recursive: true, force: true })
  }
}, 120_000)
