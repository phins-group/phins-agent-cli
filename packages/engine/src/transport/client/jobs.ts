/** Authenticated local job admission adapter, reusable by a future management screen. */
import { Schema } from "effect"
import { Job } from "../../contracts/jobs/job"
import { JobExecution } from "../../contracts/jobs/execution"
import { JobArtifacts } from "../../contracts/jobs/artifacts"
import type { JobImport } from "../../contracts/jobs/import"
import { createLocalServiceFetch, type LocalServiceConnection } from "./connection"

export function jobClient(connection: LocalServiceConnection) {
  const request = createLocalServiceFetch(connection)
  async function call<A, I>(schema: Schema.Codec<A, I>, route: string, method = "GET", body?: unknown): Promise<A> {
    const headers = new Headers(connection.headers)
    if (body !== undefined) headers.set("content-type", "application/json")
    else headers.delete("content-type")
    const response = await request(new Request(new URL(route, connection.url), { method, headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000) }))
    if (!response.ok) {
      const value = await response.json().catch(() => null) as { message?: string } | null
      throw new Error(value?.message ?? `Job operation failed (${response.status})`)
    }
    return Schema.decodeUnknownSync(schema)(await response.json())
  }
  const route = (id: string, suffix = "") => `/api/job/${encodeURIComponent(id)}${suffix}`
  return {
    preflight: (input: Job.PreflightInput) => call(Job.Preflight, "/api/job/preflight", "POST", input),
    prepare: (input: Job.Prepare) => call(Job.Info, "/api/job", "POST", input),
    list: () => call(Schema.Array(Job.Info), "/api/job"),
    inbox: () => call(Schema.Array(JobExecution.Notice), "/api/job-inbox"),
    acknowledge: (id: string, expectedDigest: string) => call(Schema.Boolean, route(id, "/acknowledge"), "POST", { expectedDigest }),
    recovery: (id: string) => call(JobExecution.Recovery, route(id, "/recovery")),
    reconcile: (id: string, input: typeof JobExecution.Reconcile.Type) => call(JobExecution.Info, route(id, "/reconcile"), "POST", input),
    get: (id: string) => call(Job.Info, route(id)),
    artifacts: (id: string) => call(Schema.Array(JobArtifacts.Summary), route(id, "/artifacts")),
    artifact: (id: string, digest: string) => call(JobArtifacts.Review, route(id, `/artifact/${encodeURIComponent(digest)}`)),
    importCandidate: (id: string, digest: string, input: JobImport.Request) =>
      call(JobExecution.Info, route(id, `/artifact/${encodeURIComponent(digest)}/import`), "POST", input),
    revoke: (id: string, input: Job.Revoke) => call(Job.Info, route(id, "/revoke"), "POST", input),
    start: (id: string, input: JobExecution.Start) => call(JobExecution.Info, route(id, "/start"), "POST", input),
    execution: (id: string) => call(Schema.NullOr(JobExecution.Info), route(id, "/execution")),
    resume: (id: string) => call(JobExecution.Info, route(id, "/resume"), "POST"),
    cancel: (id: string, reason: string) => call(Schema.NullOr(JobExecution.Info), route(id, "/cancel"), "POST", { reason }),
    decide: (id: string, requestID: string, input: JobExecution.Decision) =>
      call(JobExecution.Info, route(id, `/approval/${encodeURIComponent(requestID)}`), "POST", input),
  }
}
