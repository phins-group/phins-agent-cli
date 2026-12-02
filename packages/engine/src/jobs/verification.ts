/** Independent verification reuses the canonical tools, snapshot store and receipt service. */
import { Effect } from "effect"
import type { Job } from "../contracts/jobs/job"
import { JobContext } from "./context"
import { JobState } from "./state"
import * as Workspace from "./workspace"
import * as Identity from "../security/grants/identity"
import { hash } from "../security/grants/codec"
import { Snapshot } from "../workspace/repository/snapshot"
import { Location } from "../workspace/location"
import { VerifierRegistry } from "../verification/registry"
import { VerifierContainment } from "../verification/containment"
import { SessionVerification } from "../sessions/verification/service"
import { SessionManager } from "../sessions/service"
import { Database } from "../storage/database"
import { EventBus } from "../runtime/events/bus"
import { VerificationSettlementPublisher } from "../runtime/events/verification-publisher"
import * as Command from "../execution/job-command"
import * as Coding from "./coding"

const io = <A>(work: () => Promise<A>) => Effect.promise(work)

export const preflight = (job: Job.Info) => Effect.gen(function* () {
  const location = yield* Location.Service
  const snapshots = yield* Snapshot.Service
  if (location.project.directory !== job.grant.workspace.directory || !(yield* snapshots.captureVerification()))
    return yield* Effect.die("Independent verification requires a complete Git snapshot at the project root")
})

export const snapshot = (job: Job.Info, owner: string, work: Effect.Effect<void>) => Effect.gen(function* () {
  const states = yield* JobState.Service
  const snapshots = yield* Snapshot.Service
  const location = yield* Location.Service
  const { db } = yield* Database.Service
  const events = yield* EventBus.Service
  let state = (yield* states.get(job.id).pipe(Effect.orDie))!
  JobState.owned(state, owner)
  if (location.project.directory !== job.grant.workspace.directory)
    return yield* Effect.die("Independent verification requires the Git project root")
  const captured = yield* snapshots.captureVerification()
  if (!captured) return yield* Effect.die("Independent verification requires a complete Git snapshot")
  if (state.coding) yield* Coding.protectedInputs(job, state.coding, captured)
  const workspaceDigest = yield* io(() => Workspace.fingerprint(job.grant))
  if (state.verificationSubject && (state.verificationSubject.snapshot !== captured ||
    state.verificationSubject.workspaceDigest !== workspaceDigest))
    return yield* Effect.die("Workspace changed after the independent verification subject was pinned")
  state = yield* states.change(job.id, (current) => {
    JobState.owned(current, owner)
    return { ...current, verificationSubject: current.verificationSubject ?? { snapshot: captured, workspaceDigest } }
  }).pipe(Effect.orDie)
  if (state.independentVerification) return
  const commands = (state.start.verification ?? []).map((id) => {
    const rule = job.grant.definition.permissions.rules.find((rule) => rule.id === id)
    if (!rule || rule.type !== "process" || rule.command.cwd !== "workspace") throw new Error("Invalid independent check")
    return Coding.command(state, id, Command.format(rule.command.program, rule.command.args))
  })
  const script = commands.map((command) => `(${command})`).join(" && ")
  const selection = VerifierRegistry.pin({
    id: "job-snapshot-checks", version: "1", source: "task",
    check: { id: "job-snapshot-checks", argv: ["/bin/sh", "-c", script], cwd: ".",
      timeoutMs: Math.min(VerifierRegistry.MAX_TIMEOUT_MS, job.grant.limits.maxProcessSeconds * 1000 * commands.length),
      maxOutputBytes: 16_384 },
    executor: { id: "phins-job-qualified-checks", version: "1",
      bundleDigest: hash({ commands, programs: job.grant.enforcement.programs }) },
    containment: { subject: "snapshot-copy", filesystem: "read-only", network: "network-deny", environment: "sanitized-env" },
  }, { projectID: location.project.id, projectRoot: location.project.directory })
  const containment = VerifierContainment.make((execution) => Effect.acquireUseRelease(
    snapshots.materialize(execution.subject.snapshot).pipe(Effect.mapError(() =>
      new VerifierContainment.Error({ reason: "materialization", message: "Cannot materialize the pinned job snapshot" }))),
    (copy) => Effect.gen(function* () {
      if (copy.snapshot !== captured || copy.projectRoot !== job.grant.workspace.directory)
        return yield* Effect.die("Independent verification materialization changed")
      const workspace = yield* io(() => Identity.identity(copy.directory))
      const started = Date.now()
      // A private context only attenuates the approved commands: no original root access or writes.
      yield* work.pipe(Effect.provideService(JobContext.Verification, { snapshot: captured, workspace }))
      if (!(yield* io(() => Identity.matches(workspace)))) return yield* Effect.die("Verification copy was replaced")
      return { executor: selection.plan.executor, subject: execution.subject, status: "passed" as const, exitCode: 0,
        durationMs: Date.now() - started, outputTruncated: false,
        summary: `${commands.length} approved checks passed in a read-only snapshot; tool results are in the session transcript` }
    }),
    (copy) => copy.cleanup.pipe(Effect.orDie),
  ))
  const receipt = yield* SessionVerification.record(db, events, {
    sessionID: SessionManager.ID.make(state.sessionID), location, snapshot: captured,
    selection, containment, captureSnapshot: snapshots.captureVerification,
  }).pipe(Effect.provide(VerificationSettlementPublisher.layer))
  if (receipt?.verdict !== "passed") return yield* Effect.die(`Independent verification did not pass: ${receipt?.verdict ?? "unavailable"}`)
  if ((yield* io(() => Workspace.fingerprint(job.grant))) !== workspaceDigest)
    return yield* Effect.die("Workspace changed during independent verification")
  yield* states.change(job.id, (current) => {
    JobState.owned(current, owner)
    return { ...current, independentVerification: { receiptID: receipt.id, snapshot: captured,
      verifierDigest: selection.verifier.digest, workspaceDigest } }
  }).pipe(Effect.orDie)
})
