import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Layer, Schema } from "effect"
import { sql } from "drizzle-orm"
import { Job } from "../src/contracts/jobs/job"
import type { PermissionProfile as Profile } from "../src/contracts/security/profile"
import { JobAdmission } from "../src/jobs/admission"
import { JobRepository } from "../src/jobs/repository"
import { Profiles } from "../src/security/profiles/service"
import { definitionOf } from "../src/security/profiles/codec"
import { presets } from "../src/security/profiles/presets"
import { decide, profileDecision } from "../src/security/grants/policy"
import { Grants } from "../src/security/grants/service"
import { JobSandbox } from "../src/execution/job-sandbox"
import * as SqliteProfiles from "../src/storage/profiles"
import * as SqliteJobs from "../src/storage/jobs"
import { Database } from "../src/storage/database"
import { AbsolutePath } from "../src/shared/schema"
import { tmpdir } from "./fixture/tmpdir"

const definition = definitionOf(presets[0]!)
const input = { requestID: "request-1", name: "Review module", task: "Inspect the module and report findings" }
const scope = (directory: string) => ({ projectID: "global", directory, projectDirectory: AbsolutePath.make(directory) })
const code = <A, R>(work: Effect.Effect<A, Job.Error, R>) => work.pipe(Effect.as("unexpected success"),
  Effect.catchTag("Job.Error", (error) => Effect.succeed(error.code)))
const supported = Layer.succeed(JobSandbox.Service, JobSandbox.Service.of({ check: (_, workspace) =>
  Effect.promise(async () => ({ supported: true, reasons: [], enforcement: {
    adapter: "macos-seatbelt-v1" as const, hostPolicyDigest: await JobSandbox.hostPolicyDigest(workspace), programs: [], checkedAt: Date.now(),
  } })) }))
const layer = (filename = ":memory:", sandbox: Layer.Layer<JobSandbox.Service, Profile.Error | Job.Error> = supported) => Layer.mergeAll(JobAdmission.layer, Grants.layer).pipe(
  Layer.provideMerge(Profiles.layer.pipe(Layer.provide(SqliteProfiles.layer))),
  Layer.provideMerge(SqliteJobs.layer), Layer.provide(sandbox), Layer.provideMerge(Database.layerFromPath(filename)))
const selected = (detail: Profile.Detail) => ({ profile: { profileID: detail.profile.id,
  revision: detail.revision.revision, expectedDigest: detail.revision.digest } })
const run = <A, E>(work: Effect.Effect<A, E, JobAdmission.Service | Profiles.Service | JobRepository.Service | Grants.Service | Database.Service>,
  filename?: string, sandbox?: Layer.Layer<JobSandbox.Service, Profile.Error | Job.Error>) => Effect.runPromise(work.pipe(Effect.provide(layer(filename, sandbox)), Effect.scoped))

