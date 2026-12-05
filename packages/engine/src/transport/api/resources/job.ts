import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup } from "effect/unstable/httpapi"
import { Job } from "../../../contracts/jobs/job"
import { JobExecution } from "../../../contracts/jobs/execution"
import { JobArtifacts } from "../../../contracts/jobs/artifacts"
import { JobImport } from "../../../contracts/jobs/import"

const error = Job.Error.annotate({ httpApiStatus: 400 })
const params = { id: Job.ID }
export const JobGroup = HttpApiGroup.make("server.job")
  .add(HttpApiEndpoint.post("job.preflight", "/api/job/preflight", { payload: Job.PreflightInput, success: Job.Preflight, error }))
  .add(HttpApiEndpoint.post("job.prepare", "/api/job", { payload: Job.Prepare, success: Job.Info, error }))
  .add(HttpApiEndpoint.get("job.list", "/api/job", { success: Schema.Array(Job.Info), error }))
  .add(HttpApiEndpoint.get("job.inbox", "/api/job-inbox", { success: Schema.Array(JobExecution.Notice), error }))
  .add(HttpApiEndpoint.post("job.acknowledge", "/api/job/:id/acknowledge", {
    params, payload: JobExecution.Acknowledge, success: Schema.Boolean, error }))
  .add(HttpApiEndpoint.get("job.recovery", "/api/job/:id/recovery", { params, success: JobExecution.Recovery, error }))
  .add(HttpApiEndpoint.post("job.reconcile", "/api/job/:id/reconcile", { params, payload: JobExecution.Reconcile, success: JobExecution.Info, error }))
  .add(HttpApiEndpoint.get("job.get", "/api/job/:id", { params, success: Job.Info, error }))
  .add(HttpApiEndpoint.get("job.artifacts", "/api/job/:id/artifacts", { params, success: Schema.Array(JobArtifacts.Summary), error }))
  .add(HttpApiEndpoint.get("job.artifact", "/api/job/:id/artifact/:digest", {
    params: { ...params, digest: JobArtifacts.Digest }, success: JobArtifacts.Review, error }))
  .add(HttpApiEndpoint.post("job.revoke", "/api/job/:id/revoke", { params, payload: Job.Revoke, success: Job.Info, error }))
  .add(HttpApiEndpoint.post("job.import", "/api/job/:id/artifact/:digest/import", {
    params: { ...params, digest: JobArtifacts.Digest }, payload: JobImport.Request, success: JobExecution.Info, error }))
  .add(HttpApiEndpoint.post("job.start", "/api/job/:id/start", { params, payload: JobExecution.Start, success: JobExecution.Info, error }))
  .add(HttpApiEndpoint.get("job.execution", "/api/job/:id/execution", { params, success: Schema.NullOr(JobExecution.Info), error }))
  .add(HttpApiEndpoint.post("job.resume", "/api/job/:id/resume", { params, success: JobExecution.Info, error }))
  .add(HttpApiEndpoint.post("job.cancel", "/api/job/:id/cancel", { params, payload: Job.Revoke, success: Schema.NullOr(JobExecution.Info), error }))
  .add(HttpApiEndpoint.post("job.decide", "/api/job/:id/approval/:requestID", {
    params: { ...params, requestID: Schema.String }, payload: JobExecution.Decision, success: JobExecution.Info, error }))
