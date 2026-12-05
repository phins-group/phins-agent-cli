import { describe, expect, test } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { sql } from "drizzle-orm"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { EffectDrizzleSqlite } from "../src/storage/drizzle/index"
import { PermissionProfile as Profile } from "../src/contracts/security/profile"
import { definitionOf, digest, parseDocument, preview } from "../src/security/profiles/codec"
import { presets } from "../src/security/profiles/presets"
import { Profiles } from "../src/security/profiles/service"
import { ProfileRepository } from "../src/security/profiles/repository"
import * as SqliteProfiles from "../src/storage/profiles"
import { Database } from "../src/storage/database"
import { DatabaseMigration } from "../src/storage/migration"
import migration from "../src/storage/migrations/20261020000100_permission_profiles"
import { ProjectTable } from "../src/storage/tables/projects"
import { ProjectRegistry } from "../src/workspace/projects/service"
import { AbsolutePath } from "../src/shared/schema"
import { testEffect } from "./lib/effect"
import { tmpdir } from "./fixture/tmpdir"

const document = presets[0]!
const definition = definitionOf(document)
const layer = (filename = ":memory:") => Profiles.layer.pipe(
  Layer.provideMerge(SqliteProfiles.layer),
  Layer.provideMerge(Database.layerFromPath(filename)),
)
const it = testEffect(layer())
const failure = <A, R>(work: Effect.Effect<A, Profile.Error, R>) => work.pipe(
  Effect.map(() => "unexpected success"),
  Effect.catchTag("PermissionProfile.Error", (error) => Effect.succeed(error.code)),
)
const seedProject = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db.insert(ProjectTable).values({ id: ProjectRegistry.ID.global, worktree: AbsolutePath.make("/fixture"),
    sandboxes: [], time_created: 1, time_updated: 1 }).run()
  return { projectID: ProjectRegistry.ID.global, directory: "/fixture", projectDirectory: AbsolutePath.make("/fixture") }
})

