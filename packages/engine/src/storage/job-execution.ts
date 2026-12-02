import { and, eq } from "drizzle-orm"
import { Effect, Layer, Schema } from "effect"
import { Job } from "../contracts/jobs/job"
import { JobExecution } from "../contracts/jobs/execution"
import { JobState } from "../jobs/state"
import * as Coding from "../jobs/coding"
import { hash } from "../security/grants/codec"
import { Database } from "./database"
import { JobExecutionTable as Runs, JobActionTable as Actions } from "./tables/job-execution"
import { JobTable as Jobs, GrantTable, GrantRevocationTable } from "./tables/jobs"
import { recordInTransaction } from "./job-artifacts"

const guard = <A, E, R>(work: Effect.Effect<A, E, R>) => work.pipe(Effect.catch((error) =>
  error instanceof Job.Error ? Effect.fail(error) : Effect.die(error)))
const parse = (row: typeof Runs.$inferSelect): JobState.State => {
  const state = JSON.parse(row.state_json) as JobState.State
  Schema.decodeUnknownSync(JobExecution.Info)(JobState.publicInfo(state))
  if (state.artifactImport && (state.phase !== "import" ||
    state.artifactImport.selectionDigest !== hash([state.artifactImport.candidateID, state.artifactImport.sourceAttempt, state.artifactImport.paths]) ||
    state.artifactImport.applied.some((path, i) => path !== state.artifactImport!.paths[i])))
    throw new Error("Invalid import progress")
  if (state.coding) Coding.validate(state.coding)
  if (state.jobID !== row.job_id || state.sessionID !== row.session_id || state.status !== row.status ||
    hash(state.start) !== state.startDigest) throw new Error("Invalid stored job execution")
  return state
}
export const layer = Layer.effect(JobState.Service, Effect.gen(function* () {
  const { db } = yield* Database.Service
  type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
  const load = (tx: Pick<Tx, "select">, id: string) => tx.select().from(Runs).where(eq(Runs.job_id, id)).get()
  const liveGrant = (tx: Pick<Tx, "select">, id: string) => Effect.gen(function* () {
    const row = yield* tx.select({ json: GrantTable.grant_json, revoked: GrantRevocationTable.grant_id })
      .from(GrantTable).leftJoin(GrantRevocationTable, eq(GrantRevocationTable.grant_id, GrantTable.id))
      .where(eq(GrantTable.job_id, id)).get()
    if (!row || row.revoked || (JSON.parse(row.json) as Job.Grant).expiresAt <= Date.now())
      return yield* JobState.conflict("Job admission is revoked or expired")
  })
  const write = (tx: Tx, row: typeof Runs.$inferSelect, value: JobState.State) => Effect.gen(function* () {
    if (value.jobID !== row.job_id || value.sessionID !== row.session_id) return yield* JobState.conflict("Job binding is immutable")
    const previous = parse(row)
    if (previous.reconciliation && hash(previous.reconciliation) !== hash(value.reconciliation))
      return yield* JobState.conflict("Reconciliation record is immutable")
    if (previous.artifactImport) {
      const before = previous.artifactImport, after = value.artifactImport
      if (!after || value.phase !== "import" || hash({ ...before, applied: [], workspaceDigest: "" }) !==
        hash({ ...after, applied: [], workspaceDigest: "" }) ||
        before.applied.some((path, i) => path !== after.applied[i]) || after.applied.length > before.applied.length + 1 ||
        (after.applied.length === before.applied.length && after.workspaceDigest !== before.workspaceDigest) ||
        after.applied.some((path, i) => path !== after.paths[i]))
        return yield* JobState.conflict("Import selection and completed prefix are immutable")
    } else if (value.artifactImport && (previous.status !== "completed" || previous.owner || value.phase !== "import" ||
      value.artifactImport.applied.length || value.artifactImport.sourceAttempt !== previous.attempt ||
      value.artifactImport.selectionDigest !== hash([value.artifactImport.candidateID, value.artifactImport.sourceAttempt, value.artifactImport.paths])))
      return yield* JobState.conflict("Import must bind an explicit completed-job selection")
    if (value.startDigest !== previous.startDigest || hash(value.start) !== previous.startDigest)
      return yield* JobState.conflict("Job execution options are immutable")
    if (previous.verificationSubject && (!value.verificationSubject || hash(previous.verificationSubject) !== hash(value.verificationSubject)))
      return yield* JobState.conflict("Independent verification subject is immutable")
    if (previous.independentVerification && (!value.independentVerification || hash(previous.independentVerification) !== hash(value.independentVerification)))
      return yield* JobState.conflict("Independent verification receipt is immutable")
    if (hash(previous.coding?.configuration ?? null) !== hash(value.coding?.configuration ?? null))
      return yield* JobState.conflict("Coding workflow configuration is immutable")
    if (value.coding) {
      yield* apply(() => Coding.validate(value.coding!))
      const before = previous.coding!
      if (before.initialSnapshot && before.initialSnapshot !== value.coding.initialSnapshot)
        return yield* JobState.conflict("Coding baseline is immutable")
      for (const key of ["epoch", "failedRounds", "corrections", "failedEpoch"] as const)
        if (value.coding.progress[key] < before.progress[key])
          return yield* JobState.conflict("Coding progress cannot decrease")
      if (before.progress.baselines.some((check) => !value.coding!.progress.baselines.includes(check)))
        return yield* JobState.conflict("Coding baselines cannot be forgotten")
    }
    for (const key of ["modelCalls", "estimatedTokens", "activeMs"] as const)
      if (!Number.isSafeInteger(value.usage[key]) || value.usage[key] < previous.usage[key])
        return yield* JobState.conflict("Cumulative job usage cannot decrease")
    const changed = yield* tx.update(Runs).set({ status: value.status, state_json: JSON.stringify(value), version: row.version + 1 })
      .where(and(eq(Runs.job_id, row.job_id), eq(Runs.version, row.version))).returning().get()
    if (!changed) return yield* JobState.conflict("Job state changed concurrently")
  })
  const apply = <A>(f: () => A) => Effect.try({ try: f, catch: (error) =>
    error instanceof Job.Error ? error : new Job.Error({ code: "invalid", message: error instanceof Error ? error.message : "Invalid job state" }) })
  return JobState.Service.of({
    get: (id) => guard(load(db, id).pipe(Effect.flatMap((row) => row ? apply(() => parse(row)) : Effect.succeed(null)))),
    forSession: (id) => guard(db.select().from(Runs).where(eq(Runs.session_id, id)).get().pipe(
      Effect.flatMap((row) => row ? apply(() => parse(row)) : Effect.succeed(null)))),
    list: (directory) => guard(db.select({ run: Runs }).from(Runs).innerJoin(Jobs, eq(Runs.job_id, Jobs.id))
      .where(eq(Jobs.directory, directory)).all().pipe(Effect.flatMap((rows) => apply(() => rows.map((row) => parse(row.run)))))),
    start: (job, sessionID, input, coding) => guard(db.transaction((tx) => Effect.gen(function* () {
      const row = yield* load(tx, job.id)
      const start = yield* apply(() => Schema.decodeUnknownSync(JobExecution.Start)(input))
      if (row) {
        const previous = yield* apply(() => parse(row))
        if (previous.startDigest !== hash(start)) return yield* JobState.conflict("Job already started with different execution options")
        if (hash(previous.coding?.configuration ?? null) !== hash(coding ?? null))
          return yield* JobState.conflict("Job already started with a different coding workflow")
        return previous
      }
      if (job.status !== "prepared") return yield* JobState.conflict("Job grant is no longer available")
      yield* liveGrant(tx, job.id)
      const now = Date.now()
      const state: JobState.State = { jobID: job.id, sessionID, status: "queued", phase: start.verificationOnly ? "verification" : "agent", attempt: 0, start, startDigest: hash(start),
        usage: { modelCalls: 0, estimatedTokens: 0, activeMs: 0 }, owner: null, ownerPID: null, leaseUntil: 0, activeSince: null,
        approvals: [], evidence: [], reason: null, createdAt: now, updatedAt: now,
        ...(coding ? { coding: yield* apply(() => Coding.initial(coding)) } : {}) }
      yield* tx.insert(Runs).values({ job_id: job.id, session_id: sessionID, status: state.status, version: 1,
        state_json: JSON.stringify(state) }).run()
      return state
    }))),
    change: (id, change) => guard(db.transaction((tx) => Effect.gen(function* () {
      const row = yield* load(tx, id)
      if (!row) return yield* new Job.Error({ code: "not-found", message: "Job has not been started" })
      const previous = yield* apply(() => parse(row))
      const next = yield* apply(() => change(previous))
      if (next.usage.modelCalls > previous.usage.modelCalls || next.usage.estimatedTokens > previous.usage.estimatedTokens)
        yield* liveGrant(tx, id)
      yield* write(tx, row, next)
      return next
    }))),
    actions: (id) => guard(db.select().from(Actions).where(eq(Actions.job_id, id)).all().pipe(
      Effect.flatMap((rows) => apply(() => rows.map((row) => {
        const action = JSON.parse(row.action_json) as JobState.Action
        if (action.id !== row.id || action.jobID !== id || action.status !== row.status) throw new Error("Invalid job checkpoint")
        return action
      }))))),
    action: (jobID, id, change) => guard(db.transaction((tx) => Effect.gen(function* () {
      const row = yield* load(tx, jobID)
      if (!row) return yield* new Job.Error({ code: "not-found", message: "Job has not been started" })
      const previous = yield* tx.select().from(Actions).where(eq(Actions.id, id)).get()
      if (previous && previous.job_id !== jobID) return yield* JobState.conflict("Checkpoint belongs to another job")
      const next = yield* apply(() => change(previous ? JSON.parse(previous.action_json) as JobState.Action : null, parse(row)))
      if (next.artifact && (next.action.settlement?.output?.structured as { artifactID?: unknown } | undefined)?.artifactID !== next.artifact.candidate.digest)
        return yield* JobState.conflict("Artifact is not linked to its command result")
      if (next.action.attempt !== undefined && (!Number.isSafeInteger(next.action.attempt) || next.action.attempt < 1 ||
        (previous?.status !== "completed" && next.action.attempt !== parse(row).attempt)))
        return yield* JobState.conflict("Checkpoint belongs to another attempt")
      if (next.action.status === "executing") yield* liveGrant(tx, jobID)
      if (next.action.id !== id || next.action.jobID !== jobID) return yield* JobState.conflict("Checkpoint identity changed")
      if (previous) {
        const before = JSON.parse(previous.action_json) as JobState.Action
        if (hash(before.invocation) !== hash(next.action.invocation) ||
          (before.status !== "pending" && before.attempt !== next.action.attempt) ||
          before.verificationSnapshot !== next.action.verificationSnapshot ||
          ["pending", "executing", "completed"].indexOf(next.action.status) < ["pending", "executing", "completed"].indexOf(before.status) ||
          (before.published && !next.action.published) ||
          (before.status === "completed" && hash(before.settlement) !== hash(next.action.settlement)))
          return yield* JobState.conflict("Checkpoint input and completed effects are immutable")
      }
      const values = { status: next.action.status, action_json: JSON.stringify(next.action) }
      if (previous) yield* tx.update(Actions).set(values).where(eq(Actions.id, id)).run()
      else yield* tx.insert(Actions).values({ id, job_id: jobID, ...values }).run()
      if (next.state) yield* write(tx, row, next.state)
      if (next.artifact) {
        const job = yield* tx.select().from(Jobs).where(eq(Jobs.id, jobID)).get()
        if (!job) return yield* JobState.conflict("Artifact job disappeared")
        yield* recordInTransaction(tx, { projectID: job.project_id, directory: job.directory }, next.artifact.owner, next.artifact.candidate)
      }
      return next.action
    }))),
  })
}))
export const defaultLayer = layer.pipe(Layer.provide(Database.defaultLayer))
