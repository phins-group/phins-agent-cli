import { Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { JobAdmission } from "../../../jobs/admission"
import { Location } from "../../../workspace/location"
import { Api } from "../api"
import { JobWorker } from "../../../jobs/worker"
import { JobArtifactStore } from "../../../jobs/artifact-store"

export const JobHandler = HttpApiBuilder.group(Api, "server.job", (handlers) => Effect.gen(function* () {
  const jobs = yield* JobAdmission.Service
  const worker = yield* JobWorker.Service
  const artifacts = yield* JobArtifactStore.Service
  const scope = Location.Service.use((location) => Effect.succeed({ projectID: location.project.id, directory: location.directory,
    projectDirectory: location.project.directory, projectVcs: location.vcs?.type }))
  return handlers
    .handle("job.preflight", ({ payload }) => scope.pipe(Effect.flatMap((value) => jobs.preflight(value, payload))))
    .handle("job.prepare", ({ payload }) => scope.pipe(Effect.flatMap((value) => jobs.prepare(value, payload))))
    .handle("job.list", () => scope.pipe(Effect.flatMap((value) => jobs.list(value))))
    .handle("job.inbox", () => scope.pipe(Effect.flatMap((value) => worker.inbox(value))))
    .handle("job.acknowledge", ({ params, payload }) => scope.pipe(Effect.flatMap((value) => worker.acknowledge(value, params.id, payload.expectedDigest)), Effect.as(true)))
    .handle("job.recovery", ({ params }) => scope.pipe(Effect.flatMap((value) => worker.recovery(value, params.id))))
    .handle("job.reconcile", ({ params, payload }) => scope.pipe(Effect.flatMap((value) => worker.reconcile(value, params.id, payload))))
    .handle("job.get", ({ params }) => scope.pipe(Effect.flatMap((value) => jobs.get(value, params.id))))
    .handle("job.artifacts", ({ params }) => scope.pipe(Effect.flatMap((value) => artifacts.list(value, params.id))))
    .handle("job.artifact", ({ params }) => scope.pipe(Effect.flatMap((value) => artifacts.review(value, params.id, params.digest))))
    .handle("job.import", ({ params, payload }) => scope.pipe(Effect.flatMap((value) => worker.importCandidate(value, params.id, params.digest, payload))))
    .handle("job.revoke", ({ params, payload }) => scope.pipe(Effect.flatMap((value) =>
      worker.cancel(value, params.id, payload.reason).pipe(Effect.andThen(jobs.get(value, params.id))))))
    .handle("job.start", ({ params, payload }) => scope.pipe(Effect.flatMap((value) => worker.start(value, params.id, payload))))
    .handle("job.execution", ({ params }) => scope.pipe(Effect.flatMap((value) => worker.get(value, params.id))))
    .handle("job.resume", ({ params }) => scope.pipe(Effect.flatMap((value) => worker.resume(value, params.id))))
    .handle("job.cancel", ({ params, payload }) => scope.pipe(Effect.flatMap((value) => worker.cancel(value, params.id, payload.reason))))
    .handle("job.decide", ({ params, payload }) => scope.pipe(Effect.flatMap((value) => worker.decide(value, params.id, params.requestID, payload))))
}))
