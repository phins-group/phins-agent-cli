/** Storage port for admission. No worker, model transport, or terminal dependencies. */
export * as JobRepository from "./repository"
import { Context, Effect } from "effect"
import type { Job } from "../contracts/jobs/job"
import type { PermissionProfile as Profile } from "../contracts/security/profile"
import type { DefaultScope } from "../security/profiles/repository"

export interface Admission {
  readonly scope: DefaultScope
  readonly input: Job.Prepare
  readonly requestDigest: string
  readonly grant: Job.Grant
  readonly selectedDefault: Profile.Default | null
}
export interface Interface {
  readonly findRequest: (scope: Profile.Scope, requestID: string, requestDigest: string) => Effect.Effect<Job.Info | null, Job.Error>
  readonly prepare: (input: Admission) => Effect.Effect<Job.Info, Job.Error>
  readonly get: (scope: Profile.Scope, id: string) => Effect.Effect<Job.Info, Job.Error>
  readonly list: (scope: Profile.Scope) => Effect.Effect<readonly Job.Info[], Job.Error>
  readonly revoke: (scope: Profile.Scope, id: string, input: Job.Revoke) => Effect.Effect<Job.Info, Job.Error>
}
export class Service extends Context.Service<Service, Interface>()("@phins/JobRepository") {}
