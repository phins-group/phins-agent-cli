/** Durable execution is separate from the immutable admission/grant. */
export * as JobExecution from "./execution"
import { Schema } from "effect"
import { JobImport } from "./import"
import { Job } from "./job"
import { CatalogModel } from "../../inference/catalog/model"
import { PermissionProfile as Profile } from "../security/profile"

const strict = { parseOptions: { onExcessProperty: "error" as const } }
export const Status = Schema.Literals([
  "queued", "running", "waiting_approval", "verifying", "succeeded", "completed",
  "blocked", "failed", "cancelling", "cancelled", "expired",
])
export type Status = typeof Status.Type
export const VerificationMode = Schema.Literals(["workspace", "snapshot-read-only"])
/** Exact registered MCP tool names a job may call; every other MCP tool stays hidden and refused. */
export const McpTools = Schema.Array(Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,64}$/))).check(Schema.isMaxLength(64),
  Schema.makeFilter<readonly string[]>((names) => new Set(names).size === names.length || "Duplicate MCP tool"))
export const Start = Schema.Struct({
  /** One-shot scheduling under the original grant deadline; never renews admission. */
  notBefore: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)).pipe(Schema.optional),
  /** Execute only the selected process checks, without a model turn. */
  verificationOnly: Schema.Boolean.pipe(Schema.optional),
  model: CatalogModel.Ref.pipe(Schema.optional),
  /** Estimated USD cap for each model run of this job, from catalog prices; routines always set it. */
  maxCostUSD: Schema.Number.check(Schema.isGreaterThan(0), Schema.isFinite()).pipe(Schema.optional),
  mcpTools: McpTools.pipe(Schema.optional),
  verificationMode: VerificationMode.pipe(Schema.optional),
  /** IDs of exact process rules from the pinned profile. Empty means unverified completion. */
  verification: Schema.Array(Profile.ID).check(Schema.isMaxLength(128),
    Schema.makeFilter<readonly string[]>((ids) => new Set(ids).size === ids.length || "Duplicate verification rule")).pipe(Schema.optional),
}).annotate(strict)
export type Start = typeof Start.Type
export const Usage = Schema.Struct({
  modelCalls: Schema.Number, estimatedTokens: Schema.Number, activeMs: Schema.Number,
}).annotate(strict)
export const Approval = Schema.Struct({
  id: Schema.String, checkpointID: Schema.String, action: Schema.String,
  tool: Schema.String, input: Schema.Unknown,
  resources: Schema.Array(Schema.String), digest: Schema.String,
  workspaceDigest: Schema.String, createdAt: Schema.Number, expiresAt: Schema.Number,
  decision: Schema.Literals(["pending", "allow", "deny", "expired", "cancelled"]),
  decidedAt: Schema.NullOr(Schema.Number),
}).annotate(strict)
export type Approval = typeof Approval.Type
export const Decision = Schema.Struct({
  expectedDigest: Schema.String,
  decision: Schema.Literals(["allow", "deny"]),
}).annotate(strict)
export type Decision = typeof Decision.Type
export const Evidence = Schema.Struct({
  ruleID: Schema.String, exitCode: Schema.Number, outputDigest: Schema.String,
  workspaceDigest: Schema.String, recordedAt: Schema.Number,
}).annotate(strict)
export type Evidence = typeof Evidence.Type
export const IndependentVerification = Schema.Struct({
  receiptID: Schema.String, snapshot: Schema.String, verifierDigest: Schema.String,
  workspaceDigest: Schema.String,
}).annotate(strict)
export const Reconciliation = Schema.Struct({
  reviewDigest: Schema.String, checkpoints: Schema.Array(Schema.String),
  note: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)), recordedAt: Schema.Number,
}).annotate(strict)
export const Reconcile = Schema.Struct({ expectedDigest: Schema.String,
  note: Reconciliation.fields.note,
}).annotate(strict)
export const Info = Schema.Struct({
  jobID: Job.ID, sessionID: Schema.String, status: Status, attempt: Schema.Number,
  usage: Usage, reason: Schema.NullOr(Schema.String),
  approvals: Schema.Array(Approval), evidence: Schema.Array(Evidence),
  independentVerification: IndependentVerification.pipe(Schema.optional),
  artifactImport: JobImport.Progress.pipe(Schema.optional),
  notBefore: Schema.Number.pipe(Schema.optional),
  reconciliation: Reconciliation.pipe(Schema.optional),
  createdAt: Schema.Number, updatedAt: Schema.Number,
}).annotate(strict)
export type Info = typeof Info.Type

export const Notice = Schema.Struct({
  jobID: Job.ID, digest: Schema.String, status: Status, pendingApprovals: Schema.Number,
}).annotate(strict)
export type Notice = typeof Notice.Type
export const Acknowledge = Schema.Struct({ expectedDigest: Schema.String }).annotate(strict)
export const Recovery = Schema.Struct({
  jobID: Job.ID, digest: Schema.String, status: Status, reason: Schema.NullOr(Schema.String), canResume: Schema.Boolean,
  checkpoints: Schema.Array(Schema.Struct({ id: Schema.String, tool: Schema.String,
    status: Schema.Literals(["pending", "executing", "completed"]), input: Schema.Unknown })),
}).annotate(strict)
export type Recovery = typeof Recovery.Type
