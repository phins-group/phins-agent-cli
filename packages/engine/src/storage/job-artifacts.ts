/** Atomic metadata/content persistence, scoped historical review, and lazy expiry cleanup. */
import { and, eq, sql } from "drizzle-orm"
import { Effect, Layer, Schema } from "effect"
import { Job } from "../contracts/jobs/job"
import { JobArtifacts as Artifact } from "../contracts/jobs/artifacts"
import { JobExecution } from "../contracts/jobs/execution"
import type { PermissionProfile as Profile } from "../contracts/security/profile"
import { JobArtifactStore as Store } from "../jobs/artifact-store"
import { validate } from "../jobs/artifacts"
import { JobState } from "../jobs/state"
import { hash } from "../security/grants/codec"
import { Database } from "./database"
import { JobTable as Jobs, GrantTable as Grants, GrantRevocationTable as Revocations } from "./tables/jobs"
import { JobExecutionTable as Runs, JobActionTable as Actions } from "./tables/job-execution"
import { JobArtifactTable as Records, JobArtifactPayloadTable as Payloads } from "./tables/job-artifacts"

const fail = (message: string) => new Job.Error({ code: "invalid", message })
const checked = <A>(work: () => A) => Effect.try({ try: work, catch: (error) => error instanceof Job.Error ? error :
  fail(error instanceof Error ? error.message : "Invalid artifact data") })
const guard = <A, E, R>(work: Effect.Effect<A, E, R>) => work.pipe(Effect.catch((error) =>
  error instanceof Job.Error ? Effect.fail(error) : Effect.die(error)))

function decode(json: string, textsJSON: string, job: Job.Info, now: number) {
  if (Buffer.byteLength(json) > Artifact.limits.manifestBytes || Buffer.byteLength(textsJSON) > Store.limits.payloadJSONBytes)
    throw fail("Artifact storage byte limit exceeded")
  const manifest = Schema.decodeUnknownSync(Schema.fromJsonString(Artifact.Manifest))(json)
  const data: unknown = JSON.parse(textsJSON)
  if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length > Artifact.limits.changes * 2)
    throw fail("Invalid artifact payload set")
  const payloads = new Map<string, Uint8Array>()
  let total = 0
  for (const [key, value] of Object.entries(data)) {
    if (typeof value !== "string" || Buffer.byteLength(value) > Artifact.limits.blobBytes) throw fail("Invalid artifact text")
    total += Buffer.byteLength(value)
    if (total > Artifact.limits.totalBytes) throw fail("Artifact payload total exceeds limit")
    payloads.set(key, Buffer.from(value, "utf8"))
  }
  return validate(json, payloads, { job, attempt: manifest.attempt, checkpointID: manifest.checkpointID,
    baseWorkspaceDigest: manifest.baseWorkspaceDigest, command: manifest.command }, now)
}

type Tx = Parameters<Parameters<Database.Interface["db"]["transaction"]>[0]>[0]
const cleanup = (tx: Pick<Tx, "run">) => tx.run(sql`DELETE FROM job_artifact_payload WHERE id IN
    (SELECT id FROM job_artifact WHERE expires_at <= CAST((julianday('now')-2440587.5)*86400000 AS INTEGER))`)
