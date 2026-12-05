/** Durable artifact port. Publishing is worker-only; transport exposes list/review only. */
export * as JobArtifactStore from "./artifact-store"
import { Context, Effect } from "effect"
import type { Job } from "../contracts/jobs/job"
import type { JobArtifacts as Artifact } from "../contracts/jobs/artifacts"
import type { PermissionProfile as Profile } from "../contracts/security/profile"
import type { validate } from "./artifacts"

export type Candidate = ReturnType<typeof validate>
export const limits = Object.freeze({ perJob: 16, retainedBytes: 64 * 1024 * 1024, payloadJSONBytes: 1024 * 1024 })
export interface Interface {
  readonly record: (scope: Profile.Scope, owner: string, candidate: Candidate) => Effect.Effect<Artifact.Summary, Job.Error>
  readonly list: (scope: Profile.Scope, jobID: string) => Effect.Effect<readonly Artifact.Summary[], Job.Error>
  readonly review: (scope: Profile.Scope, jobID: string, id: string) => Effect.Effect<Artifact.Review, Job.Error>
}
export class Service extends Context.Service<Service, Interface>()("@phins/JobArtifactStore") {}
