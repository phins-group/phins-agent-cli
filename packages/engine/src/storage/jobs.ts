/** SQLite transaction boundary for immutable job admission and revocation. */
import { and, desc, eq } from "drizzle-orm"
import { Effect, Layer, Schema } from "effect"
import { Job } from "../contracts/jobs/job"
import type { PermissionProfile as Profile } from "../contracts/security/profile"
import { JobRepository } from "../jobs/repository"
import { canonical, digest } from "../security/profiles/codec"
import { hash } from "../security/grants/codec"
import { Database } from "./database"
import { JobTable as Jobs, GrantTable as Grants, GrantRevocationTable as Revocations } from "./tables/jobs"
import { ProfileTable, ProfileVersionTable, ProjectProfileDefaultTable } from "./tables/profiles"
import { ProjectTable } from "./tables/projects"
import { ProjectSchema } from "../workspace/projects/schema"

const fail = (code: Job.Error["code"], message: string) => new Job.Error({ code, message })
const guard = <A, E, R>(work: Effect.Effect<A, E, R>) => work.pipe(Effect.catch((error) =>
  error instanceof Job.Error ? Effect.fail(error) : Effect.die(error)))
export const layer = Layer.effect(JobRepository.Service, Effect.gen(function* () {
  const { db } = yield* Database.Service
  type Reader = Pick<typeof db, "select">
  const condition = (scope: Profile.Scope) => and(eq(Jobs.project_id, scope.projectID), eq(Jobs.directory, scope.directory))
  const read = (tx: Reader, row: typeof Jobs.$inferSelect) => Effect.gen(function* () {
    const stored = yield* tx.select().from(Grants).where(eq(Grants.job_id, row.id)).get()
    if (!stored) return yield* fail("invalid", "Job has no immutable grant")
    const revoked = yield* tx.select().from(Revocations).where(eq(Revocations.grant_id, stored.id)).get()
    return yield* Effect.try({ try: () => {
      const grant = Schema.decodeUnknownSync(Schema.fromJsonString(Job.Grant))(stored.grant_json)
      if (hash(grant) !== stored.digest || grant.jobID !== row.id || grant.id !== stored.id ||
        grant.projectID !== row.project_id || grant.workspace.directory !== row.directory ||
        grant.profileID !== stored.profile_id || grant.revision !== stored.revision ||
        digest(grant.definition) !== grant.profileDigest) throw new Error("Invalid grant")
      return Schema.decodeUnknownSync(Job.Info)({ id: row.id, requestID: row.request_id, name: row.name, task: row.task,
        status: revoked ? "revoked" : grant.expiresAt <= Date.now() ? "expired" : "prepared",
        grant, grantDigest: stored.digest, createdAt: row.time_created,
        revocation: revoked ? { reason: revoked.reason, revokedAt: revoked.time_revoked } : null })
    }, catch: () => fail("invalid", "Stored job grant failed integrity validation") })
  })
  const get = (tx: Reader, scope: Profile.Scope, id: string) => Effect.gen(function* () {
    const row = yield* tx.select().from(Jobs).where(and(condition(scope), eq(Jobs.id, id))).get()
    if (!row) return yield* fail("not-found", "Job not found in this workspace")
    return yield* read(tx, row)
  })
  const find = (tx: Reader, scope: Profile.Scope, requestID: string, requestDigest: string) => Effect.gen(function* () {
    const row = yield* tx.select().from(Jobs).where(and(condition(scope), eq(Jobs.request_id, requestID))).get()
    if (!row) return null
    if (row.request_digest !== requestDigest) return yield* fail("conflict", "Request ID was already used with different job inputs")
    return yield* read(tx, row)
  })
  return JobRepository.Service.of({
    findRequest: (scope, id, requestDigest) => guard(db.transaction((tx) => find(tx, scope, id, requestDigest))),
    get: (scope, id) => guard(db.transaction((tx) => get(tx, scope, id))),
    list: (scope) => guard(db.transaction((tx) => Effect.gen(function* () {
      const rows = yield* tx.select().from(Jobs).where(condition(scope)).orderBy(desc(Jobs.time_created), desc(Jobs.id)).all()
      return yield* Effect.forEach(rows, (row) => read(tx, row))
    }))),
    prepare: ({ scope, input, grant, requestDigest, selectedDefault }) => guard(db.transaction((tx) => Effect.gen(function* () {
      const existing = yield* find(tx, scope, input.requestID, requestDigest)
      if (existing) return existing
      const profile = yield* tx.select().from(ProfileTable).where(eq(ProfileTable.id, grant.profileID)).get()
      if (!profile) return yield* fail("not-found", "Selected profile no longer exists")
      if (profile.status !== "active") return yield* fail("archived", "Selected profile was archived during admission")
      const revision = yield* tx.select().from(ProfileVersionTable).where(and(eq(ProfileVersionTable.profile_id, grant.profileID),
        eq(ProfileVersionTable.revision, grant.revision))).get()
      if (!revision || revision.digest !== grant.profileDigest || revision.definition_json !== canonical(grant.definition))
        return yield* fail("conflict", "Profile revision differs from its preflight snapshot")
      if (selectedDefault) {
        const current = yield* tx.select().from(ProjectProfileDefaultTable).where(and(
          eq(ProjectProfileDefaultTable.project_id, scope.projectID), eq(ProjectProfileDefaultTable.directory, scope.directory))).get()
        if (!current || current.profile_id !== selectedDefault.profileID || current.revision !== selectedDefault.revision)
          return yield* fail("conflict", "Workspace default changed during admission; preview again")
      }
      if (grant.projectID !== scope.projectID || grant.workspace.directory !== scope.directory || grant.expiresAt <= Date.now())
        return yield* fail("conflict", "Admission scope changed or expired")
      yield* tx.insert(ProjectTable).values({ id: ProjectSchema.ID.make(scope.projectID), worktree: scope.projectDirectory,
        vcs: scope.projectVcs, sandboxes: [] }).onConflictDoNothing().run()
      yield* tx.insert(Jobs).values({ id: grant.jobID, project_id: scope.projectID, directory: scope.directory,
        request_id: input.requestID, request_digest: requestDigest, name: input.name.trim(), task: input.task, time_created: grant.issuedAt }).run()
      yield* tx.insert(Grants).values({ id: grant.id, job_id: grant.jobID, profile_id: grant.profileID, revision: grant.revision,
        grant_json: canonical(grant), digest: hash(grant) }).run()
      return yield* get(tx, scope, grant.jobID)
    }))),
    revoke: (scope, id, input) => guard(db.transaction((tx) => Effect.gen(function* () {
      const job = yield* get(tx, scope, id)
      yield* tx.insert(Revocations).values({ grant_id: job.grant.id, reason: input.reason, time_revoked: Date.now() }).onConflictDoNothing().run()
      return yield* get(tx, scope, id)
    }))),
  })
}))
