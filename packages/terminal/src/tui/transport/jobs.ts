/** Typed job/profile operations over the TUI's existing authenticated transport. */
import { Schema } from "effect"
import { Job } from "@phins/engine/contracts/jobs/job"
import { JobExecution } from "@phins/engine/contracts/jobs/execution"
import { JobArtifacts } from "@phins/engine/contracts/jobs/artifacts"
import type { JobImport } from "@phins/engine/contracts/jobs/import"
import { managementCall, type ManagementRequest } from "./management"
import { profileManagement } from "./profiles"

export function jobManagement(request: ManagementRequest) {
  const call = managementCall(request), profiles = profileManagement(request)
  const route = (id: string, suffix = "") => `/api/job/${encodeURIComponent(id)}${suffix}`
  return {
    profiles: profiles.list,
    profile: profiles.get,
    profileDefault: profiles.getDefault,
    prepare: (input: Job.Prepare) => call(Job.Info, "/api/job", "POST", input),
    start: (id: string, input: JobExecution.Start) => call(JobExecution.Info, route(id, "/start"), "POST", input),
    list: () => call(Schema.Array(Job.Info), "/api/job"),
    inbox: () => call(Schema.Array(JobExecution.Notice), "/api/job-inbox"),
    acknowledge: (id: string, expectedDigest: string) => call(Schema.Boolean, route(id, "/acknowledge"), "POST", { expectedDigest }),
    recovery: (id: string) => call(JobExecution.Recovery, route(id, "/recovery")),
    reconcile: (id: string, input: typeof JobExecution.Reconcile.Type) => call(JobExecution.Info, route(id, "/reconcile"), "POST", input),
    importCandidate: (id: string, digest: string, input: JobImport.Request) =>
      call(JobExecution.Info, route(id, `/artifact/${encodeURIComponent(digest)}/import`), "POST", input),
    get: (id: string) => call(Schema.NullOr(JobExecution.Info), route(id, "/execution")),
    artifacts: (id: string) => call(Schema.Array(JobArtifacts.Summary), route(id, "/artifacts")),
    artifact: (id: string, digest: string) => call(JobArtifacts.Review, route(id, `/artifact/${encodeURIComponent(digest)}`)),
    cancel: (id: string) => call(Schema.NullOr(JobExecution.Info), route(id, "/cancel"), "POST", { reason: "Cancelled from TUI" }),
    resume: (id: string) => call(JobExecution.Info, route(id, "/resume"), "POST"),
    decide: (id: string, request: JobExecution.Approval, decision: "allow" | "deny") =>
      call(JobExecution.Info, route(id, `/approval/${encodeURIComponent(request.id)}`), "POST",
        { expectedDigest: request.digest, decision }),
  }
}
