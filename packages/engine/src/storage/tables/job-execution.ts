import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { JobTable } from "./jobs"

/** One durable owner and one canonical session for the entire job lifetime. */
export const JobExecutionTable = sqliteTable("job_execution", {
  job_id: text().primaryKey().references(() => JobTable.id, { onDelete: "restrict" }),
  session_id: text().notNull().unique(),
  status: text().notNull(),
  version: integer().notNull(),
  state_json: text().notNull(),
})
export const JobActionTable = sqliteTable("job_action", {
  id: text().primaryKey(),
  job_id: text().notNull().references(() => JobExecutionTable.job_id, { onDelete: "restrict" }),
  status: text().notNull(),
  action_json: text().notNull(),
})
