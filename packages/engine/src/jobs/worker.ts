/** Durable jobs drive the existing session executor; no second model/tool executor. */
export * as JobWorker from "./worker"
import { randomUUID } from "node:crypto"
import { eq } from "drizzle-orm"
import { Cause, Context, DateTime, Deferred, Effect, Exit, Fiber, Layer, Scope, Schema, Semaphore } from "effect"
import { Job } from "../contracts/jobs/job"
import { JobExecution } from "../contracts/jobs/execution"
import type { PermissionProfile as Profile } from "../contracts/security/profile"
import { JobState } from "./state"
import { JobAdmission } from "./admission"
import { JobContext } from "./context"
import * as Attempt from "./attempt"
import * as Workspace from "./workspace"
import * as Verification from "./verification"
import * as Coding from "./coding"
import * as Import from "./import"
import * as Attention from "./attention"
import { JobImport } from "../contracts/jobs/import"
import { JobArtifactStore } from "./artifact-store"
import * as Artifacts from "../storage/job-artifacts"
import { Grants } from "../security/grants/service"
import { hash } from "../security/grants/codec"
import { SessionManager } from "../sessions/service"
import { SessionStore } from "../sessions/store"
import { SessionExecution } from "../sessions/run/execution"
import { SessionRunnerModel } from "../sessions/run/model"
import { CatalogModel } from "../inference/catalog/model"
import { CatalogProvider } from "../inference/catalog/provider"
import { SessionMessage } from "../sessions/messages/service"
import { LLMEvent } from "../inference/api"
import { ExecutionBoundary } from "../inference/request/api"
import { SessionEvent } from "../contracts/events/session"
import { EventBus } from "../runtime/events/bus"
import { JobLocationServiceRegistry } from "../runtime/services"
import { AgentRegistry } from "../agents/registry"
import { ToolRegistry } from "../tools/registry"
import { AbsolutePath } from "../shared/schema"
import * as WorkspaceOwnership from "../execution/workspace-ownership"
import * as Command from "../execution/job-command"
import * as States from "../storage/job-execution"
import * as Admissions from "../storage/jobs"
import { Database } from "../storage/database"
import { JobTable } from "../storage/tables/jobs"

export interface Interface {
  readonly inbox: (scope: Profile.Scope) => Effect.Effect<readonly JobExecution.Notice[], Job.Error>
  readonly acknowledge: (scope: Profile.Scope, id: string, digest: string) => Effect.Effect<void, Job.Error>
  readonly recovery: (scope: Profile.Scope, id: string) => Effect.Effect<JobExecution.Recovery, Job.Error>
  readonly reconcile: (scope: Profile.Scope, id: string, input: typeof JobExecution.Reconcile.Type) => Effect.Effect<JobExecution.Info, Job.Error>
  readonly importCandidate: (scope: Profile.Scope, id: string, digest: string, input: JobImport.Request) => Effect.Effect<JobExecution.Info, Job.Error>
  readonly start: (scope: Profile.Scope, id: string, input: JobExecution.Start) => Effect.Effect<JobExecution.Info, Job.Error>
  readonly get: (scope: Profile.Scope, id: string) => Effect.Effect<JobExecution.Info | null, Job.Error>
  readonly decide: (scope: Profile.Scope, id: string, requestID: string, input: JobExecution.Decision) => Effect.Effect<JobExecution.Info, Job.Error>
  readonly resume: (scope: Profile.Scope, id: string) => Effect.Effect<JobExecution.Info, Job.Error>
  readonly cancel: (scope: Profile.Scope, id: string, reason: string) => Effect.Effect<JobExecution.Info | null, Job.Error>
  readonly tick: (directory: string) => Effect.Effect<void>
  readonly busy: (directory: string) => Effect.Effect<boolean>
}
export class Service extends Context.Service<Service, Interface>()("@phins/JobWorker") {}
const LEASE_MS = 15_000
const requireState = (state: JobState.State | null) => state
  ? Effect.succeed(state) : Effect.fail(new Job.Error({ code: "not-found", message: "Job has not been started" }))
