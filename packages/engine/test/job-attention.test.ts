import { expect, test } from "bun:test"
import { Effect } from "effect"
import * as Attention from "../src/jobs/attention"
import { JobState } from "../src/jobs/state"
import * as Fixture from "./fixture/job-artifact"
import { tmpdir } from "./fixture/tmpdir"

test("notices ignore heartbeat changes, persist acknowledgment and distinguish new outcomes", async () => {
  await using tmp = await tmpdir()
  const filename = `${tmp.path}/jobs.db`
  const result = await Effect.runPromise(Effect.gen(function* () {
    const job = yield* Fixture.admit(tmp.path), states = yield* JobState.Service
    const state = yield* states.change(job.id, (value) => ({ ...value, status: "blocked", owner: null }))
    const notice = Attention.notice(state)!
    expect(Attention.notice({ ...state, updatedAt: state.updatedAt + 1000, leaseUntil: Date.now() })).toEqual(notice)
    yield* states.change(job.id, (value) => ({ ...value, acknowledgedNotice: notice.digest }))
    return { id: job.id, notice }
  }).pipe(Effect.provide(Fixture.layer(filename)), Effect.scoped))
  await Effect.runPromise(Effect.gen(function* () {
    const states = yield* JobState.Service, state = (yield* states.get(result.id))!
    expect(Attention.notice(state)).toBeUndefined()
    const done = yield* states.change(result.id, (value) => ({ ...value, status: "completed" }))
    expect(Attention.notice(done)?.digest).not.toBe(result.notice.digest)
    expect(JobState.publicInfo(done)).not.toHaveProperty("acknowledgedNotice")
  }).pipe(Effect.provide(Fixture.layer(filename)), Effect.scoped))
})

test("recovery permits safe checkpoints and refuses live ownership or uncertain effects", async () => {
  await using tmp = await tmpdir()
  await Effect.runPromise(Effect.gen(function* () {
    const job = yield* Fixture.admit(tmp.path), states = yield* JobState.Service
    const state = yield* states.change(job.id, (value) => ({ ...value, status: "blocked", owner: null }))
    const action = Fixture.candidate(job).action
    expect(Attention.recovery(state, [action]).canResume).toBe(true)
    expect(Attention.recovery({ ...state, owner: "live" }, [action]).canResume).toBe(false)
    const report = Attention.recovery(state, [{ ...action, status: "executing", settlement: undefined }])
    expect(report.canResume).toBe(false)
    expect(report.checkpoints[0]).toMatchObject({ tool: "bash", status: "executing", input: { command: "pnpm test" } })
  }).pipe(Effect.provide(Fixture.layer(`${tmp.path}/jobs.db`)), Effect.scoped))
})
