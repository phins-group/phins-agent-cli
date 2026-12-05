/** Routines: natural-language work that runs as an ordinary job on a trigger, inside an approved budget. */
export * as Routine from "./routine"
import { Schema } from "effect"
import { Job } from "./job"
import { JobExecution } from "./execution"
import { CatalogModel } from "../../inference/catalog/model"

const strict = { parseOptions: { onExcessProperty: "error" as const } }
const text = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max),
  Schema.makeFilter<string>((value) => !!value.trim() && !value.includes("\0") || "Text must be nonblank and contain no NUL"))
const usd = Schema.Number.check(Schema.isGreaterThan(0), Schema.isFinite())

export const ID = Schema.String.check(Schema.isPattern(/^rtn_[a-f0-9-]{36}$/))
export const Status = Schema.Literals(["draft", "active", "paused", "archived"])
export type Status = typeof Status.Type
export const Schedule = Schema.Struct({
  /** Five fields: minute hour day-of-month month day-of-week. */
  cron: text(120),
  /** IANA time zone, e.g. Asia/Ho_Chi_Minh. */
  timezone: text(64),
}).annotate(strict)
export type Schedule = typeof Schedule.Type

/** What the agent or the user may propose. A draft never runs on a schedule and spends nothing. */
export const Draft = Schema.Struct({
  name: text(160),
  instructions: text(32 * 1024),
  schedule: Schedule.pipe(Schema.optional),
  /** Proposed per-run cost cap; the user confirms or changes it on approval. */
  maxCostUSD: usd,
  monthlyUSD: usd.pipe(Schema.optional),
  model: CatalogModel.Ref.pipe(Schema.optional),
  profile: Job.Selection.pipe(Schema.optional),
  /** External MCP tools each run may call; approving the routine grants exactly these. */
  mcpTools: JobExecution.McpTools.pipe(Schema.optional),
}).annotate(strict)
export type Draft = typeof Draft.Type

/** Explicit user approval from CLI or TUI; the agent cannot call this. */
export const Approve = Schema.Struct({
  maxCostUSD: usd.pipe(Schema.optional),
  monthlyUSD: usd.pipe(Schema.optional),
}).annotate(strict)
export type Approve = typeof Approve.Type

export const Info = Schema.Struct({
  id: ID,
  ...Draft.fields,
  status: Status,
  notes: Schema.String.check(Schema.isMaxLength(16 * 1024)),
  lastReport: Schema.String.check(Schema.isMaxLength(16 * 1024)),
  failures: Schema.Number,
  reason: Schema.NullOr(Schema.String),
  /** Automatic-spending cap applied across every routine, captured at approval. */
  spendingLimitUSD: Schema.NullOr(Schema.Number),
  nextRunAt: Schema.NullOr(Schema.Number),
  lastRunAt: Schema.NullOr(Schema.Number),
  approvedAt: Schema.NullOr(Schema.Number),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
}).annotate(strict)
export type Info = typeof Info.Type

export const Run = Schema.Struct({
  jobID: Job.ID,
  routineID: ID,
  trigger: Schema.Literals(["schedule", "manual"]),
  startedAt: Schema.Number,
  reservedUSD: Schema.Number,
  costUSD: Schema.NullOr(Schema.Number),
  outcome: Schema.NullOr(Schema.String),
}).annotate(strict)
export type Run = typeof Run.Type

export const Notes = Schema.Struct({ notes: Schema.String.check(Schema.isMaxLength(16 * 1024)) }).annotate(strict)
export const Reason = Schema.Struct({ reason: text(2000) }).annotate(strict)

export class Error extends Schema.TaggedErrorClass<Error>()("Routine.Error", {
  code: Schema.Literals(["invalid", "not-found", "conflict", "budget"]),
  message: Schema.String,
}) {}
