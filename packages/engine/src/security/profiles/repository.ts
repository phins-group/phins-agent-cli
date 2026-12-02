/** Persistence port; policy code does not depend on SQLite or HTTP. */
export * as ProfileRepository from "./repository"
import { Context, Effect } from "effect"
import type { PermissionProfile as Profile } from "../../contracts/security/profile"
import type { AbsolutePath } from "../../shared/schema"

/** Resolved by the engine location layer, never accepted from an import or HTTP body. */
export interface DefaultScope extends Profile.Scope {
  readonly projectDirectory: AbsolutePath
  readonly projectVcs?: "git"
}

export interface Interface {
  readonly list: () => Effect.Effect<readonly Profile.Metadata[], Profile.Error>
  readonly get: (id: string, revision?: number) => Effect.Effect<Profile.Detail, Profile.Error>
  readonly history: (id: string) => Effect.Effect<readonly Profile.Revision[], Profile.Error>
  readonly create: (input: Profile.Create, source: "user" | "imported") => Effect.Effect<Profile.Detail, Profile.Error>
  readonly seed: (documents: readonly Profile.Document[]) => Effect.Effect<void, Profile.Error>
  readonly rename: (id: string, input: Profile.Rename) => Effect.Effect<Profile.Detail, Profile.Error>
  readonly revise: (id: string, input: Profile.Revise) => Effect.Effect<Profile.Detail, Profile.Error>
  readonly archive: (id: string, input: Profile.Archive) => Effect.Effect<Profile.Detail, Profile.Error>
  readonly getDefault: (scope: Profile.Scope) => Effect.Effect<Profile.Default | null, Profile.Error>
  readonly setDefault: (scope: DefaultScope, input: Profile.SelectDefault) => Effect.Effect<Profile.Default, Profile.Error>
  readonly clearDefault: (scope: Profile.Scope) => Effect.Effect<void, Profile.Error>
}
export class Service extends Context.Service<Service, Interface>()("@phins/ProfileRepository") {}
