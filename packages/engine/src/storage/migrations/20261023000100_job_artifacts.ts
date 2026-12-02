import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261023000100_job_artifacts", runOnFreshSchema: true,
  up(tx) { return Effect.gen(function* () {
    yield* tx.run(`CREATE TABLE IF NOT EXISTS job_artifact (
      id TEXT PRIMARY KEY NOT NULL,
      job_id TEXT NOT NULL REFERENCES job_execution(job_id) ON DELETE RESTRICT,
      attempt INTEGER NOT NULL CHECK(attempt > 0),
      checkpoint_id TEXT NOT NULL REFERENCES job_action(id) ON DELETE RESTRICT,
      manifest_json TEXT NOT NULL CHECK(length(CAST(manifest_json AS BLOB)) <= 131072),
      logical_bytes INTEGER NOT NULL CHECK(logical_bytes >= 0 AND logical_bytes <= 262144),
      time_created INTEGER NOT NULL, expires_at INTEGER NOT NULL CHECK(expires_at > time_created)
    )`)
    yield* tx.run(`CREATE UNIQUE INDEX IF NOT EXISTS job_artifact_checkpoint ON job_artifact(job_id, attempt, checkpoint_id)`)
    yield* tx.run(`CREATE INDEX IF NOT EXISTS job_artifact_expiry ON job_artifact(expires_at)`)
    yield* tx.run(`CREATE TABLE IF NOT EXISTS job_artifact_payload (
      id TEXT PRIMARY KEY NOT NULL REFERENCES job_artifact(id) ON DELETE RESTRICT,
      texts_json TEXT NOT NULL CHECK(length(CAST(texts_json AS BLOB)) <= 1048576)
    )`)
    for (const operation of ["UPDATE", "DELETE"]) yield* tx.run(`CREATE TRIGGER IF NOT EXISTS job_artifact_no_${operation.toLowerCase()}
      BEFORE ${operation} ON job_artifact BEGIN SELECT RAISE(ABORT, 'Artifact metadata is immutable'); END`)
    yield* tx.run(`CREATE TRIGGER IF NOT EXISTS job_artifact_payload_no_update BEFORE UPDATE ON job_artifact_payload
      BEGIN SELECT RAISE(ABORT, 'Artifact content is immutable'); END`)
    yield* tx.run(`CREATE TRIGGER IF NOT EXISTS job_artifact_payload_expiry BEFORE DELETE ON job_artifact_payload
      WHEN (SELECT expires_at FROM job_artifact WHERE id=OLD.id) > CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
      BEGIN SELECT RAISE(ABORT, 'Unexpired artifact content must be retained'); END`)
  }) },
} satisfies DatabaseMigration.Migration
