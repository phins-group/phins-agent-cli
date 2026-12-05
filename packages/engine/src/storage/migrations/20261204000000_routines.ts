import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261204000000_routines", runOnFreshSchema: true,
  up(tx) { return Effect.gen(function* () {
    yield* tx.run(`CREATE TABLE IF NOT EXISTS routine (
      id TEXT PRIMARY KEY NOT NULL,
      project_id TEXT NOT NULL, directory TEXT NOT NULL,
      project_directory TEXT NOT NULL, project_vcs TEXT,
      status TEXT NOT NULL CHECK(status IN ('draft','active','paused','archived')),
      data_json TEXT NOT NULL CHECK(length(CAST(data_json AS BLOB)) <= 131072),
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL
    )`)
    yield* tx.run(`CREATE INDEX IF NOT EXISTS routine_scope ON routine(project_id, directory)`)
    yield* tx.run(`CREATE TABLE IF NOT EXISTS routine_run (
      job_id TEXT PRIMARY KEY NOT NULL,
      routine_id TEXT NOT NULL REFERENCES routine(id) ON DELETE RESTRICT,
      trigger TEXT NOT NULL CHECK(trigger IN ('schedule','manual')),
      time_started INTEGER NOT NULL,
      reserved_usd REAL NOT NULL CHECK(reserved_usd >= 0),
      cost_usd REAL CHECK(cost_usd IS NULL OR cost_usd >= 0),
      outcome TEXT
    )`)
    yield* tx.run(`CREATE INDEX IF NOT EXISTS routine_run_routine ON routine_run(routine_id, time_started)`)
  }) },
} satisfies DatabaseMigration.Migration
