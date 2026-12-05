import { Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { Profiles } from "../../../security/profiles/service"
import { Location } from "../../../workspace/location"
import { Api } from "../api"

export const ProfileHandler = HttpApiBuilder.group(Api, "server.profile", (handlers) => Effect.gen(function* () {
  const profiles = yield* Profiles.Service
  return handlers
    .handle("profile.list", () => profiles.list())
    .handle("profile.create", ({ payload }) => profiles.create(payload))
    .handle("profile.preview", ({ payload }) => profiles.preview(payload))
    .handle("profile.import", ({ payload }) => profiles.import(payload))
    .handle("profile.get", ({ params, query }) => profiles.get(params.id, query.revision))
    .handle("profile.history", ({ params }) => profiles.history(params.id))
    .handle("profile.export", ({ params, query }) => profiles.export(params.id, query.revision))
    .handle("profile.rename", ({ params, payload }) => profiles.rename(params.id, payload))
    .handle("profile.revise", ({ params, payload }) => profiles.revise(params.id, payload))
    .handle("profile.clone", ({ params, payload }) => profiles.clone(params.id, payload))
    .handle("profile.archive", ({ params, payload }) => profiles.archive(params.id, payload))
    .handle("profile.default.get", () => Location.Service.use((location) => profiles.getDefault({ projectID: location.project.id, directory: location.directory })))
    .handle("profile.default.set", ({ payload }) => Location.Service.use((location) => profiles.setDefault({
      projectID: location.project.id, directory: location.directory,
      projectDirectory: location.project.directory, projectVcs: location.vcs?.type,
    }, payload)))
    .handle("profile.default.clear", () => Location.Service.use((location) => profiles.clearDefault({ projectID: location.project.id, directory: location.directory })))
}))