describe("profile schema and import boundary", () => {
  test("portable round trip and canonical policy digest exclude presentation metadata", () => {
    expect(parseDocument(JSON.stringify(document))).toEqual(document)
    const renamed = { ...document, id: "external-copy", name: "Được sửa mã", revision: 99 }
    expect(preview(renamed).digest).toBe(digest(definition))
    const reordered = { defaults: definition.defaults, execution: definition.execution,
      permissions: definition.permissions, schemaVersion: 1 } as Profile.Definition
    expect(digest(reordered)).toBe(digest(definition))
  })
  test("rejects unknown fields at every boundary and self-declared trust", () => {
    for (const invalid of [
      { ...document, source: "builtin" }, { ...document, trusted: true },
      { ...document, name: "  " }, { ...document, schemaVersion: 9 },
      { ...document, execution: { ...document.execution, processNetwork: "allow" } },
      { ...document, permissions: { ...document.permissions, ownerID: "admin" } },
      { ...document, defaults: { ...document.defaults, approval: { ...document.defaults.approval, autoApprove: true } } },
      { ...document, permissions: { ...document.permissions, rules: [{ id: "http", type: "http", effect: "allow" }] } },
    ]) expect(() => parseDocument(JSON.stringify(invalid))).toThrow()
  })
  test("v3 separates subprocess writes from file permissions without changing legacy policies", () => {
    const legacy = presets[1]!, baseline = digest(definitionOf(legacy))
    const readonly: Profile.Document = { ...legacy, schemaVersion: 3,
      execution: { ...legacy.execution, processFilesystem: "read-only" } }
    const parsed = parseDocument(JSON.stringify(readonly))
    expect(parsed).toEqual(readonly)
    expect(preview(parsed).summary).toContain("Subprocess filesystem: read-only, including scratch; file tools retain their profile permissions")
    expect(digest(definitionOf(parsed))).not.toBe(baseline)
    expect(parsed.permissions).toEqual(legacy.permissions)
    expect(digest(definitionOf(parseDocument(JSON.stringify(legacy))))).toBe(baseline)
    for (const schemaVersion of [1, 2])
      expect(() => parseDocument(JSON.stringify({ ...readonly, schemaVersion }))).toThrow()
    for (const processFilesystem of [undefined, "writable", null, true]) {
      const invalid = { ...readonly, execution: { ...readonly.execution, processFilesystem } }
      expect(() => parseDocument(JSON.stringify(invalid))).toThrow()
      expect(() => Schema.decodeUnknownSync(Profile.Definition)({ ...definition,
        schemaVersion: 3, execution: invalid.execution })).toThrow()
    }
    expect(parseDocument(JSON.stringify({ ...readonly, execution: { ...readonly.execution, processFilesystem: "profile" } }))
      .execution.processFilesystem).toBe("profile")
    const http: Profile.Rule = { id: "docs", type: "http", effect: "allow", method: "GET", origin: "https://example.com",
      pathPrefix: "/api", addressSpace: "public" }
    expect(parseDocument(JSON.stringify({ ...readonly, permissions: { ...readonly.permissions,
      rules: [...readonly.permissions.rules, http] } })).permissions.rules.at(-1)).toEqual(http)
  })
  test("rejects traversal, duplicate rules, invalid argv and unbounded limits", () => {
    const rule = document.permissions.rules[0]!
    for (const pattern of ["../secrets", "/etc", "C:/secrets", "x/../y", "x\\y", "x//y", "."])
      expect(() => Schema.decodeUnknownSync(Profile.Rule)({ ...rule, paths: [pattern] })).toThrow()
    expect(() => parseDocument(JSON.stringify({ ...document,
      permissions: { ...document.permissions, rules: [rule, rule] } }))).toThrow()
    expect(() => Schema.decodeUnknownSync(Profile.Command)({ program: "pnpm test; curl x", args: [], cwd: "workspace" })).toThrow()
    for (const maxModelCalls of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
      expect(() => Schema.decodeUnknownSync(Profile.Limits)({ ...definition.defaults.limits, maxModelCalls })).toThrow()
    expect(() => Schema.decodeUnknownSync(Profile.Limits)({ ...definition.defaults.limits, maxActiveSeconds: 1 })).toThrow()
    expect(() => parseDocument(" ".repeat(128 * 1024 + 1))).toThrow("128 KiB")
  })
  test("v4 opts into bounded disposable storage without changing v1-v3", () => {
    const temporary: Profile.Document = { ...document, schemaVersion: 4, execution: { ...document.execution,
      processFilesystem: "read-only", processTemporaryStorage: { maxBytes: 64 * 1024 * 1024 } } }
    expect(parseDocument(JSON.stringify(temporary))).toEqual(temporary)
    expect(preview(temporary).summary.join("\n")).toContain("67108864 bytes per command")
    const readonly = { ...temporary, schemaVersion: 3, execution: { ...document.execution, processFilesystem: "read-only" } }
    expect(preview(temporary).digest).not.toBe(preview(readonly).digest)
    for (const schemaVersion of [1, 2, 3])
      expect(() => parseDocument(JSON.stringify({ ...temporary, schemaVersion }))).toThrow()
    for (const processFilesystem of [undefined, "profile"])
      expect(() => parseDocument(JSON.stringify({ ...temporary, execution: { ...temporary.execution, processFilesystem } }))).toThrow()
    for (const processTemporaryStorage of [undefined, null, {}, { maxBytes: 0 }, { maxBytes: 1.5 },
      { maxBytes: 1024 * 1024 - 1 }, { maxBytes: 256 * 1024 * 1024 + 1 }, { maxBytes: "1048576" },
      { maxBytes: 1048576, directory: "/tmp" }]) {
      const execution = { ...temporary.execution, processTemporaryStorage }
      expect(() => parseDocument(JSON.stringify({ ...temporary, execution }))).toThrow()
      expect(() => Schema.decodeUnknownSync(Profile.Definition)({ ...definitionOf(temporary), execution })).toThrow()
    }
  })
  test("v5 explicitly selects existing file writes without widening earlier schemas", () => {
    const existing: Profile.Document = { ...document, schemaVersion: 5,
      execution: { ...document.execution, processFilesystem: "existing-files" } }
    expect(parseDocument(JSON.stringify(existing))).toEqual(existing)
    expect(preview(existing).summary.join("\n")).toContain("no create, delete or rename")
    expect(preview(existing).digest).not.toBe(preview(document).digest)
    for (const schemaVersion of [1, 2, 3, 4])
      expect(() => parseDocument(JSON.stringify({ ...existing, schemaVersion }))).toThrow()
    for (const processFilesystem of [undefined, "profile", "read-only"])
      expect(() => parseDocument(JSON.stringify({ ...existing, execution: { ...existing.execution, processFilesystem } }))).toThrow()
    expect(() => parseDocument(JSON.stringify({ ...existing,
      execution: { ...existing.execution, processTemporaryStorage: { maxBytes: 1048576 } } }))).toThrow()
  })
})

it.effect("existing-file policy revisions retain historical definitions and pinned defaults", Effect.gen(function* () {
  const profiles = yield* Profiles.Service
  const scope = yield* seedProject
  const imported = yield* profiles.import({ document, expectedDigest: preview(document).digest })
  yield* profiles.setDefault(scope, { profileID: imported.profile.id, revision: 1, expectedDigest: imported.revision.digest })
  const revised = yield* profiles.revise(imported.profile.id, { expectedVersion: imported.profile.version,
    definition: { ...definition, schemaVersion: 5, execution: { ...definition.execution, processFilesystem: "existing-files" } } })
  expect(revised.revision.definition.execution.processFilesystem).toBe("existing-files")
  expect((yield* profiles.export(imported.profile.id, 2)).schemaVersion).toBe(5)
  expect((yield* profiles.resolveDefault(scope))?.revision.digest).toBe(imported.revision.digest)
  expect((yield* profiles.get(imported.profile.id, 1)).revision.definition).toEqual(definition)
}))

it.effect("temporary storage revisions survive SQLite import and preserve pinned defaults", Effect.gen(function* () {
  const profiles = yield* Profiles.Service
  const scope = yield* seedProject
  const documentV4 = { ...document, schemaVersion: 4 as const, execution: { ...document.execution,
    processFilesystem: "read-only" as const, processTemporaryStorage: { maxBytes: 1048576 } } }
  const imported = yield* profiles.import({ document: documentV4, expectedDigest: preview(documentV4).digest })
  yield* profiles.setDefault(scope, { profileID: imported.profile.id, revision: 1, expectedDigest: imported.revision.digest })
  const revised = yield* profiles.revise(imported.profile.id, { expectedVersion: 1, definition: {
    ...imported.revision.definition, execution: { ...documentV4.execution, processTemporaryStorage: { maxBytes: 2097152 } },
  } })
  expect(revised.revision.digest).not.toBe(imported.revision.digest)
  expect((yield* profiles.getDefault(scope))?.revision).toBe(1)
  expect((yield* profiles.get(imported.profile.id, 1)).revision.definition.execution.processTemporaryStorage?.maxBytes).toBe(1048576)
}))

it.effect("private HTTP revisions preserve older policies and pinned defaults", Effect.gen(function* () {
  const profiles = yield* Profiles.Service
  const scope = yield* seedProject
  const imported = yield* profiles.import({ document, expectedDigest: preview(document).digest })
  yield* profiles.setDefault(scope, { profileID: imported.profile.id, revision: 1, expectedDigest: imported.revision.digest })
  const next: Profile.Definition = { ...definition, schemaVersion: 6,
    execution: { ...definition.execution, processFilesystem: "read-only" },
    permissions: { unmatched: "deny", rules: [{ id: "intranet", type: "http", effect: "allow", method: "GET",
      origin: "https://docs.internal.example", pathPrefix: "/guide", addressSpace: "private", cidrs: ["10.42.0.0/16"] }] } }
  const revised = yield* profiles.revise(imported.profile.id, { expectedVersion: 1, definition: next })
  expect(revised.revision.definition).toEqual(next)
  expect(preview(yield* profiles.export(imported.profile.id, 2)).digest).toBe(revised.revision.digest)
  expect((yield* profiles.resolveDefault(scope))?.revision.digest).toBe(imported.revision.digest)
  expect((yield* profiles.get(imported.profile.id, 1)).revision.definition).toEqual(definition)
  expect((yield* profiles.history(imported.profile.id)).map((item) => item.revision).sort()).toEqual([1, 2])
  const ipv6: Profile.Definition = { ...next, schemaVersion: 7, permissions: { unmatched: "deny", rules: [{
    id: "intranet-v6", type: "http", effect: "allow", method: "GET", origin: "https://docs.internal.example", pathPrefix: "/guide",
    addressSpace: "private", addressFamily: "ipv6", cidrs: ["fd42:1234:5678::/48"],
  }] } }
  const upgraded = yield* profiles.revise(imported.profile.id, { expectedVersion: 2, definition: ipv6 })
  expect(preview(yield* profiles.export(imported.profile.id, 3)).digest).toBe(upgraded.revision.digest)
  expect((yield* profiles.get(imported.profile.id, 2)).revision.definition).toEqual(next)
  expect((yield* profiles.resolveDefault(scope))?.revision.digest).toBe(imported.revision.digest)
}))

it.effect("seeds read-only builtins; clones have new editable identities", Effect.gen(function* () {
  const profiles = yield* Profiles.Service
  expect((yield* profiles.list()).filter((item) => item.source === "builtin")).toHaveLength(2)
  expect(yield* failure(profiles.rename(document.id, { expectedVersion: 1, name: "Changed", description: "" }))).toBe("builtin")
  const copy = yield* profiles.clone(document.id, { revision: 1, name: "  Kiểm tra mã  " })
  expect(copy.profile.id).not.toBe(document.id)
  expect(copy.profile.name).toBe("Kiểm tra mã")
  expect(copy.profile.source).toBe("user")
  expect(copy.revision.digest).toBe(digest(definition))
}))

it.effect("renames preserve policy; stale updates conflict and revisions remain immutable", Effect.gen(function* () {
  const profiles = yield* Profiles.Service
  const original = yield* profiles.create({ name: "Original", description: "", definition })
  const id = original.profile.id
  const renamed = yield* profiles.rename(id, { expectedVersion: 1, name: "Renamed", description: "Metadata only" })
  expect(renamed.profile.version).toBe(2)
  expect(renamed.revision).toEqual(original.revision)
  expect(yield* failure(profiles.rename(id, { expectedVersion: 1, name: "Stale", description: "" }))).toBe("conflict")
  const changed: Profile.Definition = { ...definition, permissions: { ...definition.permissions, unmatched: "deny" } }
  const revised = yield* profiles.revise(id, { expectedVersion: 2, definition: changed })
  expect(revised.profile.currentRevision).toBe(2)
  expect(revised.profile.version).toBe(3)
  expect(yield* profiles.get(id, 1)).toMatchObject({ revision: original.revision })
  expect((yield* profiles.history(id)).map((item) => item.revision)).toEqual([2, 1])
  expect((yield* profiles.revise(id, { expectedVersion: 3, definition: changed })).profile.version).toBe(3)
  const { db } = yield* Database.Service
  expect((yield* db.run(sql`UPDATE permission_profile_version SET digest = 'bad' WHERE profile_id = ${id}`).pipe(Effect.exit))._tag).toBe("Failure")
  expect((yield* db.run(sql`DELETE FROM permission_profile_version WHERE profile_id = ${id}`).pipe(Effect.exit))._tag).toBe("Failure")
}))

it.effect("defaults pin revisions and archiving never deletes history or silently repoints selection", Effect.gen(function* () {
  const scope = yield* seedProject
  const profiles = yield* Profiles.Service
  const original = yield* profiles.create({ name: "Pinned", description: "", definition })
  const profileID = original.profile.id
  const selected = { profileID, revision: 1, expectedDigest: original.revision.digest }
  yield* profiles.setDefault(scope, selected)
  yield* profiles.revise(profileID, { expectedVersion: 1, definition: { ...definition,
    permissions: { ...definition.permissions, unmatched: "deny" } } })
  expect((yield* profiles.resolveDefault(scope))?.revision.revision).toBe(1)
  expect(yield* profiles.getDefault({ ...scope, directory: "/another-project" })).toBeNull()
  yield* profiles.archive(profileID, { expectedVersion: 2, archived: true })
  expect(yield* failure(profiles.resolveDefault(scope))).toBe("archived")
  expect(yield* failure(profiles.setDefault(scope, selected))).toBe("archived")
  expect(yield* profiles.getDefault(scope)).toEqual({ projectID: scope.projectID, directory: scope.directory, profileID, revision: 1 })
  expect(yield* profiles.history(profileID)).toHaveLength(2)
  yield* profiles.archive(profileID, { expectedVersion: 3, archived: false })
  expect((yield* profiles.resolveDefault(scope))?.revision.revision).toBe(1)
  yield* profiles.clearDefault(scope)
  expect(yield* profiles.resolveDefault(scope)).toBeNull()
}))

it.effect("imports cannot overwrite a builtin, assign trust or grant a project default", Effect.gen(function* () {
  const profiles = yield* Profiles.Service
  const candidate = yield* profiles.preview(document)
  const imported = yield* profiles.import({ document, expectedDigest: candidate.digest })
  expect(imported.profile.id).not.toBe(document.id)
  expect(imported.profile.source).toBe("imported")
  expect(imported.profile.currentRevision).toBe(1)
  expect((yield* profiles.get(document.id)).profile.source).toBe("builtin")
  expect(yield* profiles.getDefault({ projectID: "global", directory: "/fixture" })).toBeNull()
  const count = (yield* profiles.list()).length
  expect(yield* failure(profiles.import({ document, expectedDigest: `sha256:${"0".repeat(64)}` }))).toBe("conflict")
  expect((yield* profiles.list()).length).toBe(count)
  expect(yield* failure(profiles.create({ name: "", description: "", definition }))).toBe("invalid")
}))

it.effect("competing metadata updates cannot silently replace each other", Effect.gen(function* () {
  const profiles = yield* Profiles.Service
  const original = yield* profiles.create({ name: "Concurrent", description: "", definition })
  const results = yield* Effect.all(["First", "Second"].map((name) =>
    profiles.rename(original.profile.id, { expectedVersion: 1, name, description: "" }).pipe(
      Effect.map(() => "updated"),
      Effect.catchTag("PermissionProfile.Error", (error) => Effect.succeed(error.code)),
    )), { concurrency: "unbounded" })
  expect(results.sort()).toEqual(["conflict", "updated"])
  expect((yield* profiles.get(original.profile.id)).profile.version).toBe(2)
}))

it.effect("shipped preset upgrades append history and leave selected revisions pinned", Effect.gen(function* () {
  const profiles = yield* Profiles.Service
  const repository = yield* ProfileRepository.Service
  const scope = yield* seedProject
  yield* profiles.setDefault(scope, { profileID: document.id, revision: 1, expectedDigest: digest(definition) })
  const upgraded: Profile.Document = { ...document, revision: 2,
    permissions: { ...document.permissions, unmatched: "deny" } }
  yield* repository.seed([upgraded])
  yield* repository.seed([upgraded])
  expect((yield* profiles.get(document.id)).profile.currentRevision).toBe(2)
  expect((yield* profiles.resolveDefault(scope))?.revision.revision).toBe(1)
  expect(yield* profiles.history(document.id)).toHaveLength(2)
  expect(yield* failure(repository.seed([{ ...document, revision: 2 }]))).toBe("conflict")
  expect((yield* profiles.get(document.id, 2)).revision.definition.permissions.unmatched).toBe("deny")
}))

test("upgrade migration preserves legacy projects and rejects unknown revision references", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const db = yield* EffectDrizzleSqlite.makeWithDefaults()
    yield* db.run(sql`PRAGMA foreign_keys = ON`)
    yield* db.run(sql`CREATE TABLE project (id TEXT PRIMARY KEY, name TEXT)`)
    yield* db.run(sql`INSERT INTO project VALUES ('old', 'Keep this project')`)
    yield* DatabaseMigration.applyOnly(db, [migration])
    yield* DatabaseMigration.applyOnly(db, [migration])
    expect(yield* db.all(sql`SELECT * FROM project`)).toEqual([{ id: "old", name: "Keep this project" }])
    expect(yield* db.all(sql`SELECT id FROM migration`)).toEqual([{ id: migration.id }])
    expect((yield* db.run(sql`INSERT INTO project_profile_default VALUES ('old', '/fixture', 'missing', 1, 1)`)
      .pipe(Effect.exit))._tag).toBe("Failure")
    expect(yield* db.all(sql`SELECT * FROM project_profile_default`)).toEqual([])
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:", disableWAL: true })), Effect.scoped))
})

