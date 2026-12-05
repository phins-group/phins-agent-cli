/** Execution admission checks for a future worker; a grant alone does not start or own a run. */
export * as Grants from "./service"
import { Context, Effect, Layer } from "effect"
import { Job } from "../../contracts/jobs/job"
import type { PermissionProfile as Profile } from "../../contracts/security/profile"
import { JobRepository } from "../../jobs/repository"
import * as Identity from "./identity"
import { hostPolicyDigest, programsUnchanged } from "../../execution/job-sandbox"
import { decide, type Action, type Decision } from "./policy"

export interface Interface {
  readonly validate: (scope: Profile.Scope, jobID: string) => Effect.Effect<Job.Grant, Job.Error>
  readonly evaluate: (scope: Profile.Scope, jobID: string, action: Action, ceilings: readonly Decision[]) => Effect.Effect<Decision, Job.Error>
}
export class Service extends Context.Service<Service, Interface>()("@phins/Grants") {}
export const layer = Layer.effect(Service, Effect.gen(function* () {
  const jobs = yield* JobRepository.Service
  const validate = (scope: Profile.Scope, id: string) => Effect.gen(function* () {
    const job = yield* jobs.get(scope, id)
    if (job.status === "revoked") return yield* new Job.Error({ code: "revoked", message: "Job grant has been revoked" })
    if (job.status === "expired") return yield* new Job.Error({ code: "expired", message: "Job grant has expired" })
    const same = yield* Effect.tryPromise({ try: async () => {
      if (!(await Identity.matches(job.grant.workspace)) || !(await Identity.matches(job.grant.scratch))) return false
      return await hostPolicyDigest(job.grant.workspace) === job.grant.enforcement.hostPolicyDigest &&
        await programsUnchanged(job.grant.enforcement.programs)
    }, catch: () => new Job.Error({ code: "workspace-changed", message: "Grant environment is unavailable" }) })
    if (!same) return yield* new Job.Error({ code: "workspace-changed", message: "Workspace, executable, or launcher policy changed; prepare a new job" })
    // Re-read after filesystem checks; revocation during validation must not produce an old approval.
    const current = yield* jobs.get(scope, id)
    if (current.status !== "prepared") return yield* new Job.Error({ code: current.status, message: "Grant is no longer available" })
    return current.grant
  })
  return Service.of({ validate, evaluate: (scope, id, action, ceilings) => validate(scope, id).pipe(
    Effect.map((grant) => decide(grant, action, ceilings))) })
}))
