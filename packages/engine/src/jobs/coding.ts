/** Durable coding discipline reuses the session workflow; it never grants tools. */
import path from "node:path"
import { Effect, Schema } from "effect"
import { Job } from "../contracts/jobs/job"
import type { JobExecution } from "../contracts/jobs/execution"
import * as Workflow from "../sessions/run/coding-workflow"
import * as Launcher from "../security/launcher-policy"
import * as Command from "../execution/job-command"
import { hash } from "../security/grants/codec"
import { profileDecision } from "../security/grants/policy"
import { Snapshot } from "../workspace/repository/snapshot"
import { Location } from "../workspace/location"
import { JobState } from "./state"
import * as Workspace from "./workspace"

export const Configuration = Schema.Struct({
  version: Schema.Literal(1), safe: Schema.Boolean,
  maxCorrections: Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: 10 })),
  checks: Schema.Array(Schema.Struct({ ruleID: Schema.String, command: Schema.String })),
}).annotate({ parseOptions: { onExcessProperty: "error" } })
export type Configuration = typeof Configuration.Type
export interface State {
  readonly configuration: Configuration
  readonly progress: Workflow.State
  readonly initialSnapshot?: string
  readonly workspaceDigest?: string
}
const invalid = (message: string) => new Job.Error({ code: "invalid", message })

/** Pin exactly the launcher's reviewed checks, with no hidden additions to Start. */
export function configure(job: Job.Info, start: JobExecution.Start): Configuration | undefined {
  if (start.verificationOnly || job.grant.enforcement.adapter === "file-tools-v1") return undefined
  if (!Workflow.enabled) return undefined
  if (job.grant.definition.execution.processFilesystem === "build-tree")
    throw invalid("Build-tree artifact jobs are not qualified as coding verification jobs")
  if (process.platform !== "darwin" && process.platform !== "linux" &&
    !(process.platform === "win32" && job.grant.enforcement.adapter === "windows-srt-v1"))
    throw new Job.Error({ code: "unsupported", message: "Durable coding jobs require a qualified macOS, Linux or Windows sandbox adapter" })
  const commands = Launcher.commands()
  if (!commands.length || commands.length > 16 || new Set(commands).size !== commands.length)
    throw invalid("Coding jobs require 1–16 distinct PHINS_ALLOWED_COMMANDS")
  if (start.verificationMode !== "snapshot-read-only" || start.verification?.length !== commands.length)
    throw invalid("Coding jobs require snapshot-read-only verification and every launcher-reviewed check")
  const checks = commands.map((command) => {
    const parsed = Command.parse(command)
    const action = { type: "process" as const, command: { ...parsed, cwd: "workspace" as const } }
    const rule = job.grant.definition.permissions.rules.find((rule) => rule.type === "process" &&
      rule.effect === "allow" && start.verification!.includes(rule.id) && hash(rule.command) === hash(action.command))
    if (!rule || profileDecision(job.grant.definition, action) !== "allow")
      throw invalid(`Reviewed command needs a selected, allowed workspace process rule: ${command}`)
    return { ruleID: rule.id, command }
  })
  if (new Set(checks.map((check) => check.ruleID)).size !== commands.length)
    throw invalid("Each reviewed command must identify a distinct verification rule")
  return Schema.decodeUnknownSync(Configuration)({ version: 1, safe: Launcher.enabled,
    maxCorrections: Workflow.maximum, checks })
}
export const flow = (state: State) => Workflow.make(state.configuration.checks.map((check) => check.command),
  state.configuration.maxCorrections, state.progress, state.configuration.safe)
export function initial(configuration: Configuration): State {
  Schema.decodeUnknownSync(Configuration)(configuration)
  return { configuration, progress: Workflow.make(configuration.checks.map((check) => check.command),
    configuration.maxCorrections, undefined, configuration.safe).snapshot() }
}
export function validate(state: State) {
  Schema.decodeUnknownSync(Configuration)(state.configuration)
  flow(state)
  if ((state.initialSnapshot === undefined) !== (state.workspaceDigest === undefined) ||
    (state.initialSnapshot !== undefined && (!/^[a-f0-9]{40,64}$/.test(state.initialSnapshot) ||
      !/^[a-f0-9]{64}$/.test(state.workspaceDigest!)))) throw invalid("Invalid coding baseline")
}
export function assertLauncher(job: Job.Info, state: JobState.State) {
  if (hash(configure(job, state.start) ?? null) !== hash(state.coding?.configuration ?? null))
    throw JobState.conflict("Coding launcher configuration changed; prepare a new job")
}
export function command(state: JobState.State, ruleID: string, fallback: string) {
  return state.coding?.configuration.checks.find((check) => check.ruleID === ruleID)?.command ?? fallback
}
export function before(state: State, call: { name: string; input: unknown }, workspace: string) {
  if (call.name === "bash") {
    const input = call.input as { command?: unknown; workdir?: unknown }
    if (typeof input?.command !== "string" || !state.configuration.checks.some((check) => check.command === input.command))
      return "Coding jobs run only the pinned reviewed check commands. Use write, edit or apply_patch to change code."
    if (input.workdir !== undefined && (typeof input.workdir !== "string" || path.resolve(workspace, input.workdir) !== workspace))
      return "Coding checks must run at the workspace root."
  }
  return flow(state).before(call)
}

/** Check the original protected oracle on each attempt and before final verification. */
export const protectedInputs = (job: Job.Info, state: State, captured: Snapshot.ID) => Effect.gen(function* () {
  if (!state.initialSnapshot) return
  const snapshots = yield* Snapshot.Service
  const changed = yield* snapshots.files({ from: Snapshot.ID.make(state.initialSnapshot), to: captured }).pipe(Effect.orDie)
  const protectedPaths = Launcher.protectedPaths(job.grant.workspace.directory)
  if (changed.some((file) => protectedPaths.some((target) =>
    Launcher.inside(target, path.resolve(job.grant.workspace.directory, file)))))
    return yield* Effect.die("Protected verification input changed during the job")
})
export const prepare = (job: Job.Info, owner: string) => Effect.gen(function* () {
  const states = yield* JobState.Service
  const location = yield* Location.Service
  const snapshots = yield* Snapshot.Service
  const state = (yield* states.get(job.id).pipe(Effect.orDie))!
  assertLauncher(job, state)
  if (!state.coding) return
  const captured = yield* snapshots.captureVerification()
  if (location.project.directory !== job.grant.workspace.directory || !captured)
    return yield* Effect.die("Coding jobs require a complete Git snapshot at the project root")
  yield* protectedInputs(job, state.coding, captured)
  const workspaceDigest = yield* Effect.promise(() => Workspace.fingerprint(job.grant))
  if (state.coding.workspaceDigest && state.coding.workspaceDigest !== workspaceDigest)
    return yield* Effect.die("Workspace changed outside the recorded coding checkpoints; prepare a new job")
  yield* states.change(job.id, (current) => {
    JobState.owned(current, owner)
    return { ...current, coding: { ...current.coding!, initialSnapshot: current.coding!.initialSnapshot ?? captured, workspaceDigest } }
  }).pipe(Effect.orDie)
})
