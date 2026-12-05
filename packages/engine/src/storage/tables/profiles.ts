import { foreignKey, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { PermissionProfile as Profile } from "../../contracts/security/profile"
import { ProjectTable } from "./projects"

export const ProfileTable = sqliteTable("permission_profile", {
  id: text().primaryKey(), name: text().notNull(), description: text().notNull(),
  source: text().$type<Profile.Metadata["source"]>().notNull(),
  status: text().$type<Profile.Metadata["status"]>().notNull(),
  current_revision: integer().notNull(), version: integer().notNull(),
  time_created: integer().notNull(), time_updated: integer().notNull(),
})
export const ProfileVersionTable = sqliteTable("permission_profile_version", {
  profile_id: text().notNull().references(() => ProfileTable.id, { onDelete: "restrict" }),
  revision: integer().notNull(), schema_version: integer().notNull(),
  definition_json: text().notNull(), digest: text().notNull(), time_created: integer().notNull(),
}, (table) => [primaryKey({ columns: [table.profile_id, table.revision] })])
export const ProjectProfileDefaultTable = sqliteTable("project_profile_default", {
  project_id: text().notNull().references(() => ProjectTable.id, { onDelete: "cascade" }),
  directory: text().notNull(),
  profile_id: text().notNull(), revision: integer().notNull(),
  time_updated: integer().notNull(),
}, (table) => [primaryKey({ columns: [table.project_id, table.directory] }), foreignKey({ columns: [table.profile_id, table.revision],
  foreignColumns: [ProfileVersionTable.profile_id, ProfileVersionTable.revision] }).onDelete("restrict")])
