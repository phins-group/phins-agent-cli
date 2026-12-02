/** Coding discipline within the existing runner, never a permission grant. */
import { Context, Effect, Schema } from "effect"
import { normalize } from "node:path"
import type { ToolCall, ToolResultValue } from "../../inference/api"
import * as LocalPolicy from "../../security/launcher-policy"
import { interactiveProfile } from "../../security/profiles/interactive"
const v2 = !interactiveProfile && process.env.PHINS_CODING_WORKFLOW_V2 === "1"
export const enabled = v2 || (!interactiveProfile && !LocalPolicy.localProjectEditing
  && (LocalPolicy.enabled || process.env.PHINS_CODING_WORKFLOW === "1"))
export const maximum = Number(process.env.PHINS_MAX_CORRECTIONS ?? 3)
const mutation = new Set(["edit", "write", "apply_patch"])
const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
const sourcePath = (input: Record<string, unknown>) =>
  typeof input.path === "string" && input.path !== "" ? normalize(input.path) : undefined

const count = Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }))
/** Versioned private checkpoint, shared by foreground discipline and durable jobs. */
export const State = Schema.Struct({
  version: Schema.Literal(1), inspected: Schema.Boolean, planned: Schema.Boolean,
  epoch: count, failedRounds: count, failedEpoch: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(-1)),
  corrections: count, awaitingCorrection: Schema.Boolean,
  baselines: Schema.Array(Schema.String), passed: Schema.Array(Schema.String), changed: Schema.Array(Schema.String),
  staleReads: Schema.optional(Schema.Array(Schema.String)),
}).annotate({ parseOptions: { onExcessProperty: "error" } })
export type State = typeof State.Type

export class IncompleteChecks extends Error {
  constructor() {
    super("Coding task stopped without passing all reviewed checks after the latest edit")
  }
}

export class EditBlocked extends Error {
  constructor() { super("Read the affected files again before changing code.") }
}