const io = <A>(work: () => Promise<A>) => Effect.tryPromise({ try: work, catch: (error) =>
  new Job.Error({ code: "workspace-changed", message: error instanceof Error ? error.message : String(error) }) })

export const layer = Layer.effect(Service, Effect.gen(function* () {
  const states = yield* JobState.Service
  const admission = yield* JobAdmission.Service
  const grants = yield* Grants.Service
  const sessions = yield* SessionManager.Service
  const store = yield* SessionStore.Service
  const execution = yield* SessionExecution.Service
  const locations = yield* JobLocationServiceRegistry
  const events = yield* EventBus.Service
  const scope = yield* Scope.Scope
  const artifacts = yield* JobArtifactStore.Service
  const active = new Map<string, Fiber.Fiber<void, never>>()
  const checked = (workspace: Profile.Scope, id: string) => admission.get(workspace, id).pipe(
    Effect.andThen(states.get(id)))
  const closeAttempt = (job: Job.Info, owner: string, exit: Exit.Exit<unknown, unknown>) => states.change(job.id, (state) => {
    if (state.owner !== owner) return state
    const now = Date.now()
    const usage = { ...state.usage, activeMs: state.usage.activeMs + Math.max(0, now - (state.activeSince ?? now)) }
    let status = state.status, reason = state.reason
    if (status === "cancelling") status = "cancelled"
    else if (job.grant.expiresAt <= now) { status = "expired"; reason = "Job deadline reached" }
    else if (status === "running" || status === "verifying") {
      status = "blocked"
      reason = Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "Execution stopped without a terminal result"
    }
    return { ...state, status, reason, usage, owner: null, ownerPID: null, leaseUntil: 0, activeSince: null, updatedAt: now }
  }).pipe(Effect.orDie, Effect.asVoid)
  const verify = (job: Job.Info, state: JobState.State, attempt: Effect.Success<ReturnType<typeof Attempt.make>>) => Effect.gen(function* () {
    const sessionID = SessionManager.ID.make(state.sessionID)
    const session = yield* sessions.get(sessionID).pipe(Effect.orDie)
    const registry = yield* ToolRegistry.Service
    const agents = yield* AgentRegistry.Service
    const agent = yield* agents.select(session.agent)
    // The transcript still requires a source label for tool steps. Local checks have no
    // inference provider, and must not require model credentials merely to run a command.
    const model = state.start.verificationOnly
      ? { id: CatalogModel.ID.make("acceptance-check"), providerID: CatalogProvider.ID.make("local") }
      : yield* SessionRunnerModel.Service.use((models) => models.resolve(session)).pipe(Effect.orDie,
        Effect.map((selected) => ({ id: CatalogModel.ID.make(selected.id), providerID: CatalogProvider.ID.make(selected.provider) })))
    const tools = yield* registry.materialize(agent.info?.permissions)
    if (state.start.verification?.length && !tools.jobAware?.("bash"))
      return yield* Effect.die("Verification tool is not qualified")
    const checks = Effect.gen(function* () {
      yield* attempt.active.recover(tools)
      for (const ruleID of state.start.verification ?? []) {
      const rule = job.grant.definition.permissions.rules.find((rule) => rule.id === ruleID)
      if (!rule || rule.type !== "process" || rule.effect !== "allow") return yield* Effect.die("Verification rule is no longer available")
      const messageID = SessionMessage.ID.make(`msg_verify_${hash([job.id, ruleID])}`)
      const call = LLMEvent.toolCall({ id: `verify_${hash(ruleID).slice(0, 24)}`, name: "bash",
        input: { command: Coding.command(state, ruleID, Command.format(rule.command.program, rule.command.args)),
          workdir: rule.command.cwd === "workspace" ? job.grant.workspace.directory : job.grant.scratch.directory } })
      const invocation: ToolRegistry.ExecuteInput = { sessionID, agent: agent.id, assistantMessageID: messageID, call }
      let checkpoint = (yield* states.actions(job.id).pipe(Effect.orDie)).find((action) => action.id === Attempt.checkpointID(invocation))
      if (!checkpoint) {
        // Verification is visible in the same transcript and uses the same permission leaf.
        yield* events.publish(SessionEvent.Step.Started, { sessionID, assistantMessageID: messageID,
          agent: agent.id, model, timestamp: yield* DateTime.now })
        yield* events.publish(SessionEvent.Tool.Input.Started, { sessionID, assistantMessageID: messageID,
          callID: call.id, name: "bash", timestamp: yield* DateTime.now })
        yield* events.publish(SessionEvent.Tool.Called, { sessionID, assistantMessageID: messageID,
          callID: call.id, tool: "bash", input: call.input as Record<string, unknown>, timestamp: yield* DateTime.now,
          provider: { executed: false } })
        const blocked = yield* attempt.active.begin(invocation)
        const settlement = blocked ? { result: { type: "error" as const, value: blocked } }
          : yield* tools.settle(invocation).pipe(Effect.provideService(JobContext.ToolCall, invocation), Effect.orDie)
        yield* attempt.active.complete(invocation, settlement)
        checkpoint = (yield* states.actions(job.id).pipe(Effect.orDie)).find((action) => action.id === Attempt.checkpointID(invocation))!
        yield* attempt.publish(checkpoint)
      }
      const output = checkpoint.settlement?.output?.structured as { exitCode?: unknown; timedOut?: boolean } | undefined
      if (checkpoint.status !== "completed" || checkpoint.settlement?.result.type === "error" ||
        output?.exitCode !== 0 || output.timedOut)
        return yield* Effect.die(`Verification failed: ${ruleID}`)
      yield* events.publish(SessionEvent.Step.Ended, { sessionID, assistantMessageID: messageID,
        timestamp: yield* DateTime.now, finish: "stop", cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } })
      yield* states.change(job.id, (current) => {
        JobState.owned(current, attempt.active.owner)
        const evidence: JobExecution.Evidence = { ruleID, exitCode: 0, outputDigest: hash(checkpoint!.settlement),
          workspaceDigest: checkpoint!.workspaceDigest!, recordedAt: Date.now() }
        return { ...current, evidence: [...current.evidence.filter((item) => item.ruleID !== ruleID), evidence] }
      }).pipe(Effect.orDie)
      }
    })
    if (state.start.verificationMode === "snapshot-read-only")
      yield* Verification.snapshot(job, attempt.active.owner, checks)
    else yield* checks
    const digest = yield* io(() => Workspace.fingerprint(job.grant)).pipe(Effect.orDie)
    yield* states.change(job.id, (current) => {
      JobState.owned(current, attempt.active.owner)
      if (current.evidence.some((item) => item.workspaceDigest !== digest))
        throw JobState.conflict("Workspace changed after verification; results do not cover the final snapshot")
      return { ...current, status: current.evidence.length ? "succeeded" : "completed",
        reason: current.evidence.length ? null : "Agent finished; no acceptance checks were selected", updatedAt: Date.now() }
    }).pipe(Effect.orDie)
  })
  const run = (job: Job.Info) => Effect.scoped(Effect.gen(function* () {
    // Shared with every local session drain, so cooperating jobs and foreground runs do not overlap.
    const lock = yield* WorkspaceOwnership.holdExclusive(job.grant.workspace.directory).pipe(
      Effect.catch(() => Effect.succeed(undefined)))
    if (!lock) return
    const owner = randomUUID()
    const state = yield* states.change(job.id, (state) => {
      if (state.status !== "queued" || state.owner) throw JobState.conflict("Job is not queued")
      const now = Date.now()
      return { ...state, status: state.phase === "verification" ? "verifying" : "running", owner,
        ownerPID: process.pid, leaseUntil: now + LEASE_MS, activeSince: now, attempt: state.attempt + 1, updatedAt: now }
    }).pipe(Effect.orDie)
    const work = Effect.gen(function* () {
      yield* grants.validate({ projectID: job.grant.projectID, directory: job.grant.workspace.directory }, job.id).pipe(Effect.orDie)
      const sessionID = SessionManager.ID.make(state.sessionID)
      const attempt = yield* Attempt.make(job, owner, state.sessionID)
      let session = yield* store.get(sessionID)
      if (!session) session = yield* sessions.create({ id: sessionID, title: job.name, model: state.start.model,
        location: { directory: AbsolutePath.make(job.grant.workspace.directory) } }).pipe(
          Effect.provideService(JobContext.Current, attempt.active))
      const execute = Effect.gen(function* () {
        if (state.phase === "import") {
          yield* Import.run(job, attempt, artifacts).pipe(Effect.provide(locations.get(session.location)))
          return
        }
        if (state.coding)
          yield* Coding.prepare(job, owner).pipe(Effect.provide(locations.get(session.location)))
        else if (state.start.verificationMode === "snapshot-read-only")
          yield* Verification.preflight(job).pipe(Effect.provide(locations.get(session.location)))
        if (state.phase === "agent") {
          yield* sessions.prompt({ sessionID, id: SessionMessage.ID.make(`msg_job_${hash(job.id)}`),
            prompt: { text: job.task }, delivery: "queue", resume: false })
          yield* execution.resume(sessionID)
          const run = yield* store.runState(sessionID).pipe(Effect.orDie)
          if (run?.status !== "idle") return yield* Effect.die("Session did not finish successfully")
          const last = (yield* store.messages({ sessionID }).pipe(Effect.orDie)).findLast((message) => message.type === "assistant")
          if (!last || (last.type === "assistant" && (last.error || last.finish === "error")))
            return yield* Effect.die("Provider did not produce a successful terminal response")
          yield* states.change(job.id, (current) => {
            JobState.owned(current, owner)
            return { ...current, status: "verifying", phase: "verification" }
          }).pipe(Effect.orDie)
        }
        yield* verify(job, state, attempt).pipe(Effect.provide(locations.get(session.location)))
      })
      const heartbeat = Effect.forever(Effect.sleep("1 second").pipe(Effect.andThen(
        states.change(job.id, (current) => {
          JobState.owned(current, owner)
          if (job.grant.expiresAt <= Date.now()) throw JobState.conflict("Job deadline reached")
          return { ...current, leaseUntil: Date.now() + LEASE_MS }
        }).pipe(Effect.orDie)), Effect.andThen(attempt.active.check)))
      yield* ExecutionBoundary.restrict(attempt.boundary,
        Effect.raceFirst(execute, heartbeat).pipe(Effect.provideService(JobContext.Current, attempt.active)))
    }).pipe(
      Effect.provideService(JobState.Service, states),
      Effect.provideService(Grants.Service, grants),
      Effect.provideService(EventBus.Service, events),
      Effect.provideService(SessionStore.Service, store),
      Effect.provideService(SessionManager.Service, sessions),
      Effect.provideService(Database.Service, database),
    )
    yield* work.pipe(Effect.onExit((exit) => execution.interrupt(SessionManager.ID.make(state.sessionID)).pipe(
      Effect.ensuring(closeAttempt(job, owner, exit)))))
  }))
  // Admission supplies a directory-scoped scan without starting the session graph.
  const getJob = (id: string) => Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const row = yield* db.select().from(JobTable).where(eq(JobTable.id, id)).get().pipe(Effect.orDie)
    if (!row) return yield* Effect.die("Missing admitted job")
    return yield* admission.get({ projectID: row.project_id, directory: row.directory }, id).pipe(Effect.orDie)
  })
  const database = yield* Database.Service
  const ticking = Semaphore.makeUnsafe(1)
  const poll = (directory: string) => ticking.withPermit(Effect.gen(function* () {
    for (const state of yield* states.list(directory).pipe(Effect.orDie)) {
      if (active.has(state.jobID) || JobState.terminal(state)) continue
      const job = yield* getJob(state.jobID).pipe(Effect.provideService(Database.Service, database))
      if (job.status !== "prepared") {
        yield* states.change(job.id, (current) => ({ ...current, status: job.status === "expired" ? "expired" : "cancelled",
          reason: "Job grant is no longer available", owner: null, ownerPID: null, activeSince: null, leaseUntil: 0 })).pipe(Effect.orDie)
        continue
      }
      if (state.owner) {
        const alive = state.ownerPID !== null && (() => { try { process.kill(state.ownerPID!, 0); return true } catch { return false } })()
        if (alive) continue
        yield* states.change(job.id, (current) => ({ ...current,
          status: current.status === "waiting_approval" ? "waiting_approval" : current.status === "cancelling" ? "cancelled" : "blocked",
          reason: current.status === "waiting_approval" ? current.reason : "Worker stopped; inspect checkpoints before continuing",
          usage: { ...current.usage, activeMs: current.usage.activeMs + Math.max(0, current.leaseUntil - (current.activeSince ?? current.leaseUntil)) },
          owner: null, ownerPID: null, activeSince: null, leaseUntil: 0 })).pipe(Effect.orDie)
        continue
      }
      if (state.status === "waiting_approval" && state.approvals.some((item) => item.decision === "pending" && item.expiresAt <= Date.now())) {
        yield* states.change(job.id, (current) => ({ ...current, status: "blocked", reason: "Permission request expired",
          approvals: current.approvals.map((item) => item.decision === "pending" && item.expiresAt <= Date.now()
            ? { ...item, decision: "expired", decidedAt: Date.now() } : item) })).pipe(Effect.orDie)
        continue
      }
      if (state.status !== "queued") continue
      if ((state.start.notBefore ?? 0) > Date.now()) continue
      const ready = Deferred.makeUnsafe<void>()
      const fiber = yield* Deferred.await(ready).pipe(Effect.andThen(run(job)), Effect.catchCause((cause) =>
        Effect.logDebug("Job attempt released", { jobID: job.id, cause: String(Cause.squash(cause)) })),
        Effect.ensuring(Effect.sync(() => active.delete(job.id))), Effect.forkIn(scope))
      active.set(job.id, fiber)
      yield* Deferred.succeed(ready, undefined)
    }
  }))
  return Service.of({
    inbox: (workspace) => admission.list(workspace).pipe(Effect.andThen(states.list(workspace.directory)),
      Effect.map((items) => items.flatMap((state) => { const item = Attention.notice(state); return item ? [item] : [] }))),
    acknowledge: (workspace, id, digest) => Effect.gen(function* () {
      yield* checked(workspace, id).pipe(Effect.flatMap(requireState))
      yield* states.change(id, (state) => {
        if (state.acknowledgedNotice === digest && !Attention.notice(state)) return state
        if (Attention.notice(state)?.digest !== digest) throw JobState.conflict("Notice changed; review the current job before acknowledging")
        return { ...state, acknowledgedNotice: digest }
      })
    }),
    recovery: (workspace, id) => Effect.gen(function* () {
      const state = yield* checked(workspace, id).pipe(Effect.flatMap(requireState))
      return Attention.recovery(state, yield* states.actions(id))
    }),
    reconcile: (workspace, id, input) => Effect.gen(function* () {
      const request = yield* Schema.decodeUnknownEffect(JobExecution.Reconcile)(input).pipe(Effect.mapError(() =>
        new Job.Error({ code: "invalid", message: "A reviewed digest and reconciliation note are required" })))
      yield* checked(workspace, id).pipe(Effect.flatMap(requireState))
      // Terminal transition happens before revocation. A crash between the two remains fail-closed;
      // repeating this exact request finishes revocation without ever reopening a checkpoint.
      const actions = yield* states.actions(id)
      const state = yield* states.change(id, (current) => {
        if (current.reconciliation?.reviewDigest === request.expectedDigest && current.reconciliation.note === request.note) return current
        if (current.status !== "blocked" || current.owner || Attention.recovery(current, actions).digest !== request.expectedDigest)
          throw JobState.conflict("Recovery review changed or the worker still owns this job")
        return { ...current, status: "cancelled", reason: "Manually reconciled without replay; retained effects require separate review",
          reconciliation: { reviewDigest: request.expectedDigest, checkpoints: actions.filter((item) => item.status === "executing").map((item) => item.id),
            note: request.note, recordedAt: Date.now() },
          approvals: current.approvals.map((item) => item.decision === "pending" ? { ...item, decision: "cancelled", decidedAt: Date.now() } : item),
          updatedAt: Date.now() }
      })
      yield* admission.revoke(workspace, id, { reason: "Explicit recovery reconciliation" })
      return JobState.publicInfo(state)
    }),
    importCandidate: (workspace, id, digest, input) => Effect.gen(function* () {
      const request = yield* Schema.decodeUnknownEffect(JobImport.Request)(input).pipe(Effect.mapError(() =>
        new Job.Error({ code: "invalid", message: "Invalid explicit import selection" })))
      const job = yield* admission.get(workspace, id)
      yield* grants.validate(workspace, id)
      const current = yield* states.get(id).pipe(Effect.flatMap(requireState))
      const paths = [...request.paths].sort()
      if (current.artifactImport) {
        if (current.artifactImport.candidateID !== digest || hash(current.artifactImport.paths) !== hash(paths))
          return yield* JobState.conflict("Job already has a different immutable import selection")
        return JobState.publicInfo(current)
      }
      const review = yield* artifacts.review(workspace, id, digest)
      const plan = yield* Import.prepare(job, current, review, request)
      const state = yield* states.change(id, (value) => {
        if (value.status !== "completed" || value.owner || value.artifactImport || value.attempt !== plan.sourceAttempt)
          throw JobState.conflict("Job changed while selecting import")
        return { ...value, artifactImport: plan, phase: "import", status: "queued", reason: "Explicit candidate import queued", updatedAt: Date.now() }
      })
      yield* poll(workspace.directory)
      return JobState.publicInfo(state)
    }),
    get: (workspace, id) => checked(workspace, id).pipe(Effect.map((state) => state ? JobState.publicInfo(state) : null)),
    start: (workspace, id, input) => Effect.gen(function* () {
      const value = yield* Schema.decodeUnknownEffect(JobExecution.Start)(input).pipe(Effect.mapError(() =>
        new Job.Error({ code: "invalid", message: "Invalid job execution options" })))
      const job = yield* admission.get(workspace, id)
      yield* grants.validate(workspace, id)
      if (value.notBefore !== undefined && (!Number.isSafeInteger(value.notBefore) || value.notBefore >= job.grant.expiresAt))
        return yield* new Job.Error({ code: "invalid", message: "Scheduled time must precede the original grant deadline" })
      if (value.verificationOnly && !value.verification?.length)
        return yield* new Job.Error({ code: "invalid", message: "Verification-only jobs require at least one acceptance check" })
      if (job.grant.definition.execution.processFilesystem === "build-tree" && (value.verification?.length || value.verificationMode))
        return yield* new Job.Error({ code: "unsupported", message: "Build-tree jobs produce review candidates, not workspace verification receipts" })
      for (const id of value.verification ?? []) {
        const rule = job.grant.definition.permissions.rules.find((rule) => rule.id === id)
        if (!rule || rule.type !== "process" || rule.effect !== "allow")
          return yield* new Job.Error({ code: "invalid", message: `Verification must name an allowed process rule: ${id}` })
        if (value.verificationMode === "snapshot-read-only" && rule.command.cwd !== "workspace")
          return yield* new Job.Error({ code: "invalid", message: "Independent checks must use the workspace root" })
      }
      if (value.verificationMode === "snapshot-read-only" && (!(value.verification?.length) || value.verification.length > 16))
        return yield* new Job.Error({ code: "invalid", message: "Independent verification requires 1–16 approved checks" })
      const coding = yield* Effect.try({ try: () => Coding.configure(job, value), catch: (error) =>
        error instanceof Job.Error ? error : new Job.Error({ code: "invalid", message: String(error) }) })
      const state = yield* states.start(job, SessionManager.ID.create(), value, coding)
      yield* poll(workspace.directory)
      return JobState.publicInfo(state)
    }),
    decide: (workspace, id, requestID, input) => Effect.gen(function* () {
      yield* checked(workspace, id).pipe(Effect.flatMap(requireState))
      yield* grants.validate(workspace, id)
      const value = yield* Schema.decodeUnknownEffect(JobExecution.Decision)(input).pipe(Effect.mapError(() =>
        new Job.Error({ code: "invalid", message: "Invalid approval decision" })))
      const state = yield* states.change(id, (current) => {
        const request = current.approvals.find((item) => item.id === requestID)
        if (!request || request.digest !== value.expectedDigest) throw JobState.conflict("Approval does not match its reviewed action")
        if (request.decision === value.decision && !["cancelled", "cancelling", "expired"].includes(current.status)) return current
        if (current.status !== "waiting_approval" || request.decision !== "pending" || request.expiresAt <= Date.now())
          throw JobState.conflict("Approval is no longer pending")
        return { ...current, status: value.decision === "allow" ? "queued" : "blocked",
          reason: value.decision === "allow" ? null : "Permission request rejected",
          approvals: current.approvals.map((item) => item.id === requestID ? { ...item, decision: value.decision, decidedAt: Date.now() } : item),
          updatedAt: Date.now() }
      })
      yield* poll(workspace.directory)
      return JobState.publicInfo(state)
    }),
    resume: (workspace, id) => Effect.gen(function* () {
      yield* checked(workspace, id).pipe(Effect.flatMap(requireState))
      yield* grants.validate(workspace, id)
      const actions = yield* states.actions(id)
      if (actions.some((action) => action.status === "executing"))
        return yield* JobState.conflict("Uncertain effects require reconciliation; resume cannot replay them")
      const state = yield* states.change(id, (current) => {
        if (current.status !== "blocked" || current.owner ||
          current.approvals.some((approval) => approval.decision !== "allow"))
          throw JobState.conflict("Job cannot resume from its current checkpoint")
        return { ...current, status: "queued", reason: null, updatedAt: Date.now() }
      })
      yield* poll(workspace.directory)
      return JobState.publicInfo(state)
    }),
    cancel: (workspace, id, reason) => Effect.gen(function* () {
      yield* admission.revoke(workspace, id, { reason })
      const previous = yield* states.get(id)
      if (!previous) return null
      const state = yield* states.change(id, (current) => JobState.terminal(current) ? current : ({
        ...current, status: current.owner ? "cancelling" : "cancelled", reason, updatedAt: Date.now(),
        approvals: current.approvals.map((item) => item.decision === "pending" ? { ...item, decision: "cancelled", decidedAt: Date.now() } : item),
      }))
      const fiber = active.get(id)
      if (fiber) {
        yield* execution.interrupt(SessionManager.ID.make(state.sessionID))
        yield* Fiber.interrupt(fiber)
      }
      return JobState.publicInfo((yield* states.get(id))!)
    }),
    tick: poll,
    busy: (directory) => states.list(directory).pipe(Effect.orDie, Effect.map((states) =>
      states.some((state) => ["queued", "running", "verifying", "cancelling"].includes(state.status) || active.has(state.jobID)))),
  })
})).pipe(
  Layer.provide(States.layer),
  Layer.provide(Artifacts.layer),
  Layer.provide(Grants.layer.pipe(Layer.provide(Admissions.layer))),
  Layer.provide(JobAdmission.defaultLayer),
)