describe("job admission", () => {
  test("requires an explicit/pinned profile, binds physical roots, is idempotent and never creates a session", async () => {
    await using directory = await tmpdir()
    await run(Effect.gen(function* () {
      const jobs = yield* JobAdmission.Service
      const profiles = yield* Profiles.Service
      const location = scope(directory.path)
      expect(yield* code(jobs.prepare(location, input))).toBe("invalid")
      const profile = yield* profiles.get("builtin.inspect")
      const value = { ...input, ...selected(profile) }
      const admitted = yield* jobs.prepare(location, value)
      expect(admitted.status).toBe("prepared")
      expect(admitted.grant.workspace.directory).toBe(directory.path)
      expect(admitted.grant.workspace.inode).toBe(String((yield* Effect.promise(() => fs.stat(directory.path, { bigint: true }))).ino))
      expect(admitted.grant.scratch.directory).not.toBe(directory.path)
      expect(admitted.grant.expiresAt - admitted.grant.issuedAt).toBe(86_400_000)
      expect(yield* jobs.prepare(location, value)).toEqual(admitted)
      expect(yield* code(jobs.prepare(location, { ...value, task: "Different task" }))).toBe("conflict")
      expect(yield* jobs.list(location)).toHaveLength(1)
      expect(yield* jobs.list({ ...location, directory: "/different" })).toEqual([])
      expect(yield* code(jobs.get({ ...location, directory: "/different" }, admitted.id))).toBe("not-found")
      const { db } = yield* Database.Service
      expect(yield* db.all(sql`SELECT count(*) AS count FROM session`)).toEqual([{ count: 0 }])
    }))
  })

  test("profile rename/revise/archive never changes a grant; archive prevents new admission", async () => {
    await using directory = await tmpdir()
    await run(Effect.gen(function* () {
      const jobs = yield* JobAdmission.Service, profiles = yield* Profiles.Service
      const location = scope(directory.path)
      const original = yield* profiles.create({ name: "Original", description: "", definition })
      yield* profiles.setDefault(location, selected(original).profile)
      const admitted = yield* jobs.prepare(location, input)
      yield* profiles.rename(original.profile.id, { name: "Renamed", description: "", expectedVersion: 1 })
      yield* profiles.revise(original.profile.id, { expectedVersion: 2, definition: { ...definition,
        permissions: { ...definition.permissions, unmatched: "deny" } } })
      expect((yield* jobs.preflight(location, {})).revision).toBe(1)
      yield* profiles.archive(original.profile.id, { expectedVersion: 3, archived: true })
      expect(yield* jobs.get(location, admitted.id)).toEqual(admitted)
      expect(yield* jobs.prepare(location, input)).toEqual(admitted)
      expect(yield* code(jobs.prepare(location, { ...input, requestID: "next" }))).toBe("archived")
      const grants = yield* Grants.Service
      expect((yield* grants.validate(location, admitted.id)).profileName).toBe("Original")
    }))
  })

  test("unsupported sandbox fails before durable writes; snapshot races roll back admission", async () => {
    await using directory = await tmpdir()
    const rejected = Layer.succeed(JobSandbox.Service, JobSandbox.Service.of({ check: () =>
      Effect.succeed({ supported: false, reasons: ["Fixture adapter is unavailable"] }) }))
    await run(Effect.gen(function* () {
      const jobs = yield* JobAdmission.Service, profiles = yield* Profiles.Service
      const profile = yield* profiles.get("builtin.inspect")
      const value = { ...input, ...selected(profile) }
      expect((yield* jobs.preflight(scope(directory.path), selected(profile))).supported).toBe(false)
      expect(yield* code(jobs.prepare(scope(directory.path), value))).toBe("unsupported")
      expect(yield* jobs.list(scope(directory.path))).toEqual([])
    }), undefined, rejected)
    const race = Layer.effect(JobSandbox.Service, Effect.gen(function* () {
      const profiles = yield* Profiles.Service
      return JobSandbox.Service.of({ check: (_, workspace) => Effect.gen(function* () {
        const current = yield* profiles.getDefault(scope(workspace.directory))
        const profile = yield* profiles.get(current!.profileID)
        yield* profiles.archive(profile.profile.id, { expectedVersion: profile.profile.version, archived: true })
        return { supported: true, reasons: [], enforcement: { adapter: "macos-seatbelt-v1" as const,
          hostPolicyDigest: "sha256:" + "0".repeat(64), programs: [], checkedAt: Date.now() } }
      }).pipe(Effect.orDie) })
    })).pipe(Layer.provide(Profiles.layer.pipe(Layer.provide(SqliteProfiles.layer))), Layer.provide(Database.layerFromPath(`${directory.path}/race.db`)))
    await run(Effect.gen(function* () {
      const jobs = yield* JobAdmission.Service, profiles = yield* Profiles.Service
      const profile = yield* profiles.create({ name: "Archive race", description: "", definition })
      yield* profiles.setDefault(scope(directory.path), selected(profile).profile)
      expect(yield* code(jobs.prepare(scope(directory.path), input))).toBe("archived")
      expect(yield* jobs.list(scope(directory.path))).toHaveLength(0)
    }), `${directory.path}/race.db`, race)
  })

  test("limits only narrow, stale digest and injected trust are rejected", async () => {
    await using directory = await tmpdir()
    await run(Effect.gen(function* () {
      const jobs = yield* JobAdmission.Service, profiles = yield* Profiles.Service
      const profile = yield* profiles.get("builtin.inspect")
      const value = { ...input, ...selected(profile) }
      expect(yield* code(jobs.prepare(scope(directory.path), { ...value,
        profile: { ...value.profile, expectedDigest: "sha256:" + "0".repeat(64) } }))).toBe("conflict")
      expect(yield* code(jobs.prepare(scope(directory.path), { ...value,
        limits: { ...definition.defaults.limits, maxModelCalls: 101 } }))).toBe("invalid")
      const admitted = yield* jobs.prepare(scope(directory.path), { ...value,
        limits: { ...definition.defaults.limits, maxModelCalls: 2 } })
      expect(admitted.grant.limits.maxModelCalls).toBe(2)
      expect(() => Schema.decodeUnknownSync(Job.Prepare)({ ...value, trusted: true })).toThrow()
      expect(() => Schema.decodeUnknownSync(Job.Prepare)({ ...value, workspace: "/another" })).toThrow()
      expect(() => Schema.decodeUnknownSync(Job.Prepare)({ ...value, sessionID: "existing" })).toThrow()
    }))
  })

  test("revocation is idempotent, append-only and survives reopen; old request cannot revive it", async () => {
    await using directory = await tmpdir()
    const filename = `${directory.path}/jobs.db`
    const admitted = await run(Effect.gen(function* () {
      const jobs = yield* JobAdmission.Service, profiles = yield* Profiles.Service
      const profile = yield* profiles.get("builtin.inspect")
      const admitted = yield* jobs.prepare(scope(directory.path), { ...input, ...selected(profile) })
      const { db } = yield* Database.Service
      for (const statement of [
        sql`UPDATE permission_grant SET digest = 'changed'`, sql`DELETE FROM permission_grant`,
        sql`UPDATE permission_job SET task = 'changed'`, sql`DELETE FROM permission_job`,
      ]) expect((yield* db.run(statement).pipe(Effect.exit))._tag).toBe("Failure")
      yield* jobs.revoke(scope(directory.path), admitted.id, { reason: "Owner cancelled" })
      const again = yield* jobs.revoke(scope(directory.path), admitted.id, { reason: "Duplicate" })
      expect(again.revocation?.reason).toBe("Owner cancelled")
      expect((yield* db.run(sql`DELETE FROM permission_grant_revocation`).pipe(Effect.exit))._tag).toBe("Failure")
      return again
    }), filename)
    await run(Effect.gen(function* () {
      const jobs = yield* JobAdmission.Service, profiles = yield* Profiles.Service, grants = yield* Grants.Service
      expect(yield* jobs.get(scope(directory.path), admitted.id)).toEqual(admitted)
      const profile = yield* profiles.get("builtin.inspect")
      expect((yield* jobs.prepare(scope(directory.path), { ...input, ...selected(profile) })).status).toBe("revoked")
      expect(yield* code(grants.validate(scope(directory.path), admitted.id))).toBe("revoked")
    }), filename)
  })

  test("replacing a workspace path invalidates its physical grant", async () => {
    await using directory = await tmpdir()
    const workspace = path.join(directory.path, "project")
    await fs.mkdir(workspace)
    await run(Effect.gen(function* () {
      const jobs = yield* JobAdmission.Service, profiles = yield* Profiles.Service, grants = yield* Grants.Service
      const profile = yield* profiles.get("builtin.inspect")
      const admitted = yield* jobs.prepare(scope(workspace), { ...input, ...selected(profile) })
      yield* Effect.promise(async () => { await fs.rename(workspace, `${workspace}-original`); await fs.mkdir(workspace) })
      expect(yield* code(grants.validate(scope(workspace), admitted.id))).toBe("workspace-changed")
      expect((yield* jobs.get(scope(workspace), admitted.id)).grant).toEqual(admitted.grant)
    }))
  })

  test("competing duplicate submissions create one job and one grant", async () => {
    await using directory = await tmpdir()
    await run(Effect.gen(function* () {
      const jobs = yield* JobAdmission.Service, profiles = yield* Profiles.Service
      const profile = yield* profiles.get("builtin.inspect")
      const value = { ...input, ...selected(profile) }
      const [first, second] = yield* Effect.all([
        jobs.prepare(scope(directory.path), value), jobs.prepare(scope(directory.path), value),
      ], { concurrency: 2 })
      expect(first).toEqual(second)
      expect(yield* jobs.list(scope(directory.path))).toHaveLength(1)
      const { db } = yield* Database.Service
      expect(yield* db.all(sql`SELECT count(*) AS count FROM permission_grant`)).toEqual([{ count: 1 }])
    }))
  })

  test("expiry is retained across retries and cannot gain a fresh allowance", async () => {
    await using directory = await tmpdir()
    await run(Effect.gen(function* () {
      const jobs = yield* JobAdmission.Service, profiles = yield* Profiles.Service, grants = yield* Grants.Service
      const profile = yield* profiles.create({ name: "Short lived", description: "", definition: { ...definition,
        defaults: { ...definition.defaults, limits: { ...definition.defaults.limits,
          maxProcessSeconds: 1, maxActiveSeconds: 1, maxElapsedSeconds: 1 } } } })
      const value = { ...input, ...selected(profile) }
      const admitted = yield* jobs.prepare(scope(directory.path), value)
      yield* Effect.sleep("1100 millis")
      const repeated = yield* jobs.prepare(scope(directory.path), value)
      expect(repeated.status).toBe("expired")
      expect(repeated.grant.expiresAt).toBe(admitted.grant.expiresAt)
      expect(yield* code(grants.validate(scope(directory.path), admitted.id))).toBe("expired")
    }))
  })

  test("renamed/replaced scratch cannot be used to redirect an old grant", async () => {
    await using directory = await tmpdir()
    await run(Effect.gen(function* () {
      const jobs = yield* JobAdmission.Service, profiles = yield* Profiles.Service, grants = yield* Grants.Service
      const profile = yield* profiles.get("builtin.inspect")
      const admitted = yield* jobs.prepare(scope(directory.path), { ...input, ...selected(profile) })
      yield* Effect.promise(async () => {
        await fs.rename(admitted.grant.scratch.directory, `${admitted.grant.scratch.directory}-old`)
        await fs.symlink(directory.path, admitted.grant.scratch.directory)
      })
      expect(yield* code(grants.validate(scope(directory.path), admitted.id))).toBe("workspace-changed")
    }))
  })
})

