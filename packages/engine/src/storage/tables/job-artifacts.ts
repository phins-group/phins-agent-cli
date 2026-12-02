import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"
import { JobExecutionTable, JobActionTable } from "./job-execution"

export const JobArtifactTable = sqliteTable("job_artifact", {
  id: text().primaryKey(), job_id: text().notNull().references(() => JobExecutionTable.job_id, { onDelete: "restrict" }),
  attempt: integer().notNull(), checkpoint_id: text().notNull().references(() => JobActionTable.id, { onDelete: "restrict" }),
  manifest_json: text().notNull(), logical_bytes: integer().notNull(), time_created: integer().notNull(), expires_at: integer().notNull(),
}, (table) => [uniqueIndex("job_artifact_checkpoint").on(table.job_id, table.attempt, table.checkpoint_id)])
export const JobArtifactPayloadTable = sqliteTable("job_artifact_payload", {
  id: text().primaryKey().references(() => JobArtifactTable.id, { onDelete: "restrict" }), texts_json: text().notNull(),
})
