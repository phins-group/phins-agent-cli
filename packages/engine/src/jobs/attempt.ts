/** A worker attempt's durable tool checkpoints and one-action approvals. */
import { randomUUID } from "node:crypto"
import { DateTime, Effect } from "effect"
import { JobContext } from "./context"
import { JobState } from "./state"
import { Job } from "../contracts/jobs/job"
import { JobExecution } from "../contracts/jobs/execution"
import { Grants } from "../security/grants/service"
import { profileDecision, type Action } from "../security/grants/policy"
import * as Http from "../security/grants/http"
import { hash } from "../security/grants/codec"
import * as Workspace from "./workspace"
import * as Coding from "./coding"
import * as Files from "./files"
import * as Search from "./search"
import type * as Workflow from "../sessions/run/coding-workflow"
import { EventBus } from "../runtime/events/bus"
import { SessionEvent } from "../contracts/events/session"
import { SessionStore } from "../sessions/store"
import { ToolOutput, type LLMRequest } from "../inference/api"
import type { ToolRegistry } from "../tools/registry"
import type { PermissionPolicy } from "../security/permissions/service"
import type { ExecutionBoundary } from "../inference/request/api"
import type { Candidate } from "./artifact-store"
import type { Binding } from "./artifacts"

export const checkpointID = (input: ToolRegistry.ExecuteInput) =>
  hash([input.sessionID, input.assistantMessageID, input.call.id])
const io = <A>(work: () => Promise<A>) => Effect.tryPromise({ try: work,
  catch: (error) => new Job.Error({ code: "workspace-changed", message: String(error) }) }).pipe(Effect.orDie)

