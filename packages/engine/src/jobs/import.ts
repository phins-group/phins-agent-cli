/** Trusted import orchestration. All effects still pass through canonical file leaves. */
import { Effect } from "effect"
import { Job } from "../contracts/jobs/job"
import { JobImport } from "../contracts/jobs/import"
import type { JobArtifacts } from "../contracts/jobs/artifacts"
import { JobState } from "./state"
import { JobContext } from "./context"
import { JobArtifactStore } from "./artifact-store"
import { fingerprint } from "./workspace"
import { hash } from "../security/grants/codec"
import { profileDecision } from "../security/grants/policy"
import { ToolRegistry } from "../tools/registry"
import { AgentRegistry } from "../agents/registry"
import { SessionManager } from "../sessions/service"
import { SessionMessage } from "../sessions/messages/service"
import { LLMEvent } from "../inference/api"
import type * as Attempt from "./attempt"

const io = <A>(work: () => Promise<A>) => Effect.tryPromise({ try: work,
  catch: (error) => new Job.Error({ code: "workspace-changed", message: String(error) }) })
export function prepare(job: Job.Info, state: JobState.State, review: JobArtifacts.Review, request: JobImport.Request) {
  return Effect.gen(function* () {
    if (job.grant.definition.execution.processFilesystem !== "build-tree" || state.coding || state.status !== "completed" || state.owner ||
      state.artifactImport || state.attempt !== review.manifest.attempt || review.summary.command.exitCode !== 0 || review.summary.command.timedOut)
      return yield* JobState.conflict("Import requires a completed build job and successful current-attempt candidate")
    const paths = [...request.paths].sort()
    for (const path of paths) {
      const file = review.files.find((file) => file.path === path)
      if (!file) return yield* JobState.conflict("Selection contains a path outside this candidate")
      for (const access of file.before === null ? ["write" as const] : ["read" as const, "write" as const]) {
        if (profileDecision(job.grant.definition, { type: "filesystem", root: "workspace", path, access }) !== "allow")
          return yield* JobState.conflict("Import paths must already be allowed by the pinned profile")
      }
    }
    const current = yield* io(() => fingerprint(job.grant))
    if (current !== review.manifest.baseWorkspaceDigest) return yield* JobState.conflict("Workspace differs from the candidate baseline")
    return { candidateID: review.summary.id, sourceAttempt: state.attempt, paths, applied: [], workspaceDigest: current,
      expiresAt: review.manifest.expiresAt, selectionDigest: hash([review.summary.id, state.attempt, paths]) } satisfies JobImport.Progress
  })
}

export function run(job: Job.Info, attempt: Effect.Success<ReturnType<typeof Attempt.make>>, artifacts: JobArtifactStore.Interface) {
  return Effect.gen(function* () {
    const states = yield* JobState.Service, registry = yield* ToolRegistry.Service, agents = yield* AgentRegistry.Service, sessions = yield* SessionManager.Service
    const initial = (yield* states.get(job.id).pipe(Effect.orDie))!, plan = initial.artifactImport
    if (!plan || initial.phase !== "import") return yield* Effect.die("Missing import plan")
    const review = yield* artifacts.review({ projectID: job.grant.projectID, directory: job.grant.workspace.directory }, job.id, plan.candidateID).pipe(Effect.orDie)
    if (review.manifest.attempt !== plan.sourceAttempt) return yield* Effect.die("Import source attempt changed")
    const sessionID = SessionManager.ID.make(initial.sessionID), session = yield* sessions.get(sessionID).pipe(Effect.orDie)
    const agent = yield* agents.select(session.agent), tools = yield* registry.materialize(agent.info?.permissions)
    const check = Effect.gen(function* () {
      yield* attempt.active.check
      const state = (yield* states.get(job.id).pipe(Effect.orDie))!
      if (state.phase !== "import" || state.artifactImport?.selectionDigest !== plan.selectionDigest ||
        (yield* io(() => fingerprint(job.grant)).pipe(Effect.orDie)) !== state.artifactImport.workspaceDigest)
        return yield* Effect.die("Import workspace changed; refusing to overwrite user changes")
    })
    for (const [index, path] of plan.paths.entries()) {
      const current = (yield* states.get(job.id).pipe(Effect.orDie))!
      if (current.artifactImport!.applied.includes(path)) continue
      const file = review.files.find((file) => file.path === path)
      if (!file) return yield* Effect.die("Import selection no longer matches retained content")
      const calls = [
        file.after === null ? { name: "apply_patch", input: { patchText: `*** Begin Patch\n*** Delete File: ${path}\n*** End Patch` }, suffix: "apply" }
          : { name: "write", input: { path, content: file.after }, suffix: "apply" },
      ]
      for (const call of calls) {
        if (!tools.jobAware?.(call.name)) return yield* Effect.die("Import tool is not a canonical qualified file leaf")
        const invocation: ToolRegistry.ExecuteInput = { sessionID, agent: agent.id,
          assistantMessageID: SessionMessage.ID.make(`msg_import_${plan.selectionDigest.slice(7)}`),
          call: LLMEvent.toolCall({ id: `import_${index}_${call.suffix}`, name: call.name, input: call.input }) }
        const id = hash([sessionID, invocation.assistantMessageID, invocation.call.id])
        const previous = (yield* states.actions(job.id).pipe(Effect.orDie)).find((action) => action.id === id)
        if (previous?.status === "completed") {
          if (previous.settlement?.result.type === "error" || call.suffix === "apply")
            return yield* Effect.die("Import progress differs from its durable action; reconciliation required")
          continue
        }
        if (previous?.status === "executing") return yield* Effect.die("Uncertain import effect requires reconciliation; replay refused")
        yield* check
        yield* Effect.gen(function* () {
          const blocked = yield* attempt.active.begin(invocation)
          if (blocked) return yield* Effect.die(blocked)
          const result = yield* tools.settle(invocation).pipe(Effect.orDie)
          if (result.result.type === "error") return yield* Effect.die("Canonical import leaf failed; inspect its checkpoint")
          yield* attempt.active.complete(invocation, result)
        }).pipe(Effect.provideService(JobContext.ToolCall, invocation), Effect.provideService(JobContext.Import, {
          candidateID: plan.candidateID, invocationDigest: hash(invocation), path, before: file.before, after: file.after, check,
        }))
      }
    }
    yield* states.change(job.id, (state) => {
      JobState.owned(state, attempt.active.owner)
      if (state.artifactImport!.applied.length !== plan.paths.length) throw JobState.conflict("Import remains incomplete")
      return { ...state, status: "completed", reason: "Selected candidate files imported; no workspace verification was run", updatedAt: Date.now() }
    }).pipe(Effect.orDie)
  })
}
