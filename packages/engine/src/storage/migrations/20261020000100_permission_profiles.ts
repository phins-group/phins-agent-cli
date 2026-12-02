import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

/** Also builds these additive tables on a fresh database; old migration history is unchanged. */
export default {
  id: "20261020000100_permission_profiles",
  runOnFreshSchema: true,
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`CREATE TABLE IF NOT EXISTS permission_profile (
        id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL CHECK(length(trim(name)) > 0),
        description TEXT NOT NULL, source TEXT NOT NULL CHECK(source IN ('builtin','user','imported')),
        status TEXT NOT NULL CHECK(status IN ('active','archived')),
        current_revision INTEGER NOT NULL CHECK(current_revision > 0),
        version INTEGER NOT NULL CHECK(version > 0), time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL
      )`)
      yield* tx.run(`CREATE TABLE IF NOT EXISTS permission_profile_version (
        profile_id TEXT NOT NULL REFERENCES permission_profile(id) ON DELETE RESTRICT,
        revision INTEGER NOT NULL CHECK(revision > 0), schema_version INTEGER NOT NULL,
        definition_json TEXT NOT NULL, digest TEXT NOT NULL, time_created INTEGER NOT NULL,
        PRIMARY KEY (profile_id, revision)
      )`)
      yield* tx.run(`CREATE TABLE IF NOT EXISTS project_profile_default (
        project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        directory TEXT NOT NULL,
        profile_id TEXT NOT NULL, revision INTEGER NOT NULL, time_updated INTEGER NOT NULL,
        PRIMARY KEY (project_id, directory),
        FOREIGN KEY (profile_id, revision) REFERENCES permission_profile_version(profile_id, revision) ON DELETE RESTRICT
      )`)
      yield* tx.run(`CREATE TRIGGER IF NOT EXISTS permission_profile_version_no_update
        BEFORE UPDATE ON permission_profile_version BEGIN SELECT RAISE(ABORT, 'Profile revisions are immutable'); END`)
      yield* tx.run(`CREATE TRIGGER IF NOT EXISTS permission_profile_version_no_delete
        BEFORE DELETE ON permission_profile_version BEGIN SELECT RAISE(ABORT, 'Profile history must be retained'); END`)
    })
  },
} satisfies DatabaseMigration.Migration
