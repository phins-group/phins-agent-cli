/** Persistence port. Every mutation is a short SQLite transaction, never an awaited tool. */
export * as JobState from "./state"
import { Context, Effect } from "effect"
import { Job } from "../contracts/jobs/job"
import type { JobExecution } from "../contracts/jobs/execution"
import type { ToolRegistry } from "../tools/registry"
import type * as Coding from "./coding"
import type { Candidate } from "./artifact-store"

export interface State extends JobExecution.Info {
  readonly phase: "agent" | "verification" | "import"
  readonly start: JobExecution.Start
  readonly startDigest: string
  readonly owner: string | null
  readonly ownerPID: number | null
  readonly leaseUntil: number
  readonly activeSince: number | null
  readonly verificationSubject?: { readonly snapshot: string; readonly workspaceDigest: string }
  readonly coding?: Coding.State
  readonly acknowledgedNotice?: string
}
export interface Action {
  readonly id: string
  readonly jobID: string
  /** Legacy checkpoints may omit this; new effects are bound to their worker attempt. */
  readonly attempt?: number
  readonly invocation: ToolRegistry.ExecuteInput
  readonly status: "pending" | "executing" | "completed"
  readonly settlement?: ToolRegistry.Settlement
  readonly published: boolean
  readonly workspaceDigest?: string
  readonly verificationSnapshot?: string
}
export interface Interface {
  readonly start: (job: Job.Info, sessionID: string, input: JobExecution.Start,
    coding?: Coding.Configuration) => Effect.Effect<State, Job.Error>
  readonly get: (jobID: string) => Effect.Effect<State | null, Job.Error>
  readonly forSession: (sessionID: string) => Effect.Effect<State | null, Job.Error>
  readonly list: (directory: string) => Effect.Effect<readonly State[], Job.Error>
  readonly change: (jobID: string, change: (state: State) => State) => Effect.Effect<State, Job.Error>
  readonly actions: (jobID: string) => Effect.Effect<readonly Action[], Job.Error>
  readonly action: (jobID: string, id: string, change: (action: Action | null, state: State) =>
    { readonly action: Action; readonly state?: State; readonly artifact?: { readonly owner: string; readonly candidate: Candidate } }) => Effect.Effect<Action, Job.Error>
}
export class Service extends Context.Service<Service, Interface>()("@phins/JobState") {}
export const terminal = (state: State) =>
  ["succeeded", "completed", "failed", "cancelled", "expired"].includes(state.status)
export const conflict = (message: string) => new Job.Error({ code: "conflict", message })
export function owned(state: State, owner: string) {
  if (state.owner !== owner || state.leaseUntil <= Date.now() ||
    (state.status !== "running" && state.status !== "verifying"))
    throw conflict("Job worker no longer owns this attempt")
}
export function publicInfo(state: State): JobExecution.Info {
  const { start, startDigest, owner, ownerPID, leaseUntil, activeSince, phase, verificationSubject, coding, acknowledgedNotice, ...info } = state
  return { ...info, ...(start.notBefore === undefined ? {} : { notBefore: start.notBefore }) }
}