const load = (tx: Tx, scope: Profile.Scope, id: string) => Effect.gen(function* () {
  const row = yield* tx.select().from(Jobs).where(and(eq(Jobs.id, id), eq(Jobs.project_id, scope.projectID), eq(Jobs.directory, scope.directory))).get()
  if (!row) return yield* new Job.Error({ code: "not-found", message: "Job not found in this workspace" })
  const stored = yield* tx.select().from(Grants).where(eq(Grants.job_id, id)).get()
  const run = yield* tx.select().from(Runs).where(eq(Runs.job_id, id)).get()
  if (!stored || !run) return yield* fail("Job has no execution or grant")
  const revoked = yield* tx.select().from(Revocations).where(eq(Revocations.grant_id, stored.id)).get()
  return yield* checked(() => {
    const grant = Schema.decodeUnknownSync(Schema.fromJsonString(Job.Grant))(stored.grant_json)
    if (hash(grant) !== stored.digest || hash(grant.definition) !== grant.profileDigest || grant.jobID !== id || grant.id !== stored.id ||
      grant.projectID !== scope.projectID || grant.workspace.directory !== scope.directory) throw fail("Invalid stored artifact grant")
    const job: Job.Info = { id, requestID: row.request_id, name: row.name, task: row.task, grant, grantDigest: stored.digest,
      status: revoked ? "revoked" : grant.expiresAt <= Date.now() ? "expired" : "prepared", createdAt: row.time_created,
      revocation: revoked ? { reason: revoked.reason, revokedAt: revoked.time_revoked } : null }
    const state = JSON.parse(run.state_json) as JobState.State
    Schema.decodeUnknownSync(JobExecution.Info)(JobState.publicInfo(state))
    if (state.jobID !== id || state.sessionID !== run.session_id || state.status !== run.status || hash(state.start) !== state.startDigest)
      throw fail("Invalid artifact job execution")
    return { job, state }
  })
})
const metadata = (row: typeof Records.$inferSelect, job: Job.Info) => {
  if (Buffer.byteLength(row.manifest_json) > Artifact.limits.manifestBytes) throw fail("Oversized artifact manifest")
  const manifest = Schema.decodeUnknownSync(Schema.fromJsonString(Artifact.Manifest))(row.manifest_json)
  const bytes = manifest.changes.reduce((n, c) => n + (c.before?.bytes ?? 0) + (c.after?.bytes ?? 0), 0)
  if (hash(manifest) !== row.id || manifest.jobID !== job.id || manifest.grantID !== job.grant.id || manifest.grantDigest !== job.grantDigest ||
    manifest.attempt !== row.attempt || manifest.checkpointID !== row.checkpoint_id || manifest.createdAt !== row.time_created ||
    manifest.expiresAt !== row.expires_at || bytes !== row.logical_bytes) throw fail("Artifact metadata integrity mismatch")
  return manifest
}
const summary = (row: typeof Records.$inferSelect, job: Job.Info, state: JobState.State, content: boolean): Artifact.Summary => {
  const manifest = metadata(row, job)
  return { id: row.id, jobID: job.id, attempt: manifest.attempt, checkpointID: manifest.checkpointID,
    createdAt: manifest.createdAt, expiresAt: manifest.expiresAt, command: manifest.command,
    paths: manifest.changes.map(({ operation, path }) => ({ operation, path })),
    availability: row.expires_at <= Date.now() ? "expired" : content ? "available" : "purged",
    jobStatus: job.status, executionStatus: state.status, currentAttempt: state.attempt }
}
export const recordInTransaction = (tx: Tx, scope: Profile.Scope, owner: string, candidate: Store.Candidate) => Effect.gen(function* () {
  yield* cleanup(tx)
  const { job, state } = yield* load(tx, scope, candidate.manifest.jobID)
  yield* checked(() => JobState.owned(state, owner))
  if (job.status !== "prepared" || state.attempt !== candidate.manifest.attempt || state.phase !== "agent" || state.status !== "running")
    return yield* JobState.conflict("Artifact belongs to an inactive grant or stale attempt")
  const actionRow = yield* tx.select().from(Actions).where(and(eq(Actions.id, candidate.manifest.checkpointID), eq(Actions.job_id, job.id))).get()
  if (!actionRow) return yield* JobState.conflict("Artifact has no durable command checkpoint")
  const valid = yield* checked(() => {
    const action = JSON.parse(actionRow.action_json) as JobState.Action
    const invocation = action.invocation
    const output = action.settlement?.output?.structured as { exitCode?: unknown; timedOut?: unknown; command?: unknown; cwd?: unknown } | undefined
    const input = invocation.call.input as { command?: unknown }
    if (actionRow.status !== "completed" || action.status !== "completed" || action.id !== actionRow.id || action.jobID !== job.id ||
      action.attempt !== state.attempt || typeof input.command !== "string" ||
      action.verificationSnapshot || invocation.sessionID !== state.sessionID || invocation.call.name !== "bash" ||
      hash([invocation.sessionID, invocation.assistantMessageID, invocation.call.id]) !== candidate.manifest.checkpointID ||
      action.workspaceDigest !== candidate.manifest.baseWorkspaceDigest || action.settlement?.result.type === "error" ||
      output?.command !== input.command || output?.cwd !== job.grant.workspace.directory ||
      output?.exitCode !== candidate.manifest.command.exitCode || (output?.timedOut ?? false) !== candidate.manifest.command.timedOut)
      throw JobState.conflict("Artifact differs from its completed command checkpoint")
    const result = decode(JSON.stringify(candidate.manifest), JSON.stringify(candidate.texts), job, Date.now())
    if (result.digest !== candidate.digest) throw fail("Artifact digest mismatch")
    return result
  })
  const existing = yield* tx.select().from(Records).where(and(eq(Records.job_id, job.id), eq(Records.attempt, state.attempt),
    eq(Records.checkpoint_id, valid.manifest.checkpointID))).get()
  if (existing) {
    if (existing.id !== valid.digest) return yield* JobState.conflict("Checkpoint already has a different artifact")
    const payload = yield* tx.select({ id: Payloads.id }).from(Payloads).where(eq(Payloads.id, existing.id)).get()
    return yield* checked(() => summary(existing, job, state, !!payload))
  }
  const count = yield* tx.select({ n: sql<number>`count(*)` }).from(Records).where(eq(Records.job_id, job.id)).get()
  if ((count?.n ?? 0) >= Store.limits.perJob) return yield* JobState.conflict("Job artifact count limit reached")
  const retained = yield* tx.select({ n: sql<number>`coalesce(sum(${Records.logical_bytes}),0)` }).from(Records)
    .innerJoin(Payloads, eq(Records.id, Payloads.id)).get()
  const bytes = valid.manifest.changes.reduce((n, c) => n + (c.before?.bytes ?? 0) + (c.after?.bytes ?? 0), 0)
  if ((retained?.n ?? 0) + bytes > Store.limits.retainedBytes) return yield* JobState.conflict("Retained artifact content limit reached")
  yield* checked(() => JobState.owned(state, owner))
  const row = { id: valid.digest, job_id: job.id, attempt: state.attempt, checkpoint_id: valid.manifest.checkpointID,
    manifest_json: JSON.stringify(valid.manifest), logical_bytes: bytes, time_created: valid.manifest.createdAt, expires_at: valid.manifest.expiresAt }
  yield* tx.insert(Records).values(row).run()
  yield* tx.insert(Payloads).values({ id: row.id, texts_json: JSON.stringify(valid.texts) }).run()
  return summary(row, job, state, true)
})

