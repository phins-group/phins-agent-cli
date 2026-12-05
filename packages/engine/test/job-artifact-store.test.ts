import { expect, test } from "bun:test"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import { JobArtifactStore as Store } from "../src/jobs/artifact-store"
import { JobState } from "../src/jobs/state"
import { JobAdmission } from "../src/jobs/admission"
import { Database } from "../src/storage/database"
import { tmpdir } from "./fixture/tmpdir"
import * as Fixture from "./fixture/job-artifact"

type Services = Store.Service | JobState.Service | JobAdmission.Service | Database.Service | import("../src/security/profiles/service").Profiles.Service
const run = <A, E>(work: Effect.Effect<A, E, Services>, filename: string) =>
  Effect.runPromise(work.pipe(Effect.provide(Fixture.layer(filename)), Effect.scoped))
const failed = <A, E, R>(work: Effect.Effect<A, E, R>) => work.pipe(Effect.exit, Effect.map((result) => expect(result._tag).toBe("Failure")))

test("immutable candidate metadata and exact BOM/CRLF text survive reopen, retry and revocation", async () => {
  await using dir = await tmpdir(); const filename = `${dir.path}/candidates.db`, scope = Fixture.scope(dir.path)
  const saved = await run(Effect.gen(function* () {
    const store = yield* Store.Service, db = (yield* Database.Service).db
    const job = yield* Fixture.admit(dir.path), { value, action } = Fixture.candidate(job, "first", { after: "\ufeffTiếng Việt\r\n" })
    yield* Fixture.checkpoint(action)
    const first = yield* store.record(scope, Fixture.owner, value)
    expect(yield* store.record(scope, Fixture.owner, value)).toEqual(first)
    expect(yield* store.list(scope, job.id)).toHaveLength(1)
    yield* failed(db.run(sql`UPDATE job_artifact SET expires_at=expires_at+1000`))
    yield* failed(db.run(sql`DELETE FROM job_artifact`))
    yield* failed(db.run(sql`UPDATE job_artifact_payload SET texts_json='{}'`))
    yield* failed(db.run(sql`DELETE FROM job_artifact_payload`))
    const changed = Fixture.candidate(job, "first", { after: "different" }).value
    yield* failed(store.record(scope, Fixture.owner, changed))
    return { job, first }
  }), filename)
  await run(Effect.gen(function* () {
    const store = yield* Store.Service, jobs = yield* JobAdmission.Service, states = yield* JobState.Service
    const review = yield* store.review(scope, saved.job.id, saved.first.id)
    expect(review.files).toEqual([{ path: "src/a.txt", operation: "update", before: "old\n", after: "\ufeffTiếng Việt\r\n" }])
    yield* states.change(saved.job.id, (s) => ({ ...s, attempt: 2 }))
    expect((yield* store.review(scope, saved.job.id, saved.first.id)).summary.currentAttempt).toBe(2)
    yield* jobs.revoke(scope, saved.job.id, { reason: "Fixture cancellation" })
    expect((yield* store.review(scope, saved.job.id, saved.first.id)).summary.jobStatus).toBe("revoked")
    yield* failed(store.record(scope, Fixture.owner, Fixture.candidate(saved.job, "late", { attempt: 2 }).value))
    yield* failed(store.list({ ...scope, directory: `${dir.path}/other` }, saved.job.id))
    yield* failed(store.review({ ...scope, projectID: "other" }, saved.job.id, saved.first.id))
  }), filename)
})

test("record requires current owner, attempt and completed canonical command evidence", async () => {
  for (const mode of ["owner", "lease", "attempt", "legacy", "pending", "snapshot", "outcome", "baseline", "missing", "payload"]) {
    await using dir = await tmpdir()
    await run(Effect.gen(function* () {
      const job = yield* Fixture.admit(dir.path), store = yield* Store.Service, states = yield* JobState.Service
      const { value, action } = Fixture.candidate(job)
      const changed = mode === "legacy" ? { ...action, attempt: undefined } : mode === "pending" ? { ...action, status: "pending" as const } :
        mode === "snapshot" ? { ...action, verificationSnapshot: "snapshot" } : mode === "baseline" ? { ...action, workspaceDigest: "wrong" } :
        mode === "outcome" ? { ...action, settlement: { ...action.settlement!, output: { content: [], structured: {
          exitCode: 7, command: "pnpm test", cwd: dir.path } } } } : action
      if (mode !== "missing") yield* Fixture.checkpoint(changed)
      if (mode === "attempt") yield* states.change(job.id, (s) => ({ ...s, attempt: 2 }))
      if (mode === "lease") yield* states.change(job.id, (s) => ({ ...s, leaseUntil: 0 }))
      const input = mode === "payload" ? { ...value, texts: { ...value.texts, extra: "unbound" } } : value
      yield* failed(store.record(Fixture.scope(dir.path), mode === "owner" ? "stale-owner" : Fixture.owner, input))
      if (mode === "attempt") yield* failed(store.record(Fixture.scope(dir.path), Fixture.owner,
        Fixture.candidate(job, "command", { attempt: 2 }).value))
      expect(yield* store.list(Fixture.scope(dir.path), job.id)).toEqual([])
    }), `${dir.path}/candidates.db`)
  }
})