export const make = (job: Job.Info, owner: string, sessionID: string) => Effect.gen(function* () {
  const states = yield* JobState.Service
  const grants = yield* Grants.Service
  const events = yield* EventBus.Service
  const sessions = yield* SessionStore.Service
  const scope = { projectID: job.grant.projectID, directory: job.grant.workspace.directory }
  const load = states.get(job.id).pipe(Effect.orDie, Effect.flatMap((state) =>
    state ? Effect.succeed(state) : Effect.die("Missing job execution")))
  const initial = yield* load
  Coding.assertLauncher(job, initial)
  let workflow = initial.coding ? Coding.flow(initial.coding) : undefined
  const coding: ReturnType<typeof Workflow.make> | undefined = workflow ? {
    before: (call) => workflow!.before(call),
    observe: () => { throw new Error("Job coding observations require an atomic action checkpoint") },
    summary: () => workflow!.summary(), snapshot: () => workflow!.snapshot(), finish: () => workflow!.finish(),
    takeBaselines: () => [],
    requestMissingChecks: () => undefined,
    uncheckedChanges: () => [],
    instruction: () => workflow!.instruction() + " Job checks are read-only at the workspace root. Use write, edit or apply_patch for changes; read, glob, grep and todowrite are available.",
  } : undefined
  const update = (f: (state: JobState.State) => JobState.State) =>
    states.change(job.id, (state) => { JobState.owned(state, owner); return f(state) }).pipe(Effect.orDie)
  const check = Effect.gen(function* () {
    const state = yield* load
    yield* Effect.sync(() => JobState.owned(state, owner))
    yield* Effect.sync(() => Coding.assertLauncher(job, state))
    if (job.grant.expiresAt <= Date.now()) return yield* Effect.die(new JobContext.Suspended(job.id, "Job deadline reached"))
    if (state.phase === "import" && (!state.artifactImport || state.artifactImport.expiresAt <= Date.now()))
      return yield* Effect.die(new JobContext.Suspended(job.id, "Import candidate expired or missing"))
    if (state.usage.activeMs + Date.now() - (state.activeSince ?? Date.now()) >= job.grant.limits.maxActiveSeconds * 1000)
      return yield* Effect.die(new JobContext.Suspended(job.id, "Active runtime budget reached"))
  })
  const validate = check.pipe(Effect.andThen(grants.validate(scope, job.id)), Effect.orDie, Effect.asVoid)
  const prepared = new Map<string, string>()
  const builds = new Map<string, Omit<Binding, "command">>()
  const collected = new Map<string, Candidate | null>()
  const claim = (id: string) => validate.pipe(Effect.andThen(states.action(job.id, id, (checkpoint, current) => {
    JobState.owned(current, owner)
    if (!checkpoint || checkpoint.status !== "pending") throw JobState.conflict("Action already started")
    return { action: { ...checkpoint, status: "executing" } }
  }).pipe(Effect.orDie)), Effect.asVoid)
  const startMutation = Effect.gen(function* () {
    const invocation = yield* JobContext.ToolCall
    if (!invocation || (!["edit", "apply_patch"].includes(invocation.call.name) &&
      !(invocation.call.name === "write" && (yield* JobContext.Import))))
      return yield* Effect.die("Mutation lacks a qualified file checkpoint")
    const id = checkpointID(invocation)
    if (prepared.get(id) !== hash(invocation)) return yield* Effect.die("Mutation was not fully authorized")
    prepared.delete(id)
    yield* claim(id)
  })
  const begin = (input: ToolRegistry.ExecuteInput) => Effect.gen(function* () {
    const verification = yield* JobContext.Verification
    yield* validate
    // Callers have checked JobContext.allowsTool: a name in mcpTools reaching here is a granted MCP tool.
    if (!JobContext.permitsTool(job.grant, input.call.name) && !initial.start.mcpTools?.includes(input.call.name))
      return yield* Effect.die(new JobContext.Suspended(job.id, "Tool is unavailable in a file-only job"))
    yield* states.action(job.id, checkpointID(input), (previous, state) => {
      JobState.owned(state, owner)
      if (previous) {
        if (hash(previous.invocation) !== hash(input)) throw JobState.conflict("Checkpoint input changed")
        if (previous.verificationSnapshot !== verification?.snapshot) throw JobState.conflict("Checkpoint verification scope changed")
        if (previous.status !== "pending") throw JobState.conflict("Completed or uncertain tool must not execute again")
        return { action: { ...previous, attempt: state.attempt } }
      }
      return { action: { id: checkpointID(input), jobID: job.id, attempt: state.attempt, invocation: input, status: "pending", published: false,
        ...(verification ? { verificationSnapshot: verification.snapshot } : {}) } }
    }).pipe(Effect.orDie)
    const state = yield* load
    return state.coding && state.phase === "agent" ? Coding.before(state.coding, input.call, job.grant.workspace.directory) : undefined
  })
  const authorize = (input: PermissionPolicy.AssertInput, ceiling: "allow" | "ask" | "deny") => Effect.gen(function* () {
    yield* validate
    const invocation = yield* JobContext.ToolCall
    if (!invocation || invocation.sessionID !== sessionID || input.sessionID !== sessionID ||
      input.source?.type !== "tool" || input.source.callID !== invocation.call.id ||
      input.source.messageID !== invocation.assistantMessageID)
      return yield* Effect.die(new JobContext.Suspended(job.id, "Tool lacks a concrete job checkpoint"))
    const importing = yield* JobContext.Import
    const importState = yield* load
    if (importState.phase === "import") {
      if (!importing || importing.invocationDigest !== hash(invocation) ||
        importing.candidateID !== importState.artifactImport?.candidateID ||
        !importState.artifactImport.paths.includes(importing.path) || importState.artifactImport.applied.includes(importing.path) ||
        !["read", importing.after === null ? "apply_patch" : "write"].includes(invocation.call.name))
        return yield* Effect.die("Import lacks its exact private invocation binding")
    } else if (importing) return yield* Effect.die("Import authority requires an import attempt")
    if (!importing && job.grant.definition.execution.processFilesystem === "build-tree" && ["write", "edit", "apply_patch"].includes(invocation.call.name))
      return yield* Effect.die(new JobContext.Suspended(job.id, "Build-tree jobs retain candidates; workspace mutation requires a separate import or job"))
    const id = checkpointID(invocation)
    const current = yield* load
    if (current.coding && current.phase === "agent") {
      const blocked = Coding.before(current.coding, invocation.call, job.grant.workspace.directory)
      if (blocked) return yield* Effect.die(new JobContext.Suspended(job.id, blocked))
    }
    let action: Action | { readonly type: "files"; readonly targets: readonly Action[] }
      | { readonly type: "search"; readonly target: string }
      | { readonly type: "session"; readonly operation: "todowrite"; readonly sessionID: string }
      | { readonly type: "mcp"; readonly tool: string; readonly server: string }
    const buildPath = input.metadata?.jobBuildInput ?? input.metadata?.jobBuildOutput
    const collecting = yield* JobContext.Collecting
    if (invocation.call.name === "bash" && typeof buildPath === "string" && ["read", "edit"].includes(input.action)) {
      const config = job.grant.definition.execution.buildTree
      const output = input.metadata?.jobBuildOutput !== undefined
      if (!config || job.grant.definition.execution.processFilesystem !== "build-tree" || output !== collecting ||
        (!output && (input.action !== "read" || !config.inputs.includes(buildPath))) ||
        (output && (input.action !== "edit" || !config.outputs.some((s) => s.kind === "file" ? s.path === buildPath :
          !s.path || buildPath.startsWith(s.path + "/"))))) return yield* Effect.die("Invalid build resource authorization")
      const target = yield* io(() => Workspace.fileTarget(job.grant, buildPath, output))
      if (target.root !== "workspace" || input.metadata?.jobTarget !== target.absolute)
        return yield* Effect.die("Build resource changed")
      action = { type: "filesystem", root: "workspace", path: target.path, access: output ? "write" : "read" }
    } else if (importing && input.action === "read" && invocation.call.name === "apply_patch") {
      const target = yield* io(() => Workspace.fileTarget(job.grant, importing.path, false))
      if (target.root !== "workspace" || input.metadata?.jobTarget !== target.absolute) return yield* Effect.die("Import read target changed")
      action = { type: "filesystem", root: "workspace", path: target.path, access: "read" }
    } else if (input.action === "edit" && invocation.call.name === "apply_patch") {
      const raw = invocation.call.input as { patchText?: unknown }
      if (typeof raw.patchText !== "string") return yield* Effect.die("Job patch requires patchText")
      const targets = yield* io(() => Files.patchTargets(job.grant, raw.patchText as string))
      if (hash(input.metadata?.jobTargets ?? null) !== hash(targets.map((target) => target.absolute)))
        return yield* Effect.die("Job patch permission targets changed")
      action = { type: "files", targets: targets.flatMap((target) => [
        ...(target.type === "update" ? [{ type: "filesystem" as const, root: target.root, path: target.path, access: "read" as const }] : []),
        { type: "filesystem" as const, root: target.root, path: target.path, access: "write" as const },
      ]) }
    } else if (input.action === "read" || input.action === "edit") {
      const raw = invocation.call.input as { path?: unknown }
      if (typeof raw.path !== "string") return yield* Effect.die("Job file tool requires a path")
      const target = yield* io(() => Workspace.fileTarget(job.grant, raw.path as string, input.action === "edit"))
      action = { type: "filesystem", root: target.root, path: target.path, access: input.action === "edit" ? "write" : "read" }
      if (input.metadata?.jobTarget !== target.absolute) return yield* Effect.die("Job file permission target changed")
      if (invocation.call.name === "edit") action = { type: "files", targets: [
        { ...action, access: "read" }, action,
      ] }
    } else if ((input.action === "glob" || input.action === "grep") && invocation.call.name === input.action) {
      const raw = invocation.call.input as { path?: unknown }
      const target = yield* io(() => Search.target(job.grant, raw.path))
      if (input.metadata?.jobSearch !== target.absolute) return yield* Effect.die("Job search target changed")
      action = { type: "search", target: target.absolute }
    } else if (input.action === "bash" && input.metadata?.jobCommand) {
      const command = input.metadata.jobCommand as Extract<Action, { type: "process" }>["command"]
      action = { type: "process", command }
      if (!job.grant.enforcement.programs.some((program) => program.name === command.program))
        return yield* Effect.die(new JobContext.Suspended(job.id, "Process executable was not pinned at admission"))
    } else if (input.action === "webfetch") {
      const raw = invocation.call.input as { url?: unknown }
      if (typeof raw.url !== "string" || !job.grant.definition.permissions.rules.some((rule) => rule.type === "http"))
        return yield* Effect.die(new JobContext.Suspended(job.id, "Profile has no qualified HTTP rules"))
      const url = Http.target(raw.url).href
      if (input.metadata?.jobURL !== url) return yield* Effect.die("HTTP permission target changed")
      action = { type: "http", method: "GET", url }
    } else if (input.action === "todowrite" && invocation.call.name === "todowrite") {
      // Job-local bookkeeping, like its checkpoints. No external resource grant.
      action = { type: "session", operation: "todowrite", sessionID }
    } else if (invocation.call.name === input.action && typeof input.metadata?.server === "string" &&
      initial.start.mcpTools?.includes(input.action)) {
      // An external MCP tool the user granted when approving this job or routine; the config ceiling still applies.
      action = { type: "mcp", tool: input.action, server: input.metadata.server }
    } else return yield* Effect.die(new JobContext.Suspended(job.id, `Permission action is not qualified for jobs: ${input.action}`))
    const decisions = action.type === "session" || action.type === "mcp" ? ["allow"] : action.type === "search"
      ? [Search.available(job.grant) ? "allow" : "deny"] : action.type === "files"
      ? action.targets.map((target) => profileDecision(job.grant.definition, target)) : [profileDecision(job.grant.definition, action)]
    const profile = decisions.includes("deny") ? "deny" : decisions.includes("ask") ? "ask" : "allow"
    if (profile === "deny" || ceiling === "deny")
      return yield* Effect.die(new JobContext.Suspended(job.id, `Permission denied: ${input.action}`))
    const verification = yield* JobContext.Verification
    const digest = hash({ checkpoint: id, grant: job.grantDigest, action, input: invocation.call.input, ceiling,
      ...(verification ? { verificationSnapshot: verification.snapshot } : {}) })
    const state = yield* load
    const existing = state.approvals.find((approval) => approval.checkpointID === id && approval.digest === digest)
    const needsApproval = profile === "ask" || ceiling === "ask"
    if (collecting && needsApproval) return yield* Effect.die(new JobContext.Suspended(job.id,
      "Build output requires permission after command completion; automatic replay refused"))
    if (needsApproval && existing?.decision === "allow") {
      if (existing.expiresAt <= Date.now() || (yield* io(() => Workspace.fingerprint(job.grant))) !== existing.workspaceDigest)
        return yield* Effect.die(new JobContext.Suspended(job.id, "Approved action expired or workspace changed while waiting"))
    } else if (needsApproval) {
      if (existing && existing.decision !== "pending")
        return yield* Effect.die(new JobContext.Suspended(job.id, "This permission request was rejected or expired"))
      const workspaceDigest = yield* io(() => Workspace.fingerprint(job.grant))
      yield* states.action(job.id, id, (checkpoint, current) => {
        JobState.owned(current, owner)
        if (!checkpoint || checkpoint.status !== "pending") throw JobState.conflict("Action is no longer awaiting admission")
        const request: JobExecution.Approval = existing ?? { id: `apr_${randomUUID()}`, checkpointID: id, action: input.action,
          tool: invocation.call.name, input: invocation.call.input,
          resources: input.resources, digest, workspaceDigest, createdAt: Date.now(),
          expiresAt: Math.min(job.grant.expiresAt, Date.now() + job.grant.definition.defaults.approval.requestTimeoutSeconds * 1000),
          decision: "pending", decidedAt: null }
        return { action: checkpoint, state: { ...current, status: "waiting_approval", reason: "Permission required",
          approvals: existing ? current.approvals : [...current.approvals, request], updatedAt: Date.now() } }
      }).pipe(Effect.orDie)
      return yield* Effect.die(new JobContext.Suspended(job.id, "Waiting for durable permission approval"))
    }
    // These new leaves prepare read-only. A restart may repeat unpublished reads;
    // edits/patches must claim immediately before their first filesystem mutation.
    if (typeof buildPath === "string") return
    if (["edit", "apply_patch", "glob", "grep"].includes(invocation.call.name) || (importing && invocation.call.name === "write")) {
      prepared.set(id, hash(invocation))
      return
    }
    yield* claim(id)
  })
  const complete = (input: ToolRegistry.ExecuteInput, settlement: ToolRegistry.Settlement) => Effect.gen(function* () {
    const workspaceDigest = yield* io(() => Workspace.fingerprint(job.grant))
    const id = checkpointID(input), candidate = collected.get(id)
    const buildOutput = settlement.output?.structured as { buildTree?: boolean; artifactID?: string } | undefined
    if (buildOutput?.buildTree && (!collected.has(id) || buildOutput.artifactID !== candidate?.digest))
      return yield* Effect.die("Build result lacks its private collection handoff")
    let next: Coding.State | undefined
    const importing = yield* JobContext.Import
    yield* states.action(job.id, checkpointID(input), (checkpoint, state) => {
      JobState.owned(state, owner)
      if (!checkpoint || checkpoint.status === "completed") throw JobState.conflict("Tool settlement already recorded")
      if (checkpoint.status === "executing" && settlement.result.type === "error")
        throw JobState.conflict("Tool failed after effect admission; reconcile its effects before continuing")
      if (state.coding && state.phase === "agent") {
        const observed = Coding.flow(state.coding)
        observed.observe(input.call, settlement.result, settlement.output?.structured)
        next = { ...state.coding, progress: observed.snapshot(), workspaceDigest }
      }
      const imported = importing && input.call.name !== "read"
      if (imported && settlement.result.type === "error") throw JobState.conflict("Failed import cannot advance its completed prefix")
      if (imported && (state.phase !== "import" || state.artifactImport?.candidateID !== importing.candidateID ||
        importing.invocationDigest !== hash(input))) throw JobState.conflict("Import completion binding changed")
      return { action: { ...checkpoint, status: "completed", settlement, workspaceDigest },
        ...(candidate ? { artifact: { owner, candidate } } : {}),
        ...(imported ? { state: { ...state, artifactImport: { ...state.artifactImport!, workspaceDigest,
          applied: [...state.artifactImport!.applied, importing.path] } } }
          : next ? { state: { ...state, coding: next } } : {}) }
    }).pipe(Effect.orDie)
    // Publish in-memory instructions only after the action and progress commit together.
    if (next) workflow = Coding.flow(next)
    prepared.delete(checkpointID(input))
    collected.delete(id); builds.delete(id)
  })
  const published = (input: ToolRegistry.ExecuteInput) => states.action(job.id, checkpointID(input), (checkpoint, state) => {
    JobState.owned(state, owner)
    if (!checkpoint || checkpoint.status !== "completed") throw JobState.conflict("Tool result is not durable")
    return { action: { ...checkpoint, published: true } }
  }).pipe(Effect.orDie, Effect.asVoid)
  const publish = (action: JobState.Action) => Effect.gen(function* () {
    if (action.published || !action.settlement) return
    const { invocation, settlement } = action
    // Crash between the event commit and published=true must not duplicate settlement.
    const messages = yield* sessions.messages({ sessionID: invocation.sessionID }).pipe(Effect.orDie)
    const assistant = messages.find((message) => message.id === invocation.assistantMessageID)
    const part = assistant?.type === "assistant" ? assistant.content.find((part) =>
      part.type === "tool" && part.id === invocation.call.id) : undefined
    if (part?.type === "tool" && (part.state.status === "completed" ||
      (part.state.status === "error" && settlement.result.type === "error"))) {
      yield* published(invocation)
      return
    }
    const base = { sessionID: invocation.sessionID, assistantMessageID: invocation.assistantMessageID,
      callID: invocation.call.id, timestamp: yield* DateTime.now, provider: { executed: false } }
    if (settlement.result.type === "error") {
      yield* events.publish(SessionEvent.Tool.Failed, { ...base, error: { type: "unknown", message: String(settlement.result.value) },
        result: settlement.result })
    } else {
      const output = settlement.output ?? ToolOutput.fromResultValue(settlement.result)
      if (!output) return yield* Effect.die("Unsupported stored tool result")
      yield* events.publish(SessionEvent.Tool.Success, { ...base,
        structured: output.structured as Record<string, unknown>, content: output.content,
        outputPaths: settlement.outputPaths ? [...settlement.outputPaths] : undefined })
    }
    yield* published(invocation)
  })
  const recover = (materialization: ToolRegistry.Materialization) => Effect.gen(function* () {
    for (let checkpoint of yield* states.actions(job.id).pipe(Effect.orDie)) {
      if (checkpoint.status === "executing") return yield* Effect.die(new JobContext.Suspended(job.id, "Uncertain tool effect requires reconciliation; automatic replay refused"))
      if (checkpoint.status === "pending") {
        const name = checkpoint.invocation.call.name
        if (!JobContext.allowsTool({ grant: job.grant, mcpTools: initial.start.mcpTools }, materialization, name))
          return yield* Effect.die(new JobContext.Suspended(job.id, "Checkpoint tool is no longer qualified"))
        const blocked = yield* begin(checkpoint.invocation)
        const settled = blocked ? { result: { type: "error" as const, value: blocked } } : yield* materialization.settle(checkpoint.invocation).pipe(
          Effect.provideService(JobContext.ToolCall, checkpoint.invocation), Effect.orDie)
        yield* complete(checkpoint.invocation, settled)
        checkpoint = { ...checkpoint, status: "completed", settlement: settled }
      }
      yield* publish(checkpoint)
    }
  })
  let inputTokens = 0
  const reserve = (calls: number, tokens: number) => check.pipe(Effect.andThen(update((state) => {
    const usage = { ...state.usage, modelCalls: state.usage.modelCalls + calls, estimatedTokens: state.usage.estimatedTokens + tokens }
    if (usage.modelCalls > job.grant.limits.maxModelCalls || usage.estimatedTokens > job.grant.limits.maxEstimatedTokens)
      throw JobState.conflict("Cumulative model budget reached")
    return { ...state, usage, updatedAt: Date.now() }
  })), Effect.asVoid)
  const boundary: ExecutionBoundary.Boundary = {
    request: (request: LLMRequest) => Effect.sync(() => {
      inputTokens = Math.max(1, Math.ceil(JSON.stringify({ system: request.system, messages: request.messages, tools: request.tools }).length / 4))
    }).pipe(Effect.andThen(check)),
    attempt: Effect.suspend(() => reserve(1, inputTokens)),
  }
  const active: JobContext.Active = {
    jobID: job.id, sessionID, owner, grant: job.grant, check, authorize, startMutation, begin, complete, published, recover, coding,
    maxCostUSD: initial.start.maxCostUSD, mcpTools: initial.start.mcpTools,
    buildReady: validate,
    buildBinding: Effect.gen(function* () {
      yield* validate
      const call = yield* JobContext.ToolCall, state = yield* load
      if (!call || call.call.name !== "bash" || !job.grant.definition.execution.buildTree) return yield* Effect.die("Build lacks a native checkpoint")
      const id = checkpointID(call), binding = { job, attempt: state.attempt, checkpointID: id,
        baseWorkspaceDigest: yield* io(() => Workspace.fingerprint(job.grant)) }
      builds.set(id, binding)
      return binding
    }),
    captureBuild: (candidate) => Effect.gen(function* () {
      yield* validate
      const call = yield* JobContext.ToolCall
      const id = call ? checkpointID(call) : "", binding = builds.get(id)
      if (!binding || collected.has(id) || (candidate && (candidate.manifest.jobID !== job.id || candidate.manifest.attempt !== binding.attempt ||
        candidate.manifest.checkpointID !== id || candidate.manifest.baseWorkspaceDigest !== binding.baseWorkspaceDigest)))
        return yield* Effect.die("Build collection binding mismatch")
      collected.set(id, candidate)
    }),
    observe: (event) => "text" in event && ["text-delta", "reasoning-delta", "tool-input-delta"].includes(event.type)
      ? reserve(0, Math.ceil(String(event.text).length / 4)) : check,
  }
  return { active, boundary, publish }
})
