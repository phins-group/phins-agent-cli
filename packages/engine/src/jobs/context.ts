/** Private fiber-local worker authority. It is never decoded from a transport request. */
export * as JobContext from "./context"
import { Context, Effect } from "effect"
import type { Job } from "../contracts/jobs/job"
import type { PermissionPolicy } from "../security/permissions/service"
import type { ToolRegistry } from "../tools/registry"
import type { LLMEvent } from "../inference/api"
import type * as CodingWorkflow from "../sessions/run/coding-workflow"
import type { Binding } from "./artifacts"
import type { Candidate } from "./artifact-store"

export class Suspended extends Error {
  constructor(readonly jobID: string, readonly reason: string) { super(reason); this.name = "JobSuspended" }
}
const fileTools = new Set(["read", "glob", "write", "edit", "apply_patch", "todowrite"])
export const permitsTool = (grant: Job.Grant, name: string) =>
  grant.enforcement.adapter !== "file-tools-v1" || fileTools.has(name)

/**
 * A tool runs in a job only when it enforces the grant itself. Granted-only (MCP) tools run exactly when the job
 * names them, under any adapter; other tools must also fit the adapter (file-tools-v1 has no subprocess tools).
 */
export const allowsTool = (job: Pick<Active, "grant" | "mcpTools">, materialization: ToolRegistry.Materialization, name: string) =>
  materialization.jobAware?.(name) === true && (materialization.grantedOnly?.(name) === true
    ? job.mcpTools?.includes(name) === true : permitsTool(job.grant, name))

export interface Active {
  readonly jobID: string
  readonly sessionID: string
  readonly owner: string
  readonly grant: Job.Grant
  readonly check: Effect.Effect<void>
  readonly authorize: (input: PermissionPolicy.AssertInput, ceiling: "allow" | "ask" | "deny") => Effect.Effect<void>
  /** Exact edit/patch prepare read-only, then claim once immediately before their first mutation. */
  readonly startMutation: Effect.Effect<void>
  readonly begin: (input: ToolRegistry.ExecuteInput) => Effect.Effect<string | undefined>
  readonly complete: (input: ToolRegistry.ExecuteInput, settlement: ToolRegistry.Settlement) => Effect.Effect<void>
  readonly published: (input: ToolRegistry.ExecuteInput) => Effect.Effect<void>
  readonly recover: (materialization: ToolRegistry.Materialization) => Effect.Effect<void>
  readonly buildBinding: Effect.Effect<Omit<Binding, "command">>
  readonly buildReady: Effect.Effect<void>
  readonly captureBuild: (candidate: Candidate | null) => Effect.Effect<void>
  readonly observe: (event: LLMEvent) => Effect.Effect<void>
  readonly coding?: ReturnType<typeof CodingWorkflow.make>
  /** Per-run estimated cost cap requested when the job was started. */
  readonly maxCostUSD?: number
  /** MCP tools the job was started with. */
  readonly mcpTools?: readonly string[]
}
export const Current = Context.Reference<Active | undefined>("@phins/JobContext.Current", { defaultValue: () => undefined })
export const ToolCall = Context.Reference<ToolRegistry.ExecuteInput | undefined>("@phins/JobContext.ToolCall", { defaultValue: () => undefined })
/** Set only by the native leaf after process exit; post-effect output checks cannot suspend for approval. */
export const Collecting = Context.Reference<boolean>("@phins/JobContext.Collecting", { defaultValue: () => false })
/** Only the trusted verification scope can redirect an approved check into a read-only snapshot. */
export const Verification = Context.Reference<{ readonly snapshot: string; readonly workspace: Job.Identity } | undefined>(
  "@phins/JobContext.Verification", { defaultValue: () => undefined })
export const check = Effect.gen(function* () {
  const current = yield* Current
  if (current) yield* current.check
})

/** Trusted one-file import attenuation; never populated from tool input or permission metadata. */
export const Import = Context.Reference<{ readonly candidateID: string; readonly invocationDigest: string;
  readonly path: string; readonly before: string | null; readonly after: string | null;
  readonly check: Effect.Effect<void> } | undefined>(
  "@phins/JobContext.Import", { defaultValue: () => undefined })
