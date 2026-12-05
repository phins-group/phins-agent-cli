/** Atomic SQLite implementation of the profile persistence port. */
import { and, asc, desc, eq } from "drizzle-orm"
import { Effect, Layer, Schema } from "effect"
import { randomUUID } from "node:crypto"
import { PermissionProfile as Profile } from "../contracts/security/profile"
import { ProfileRepository } from "../security/profiles/repository"
import { canonical, definitionOf, digest } from "../security/profiles/codec"
import { Database } from "./database"
import { ProjectTable } from "./tables/projects"
import { ProjectSchema } from "../workspace/projects/schema"
import { ProfileTable as Profiles, ProfileVersionTable as Versions, ProjectProfileDefaultTable as Defaults } from "./tables/profiles"

const fail = (code: Profile.Error["code"], message: string) => new Profile.Error({ code, message })
const metadata = (row: typeof Profiles.$inferSelect): Profile.Metadata => ({
  id: row.id, name: row.name, description: row.description, source: row.source, status: row.status,
  currentRevision: row.current_revision, version: row.version, createdAt: row.time_created, updatedAt: row.time_updated,
})
function revision(row: typeof Versions.$inferSelect): Profile.Revision {
  const definition = Schema.decodeUnknownSync(Schema.fromJsonString(Profile.Definition))(row.definition_json)
  if (row.schema_version !== definition.schemaVersion || digest(definition) !== row.digest)
    throw fail("invalid", "Stored profile revision failed its integrity check")
  return { profileID: row.profile_id, revision: row.revision, definition, digest: row.digest, createdAt: row.time_created }
}
const guard = <A, E, R>(work: Effect.Effect<A, E, R>) => work.pipe(Effect.catch((error) =>
  error instanceof Profile.Error ? Effect.fail(error) : Effect.die(error)))