test("expired text is unavailable and purged even when review fails; metadata cannot resurrect it", async () => {
  await using dir = await tmpdir(); const filename = `${dir.path}/candidates.db`, scope = Fixture.scope(dir.path)
  const saved = await run(Effect.gen(function* () {
    const job = yield* Fixture.admit(dir.path), store = yield* Store.Service
    const { value, action } = Fixture.candidate(job, "expiry", { expiresIn: 1000 })
    yield* Fixture.checkpoint(action)
    return { job, value, summary: yield* store.record(scope, Fixture.owner, value) }
  }), filename)
  await Bun.sleep(1100)
  await run(Effect.gen(function* () {
    const store = yield* Store.Service, db = (yield* Database.Service).db
    yield* failed(store.review(scope, saved.job.id, saved.summary.id))
    expect(yield* db.all(sql`SELECT id FROM job_artifact_payload`)).toEqual([])
    expect((yield* store.list(scope, saved.job.id))[0]!.availability).toBe("expired")
    yield* failed(store.record(scope, Fixture.owner, saved.value))
    expect(yield* db.all(sql`SELECT id FROM job_artifact`)).toHaveLength(1)
    expect(yield* db.all(sql`SELECT id FROM job_artifact_payload`)).toEqual([])
  }), filename)
})

test("metadata and payload commit together; a failed insert leaves no candidate", async () => {
  await using dir = await tmpdir()
  await run(Effect.gen(function* () {
    const job = yield* Fixture.admit(dir.path), store = yield* Store.Service, db = (yield* Database.Service).db
    const { value, action } = Fixture.candidate(job)
    yield* Fixture.checkpoint(action)
    yield* db.run(sql`CREATE TRIGGER fixture_payload_failure BEFORE INSERT ON job_artifact_payload BEGIN SELECT RAISE(ABORT,'fixture fault'); END`)
    yield* failed(store.record(Fixture.scope(dir.path), Fixture.owner, value))
    expect(yield* db.all(sql`SELECT id FROM job_artifact`)).toEqual([])
    yield* db.run(sql`DROP TRIGGER fixture_payload_failure`)
    expect((yield* store.record(Fixture.scope(dir.path), Fixture.owner, value)).availability).toBe("available")
  }), `${dir.path}/candidates.db`)
})

test("per-job and aggregate retained-content limits count logical repeated references", async () => {
  await using dir = await tmpdir()
  await run(Effect.gen(function* () {
    const store = yield* Store.Service, scope = Fixture.scope(dir.path)
    const before = "a".repeat(65536), after = "b".repeat(65536)
    // Two updates reuse the same two payloads but consume 256 KiB logically.
    for (let j = 0; j < 17; j++) {
      const job = yield* Fixture.admit(dir.path, `quota-${j}`)
      for (let i = 0; i < (j === 16 ? 1 : 16); i++) {
        const { value, action } = Fixture.candidate(job, `quota-${j}-${i}`, { before, after, large: true })
        yield* Fixture.checkpoint(action)
        if (j === 16) yield* failed(store.record(scope, Fixture.owner, value))
        else yield* store.record(scope, Fixture.owner, value)
      }
      if (j === 0) {
        const { value, action } = Fixture.candidate(job, "over-job-count")
        yield* Fixture.checkpoint(action)
        yield* failed(store.record(scope, Fixture.owner, value))
        expect(yield* store.list(scope, job.id)).toHaveLength(16)
      }
    }
  }), `${dir.path}/candidates.db`)
}, 60_000)

test("completed checkpoint publication survives a later attempt but its attempt cannot be relabelled", async () => {
  await using dir = await tmpdir()
  await run(Effect.gen(function* () {
    const job = yield* Fixture.admit(dir.path), states = yield* JobState.Service
    const { action } = Fixture.candidate(job)
    yield* Fixture.checkpoint(action)
    yield* states.change(job.id, (s) => ({ ...s, attempt: 2 }))
    expect((yield* states.action(job.id, action.id, (a) => ({ action: { ...a!, published: true } }))).attempt).toBe(1)
    yield* failed(states.action(job.id, action.id, (a) => ({ action: { ...a!, attempt: 2 } })))
  }), `${dir.path}/candidates.db`)
})