export function make(checks: readonly string[], maxCorrections = 3, checkpoint?: State, safe = LocalPolicy.enabled, optionalChecks = false) {
  if (!Number.isSafeInteger(maxCorrections) || maxCorrections < 0 || maxCorrections > 10)
    throw new Error("Correction limit must be an integer from 0 to 10")
  const state = checkpoint === undefined ? undefined : Schema.decodeUnknownSync(State)(checkpoint)
  if (state && (state.corrections > maxCorrections || state.failedEpoch > state.epoch ||
    state.failedRounds > state.epoch || state.corrections > state.epoch ||
    [...state.baselines, ...state.passed].some((check) => !checks.includes(check))))
    throw new Error("Invalid coding workflow checkpoint")
  let inspected = state?.inspected ?? false, planned = state?.planned ?? false
  let epoch = state?.epoch ?? 0, failedRounds = state?.failedRounds ?? 0
  let failedEpoch = state?.failedEpoch ?? -1, corrections = state?.corrections ?? 0
  let awaitingCorrection = state?.awaitingCorrection ?? false
  const baselines = new Set(state?.baselines)
  const passed = new Set(state?.passed)
  const changed = new Set(state?.changed)
  const staleReads = new Set(state?.staleReads)
  return {
    before(call: Pick<ToolCall, "name" | "input">): string | undefined {
      if (safe && !["read", "grep", "glob", "todowrite", "todoread", "edit", "write", "apply_patch", "bash"].includes(call.name))
        return "Tool is outside the reviewed autonomous coding profile."
      if (!mutation.has(call.name)) return
      if (!inspected) return "Read the relevant source before changing code."
      const target = call.name === "apply_patch" ? undefined : sourcePath(record(call.input))
      if (target && staleReads.has(target)) return `Read ${JSON.stringify(target)} again before changing it.`
      if (!target && staleReads.size) return `Read these files again before changing code: ${JSON.stringify([...staleReads])}.`
      if (!planned) return "Use todowrite to record an actionable plan before changing code."
      if (!checks.length && !optionalChecks) return "No reviewed verification command is configured; stop and report the missing check."
      if (checks.some((check) => !baselines.has(check))) return "Run every reviewed test command before editing to record the baseline."
      if (awaitingCorrection && corrections >= maxCorrections) return "Correction allowance exhausted; report the remaining failure without further edits."
    },
    observe(call: Pick<ToolCall, "name" | "input">, result: ToolResultValue, structured?: unknown) {
      const input = record(call.input)
      if (result.type === "error") {
        if (call.name === "edit" && /(?:could not find oldString|multiple exact matches|file changed after permission)/i.test(String(result.value))) {
          const target = sourcePath(input)
          if (target) staleReads.add(target)
          else inspected = false
        }
        return
      }
      const output = record(structured ?? result.value)
      if (call.name === "read") {
        inspected = true
        const target = sourcePath(input)
        if (target) staleReads.delete(target)
      }
      if (call.name === "todowrite") planned = Array.isArray(output.todos) && output.todos.some(
        (todo) => typeof record(todo).content === "string" && String(record(todo).content).trim().length > 0,
      )
      if (mutation.has(call.name)) {
        if (awaitingCorrection) { corrections++; awaitingCorrection = false }
        epoch++
        passed.clear()
        if (typeof input.path === "string") changed.add(input.path)
        if (call.name === "apply_patch" && Array.isArray(output.applied))
          for (const item of output.applied) {
            const resource = record(item).resource
            if (typeof resource === "string") changed.add(resource)
          }
      }
      if (call.name !== "bash" || typeof input.command !== "string" || !checks.includes(input.command)) return
      const timedOut = output.timedOut === true
      if (!timedOut && typeof output.exitCode !== "number") return
      if (epoch === 0) {
        if (!timedOut) baselines.add(input.command)
        return
      }
      if (!timedOut && output.exitCode === 0) passed.add(input.command)
      else {
        passed.delete(input.command)
        if (failedEpoch !== epoch) { failedRounds++; failedEpoch = epoch; awaitingCorrection = true }
      }
    },
    summary() {
      return { inspected, planned, mutationEpoch: epoch, failedRounds,
        correctionAttempts: corrections,
        changedFiles: [...changed], baselineChecks: [...baselines], passedChecks: [...passed],
        testStatus: epoch === 0 ? "not-run-after-edit" : checks.every((check) => passed.has(check)) && checks.length
          ? "passed-in-agent-loop" : "not-passed",
        verification: "requires-independent-receipt" as const }
    },
    snapshot(): State {
      return { version: 1, inspected, planned, epoch, failedRounds, failedEpoch, corrections, awaitingCorrection,
        baselines: [...baselines], passed: [...passed], changed: [...changed],
        ...(staleReads.size ? { staleReads: [...staleReads] } : {}) }
    },
    finish() {
      if (v2 && staleReads.size) throw new EditBlocked()
      if (epoch > 0 && ((!checks.length && !optionalChecks) || checks.some((check) => !passed.has(check))))
        throw new IncompleteChecks()
    },
    instruction() {
      return (optionalChecks && !checks.length
        ? "Coding workflow: inspect source, record a plan with todowrite, edit, and report that no reviewed check is configured. "
        : "Coding workflow: inspect source, record todowrite plan, run baseline checks, edit, rerun checks and correct failures within the limit. ") +
        "Use structured tool calls for actions. Use read directly for known project-relative file paths and make the smallest exact edit. " +
        "A model statement is not test evidence. Passing agent-run checks is not independent verification. " +
        `Reviewed checks: ${JSON.stringify(checks)}. Completed state: ${JSON.stringify(this.summary())}`
    },
  }
}
export const Active = Context.Reference<ReturnType<typeof make> | undefined>("@phins/CodingWorkflow", { defaultValue: () => undefined })
export const wrap = <A, E, R>(work: Effect.Effect<A, E, R>, restored?: ReturnType<typeof make>) =>
  !enabled && !restored ? work : Effect.suspend(() => {
    // Only the owning job supplies a durable workflow. Foreground drains retain
    // their own workflow even when nested beneath another coding session.
    const workflow = restored ?? make(LocalPolicy.commands(), maximum, undefined, LocalPolicy.enabled,
      v2 && LocalPolicy.localProjectEditing)
    return work.pipe(Effect.tap(() => Effect.sync(() => workflow.finish())), Effect.provideService(Active, workflow))
  })
