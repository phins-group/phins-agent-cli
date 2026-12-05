import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261020000200_job_grants",
  runOnFreshSchema: true,
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`CREATE TABLE IF NOT EXISTS permission_job (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL REFERENCES project(id) ON DELETE RESTRICT,
        directory TEXT NOT NULL, request_id TEXT NOT NULL, request_digest TEXT NOT NULL,
        name TEXT NOT NULL CHECK(length(trim(name)) > 0), task TEXT NOT NULL,
        time_created INTEGER NOT NULL
      )`)
      yield* tx.run(`CREATE UNIQUE INDEX IF NOT EXISTS permission_job_request ON permission_job(project_id, directory, request_id)`)
      yield* tx.run(`CREATE TABLE IF NOT EXISTS permission_grant (
        id TEXT PRIMARY KEY NOT NULL, job_id TEXT NOT NULL UNIQUE REFERENCES permission_job(id) ON DELETE RESTRICT,
        profile_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision > 0),
        grant_json TEXT NOT NULL, digest TEXT NOT NULL,
        FOREIGN KEY(profile_id, revision) REFERENCES permission_profile_version(profile_id, revision) ON DELETE RESTRICT
      )`)
      yield* tx.run(`CREATE TABLE IF NOT EXISTS permission_grant_revocation (
        grant_id TEXT PRIMARY KEY NOT NULL REFERENCES permission_grant(id) ON DELETE RESTRICT,
        reason TEXT NOT NULL CHECK(length(trim(reason)) > 0), time_revoked INTEGER NOT NULL
      )`)
      for (const table of ["permission_job", "permission_grant", "permission_grant_revocation"]) {
        yield* tx.run(`CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
          BEGIN SELECT RAISE(ABORT, 'Job admission records are immutable'); END`)
        yield* tx.run(`CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
          BEGIN SELECT RAISE(ABORT, 'Job admission history must be retained'); END`)
      }
    })
  },
} satisfies DatabaseMigration.Migration
