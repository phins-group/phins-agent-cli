import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261201000000_session_input_target_run",
  up(tx) {
    return tx.run("ALTER TABLE session_input ADD COLUMN target_run_id text").pipe(Effect.asVoid)
  },
} satisfies DatabaseMigration.Migration