test("SQLite revisions and defaults survive a closed and reopened store", async () => {
  await using directory = await tmpdir()
  const filename = `${directory.path}/profiles.db`
  const stored = await Effect.runPromise(Effect.gen(function* () {
    const scope = yield* seedProject
    const profiles = yield* Profiles.Service
    const created = yield* profiles.create({ name: "Persistent", description: "", definition })
    yield* profiles.setDefault(scope, { profileID: created.profile.id, revision: 1, expectedDigest: created.revision.digest })
    yield* profiles.revise(created.profile.id, { expectedVersion: 1, definition: { ...definition, schemaVersion: 3,
      execution: { ...definition.execution, processFilesystem: "read-only" } } })
    yield* profiles.revise(created.profile.id, { expectedVersion: 2, definition: { ...definition, schemaVersion: 4,
      execution: { ...definition.execution, processFilesystem: "read-only", processTemporaryStorage: { maxBytes: 1048576 } } } })
    return created
  }).pipe(Effect.provide(layer(filename)), Effect.scoped))
  await Effect.runPromise(Effect.gen(function* () {
    const profiles = yield* Profiles.Service
    const latest = yield* profiles.get(stored.profile.id)
    expect(latest.revision.definition.execution.processFilesystem).toBe("read-only")
    expect(latest.profile.currentRevision).toBe(3)
    expect(latest.revision.definition.execution.processTemporaryStorage?.maxBytes).toBe(1048576)
    expect((yield* profiles.get(stored.profile.id, 2)).revision.definition.execution.processTemporaryStorage).toBeUndefined()
    expect((yield* profiles.get(stored.profile.id, 1)).revision).toEqual(stored.revision)
    expect((yield* profiles.resolveDefault({ projectID: ProjectRegistry.ID.global, directory: "/fixture" }))?.revision.digest).toBe(stored.revision.digest)
    // Re-running the migration leaves the immutable rows intact.
    const { db } = yield* Database.Service
    yield* DatabaseMigration.applyOnly(db, [migration])
    expect(yield* profiles.get(stored.profile.id)).toEqual(latest)
  }).pipe(Effect.provide(layer(filename)), Effect.scoped))
})
