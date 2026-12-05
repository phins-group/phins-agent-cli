/** Resolve, qualify, and persist a job-bound grant. Starting a worker is a separate operation. */
export * as JobAdmission from "./admission"
import fs from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { Context, Effect, Layer, Schema } from "effect"
import { Job } from "../contracts/jobs/job"
import type { PermissionProfile as Profile } from "../contracts/security/profile"
import { Profiles } from "../security/profiles/service"
import type { DefaultScope } from "../security/profiles/repository"
import { JobRepository } from "./repository"
import { JobSandbox } from "../execution/job-sandbox"
import { hash } from "../security/grants/codec"
import * as Identity from "../security/grants/identity"
import { limits } from "../security/grants/policy"
import * as SqliteJobs from "../storage/jobs"
import { Database } from "../storage/database"

export interface Interface {
  readonly preflight: (scope: Profile.Scope, input: Job.PreflightInput) => Effect.Effect<Job.Preflight, Job.Error>
  readonly prepare: (scope: DefaultScope, input: Job.Prepare) => Effect.Effect<Job.Info, Job.Error>
  readonly get: JobRepository.Interface["get"]
  readonly list: JobRepository.Interface["list"]
  readonly revoke: JobRepository.Interface["revoke"]
}
export class Service extends Context.Service<Service, Interface>()("@phins/JobAdmission") {}
const invalid = (message: string) => new Job.Error({ code: "invalid", message })
const checked = <A>(work: () => A) => Effect.try({ try: work, catch: (cause) =>
  cause instanceof Job.Error ? cause : invalid(cause instanceof Error ? cause.message : "Invalid job data") })
const filesystem = <A>(work: () => Promise<A>) => Effect.tryPromise({ try: work, catch: (cause) =>
  invalid(cause instanceof Error ? cause.message : "Workspace could not be resolved") })
const profileError = (error: Profile.Error) => new Job.Error({ code: error.code === "builtin" ? "invalid" : error.code, message: error.message })

export const layer = Layer.effect(Service, Effect.gen(function* () {
  const profiles = yield* Profiles.Service
  const jobs = yield* JobRepository.Service
  const sandbox = yield* JobSandbox.Service
  const selected = (scope: Profile.Scope, input: Job.PreflightInput) => Effect.gen(function* () {
    const selectedDefault = input.profile ? null : yield* profiles.getDefault(scope).pipe(Effect.mapError(profileError))
    const selection = input.profile ?? selectedDefault
    if (!selection) return yield* invalid("Choose a profile or set a pinned default for this workspace")
    const detail = yield* profiles.get(selection.profileID, selection.revision).pipe(Effect.mapError(profileError))
    if (detail.profile.status !== "active") return yield* new Job.Error({ code: "archived", message: "Archived profiles cannot admit new jobs" })
    if (detail.revision.definition.permissions.applicationTools !== undefined)
      return yield* invalid("Application tool profiles require an interactive host")
    if (input.profile && input.profile.expectedDigest !== detail.revision.digest)
      return yield* new Job.Error({ code: "conflict", message: "Selected profile differs from its reviewed revision digest" })
    return { detail, selectedDefault }
  })
  const qualify = (scope: Profile.Scope, input: Job.PreflightInput) => Effect.gen(function* () {
    const selection = yield* selected(scope, input)
    const workspace = yield* filesystem(() => Identity.workspace(scope.directory))
    if (workspace.directory !== scope.directory)
      return yield* invalid(`Admission requires the engine's canonical workspace directory (${workspace.directory}, not ${scope.directory})`)
    const effectiveLimits = yield* checked(() => limits(selection.detail.revision.definition, input.limits))
    const result = yield* sandbox.check(selection.detail.revision.definition, workspace)
    if (!(yield* filesystem(() => Identity.matches(workspace))))
      return yield* new Job.Error({ code: "workspace-changed", message: "Workspace changed during preflight" })
    const report: Job.Preflight = { profileID: selection.detail.profile.id, profileName: selection.detail.profile.name,
      revision: selection.detail.revision.revision, digest: selection.detail.revision.digest,
      workspace, limits: effectiveLimits, ...result }
    return { ...selection, report }
  })
  return Service.of({
    get: jobs.get, list: jobs.list,
    revoke: (scope, id, input) => checked(() => Schema.decodeUnknownSync(Job.Revoke)(input)).pipe(
      Effect.flatMap((value) => jobs.revoke(scope, id, value))),
    preflight: (scope, input) => checked(() => Schema.decodeUnknownSync(Job.PreflightInput)(input)).pipe(
      Effect.flatMap((value) => qualify(scope, value)), Effect.map((result) => result.report)),
    prepare: (scope, input) => Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
      const value = yield* checked(() => Schema.decodeUnknownSync(Job.Prepare)(input))
      const requestDigest = hash(value)
      const previous = yield* jobs.findRequest(scope, value.requestID, requestDigest)
      if (previous) return previous
      const { report, detail, selectedDefault } = yield* restore(qualify(scope, value))
      if (!report.supported || !report.enforcement)
        return yield* new Job.Error({ code: "unsupported", message: report.reasons.join("; ") || "No qualified sandbox adapter" })
      const id = `job_${randomUUID()}`
      const scratch = yield* filesystem(() => Identity.scratch(id))
      let retained = false
      return yield* Effect.gen(function* () {
        if (!(yield* filesystem(() => Identity.matches(report.workspace))))
          return yield* new Job.Error({ code: "workspace-changed", message: "Workspace changed before grant issuance" })
        const now = Date.now()
        const grant: Job.Grant = { id: `grt_${randomUUID()}`, jobID: id, projectID: scope.projectID,
          workspace: report.workspace, scratch, profileID: detail.profile.id, profileName: detail.profile.name,
          revision: detail.revision.revision, profileDigest: detail.revision.digest, definition: detail.revision.definition,
          limits: report.limits, enforcement: report.enforcement!, issuedAt: now, expiresAt: now + report.limits.maxElapsedSeconds * 1000 }
        const result = yield* jobs.prepare({ scope, input: value, requestDigest, grant, selectedDefault })
        retained = result.id === id
        return result
      }).pipe(Effect.ensuring(Effect.promise(async () => {
        // Only remove an empty scratch directory created by this failed/duplicate admission.
        if (!retained) await fs.rmdir(scratch.directory).catch(() => {})
      })))
    })),
  })
}))
export const defaultLayer = layer.pipe(
  Layer.provide(Profiles.defaultLayer), Layer.provide(SqliteJobs.layer),
  Layer.provide(JobSandbox.layer), Layer.provide(Database.defaultLayer),
)