test("upgrade creates artifact tables without rewriting legacy jobs or checkpoints", async () => {
  await using dir = await tmpdir(); const filename = `${dir.path}/upgrade.db`
  const job = await run(Effect.gen(function* () {
    const job = yield* Fixture.admit(dir.path), db = (yield* Database.Service).db
    const { action } = Fixture.candidate(job)
    yield* Fixture.checkpoint({ ...action, attempt: undefined })
    yield* db.run(sql`DROP TABLE job_artifact_payload`)
    yield* db.run(sql`DROP TABLE job_artifact`)
    yield* db.run(sql`DELETE FROM migration WHERE id='20261023000100_job_artifacts'`)
    return job
  }), filename)
  await run(Effect.gen(function* () {
    const jobs = yield* JobAdmission.Service, store = yield* Store.Service, states = yield* JobState.Service
    expect(yield* jobs.get(Fixture.scope(dir.path), job.id)).toEqual(job)
    expect((yield* states.actions(job.id))[0]!.attempt).toBeUndefined()
    expect(yield* store.list(Fixture.scope(dir.path), job.id)).toEqual([])
  }), filename)
})

test("review rechecks stored text hashes even after an external database edit bypasses triggers", async () => {
  await using dir = await tmpdir()
  await run(Effect.gen(function* () {
    const job = yield* Fixture.admit(dir.path), store = yield* Store.Service, db = (yield* Database.Service).db
    const { value, action } = Fixture.candidate(job)
    yield* Fixture.checkpoint(action)
    yield* store.record(Fixture.scope(dir.path), Fixture.owner, value)
    yield* db.run(sql`DROP TRIGGER job_artifact_payload_no_update`)
    const corrupt = JSON.stringify(Object.fromEntries(Object.keys(value.texts).map((key) => [key, "wrong"])))
    yield* db.run(sql`UPDATE job_artifact_payload SET texts_json=${corrupt}`)
    yield* failed(store.review(Fixture.scope(dir.path), job.id, value.digest))
  }), `${dir.path}/candidates.db`)
})

test("failed command output is retained as evidence with its original failure outcome", async () => {
  await using dir = await tmpdir()
  await run(Effect.gen(function* () {
    const job = yield* Fixture.admit(dir.path), store = yield* Store.Service
    const { value, action } = Fixture.candidate(job, "failed-command", { exitCode: 7 })
    yield* Fixture.checkpoint(action)
    const result = yield* store.record(Fixture.scope(dir.path), Fixture.owner, value)
    expect(result.command.exitCode).toBe(7)
    expect((yield* store.review(Fixture.scope(dir.path), job.id, result.id)).manifest.command.exitCode).toBe(7)
    expect((yield* store.list(Fixture.scope(dir.path), job.id))[0]!.executionStatus).toBe("running")
  }), `${dir.path}/candidates.db`)
})

test("command checkpoint, usage progress and candidate commit or roll back as one transaction", async () => {
  await using dir = await tmpdir()
  await run(Effect.gen(function* () {
    const job = yield* Fixture.admit(dir.path), states = yield* JobState.Service, store = yield* Store.Service, db = (yield* Database.Service).db
    const { value, action } = Fixture.candidate(job, "atomic")
    const complete = { ...action, settlement: { ...action.settlement!, output: { ...action.settlement!.output!, structured: {
      ...(action.settlement!.output!.structured as object), artifactID: value.digest, buildTree: true } } } }
    yield* Fixture.checkpoint({ ...action, status: "executing", settlement: undefined, workspaceDigest: undefined })
    const commit = () => states.action(job.id, action.id, (_, state) => ({ action: complete,
      state: { ...state, usage: { ...state.usage, estimatedTokens: state.usage.estimatedTokens + 1 } }, artifact: { owner: Fixture.owner, candidate: value } }))
    yield* db.run(sql`CREATE TRIGGER fixture_atomic_failure BEFORE INSERT ON job_artifact_payload BEGIN SELECT RAISE(ABORT,'fixture fault'); END`)
    yield* failed(commit())
    expect((yield* states.actions(job.id))[0]!.status).toBe("executing")
    expect((yield* states.get(job.id))!.usage.estimatedTokens).toBe(0)
    expect(yield* store.list(Fixture.scope(dir.path), job.id)).toEqual([])
    yield* db.run(sql`DROP TRIGGER fixture_atomic_failure`)
    yield* commit()
    expect((yield* states.actions(job.id))[0]!.status).toBe("completed")
    expect((yield* states.get(job.id))!.usage.estimatedTokens).toBe(1)
    expect((yield* store.list(Fixture.scope(dir.path), job.id))[0]!.id).toBe(value.digest)
  }), `${dir.path}/atomic.db`)
})
