import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261020000300_job_execution",
  runOnFreshSchema: true,
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`CREATE TABLE IF NOT EXISTS job_execution (
        job_id TEXT PRIMARY KEY NOT NULL REFERENCES permission_job(id) ON DELETE RESTRICT,
        session_id TEXT NOT NULL UNIQUE, status TEXT NOT NULL, version INTEGER NOT NULL,
        state_json TEXT NOT NULL
      )`)
      yield* tx.run(`CREATE TABLE IF NOT EXISTS job_action (
        id TEXT PRIMARY KEY NOT NULL, job_id TEXT NOT NULL REFERENCES job_execution(job_id) ON DELETE RESTRICT,
        status TEXT NOT NULL, action_json TEXT NOT NULL
      )`)
      yield* tx.run(`CREATE INDEX IF NOT EXISTS job_action_owner ON job_action(job_id, status)`)
      for (const table of ["job_execution", "job_action"]) {
        yield* tx.run(`CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
          BEGIN SELECT RAISE(ABORT, 'Job execution history must be retained'); END`)
      }
    })
  },
} satisfies DatabaseMigration.Migration
