import { expect, test } from "bun:test"
import { Cause, Effect, Exit, Fiber, Layer, Scope } from "effect"
import { JobAdmission } from "../src/jobs/admission"
import { JobState } from "../src/jobs/state"
import { Profiles } from "../src/security/profiles/service"
import { JobSandbox } from "../src/execution/job-sandbox"
import * as Command from "../src/execution/job-command"
import * as Ownership from "../src/execution/workspace-ownership"
import { Flock } from "../src/shared/flock"
import * as SqliteProfiles from "../src/storage/profiles"
import * as SqliteJobs from "../src/storage/jobs"
import * as SqliteStates from "../src/storage/job-execution"
import { Database } from "../src/storage/database"
import { AbsolutePath } from "../src/shared/schema"
import { Session } from "../src/contracts/session/info"
import { SessionMessage } from "../src/sessions/messages/service"
import { AgentRegistry } from "../src/agents/registry"
import { LLMEvent } from "../src/inference/api"
import * as Coding from "../src/jobs/coding"
import { tmpdir } from "./fixture/tmpdir"

const sandbox = Layer.succeed(JobSandbox.Service, JobSandbox.Service.of({ check: (_, workspace) =>
  Effect.promise(async () => ({ supported: true, reasons: [], enforcement: {
    adapter: "macos-seatbelt-v1" as const, hostPolicyDigest: await JobSandbox.hostPolicyDigest(workspace),
    programs: [], checkedAt: Date.now(),
  } })) }))
const layer = (filename: string) => Layer.mergeAll(JobAdmission.layer, SqliteStates.layer).pipe(
  Layer.provideMerge(Profiles.layer.pipe(Layer.provide(SqliteProfiles.layer))),
  Layer.provide(SqliteJobs.layer), Layer.provide(sandbox), Layer.provide(Database.layerFromPath(filename)))
const run = <A, E>(work: Effect.Effect<A, E, JobState.Service | JobAdmission.Service | Profiles.Service>, filename: string) =>
  Effect.runPromise(work.pipe(Effect.provide(layer(filename)), Effect.scoped))
const failed = <A, E, R>(work: Effect.Effect<A, E, R>) => work.pipe(Effect.exit, Effect.map((exit) => expect(exit._tag).toBe("Failure")))

test("job command literals round-trip without interpreting shell input", () => {
  const args = ["", "space here", "one'two", '"double"', "$HOME", "`touch pwned`", "$(id)",
    "; rm -rf /", "&&", "a\\b", "*.ts", "中文 tiếng Việt"]
  expect(Command.parse(Command.format("node", args))).toEqual({ program: "node", args })
  for (const input of ["node x; echo y", "node $HOME", "node $(id)", "node *.ts", "node x | cat",
    "node x && true", "node x > out", "/tmp/node x", "node 'unterminated", "node x\\", "node\nx"])
    expect(() => Command.parse(input)).toThrow()
})

test("parallel foreground sessions keep jobs excluded until the last workspace holder exits", async () => {
  await using tmp = await tmpdir()
  const exclusive = () => Flock.acquire("workspace-fixture", { dir: tmp.path, timeoutMs: 0 })
  const shared = Ownership.shared(exclusive)
  const first = await Effect.runPromise(Scope.make()), second = await Effect.runPromise(Scope.make())
  try {
    await Effect.runPromise(shared(tmp.path).pipe(Effect.provideService(Scope.Scope, first)))
    await Effect.runPromise(shared(tmp.path).pipe(Effect.provideService(Scope.Scope, second)))
    await expect(exclusive()).rejects.toThrow()
    await Effect.runPromise(Scope.close(first, Exit.void))
    await expect(exclusive()).rejects.toThrow()
    await Effect.runPromise(Scope.close(second, Exit.void))
    await using job = await exclusive()
    const denied = await Effect.runPromise(shared(tmp.path).pipe(Effect.scoped, Effect.exit))
    expect(denied._tag).toBe("Failure")
  } finally {
    await Effect.runPromise(Scope.close(first, Exit.void))
    await Effect.runPromise(Scope.close(second, Exit.void))
  }
})

test("cancelling a job during workspace acquisition releases the lock before its scope exits", async () => {
  await using tmp = await tmpdir()
  const exclusive = () => Flock.acquire("workspace-fixture", { dir: tmp.path, timeoutMs: 0 })
  const acquired = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
  let lock: Flock.Lease | undefined, started = false
  const fiber = Effect.runFork(Effect.scoped(Effect.gen(function* () {
    yield* Ownership.holdExclusive(tmp.path, async () => {
      lock = await exclusive()
      acquired.resolve()
      // The OS lock exists, but the asynchronous acquisition has not returned it yet.
      await deliver.promise
      return lock
    })
    started = true
  })))
  try {
    await acquired.promise
    await expect(exclusive()).rejects.toThrow()
    // Deliver interruption synchronously, before releasing the acquisition gate.
    fiber.interruptUnsafe()
    deliver.resolve()
    const exit = await Effect.runPromise(Fiber.await(fiber))
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    expect(started).toBe(false)
    await using next = await exclusive()
    expect(next).toBeDefined()
  } finally {
    deliver.resolve()
    await Effect.runPromise(Fiber.interrupt(fiber))
    // Only the failing regression leaves this lease behind; scoped release is not idempotent.
    await lock?.release().catch(() => {})
  }
})

