/** Attention is derived from durable state; heartbeat writes do not create new notices. */
import type { JobExecution } from "../contracts/jobs/execution"
import type { JobState } from "./state"
import { hash } from "../security/grants/codec"

export function notice(state: JobState.State): JobExecution.Notice | undefined {
  if (!["waiting_approval", "blocked", "succeeded", "completed", "failed", "cancelled", "expired"].includes(state.status)) return
  const pending = state.approvals.filter((item) => item.decision === "pending").map((item) => item.digest).sort()
  const digest = hash([state.jobID, state.status, state.attempt, state.reason, pending,
    state.artifactImport?.applied, state.evidence])
  if (state.acknowledgedNotice === digest) return
  return { jobID: state.jobID, digest, status: state.status, pendingApprovals: pending.length }
}

export function recovery(state: JobState.State, actions: readonly JobState.Action[]): JobExecution.Recovery {
  const report = { jobID: state.jobID, status: state.status, reason: state.reason,
    canResume: state.status === "blocked" && !state.owner &&
      state.approvals.every((item) => item.decision === "allow") && !actions.some((item) => item.status === "executing"),
    checkpoints: actions.map((item) => ({ id: item.id, tool: item.invocation.call.name,
      status: item.status, input: item.invocation.call.input })),
  }
  return { ...report, digest: hash([report, state.owner, state.attempt, state.approvals]) }
}
