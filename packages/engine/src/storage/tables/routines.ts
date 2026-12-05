import { index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core"

/** A routine and the workspace scope it was created in; mutable fields live in `data_json`. */
export const RoutineTable = sqliteTable("routine", {
  id: text().primaryKey(),
  project_id: text().notNull(), directory: text().notNull(),
  project_directory: text().notNull(), project_vcs: text(),
  status: text().notNull(), data_json: text().notNull(),
  time_created: integer().notNull(), time_updated: integer().notNull(),
}, (table) => [index("routine_scope").on(table.project_id, table.directory)])

/** One job started by a routine; `cost_usd` is filled once the job reaches a terminal state. */
export const RoutineRunTable = sqliteTable("routine_run", {
  job_id: text().primaryKey(), routine_id: text().notNull().references(() => RoutineTable.id, { onDelete: "restrict" }),
  trigger: text().notNull(), time_started: integer().notNull(),
  reserved_usd: real().notNull(), cost_usd: real(), outcome: text(),
}, (table) => [index("routine_run_routine").on(table.routine_id, table.time_started)])