test("durable job options, cumulative usage and action checkpoints survive reopen and reject replay", async () => {
  await using tmp = await tmpdir()
  const filename = `${tmp.path}/jobs.db`
  const scope = { projectID: "global", directory: tmp.path, projectDirectory: AbsolutePath.make(tmp.path) }
  const admitted = await run(Effect.gen(function* () {
    const admission = yield* JobAdmission.Service, profiles = yield* Profiles.Service, states = yield* JobState.Service
    const profile = yield* profiles.get("builtin.inspect")
    const job = yield* admission.prepare(scope, { requestID: "state-1", name: "State", task: "Inspect",
      profile: { profileID: profile.profile.id, revision: profile.revision.revision, expectedDigest: profile.revision.digest } })
    const initial = yield* states.start(job, "ses_fixture", { verification: [] })
    expect(yield* states.start(job, "ses_different_retry", { verification: [] })).toEqual(initial)
    yield* failed(states.start(job, "ses_fixture", { verification: ["changed"] }))
    yield* failed(states.start(job, "ses_fixture", { verification: [], verificationMode: "snapshot-read-only" }))
    yield* states.change(job.id, (current) => ({ ...current, status: "running", owner: "owner",
      ownerPID: process.pid, leaseUntil: Date.now() + 60_000, activeSince: Date.now() }))
    yield* Effect.all([1, 2].map(() => states.change(job.id, (current) => {
      JobState.owned(current, "owner")
      return { ...current, usage: { ...current.usage, modelCalls: current.usage.modelCalls + 1 } }
    })), { concurrency: "unbounded" })
    expect((yield* states.get(job.id))!.usage.modelCalls).toBe(2)
    yield* failed(states.change(job.id, (current) => {
      JobState.owned(current, "stale-owner")
      return current
    }))
    yield* failed(states.change(job.id, (current) => ({ ...current, usage: { ...current.usage, modelCalls: 0 } })))
    yield* failed(states.change(job.id, (current) => ({ ...current, sessionID: "ses_another" })))
    yield* failed(states.change(job.id, (current) => ({ ...current, start: { verification: ["changed"] } })))
    yield* states.change(job.id, (current) => ({ ...current,
      verificationSubject: { snapshot: "fixture-snapshot", workspaceDigest: "fixture-workspace" } }))
    yield* failed(states.change(job.id, (current) => ({ ...current,
      verificationSubject: { snapshot: "replaced-snapshot", workspaceDigest: "fixture-workspace" } })))
    yield* states.change(job.id, (current) => ({ ...current, independentVerification: {
      receiptID: "fixture-receipt", snapshot: "fixture-snapshot", workspaceDigest: "fixture-workspace", verifierDigest: "fixture-verifier",
    } }))
    yield* failed(states.change(job.id, (current) => ({ ...current, independentVerification: undefined })))
    const invocation = { sessionID: Session.ID.make(initial.sessionID), assistantMessageID: SessionMessage.ID.make("msg_fixture"),
      agent: AgentRegistry.ID.make("build"), call: LLMEvent.toolCall({ id: "call_fixture", name: "write",
        input: { path: "result.txt", content: "original" } }) }
    const action: JobState.Action = { id: "checkpoint", jobID: job.id, invocation, status: "pending", published: false }
    yield* states.action(job.id, action.id, () => ({ action }))
    yield* failed(states.action(job.id, action.id, (current) => ({
      action: { ...current!, verificationSnapshot: "different-scope" },
    })))
    yield* states.action(job.id, action.id, (current) => ({ action: { ...current!, status: "executing" } }))
    yield* failed(states.action(job.id, action.id, () => ({ action })))
    yield* states.action(job.id, action.id, (current) => ({ action: { ...current!, status: "completed",
      settlement: { result: { type: "text", value: "written once" } } } }))
    yield* failed(states.action(job.id, action.id, (current) => ({ action: { ...current!, invocation: { ...invocation,
      call: LLMEvent.toolCall({ id: "call_fixture", name: "write", input: { path: "result.txt", content: "changed" } }) } } })))
    yield* states.action(job.id, action.id, (current) => ({ action: { ...current!, published: true } }))
    yield* failed(states.action(job.id, action.id, (current) => ({ action: { ...current!, published: false } })))
    // Revocation and model/effect admission share the SQLite transaction boundary.
    yield* admission.revoke(scope, job.id, { reason: "Cancel" })
    yield* failed(states.change(job.id, (current) => ({ ...current, usage: { ...current.usage, modelCalls: 3 } })))
    yield* states.action(job.id, "pending", () => ({ action: { ...action, id: "pending" } }))
    yield* failed(states.action(job.id, "pending", (current) => ({ action: { ...current!, status: "executing" } })))
    expect((yield* states.get(job.id))!.usage.modelCalls).toBe(2)
    return job
  }), filename)
  await run(Effect.gen(function* () {
    const states = yield* JobState.Service
    expect((yield* states.get(admitted.id))!.usage.modelCalls).toBe(2)
    expect((yield* states.get(admitted.id))!.independentVerification?.receiptID).toBe("fixture-receipt")
    const actions = yield* states.actions(admitted.id)
    expect(actions.find((action) => action.id === "checkpoint")).toMatchObject({ status: "completed", published: true })
    expect(actions.find((action) => action.id === "pending")).toMatchObject({ status: "pending", published: false })
  }), filename)
})

