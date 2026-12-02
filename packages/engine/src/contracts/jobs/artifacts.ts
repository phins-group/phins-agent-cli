/** Candidate data only. Decoding this contract never authorizes a filesystem effect. */
export * as JobArtifacts from "./artifacts"
import { Schema } from "effect"
import { Job } from "./job"
import { JobExecution } from "./execution"
import { protectedComponent, validRelative } from "../../security/grants/policy"

export const limits = Object.freeze({ manifestBytes: 128 * 1024, blobBytes: 64 * 1024,
  totalBytes: 256 * 1024, changes: 128, selectors: 16, retentionMs: 24 * 60 * 60 * 1000 })
const strict = { parseOptions: { onExcessProperty: "error" as const } }
const integer = Schema.Number.check(Schema.makeFilter<number>((n) => Number.isSafeInteger(n) && n >= 0 || "Expected nonnegative safe integer"))
export const Digest = Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/))
const relative = Schema.String.check(Schema.isMaxLength(512), Schema.makeFilter<string>((value) =>
  validRelative(value) && value.normalize("NFC") === value && Buffer.from(value, "utf8").toString("utf8") === value && !/[*?\[\]{}]/.test(value) &&
  !value.split("/").some((part) => protectedComponent(part, true)) || "Unsafe artifact path"))
export const Path = relative.check(Schema.isMinLength(1))
export const Blob = Schema.Struct({ digest: Digest, bytes: integer.check(Schema.isLessThanOrEqualTo(limits.blobBytes)) }).annotate(strict)
export const Selector = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("file"), path: Path }).annotate(strict),
  Schema.Struct({ kind: Schema.Literal("directory"), path: relative }).annotate(strict),
])
export const Change = Schema.Union([
  Schema.Struct({ operation: Schema.Literal("create"), path: Path, before: Schema.Null, after: Blob }).annotate(strict),
  Schema.Struct({ operation: Schema.Literal("update"), path: Path, before: Blob, after: Blob }).annotate(strict),
  Schema.Struct({ operation: Schema.Literal("delete"), path: Path, before: Blob, after: Schema.Null }).annotate(strict),
])
export const Command = Schema.Struct({ exitCode: Schema.NullOr(Schema.Number.check(
  Schema.makeFilter<number>((n) => Number.isSafeInteger(n) || "Expected safe integer exit code"))), timedOut: Schema.Boolean }).annotate(strict)
export type Command = typeof Command.Type
export const Manifest = Schema.Struct({
  schemaVersion: Schema.Literal(1), jobID: Job.ID, grantID: Job.GrantID, grantDigest: Digest,
  attempt: integer.check(Schema.isGreaterThan(0)), checkpointID: Digest,
  baseWorkspaceDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  createdAt: integer, expiresAt: integer, command: Command,
  outputs: Schema.Array(Selector).check(Schema.isMinLength(1), Schema.isMaxLength(limits.selectors)),
  changes: Schema.Array(Change).check(Schema.isMinLength(1), Schema.isMaxLength(limits.changes)),
}).annotate(strict)
export type Manifest = typeof Manifest.Type

/** Read-only review contracts. Availability is storage state, never import permission. */
export const Summary = Schema.Struct({
  id: Digest, jobID: Job.ID, attempt: integer, checkpointID: Digest,
  createdAt: integer, expiresAt: integer, command: Command,
  paths: Schema.Array(Schema.Struct({ operation: Schema.Literals(["create", "update", "delete"]), path: Path }).annotate(strict))
    .check(Schema.isMaxLength(limits.changes)),
  availability: Schema.Literals(["available", "expired", "purged"]),
  jobStatus: Job.Info.fields.status, executionStatus: Schema.NullOr(JobExecution.Status), currentAttempt: integer,
}).annotate(strict)
export type Summary = typeof Summary.Type
export const Review = Schema.Struct({
  summary: Summary, manifest: Manifest,
  files: Schema.Array(Schema.Struct({ path: Path, operation: Schema.Literals(["create", "update", "delete"]),
    before: Schema.NullOr(Schema.String.check(Schema.isMaxLength(limits.blobBytes))),
    after: Schema.NullOr(Schema.String.check(Schema.isMaxLength(limits.blobBytes))) }).annotate(strict)).check(Schema.isMaxLength(limits.changes)),
}).annotate(strict)
export type Review = typeof Review.Type