export const layer = Layer.effect(ProfileRepository.Service, Effect.gen(function* () {
  const { db } = yield* Database.Service
  type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
  type Reader = Pick<typeof db, "select" | "insert" | "update" | "delete">
  const read = (tx: Pick<Reader, "select">, id: string, selected?: number) => Effect.gen(function* () {
    const row = yield* tx.select().from(Profiles).where(eq(Profiles.id, id)).get()
    if (!row) return yield* fail("not-found", "Profile not found")
    const version = yield* tx.select().from(Versions).where(and(eq(Versions.profile_id, id),
      eq(Versions.revision, selected ?? row.current_revision))).get()
    if (!version) return yield* fail("not-found", "Profile revision not found")
    return { profile: metadata(row), revision: yield* Effect.try({ try: () => revision(version),
      catch: () => fail("invalid", "Stored profile revision failed validation or integrity checks") }) }
  })
  const mutable = (tx: Transaction, id: string, expected: number) => Effect.gen(function* () {
    const current = yield* read(tx, id)
    if (current.profile.source === "builtin") return yield* fail("builtin", "Clone a built-in profile before changing it")
    if (current.profile.version !== expected) return yield* fail("conflict", "Profile changed; reload before editing")
    return current
  })
  const insert = (tx: Transaction, id: string, input: Profile.Create, source: Profile.Metadata["source"]) => Effect.gen(function* () {
    const now = Date.now()
    yield* tx.insert(Profiles).values({ id, name: input.name.trim(), description: input.description,
      source, status: "active", current_revision: 1, version: 1, time_created: now, time_updated: now }).run()
    yield* tx.insert(Versions).values({ profile_id: id, revision: 1, schema_version: input.definition.schemaVersion,
      definition_json: canonical(input.definition), digest: digest(input.definition), time_created: now }).run()
    return yield* read(tx, id)
  })
  return ProfileRepository.Service.of({
    list: () => guard(db.select().from(Profiles).orderBy(asc(Profiles.name), asc(Profiles.id)).all().pipe(Effect.map((rows) => rows.map(metadata)))),
    get: (id, selected) => guard(db.transaction((tx) => read(tx, id, selected))),
    history: (id) => guard(db.transaction((tx) => Effect.gen(function* () {
      yield* read(tx, id)
      const rows = yield* tx.select().from(Versions).where(eq(Versions.profile_id, id)).orderBy(desc(Versions.revision)).all()
      return yield* Effect.try({ try: () => rows.map(revision), catch: () => fail("invalid", "Profile history failed integrity validation") })
    }))),
    create: (input, source) => guard(db.transaction((tx) => insert(tx, `prf_${randomUUID()}`, input, source))),
    seed: (documents) => guard(db.transaction((tx) => Effect.gen(function* () {
      for (const document of documents) {
        const present = yield* tx.select().from(Profiles).where(eq(Profiles.id, document.id)).get()
        if (!present) {
          if (document.revision !== 1) return yield* fail("invalid", "Initial built-in revision must be one")
          yield* insert(tx, document.id, { name: document.name, description: document.description, definition: definitionOf(document) }, "builtin")
        } else {
          if (present.source !== "builtin")
            return yield* fail("conflict", "Built-in profile identity or revision differs from this build")
          const definition = definitionOf(document)
          const stored = yield* tx.select().from(Versions).where(and(eq(Versions.profile_id, document.id),
            eq(Versions.revision, document.revision))).get()
          if (stored) {
            if (stored.digest !== digest(definition))
              return yield* fail("conflict", "A shipped built-in policy changed without a new revision")
            yield* read(tx, document.id, document.revision)
          } else {
            if (document.revision !== present.current_revision + 1)
              return yield* fail("conflict", "Built-in upgrades must add the next immutable revision")
            const now = Date.now()
            yield* tx.insert(Versions).values({ profile_id: document.id, revision: document.revision,
              schema_version: definition.schemaVersion, definition_json: canonical(definition),
              digest: digest(definition), time_created: now }).run()
            yield* tx.update(Profiles).set({ name: document.name, description: document.description,
              current_revision: document.revision, version: present.version + 1, time_updated: now })
              .where(eq(Profiles.id, document.id)).run()
          }
        }
      }
    }))),
    rename: (id, input) => guard(db.transaction((tx) => Effect.gen(function* () {
      yield* mutable(tx, id, input.expectedVersion)
      const changed = yield* tx.update(Profiles).set({ name: input.name.trim(), description: input.description,
        version: input.expectedVersion + 1, time_updated: Date.now() }).where(and(eq(Profiles.id, id), eq(Profiles.version, input.expectedVersion))).returning().get()
      if (!changed) return yield* fail("conflict", "Profile changed; reload before editing")
      return yield* read(tx, id)
    }))),
    revise: (id, input) => guard(db.transaction((tx) => Effect.gen(function* () {
      const current = yield* mutable(tx, id, input.expectedVersion)
      if (current.profile.status === "archived") return yield* fail("archived", "Restore the profile before revising it")
      if (digest(input.definition) === current.revision.digest) return current
      const next = current.profile.currentRevision + 1
      yield* tx.insert(Versions).values({ profile_id: id, revision: next, schema_version: input.definition.schemaVersion,
        definition_json: canonical(input.definition), digest: digest(input.definition), time_created: Date.now() }).run()
      const changed = yield* tx.update(Profiles).set({ current_revision: next, version: input.expectedVersion + 1,
        time_updated: Date.now() }).where(and(eq(Profiles.id, id), eq(Profiles.version, input.expectedVersion))).returning().get()
      if (!changed) return yield* fail("conflict", "Profile changed; reload before editing")
      return yield* read(tx, id)
    }))),
    archive: (id, input) => guard(db.transaction((tx) => Effect.gen(function* () {
      yield* mutable(tx, id, input.expectedVersion)
      const changed = yield* tx.update(Profiles).set({ status: input.archived ? "archived" : "active",
        version: input.expectedVersion + 1, time_updated: Date.now() }).where(and(eq(Profiles.id, id), eq(Profiles.version, input.expectedVersion))).returning().get()
      if (!changed) return yield* fail("conflict", "Profile changed; reload before editing")
      return yield* read(tx, id)
    }))),
    getDefault: (scope) => guard(db.select().from(Defaults).where(and(eq(Defaults.project_id, scope.projectID), eq(Defaults.directory, scope.directory))).get().pipe(
      Effect.map((row) => row ? { projectID: row.project_id, directory: row.directory, profileID: row.profile_id, revision: row.revision } : null))),
    setDefault: (scope, input) => guard(db.transaction((tx) => Effect.gen(function* () {
      const selected = yield* read(tx, input.profileID, input.revision)
      if (selected.profile.status !== "active") return yield* fail("archived", "Archived profiles cannot be selected")
      if (selected.revision.digest !== input.expectedDigest) return yield* fail("conflict", "Preview digest does not match this revision")
      // Profiles can be selected before the first session creates the legacy project row.
      yield* tx.insert(ProjectTable).values({ id: ProjectSchema.ID.make(scope.projectID),
        worktree: scope.projectDirectory, vcs: scope.projectVcs, sandboxes: [] }).onConflictDoNothing().run()
      yield* tx.insert(Defaults).values({ project_id: scope.projectID, directory: scope.directory, profile_id: input.profileID,
        revision: input.revision, time_updated: Date.now() }).onConflictDoUpdate({ target: [Defaults.project_id, Defaults.directory],
        set: { profile_id: input.profileID, revision: input.revision, time_updated: Date.now() } }).run()
      return { projectID: scope.projectID, directory: scope.directory, profileID: input.profileID, revision: input.revision }
    }))),
    clearDefault: (scope) => guard(db.delete(Defaults).where(and(eq(Defaults.project_id, scope.projectID), eq(Defaults.directory, scope.directory))).run().pipe(Effect.asVoid)),
  })
}))
export const defaultLayer = layer.pipe(Layer.provide(Database.defaultLayer))