export const layer = Layer.effect(Store.Service, Effect.gen(function* () {
  const { db } = yield* Database.Service
  const operation = <A, E>(work: (tx: Tx) => Effect.Effect<A, E>) =>
    guard(cleanup(db).pipe(Effect.andThen(db.transaction(work))))
  return Store.Service.of({
    record: (scope, owner, candidate) => operation((tx) => recordInTransaction(tx, scope, owner, candidate)),
    list: (scope, id) => operation((tx) => Effect.gen(function* () {
      // Prepared jobs have no execution and therefore no candidates.
      const job = yield* tx.select().from(Jobs).where(and(eq(Jobs.id, id), eq(Jobs.project_id, scope.projectID), eq(Jobs.directory, scope.directory))).get()
      if (!job) return yield* new Job.Error({ code: "not-found", message: "Job not found in this workspace" })
      const rows = yield* tx.select({ record: Records, payload: Payloads.id }).from(Records)
        .leftJoin(Payloads, eq(Payloads.id, Records.id)).where(eq(Records.job_id, id)).orderBy(Records.time_created, Records.id).all()
      if (!rows.length) return []
      const context = yield* load(tx, scope, id)
      return yield* checked(() => rows.map((row) => summary(row.record, context.job, context.state, !!row.payload)))
    })),
    review: (scope, jobID, id) => operation((tx) => Effect.gen(function* () {
      const { job, state } = yield* load(tx, scope, jobID)
      const row = yield* tx.select().from(Records).where(and(eq(Records.id, id), eq(Records.job_id, jobID))).get()
      if (!row) return yield* new Job.Error({ code: "not-found", message: "Artifact not found in this job" })
      if (row.expires_at <= Date.now()) return yield* new Job.Error({ code: "expired", message: "Artifact content expired" })
      const payload = yield* tx.select().from(Payloads).where(eq(Payloads.id, id)).get()
      if (!payload) return yield* fail("Artifact content is unavailable")
      return yield* checked(() => {
        const manifest = metadata(row, job)
        // Historical integrity review retains evidence after cancellation/revocation.
        // It does not authorize any new action using the old grant.
        const value = decode(row.manifest_json, payload.texts_json, { ...job, status: "prepared", revocation: null }, manifest.createdAt)
        return { summary: summary(row, job, state, true), manifest: value.manifest,
          files: value.manifest.changes.map((change) => ({ path: change.path, operation: change.operation,
            before: change.before ? value.texts[change.before.digest]! : null, after: change.after ? value.texts[change.after.digest]! : null })) }
      })
    })),
  })
}))
export const defaultLayer = layer.pipe(Layer.provide(Database.defaultLayer))
