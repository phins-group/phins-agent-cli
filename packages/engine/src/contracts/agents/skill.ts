export * as Skill from "./skill"

import { Schema } from "effect"
import { AbsolutePath } from "../schema"

export const Provenance = Schema.Struct({
  scope: Schema.Literals(["project", "personal", "configured"]),
  configuredBy: Schema.optional(Schema.String),
})

export interface DirectorySource extends Schema.Schema.Type<typeof DirectorySource> {}
export const DirectorySource = Schema.Struct({
  type: Schema.Literal("directory"),
  path: AbsolutePath,
  provenance: Schema.optional(Provenance),
}).annotate({ identifier: "SkillV2.DirectorySource" })

export interface UrlSource extends Schema.Schema.Type<typeof UrlSource> {}
export const UrlSource = Schema.Struct({
  type: Schema.Literal("url"),
  url: Schema.String,
  provenance: Schema.optional(Provenance),
}).annotate({ identifier: "SkillV2.UrlSource" })

export const Diagnostic = Schema.Struct({ code: Schema.String, severity: Schema.Literals(["error", "warning"]), message: Schema.String })
export const Inspection = Schema.Struct({
  status: Schema.Literals(["valid", "warning", "invalid"]),
  source: Schema.String,
  sourceID: Schema.String,
  scope: Schema.Literals(["project", "personal", "configured", "embedded"]),
  configuredBy: Schema.optional(Schema.String),
  priority: Schema.Number,
  kind: Schema.Literals(["embedded", "local", "remote"]),
  format: Schema.Literals(["standard", "legacy", "embedded"]),
  active: Schema.Boolean,
  executable: Schema.Boolean,
  fingerprint: Schema.String,
  shadowed: Schema.Number,
  metadata: Schema.Record(Schema.String, Schema.String),
  diagnostics: Schema.Array(Diagnostic),
  files: Schema.Array(Schema.String),
  triggerCases: Schema.Struct({ shouldLoad: Schema.Array(Schema.String), shouldStayOff: Schema.Array(Schema.String) }),
  permission: Schema.optional(Schema.Struct({ agent: Schema.String, effect: Schema.Literals(["allow", "ask", "deny"]) })),
})
export type Inspection = typeof Inspection.Type

const sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
export const Selection = Schema.Struct({ sourceID: sha256, fingerprint: sha256 })
export type Selection = typeof Selection.Type

export interface Info extends Schema.Schema.Type<typeof Info> {}
export const Info = Schema.Struct({
  name: Schema.String,
  description: Schema.String.pipe(Schema.optional),
  slash: Schema.Boolean.pipe(Schema.optional),
  location: AbsolutePath,
  content: Schema.String,
  inspection: Schema.optional(Inspection),
}).annotate({ identifier: "SkillV2.Info" })

export interface EmbeddedSource extends Schema.Schema.Type<typeof EmbeddedSource> {}
export const EmbeddedSource = Schema.Struct({
  type: Schema.Literal("embedded"),
  skill: Schema.suspend(() => Info),
}).annotate({ identifier: "SkillV2.EmbeddedSource" })

export type Source = DirectorySource | UrlSource | EmbeddedSource
export const Source = Object.assign(
  Schema.Union([DirectorySource, UrlSource, EmbeddedSource]).pipe(
    Schema.toTaggedUnion("type"),
    Schema.annotate({ identifier: "SkillV2.Source" }),
  ),
  {
    equals: (a: Source, b: Source) => {
      if (a.type !== b.type) return false
      if (a.type === "directory" && b.type === "directory") return a.path === b.path
      if (a.type === "url" && b.type === "url") return a.url === b.url
      if (a.type === "embedded" && b.type === "embedded") return a.skill.name === b.skill.name
      return false
    },
    key: (source: Source) =>
      source.type === "directory"
        ? `directory:${source.path}`
        : source.type === "url"
          ? `url:${source.url}`
          : `embedded:${source.skill.name}`,
  },
)
