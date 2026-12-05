/** Profile use cases shared by local transport and future management screens. */
export * as Profiles from "./service"
import { Context, Effect, Layer } from "effect"
import { PermissionProfile as Profile } from "../../contracts/security/profile"
import { ProfileRepository } from "./repository"
import { definitionOf, preview, validate } from "./codec"
import { presets } from "./presets"
import * as SqliteProfiles from "../../storage/profiles"

const checked = <A>(work: () => A) => Effect.try({ try: work,
  catch: (error) => error instanceof Profile.Error ? error : new Profile.Error({ code: "invalid", message: "Invalid profile data" }) })
export interface Interface extends Omit<ProfileRepository.Interface, "seed" | "create"> {
  readonly create: (input: Profile.Create) => Effect.Effect<Profile.Detail, Profile.Error>
  readonly preview: (document: unknown) => Effect.Effect<Profile.Preview, Profile.Error>
  readonly import: (input: Profile.Import) => Effect.Effect<Profile.Detail, Profile.Error>
  readonly export: (id: string, revision?: number) => Effect.Effect<Profile.Document, Profile.Error>
  readonly clone: (id: string, input: Profile.Clone) => Effect.Effect<Profile.Detail, Profile.Error>
  readonly resolveDefault: (scope: Profile.Scope) => Effect.Effect<Profile.Detail | null, Profile.Error>
}
export class Service extends Context.Service<Service, Interface>()("@phins/Profiles") {}
export const layer = Layer.effect(Service, Effect.gen(function* () {
  const repository = yield* ProfileRepository.Service
  yield* repository.seed(presets)
  const exportDocument = (id: string, selected?: number) => repository.get(id, selected).pipe(Effect.map(({ profile, revision }) => ({
    id: profile.id, name: profile.name, description: profile.description, revision: revision.revision, ...revision.definition,
  })))
  return Service.of({
    list: repository.list, get: repository.get, history: repository.history,
    getDefault: repository.getDefault, clearDefault: repository.clearDefault,
    create: (input) => checked(() => validate(Profile.Create, input)).pipe(Effect.flatMap((value) => repository.create(value, "user"))),
    rename: (id, input) => checked(() => validate(Profile.Rename, input)).pipe(Effect.flatMap((value) => repository.rename(id, value))),
    revise: (id, input) => checked(() => validate(Profile.Revise, input)).pipe(Effect.flatMap((value) => repository.revise(id, value))),
    archive: (id, input) => checked(() => validate(Profile.Archive, input)).pipe(Effect.flatMap((value) => repository.archive(id, value))),
    setDefault: (projectID, input) => checked(() => validate(Profile.SelectDefault, input)).pipe(Effect.flatMap((value) => repository.setDefault(projectID, value))),
    preview: (document) => checked(() => preview(document)),
    export: exportDocument,
    import: (input) => Effect.gen(function* () {
      const value = yield* checked(() => validate(Profile.Import, input))
      const candidate = yield* checked(() => preview(value.document))
      if (candidate.digest !== value.expectedDigest) return yield* new Profile.Error({ code: "conflict", message: "Import differs from the previewed policy" })
      // A fresh local identity prevents an imported file from replacing trusted presets or existing profiles.
      return yield* repository.create({ name: value.document.name, description: value.document.description,
        definition: definitionOf(value.document) }, "imported")
    }),
    clone: (id, input) => Effect.gen(function* () {
      const value = yield* checked(() => validate(Profile.Clone, input))
      const original = yield* repository.get(id, value.revision)
      return yield* repository.create({ name: value.name, description: original.profile.description,
        definition: original.revision.definition }, "user")
    }),
    resolveDefault: (projectID) => Effect.gen(function* () {
      const selected = yield* repository.getDefault(projectID)
      if (!selected) return null
      const resolved = yield* repository.get(selected.profileID, selected.revision)
      if (resolved.profile.status !== "active") return yield* new Profile.Error({ code: "archived", message: "Project default is archived; select an active profile" })
      return resolved
    }),
  })
}))
export const defaultLayer = layer.pipe(Layer.provide(SqliteProfiles.defaultLayer))
