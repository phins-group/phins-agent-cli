/** Real CLI/local transport/SQLite review of scripted durable evidence. No inference or build-mode claim. */
import { expect, test } from "bun:test"
import { Effect } from "effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import * as Fixture from "../../../engine/test/fixture/job-artifact"
import { JobArtifactStore } from "@phins/engine/jobs/artifact-store"
import { JobState } from "@phins/engine/jobs/state"

const entry = path.resolve(import.meta.dir, "../../src/index.ts"), binary = process.env.PHINS_TEST_CLI_BINARY
test("candidate review CLI preserves private evidence across restart, fences auth/workspace and never imports", async () => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "phins-artifact-cli-")))
  const project = path.join(home, "project"), other = path.join(home, "other")
  const environment = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), TERM: "dumb", PHINS_TEST_HOME: home,
    PHINS_TEST_MANAGED_CONFIG_DIR: `${home}/managed`, PHINS_CONFIG_DIR: `${home}/config`, PHINS_DB: `${home}/jobs.db`,
    PHINS_DISABLE_MODELS_FETCH: "true", PHINS_DISABLE_AUTOUPDATE: "true", PHINS_MODELS_PATH: `${home}/models.json`, PHINS_CHANNEL: "local" }
  const children: Bun.Subprocess[] = []
  const spawn = (args: string[], directory = project) => {
    const proc = Bun.spawn(binary ? [binary, ...args] : [process.execPath, entry, ...args], {
      cwd: directory, env: environment, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    children.push(proc)
    return { proc, stdout: new Response(proc.stdout).text(), stderr: new Response(proc.stderr).text() }
  }
  const wait = async (proc: Bun.Subprocess) => {
    const timer = setTimeout(() => proc.kill("SIGKILL"), 20_000)
    try { return await proc.exited } finally { clearTimeout(timer) }
  }
  const cli = async (args: string[], directory = project, success = true) => {
    const result = spawn([...args, "--project", directory], directory)
    const exit = await wait(result.proc), stdout = await result.stdout, stderr = await result.stderr
    if (!success) { expect(exit).not.toBe(0); return undefined }
    expect(exit, stderr).toBe(0)
    return JSON.parse(stdout)
  }
  const start = async (directory = project) => {
    const child = spawn(["agent-host", "--directory", directory, "--nonce", randomUUID()], directory)
    const file = `${home}/.phins/state/agents/${createHash("sha256").update(directory).digest("hex")}.json`
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      if (child.proc.exitCode !== null) throw new Error(`Fixture host exited: ${await child.stderr}`)
      const value = await fs.readFile(file, "utf8").then((text) => JSON.parse(text)).catch((error) => {
        if (error.code !== "ENOENT") throw error
      })
      if (value?.pid === child.proc.pid) return { ...child, registration: value as { id: string; url: string; password: string } }
      await Bun.sleep(25)
    }
    throw new Error("Fixture host startup timed out")
  }
  try {
    await fs.mkdir(project); await fs.mkdir(other); await fs.mkdir(`${project}/src`)
    await fs.writeFile(`${project}/src/a.txt`, "old\n"); await fs.writeFile(`${home}/models.json`, "{}")
    const saved = await Effect.runPromise(Effect.gen(function* () {
      const job = yield* Fixture.admit(project), store = yield* JobArtifactStore.Service, states = yield* JobState.Service
      const { value, action } = Fixture.candidate(job, "cli", { after: "\ufeffreviewed\r\n" })
      yield* Fixture.checkpoint(action)
      const summary = yield* store.record(Fixture.scope(project), Fixture.owner, value)
      yield* states.change(job.id, (state) => ({ ...state, status: "completed", owner: null, ownerPID: null, leaseUntil: 0, activeSince: null }))
      return { jobID: job.id, id: summary.id }
    }).pipe(Effect.provide(Fixture.layer(environment.PHINS_DB)), Effect.scoped))
    const host = await start(), route = `/api/job/${saved.jobID}/artifacts`
    const auth = { authorization: `Basic ${Buffer.from(`phins:${host.registration.password}`).toString("base64")}`,
      "x-phins-service-generation": host.registration.id }
    expect((await fetch(`${host.registration.url}${route}`)).status).toBe(401)
    expect((await fetch(`${host.registration.url}${route}?directory=${encodeURIComponent(other)}`, { headers: auth })).status).toBe(403)
    expect((await fetch(`${host.registration.url}${route}`, { headers: { ...auth, "x-phins-service-generation": randomUUID() } })).status).toBe(409)
    expect((await fetch(`${host.registration.url}${route}`, { method: "POST", headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ trusted: true, digest: saved.id }) })).ok).toBe(false)
    const list = await cli(["job", "artifacts", saved.jobID])
    expect(list).toHaveLength(1); expect(list[0].id).toBe(saved.id)
    expect(JSON.stringify(list)).not.toContain("reviewed")
    const review = await cli(["job", "artifact", saved.jobID, saved.id])
    expect(review.files).toEqual([{ path: "src/a.txt", operation: "update", before: "old\n", after: "\ufeffreviewed\r\n" }])
    await start(other)
    await cli(["job", "artifacts", saved.jobID], other, false)
    await cli(["job", "artifact", saved.jobID, saved.id], other, false)
    host.proc.kill("SIGTERM"); await wait(host.proc)
    await start()
    expect((await cli(["job", "artifact", saved.jobID, saved.id])).files).toEqual(review.files)
    await cli(["job", "revoke", saved.jobID, "--reason", "Fixture revoked"])
    expect((await cli(["job", "artifact", saved.jobID, saved.id])).summary.jobStatus).toBe("revoked")
    expect(await fs.readFile(`${project}/src/a.txt`, "utf8")).toBe("old\n")
    expect(await fs.readdir(`${project}/src`)).toEqual(["a.txt"])
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill("SIGTERM")
    await Promise.all(children.map((child) => wait(child)))
    await fs.rm(home, { recursive: true, force: true })
  }
}, 120_000)
