/** Explicit, immutable text import selection. No caller-provided authority or content. */
export * as JobImport from "./import"
import { Schema } from "effect"
import { Path } from "../security/build-tree"
const strict = { parseOptions: { onExcessProperty: "error" as const } }
const digest = Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/))
export const Paths = Schema.Array(Path).check(Schema.isMinLength(1), Schema.isMaxLength(128),
  Schema.makeFilter<readonly string[]>((paths) => new Set(paths.map((p) => p.toLowerCase())).size === paths.length || "Duplicate import paths"))
export const Request = Schema.Struct({ paths: Paths }).annotate(strict)
export type Request = typeof Request.Type
export const Progress = Schema.Struct({ candidateID: digest, selectionDigest: digest, sourceAttempt: Schema.Number,
  paths: Paths, applied: Schema.Array(Path), workspaceDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  expiresAt: Schema.Number }).annotate(strict)
export type Progress = typeof Progress.Type
