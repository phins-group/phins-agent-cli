import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup } from "effect/unstable/httpapi"
import { Routine } from "../../../contracts/jobs/routine"

const error = Routine.Error.annotate({ httpApiStatus: 400 })
const params = { id: Routine.ID }
export const RoutineGroup = HttpApiGroup.make("server.routine")
  .add(HttpApiEndpoint.post("routine.create", "/api/routine", { payload: Routine.Draft, success: Routine.Info, error }))
  .add(HttpApiEndpoint.get("routine.list", "/api/routine", { success: Schema.Array(Routine.Info), error }))
  .add(HttpApiEndpoint.get("routine.get", "/api/routine/:id", { params, success: Routine.Info, error }))
  .add(HttpApiEndpoint.get("routine.history", "/api/routine/:id/history", { params, success: Schema.Array(Routine.Run), error }))
  .add(HttpApiEndpoint.post("routine.approve", "/api/routine/:id/approve", { params, payload: Routine.Approve, success: Routine.Info, error }))
  .add(HttpApiEndpoint.post("routine.pause", "/api/routine/:id/pause", { params, payload: Routine.Reason, success: Routine.Info, error }))
  .add(HttpApiEndpoint.post("routine.resume", "/api/routine/:id/resume", { params, success: Routine.Info, error }))
  .add(HttpApiEndpoint.post("routine.archive", "/api/routine/:id/archive", { params, success: Routine.Info, error }))
  .add(HttpApiEndpoint.post("routine.notes", "/api/routine/:id/notes", { params, payload: Routine.Notes, success: Routine.Info, error }))
  .add(HttpApiEndpoint.post("routine.run", "/api/routine/:id/run", { params, success: Routine.Run, error }))
