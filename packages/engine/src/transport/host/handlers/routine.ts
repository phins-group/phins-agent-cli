import { Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { Routines } from "../../../jobs/routines"
import { Location } from "../../../workspace/location"
import { Api } from "../api"

export const RoutineHandler = HttpApiBuilder.group(Api, "server.routine", (handlers) => Effect.gen(function* () {
  const routines = yield* Routines.Service
  const scope = Location.Service.use((location) => Effect.succeed({ projectID: location.project.id, directory: location.directory,
    projectDirectory: location.project.directory, projectVcs: location.vcs?.type }))
  return handlers
    .handle("routine.create", ({ payload }) => scope.pipe(Effect.flatMap((value) => routines.create(value, payload))))
    .handle("routine.list", () => scope.pipe(Effect.flatMap((value) => routines.list(value))))
    .handle("routine.get", ({ params }) => scope.pipe(Effect.flatMap((value) => routines.get(value, params.id))))
    .handle("routine.history", ({ params }) => scope.pipe(Effect.flatMap((value) => routines.history(value, params.id))))
    .handle("routine.approve", ({ params, payload }) => scope.pipe(Effect.flatMap((value) => routines.approve(value, params.id, payload))))
    .handle("routine.pause", ({ params, payload }) => scope.pipe(Effect.flatMap((value) => routines.pause(value, params.id, payload.reason))))
    .handle("routine.resume", ({ params }) => scope.pipe(Effect.flatMap((value) => routines.resume(value, params.id))))
    .handle("routine.archive", ({ params }) => scope.pipe(Effect.flatMap((value) => routines.archive(value, params.id))))
    .handle("routine.notes", ({ params, payload }) => scope.pipe(Effect.flatMap((value) => routines.setNotes(value, params.id, payload.notes))))
    .handle("routine.run", ({ params }) => scope.pipe(Effect.flatMap((value) => routines.run(value, params.id))))
}))
