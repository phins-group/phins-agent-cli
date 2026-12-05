/** All ordinary session execution entrypoints must respect a durable job binding. */
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../storage/database"
import { JobExecutionTable } from "../storage/tables/job-execution"
import { JobContext } from "./context"
import { SessionInputOrigin } from "../sessions/input/origin"
import type { Session } from "../contracts/session/info"

export const binding = (db: Database.Interface["db"], sessionID: Session.ID) =>
  db.select().from(JobExecutionTable).where(eq(JobExecutionTable.session_id, sessionID)).get().pipe(Effect.orDie)
export const assert = (db: Database.Interface["db"], sessionID: Session.ID, operations = false) => Effect.gen(function* () {
  const row = yield* binding(db, sessionID)
  if (!row) return
  const owner = yield* JobContext.Current
  if (operations || !owner || owner.sessionID !== sessionID || owner.jobID !== row.job_id)
    return yield* new SessionInputOrigin.UnavailableError({ sessionID })
  yield* owner.check
})