test("coding configuration, original subject and progress persist atomically with completed actions", async () => {
  await using tmp = await tmpdir()
  const filename = `${tmp.path}/coding.db`
  const scope = { projectID: "global", directory: tmp.path, projectDirectory: AbsolutePath.make(tmp.path) }
  const configuration: Coding.Configuration = { version: 1, safe: true, maxCorrections: 1,
    checks: [{ ruleID: "tests", command: "node --test" }] }
  const job = await run(Effect.gen(function* () {
    const admission = yield* JobAdmission.Service, profiles = yield* Profiles.Service, states = yield* JobState.Service
    const profile = yield* profiles.get("builtin.inspect")
    const job = yield* admission.prepare(scope, { requestID: "coding", name: "Coding", task: "Fix",
      profile: { profileID: profile.profile.id, revision: profile.revision.revision, expectedDigest: profile.revision.digest } })
    yield* states.start(job, "ses_coding", {}, configuration)
    yield* failed(states.start(job, "ses_coding", {}, { ...configuration, maxCorrections: 2 }))
    yield* failed(states.change(job.id, (current) => ({ ...current, coding: undefined })))
    yield* states.change(job.id, (current) => ({ ...current, coding: { ...current.coding!,
      initialSnapshot: "a".repeat(40), workspaceDigest: "b".repeat(64) } }))
    yield* failed(states.change(job.id, (current) => ({ ...current, coding: { ...current.coding!, initialSnapshot: "c".repeat(40) } })))
    const invocation = { sessionID: Session.ID.make("ses_coding"), assistantMessageID: SessionMessage.ID.make("msg_coding"),
      agent: AgentRegistry.ID.make("build"), call: LLMEvent.toolCall({ id: "write", name: "write",
        input: { path: "src/a.ts", content: "updated" } }) }
    yield* states.action(job.id, "coding-write", () => ({ action: {
      id: "coding-write", jobID: job.id, invocation, status: "executing", published: false,
    } }))
    const settlement = { result: { type: "text" as const, value: "Written" } }
    // A rejected state change must also roll back the action settlement.
    yield* failed(states.action(job.id, "coding-write", (action, current) => ({
      action: { ...action!, status: "completed", settlement }, state: { ...current, coding: { ...current.coding!,
        configuration: { ...configuration, maxCorrections: 2 } } },
    })))
    expect((yield* states.actions(job.id))[0]!.status).toBe("executing")
    yield* states.action(job.id, "coding-write", (action, current) => {
      const flow = Coding.flow(current.coding!)
      flow.observe({ name: "read", input: {} }, settlement.result)
      flow.observe({ name: "todowrite", input: {} }, settlement.result, { todos: [{ content: "Fix" }] })
      flow.observe({ name: "bash", input: { command: "node --test" } }, settlement.result, { exitCode: 1 })
      flow.observe(invocation.call, settlement.result)
      flow.observe({ name: "bash", input: { command: "node --test" } }, settlement.result, { exitCode: 1 })
      return { action: { ...action!, status: "completed", settlement }, state: { ...current,
        coding: { ...current.coding!, progress: flow.snapshot(), workspaceDigest: "d".repeat(64) } } }
    })
    yield* failed(states.change(job.id, (current) => ({ ...current, coding: { ...current.coding!,
      progress: Coding.initial(configuration).progress } })))
    return job
  }), filename)
  await run(Effect.gen(function* () {
    const states = yield* JobState.Service
    const state = (yield* states.get(job.id))!
    expect(state.coding?.configuration).toEqual(configuration)
    expect(state.coding?.progress).toMatchObject({ epoch: 1, failedRounds: 1, awaitingCorrection: true, baselines: ["node --test"] })
    expect(state.coding?.initialSnapshot).toBe("a".repeat(40))
    expect((yield* states.actions(job.id))[0]!.status).toBe("completed")
    expect(JobState.publicInfo(state)).not.toHaveProperty("coding")
    expect(Coding.before(state.coding!, { name: "bash", input: { command: "echo passed" } }, tmp.path)).toContain("pinned")
    expect(Coding.before(state.coding!, { name: "bash", input: { command: "node --test", workdir: "other" } }, tmp.path)).toContain("root")
  }), filename)
})
