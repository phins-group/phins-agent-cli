import { foreignKey, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"
import { ProjectTable } from "./projects"
import { ProfileVersionTable } from "./profiles"

export const JobTable = sqliteTable("permission_job", {
  id: text().primaryKey(), project_id: text().notNull().references(() => ProjectTable.id, { onDelete: "restrict" }),
  directory: text().notNull(), request_id: text().notNull(), request_digest: text().notNull(),
  name: text().notNull(), task: text().notNull(), time_created: integer().notNull(),
}, (table) => [uniqueIndex("permission_job_request").on(table.project_id, table.directory, table.request_id)])
export const GrantTable = sqliteTable("permission_grant", {
  id: text().primaryKey(), job_id: text().notNull().unique().references(() => JobTable.id, { onDelete: "restrict" }),
  profile_id: text().notNull(), revision: integer().notNull(),
  grant_json: text().notNull(), digest: text().notNull(),
}, (table) => [foreignKey({ columns: [table.profile_id, table.revision],
  foreignColumns: [ProfileVersionTable.profile_id, ProfileVersionTable.revision] }).onDelete("restrict")])
export const GrantRevocationTable = sqliteTable("permission_grant_revocation", {
  grant_id: text().primaryKey().references(() => GrantTable.id, { onDelete: "restrict" }),
  reason: text().notNull(), time_revoked: integer().notNull(),
})