test("profile policy preserves denial/approval ceilings and exact argv, cwd, paths", () => {
  const codeProfile = definitionOf(presets[1]!)
  const grant = { definition: codeProfile, expiresAt: Date.now() + 10000 } as Job.Grant
  const command = { type: "process", command: { program: "pnpm", args: ["test"], cwd: "workspace" } } as const
  expect(decide(grant, command, ["allow"])).toBe("allow")
  expect(decide(grant, command, ["deny"])).toBe("deny")
  expect(decide(grant, command, ["ask"])).toBe("ask")
  expect(decide(grant, command, [], grant.expiresAt)).toBe("deny")
  expect(profileDecision(codeProfile, { ...command, command: { ...command.command, args: ["test; curl x"] } })).toBe("ask")
  expect(profileDecision(codeProfile, { ...command, command: { ...command.command, cwd: "scratch" } })).toBe("ask")
  for (const resource of ["../secret", "/etc/passwd", "x/../y", ".env", "dir/.AWS/config", "a.key", ".git/config"])
    expect(profileDecision(codeProfile, { type: "filesystem", root: "workspace", path: resource, access: "write" })).toBe("deny")
  const deny: Profile.Rule = { id: "deny", type: "filesystem", effect: "deny", root: "workspace", paths: ["private/**"], access: ["read", "write"] }
  const narrowed = { ...codeProfile, permissions: { ...codeProfile.permissions, rules: [deny, ...codeProfile.permissions.rules] } }
  expect(profileDecision(narrowed, { type: "filesystem", root: "workspace", path: "private/x", access: "read" })).toBe("deny")
  expect(profileDecision(narrowed, { type: "filesystem", root: "workspace", path: "src/index.ts", access: "write" })).toBe("allow")
  expect(JobSandbox.unsupported(narrowed)).not.toHaveLength(0)
})
