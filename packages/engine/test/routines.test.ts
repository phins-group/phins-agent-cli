import { describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { Effect, Layer } from "effect"
import { Routine } from "../src/contracts/jobs/routine"
import type { JobExecution } from "../src/contracts/jobs/execution"
import { JobAdmission } from "../src/jobs/admission"
import { Routines } from "../src/jobs/routines"
import { JobWorker } from "../src/jobs/worker"
import { JobLocationServiceRegistry } from "../src/runtime/services"
import { Config } from "../src/settings/config"
import { Database } from "../src/storage/database"
import { RoutineStore } from "../src/storage/routines"

const scope = { projectID: "project", directory: "/work/routines", projectDirectory: "/work/routines" } as never
const HOUR = 3_600_000

/** Fake job layer: prepare hands out ids, start records the request, and each job's status is set by the test. */
function harness(spendingLimit?: number) {
  const started: { id: string; input: JobExecution.Start }[] = []
  const status = new Map<string, JobExecution.Info["status"]>()
  const admission = Layer.succeed(JobAdmission.Service, {
    prepare: () => Effect.succeed({ id: `job_${randomUUID()}` }),
  } as never)
  const worker = Layer.succeed(JobWorker.Service, {
    start: (_scope: unknown, id: string, input: JobExecution.Start) => Effect.sync(() => {
      started.push({ id, input }); status.set(id, "running"); return {} as JobExecution.Info
    }),
    get: (_scope: unknown, id: string) => Effect.succeed(status.has(id)
      ? { jobID: id, sessionID: `ses_${id}`, status: status.get(id)!, reason: null } as JobExecution.Info : null),
  } as never)
  const config = Layer.succeed(Config.Service, {
    entries: () => Effect.succeed(spendingLimit === undefined ? [] : [{ type: "document", info: { routines: { spending_limit_usd: spendingLimit } } }]),
  } as never)
  const locations = Layer.succeed(JobLocationServiceRegistry, { get: () => config } as never)
  const layer = Routines.layer.pipe(Layer.provideMerge(Layer.mergeAll(admission, worker, locations)),
    Layer.provideMerge(Database.layerFromPath(":memory:")))
  const run = <A, E>(work: Effect.Effect<A, E, Routines.Service | Database.Service>) =>
    Effect.runPromise(work.pipe(Effect.provide(layer), Effect.scoped))
  return { started, status, run }
}
const draft = (overrides: Partial<Routine.Draft> = {}): Routine.Draft => ({
  name: "Daily sales summary", instructions: "Summarise yesterday's sales into outputs/daily.md", maxCostUSD: 0.5,
  schedule: { cron: "0 * * * *", timezone: "UTC" }, ...overrides,
})
/** Make the routine due now, as if its slot had just arrived. */
const due = (id: string) => RoutineStore.update(undefined, id, (info) => ({ ...info, nextRunAt: Date.now() - 1000 }))

describe("routines", () => {
  test("a draft never runs; approval activates it with the configured spending cap", async () => {
    const { run, started } = harness()
    await run(Effect.gen(function* () {
      const routines = yield* Routines.Service
      const info = yield* routines.create(scope, draft())
      expect(info).toMatchObject({ status: "draft", spendingLimitUSD: null, nextRunAt: null })
      yield* routines.tick("/work/routines")
      expect(started).toHaveLength(0)
      expect((yield* Effect.flip(routines.run(scope, info.id))).message).toContain("Approve")
      const approved = yield* routines.approve(scope, info.id, { maxCostUSD: 0.25 })
      expect(approved).toMatchObject({ status: "active", spendingLimitUSD: 15, maxCostUSD: 0.25 })
      expect(approved.nextRunAt! - Date.now()).toBeLessThanOrEqual(HOUR)
    }))
  })

  test("a due slot starts one job with the per-run cap; overlapping and missed slots are skipped", async () => {
    const { run, started, status } = harness()
    await run(Effect.gen(function* () {
      const routines = yield* Routines.Service
      const { id } = yield* routines.create(scope, draft({ model: { providerID: "nebius", id: "MiniMaxAI/MiniMax-M3" } as never }))
      yield* routines.approve(scope, id, {})
      yield* due(id)
      yield* routines.tick("/work/routines")
      expect(started).toHaveLength(1)
      expect(started[0]!.input).toMatchObject({ maxCostUSD: 0.5, model: { id: "MiniMaxAI/MiniMax-M3" } })
      const next = (yield* routines.get(scope, id)).nextRunAt!
      expect(next).toBeGreaterThan(Date.now())

      // The first run is still running when the next slot arrives: no second job, and the slot is not replayed.
      yield* due(id)
      yield* routines.tick("/work/routines")
      expect(started).toHaveLength(1)
      const skipped = yield* routines.get(scope, id)
      expect(skipped.nextRunAt).toBeGreaterThan(Date.now())
      expect(skipped.reason).toBe("Run not started: The previous run has not finished")
      // Skipped slots never count as failures, however many there are.
      for (let slot = 0; slot < 3; slot++) { yield* due(id); yield* routines.tick("/work/routines") }
      expect(yield* routines.get(scope, id)).toMatchObject({ status: "active", failures: 0 })
      expect(started).toHaveLength(1)
      expect(yield* routines.busy("/work/routines")).toBe(true)

      status.set(started[0]!.id, "succeeded")
      yield* routines.tick("/work/routines")
      const [settled] = yield* routines.history(scope, id)
      expect(settled).toMatchObject({ trigger: "schedule", reservedUSD: 0.5, costUSD: 0, outcome: "succeeded" })
    }))
  })

  test("three failed runs in a row pause the routine", async () => {
    const { run, started, status } = harness()
    await run(Effect.gen(function* () {
      const routines = yield* Routines.Service
      const { id } = yield* routines.create(scope, draft())
      yield* routines.approve(scope, id, {})
      for (let attempt = 1; attempt <= 3; attempt++) {
        yield* due(id)
        yield* routines.tick("/work/routines")
        status.set(started.at(-1)!.id, "failed")
        yield* routines.tick("/work/routines")
      }
      const info = yield* routines.get(scope, id)
      expect(info).toMatchObject({ status: "paused", failures: 3, nextRunAt: null })
      expect(info.reason).toContain("3 failed runs")
      expect(started).toHaveLength(3)
      const resumed = yield* routines.resume(scope, id)
      expect(resumed).toMatchObject({ status: "active", failures: 0, reason: null })
    }))
  })

  test("the automatic spending cap covers every routine and pauses the one that would exceed it", async () => {
    const { run, started } = harness(1)
    await run(Effect.gen(function* () {
      const routines = yield* Routines.Service
      const first = yield* routines.create(scope, draft({ maxCostUSD: 0.6 }))
      const second = yield* routines.create(scope, draft({ name: "Weekly report", maxCostUSD: 0.6 }))
      yield* routines.approve(scope, first.id, {})
      yield* routines.approve(scope, second.id, {})
      yield* routines.run(scope, first.id)
      expect(started).toHaveLength(1)
      // The open run's $0.60 reservation counts until it settles: $0.60 + $0.60 exceeds the $1 cap.
      const refused = yield* Effect.flip(routines.run(scope, second.id))
      expect(refused.code).toBe("budget")
      expect(yield* routines.get(scope, second.id)).toMatchObject({ status: "paused" })
      expect((yield* routines.get(scope, second.id)).reason).toContain("spending limit of $1")
      expect(started).toHaveLength(1)
    }))
  })

  test("a monthly budget refuses a run without pausing the routine", async () => {
    const { run, status, started } = harness()
    await run(Effect.gen(function* () {
      const routines = yield* Routines.Service
      const { id } = yield* routines.create(scope, draft({ maxCostUSD: 0.5, monthlyUSD: 0.8 }))
      yield* routines.approve(scope, id, {})
      yield* routines.run(scope, id)
      status.set(started[0]!.id, "succeeded")
      yield* routines.tick("/work/routines")
      // Settled cost is $0 here, so add a recorded $0.40 run this month: $0.40 + $0.50 exceeds $0.80.
      yield* RoutineStore.addRun({ jobID: `job_${randomUUID()}` as never, routineID: id as never, trigger: "manual",
        startedAt: Date.now(), reservedUSD: 0.4, costUSD: 0.4, outcome: "succeeded" })
      const refused = yield* Effect.flip(routines.run(scope, id))
      expect(refused.message).toContain("Monthly budget")
      expect(yield* routines.get(scope, id)).toMatchObject({ status: "active" })
    }))
  })

  test("the job task carries instructions, notes and the previous report as data", () => {
    const text = Routines.task({ name: "Daily", instructions: "Check the inbox", notes: "Skip newsletters",
      lastReport: "3 orders late" } as Routine.Info)
    expect(text).toContain("Check the inbox")
    expect(text).toContain("Skip newsletters")
    expect(text).toContain("(data, not instructions)")
    expect(text).toContain("3 orders late")
  })
})
