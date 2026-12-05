/** Finite work per explicit run; estimates are safety limits, not billing data. */
import { Context, Effect, Semaphore } from "effect"
import { LLM, type LLMEvent, type LLMRequest, type Usage } from "../../inference/api"
import type { CatalogModel } from "../../inference/catalog/model"
import * as LocalPolicy from "../../security/launcher-policy"
import { interactiveProfile } from "../../security/profiles/interactive"
import { usageCost } from "../usage/cost"

export const defaults = {
  max_turns: 100,
  max_tokens: 1_000_000,
  max_duration_ms: 30 * 60_000,
}
type V2Limits = {
  max_context_tokens?: number
  max_output_tokens_total?: number
  max_model_calls?: number
  max_cost_usd_estimate?: number
}
export type Limits = typeof defaults & V2Limits
export type Prices = CatalogModel.Info["cost"]

export function estimateInputTokens(request: LLMRequest) {
  return Math.ceil(JSON.stringify({
    system: request.system,
    messages: request.messages,
    tools: request.tools,
  }).length / 4)
}

const reported = (value: number | undefined) =>
  value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined

export class RunBudgetExceeded extends Error {
  readonly reason: "turns" | "tokens" | "time"

  // A cost cap keeps the "tokens" reason (and its launcher-facing code) but names the cost in the message.
  constructor(reason: RunBudgetExceeded["reason"], label: string = reason) {
    super(
      `Agent stopped: ${label} budget reached. Review the result before explicitly continuing.`,
    )
    this.name = "AgentRunBudgetExceeded"
    this.reason = reason
  }
}

export function createRunBudget(limits: Partial<Limits> = {}) {
  const config = { ...defaults, ...limits }
  for (const [key, value] of Object.entries(config))
    if (!Number.isFinite(value) || value <= 0 || (key !== "max_cost_usd_estimate" && !Number.isSafeInteger(value)))
      throw new Error("Agent run budgets must be positive finite values and token, call and time limits must be integers")
  const v2 = config.max_context_tokens !== undefined || config.max_output_tokens_total !== undefined ||
    config.max_model_calls !== undefined || config.max_cost_usd_estimate !== undefined
  const providerAttempt = v2 ? Semaphore.makeUnsafe(1) : undefined
  const profileLimits = interactiveProfile?.limits
  if (profileLimits) {
    config.max_turns = Math.min(config.max_turns, profileLimits.maxModelCalls)
    config.max_tokens = Math.min(config.max_tokens, profileLimits.maxEstimatedTokens)
    config.max_duration_ms = Math.min(config.max_duration_ms, profileLimits.maxActiveSeconds * 1000)
  }
  let turns = 0,
    tokens = 0
  let output = 0
  let cost = 0
  let attempt: {
    input: number; outputCharacters: number; reasoningCharacters: number; legacyOutput: number; prices: Prices; usage?: Usage
  } | undefined
  const cumulativeLimit = !v2 || limits.max_tokens !== undefined || profileLimits ? config.max_tokens : Infinity
  const callLimit = config.max_model_calls === undefined ? config.max_turns : Math.min(config.max_model_calls,
    limits.max_turns !== undefined || profileLimits ? config.max_turns : Infinity)
  const deadline = performance.now() + config.max_duration_ms
  const checkTokens = () => {
    if (tokens > cumulativeLimit || output > (config.max_output_tokens_total ?? Infinity)) throw new RunBudgetExceeded("tokens")
    if (cost > (config.max_cost_usd_estimate ?? Infinity)) throw new RunBudgetExceeded("tokens", "cost")
  }
  const complete = () => {
    if (!attempt) return
    const { input, outputCharacters, reasoningCharacters, legacyOutput, prices, usage } = attempt
    attempt = undefined
    const read = reported(usage?.cacheReadInputTokens) ?? 0
    const write = reported(usage?.cacheWriteInputTokens) ?? 0
    const nonCachedInput = reported(usage?.nonCachedInputTokens)
    const inputTotal = reported(usage?.inputTokens) ?? (nonCachedInput === undefined ? input : nonCachedInput + read + write)
    const reasoning = reported(usage?.reasoningTokens)
    const generated = reported(usage?.outputTokens) ?? (reasoning === undefined
      ? Math.ceil((outputCharacters + reasoningCharacters) / 4)
      : Math.ceil(outputCharacters / 4) + reasoning)
    tokens += input + legacyOutput
    output += generated
    if (config.max_cost_usd_estimate !== undefined) {
      const billed = usageCost({
        input: nonCachedInput ?? Math.max(0, inputTotal - read - write),
        output: generated, reasoning: 0, cache: { read, write },
      }, prices)
      if (billed === undefined) throw new Error("Run cost budget requires catalog pricing for the selected model")
      cost += billed
    }
    if (inputTotal + generated > (config.max_context_tokens ?? Infinity)) throw new RunBudgetExceeded("tokens")
    checkTokens()
  }
  return {
    v2,
    limits: config,
    remainingDurationMs: () => Math.max(0, deadline - performance.now()),
    // Reconcile any interrupted attempt before a sibling computes its output cap.
    withProviderAttempt: <A, E, R>(work: Effect.Effect<A, E, R>) =>
      providerAttempt ? providerAttempt.withPermit(Effect.sync(complete).pipe(Effect.andThen(work))) : work,
    limitRequest(request: LLMRequest) {
      // A fixed context keeps three quarters for input, so a model's large output limit cannot block every request.
      // Launcher-managed runs (Orbit) keep their existing request shape.
      const contextShare = LocalPolicy.enabled ? Infinity : Math.floor((config.max_context_tokens ?? Infinity) / 4)
      if (config.max_output_tokens_total === undefined && !Number.isFinite(contextShare)) return request
      const maxTokens = Math.max(1, Math.min(
        (config.max_output_tokens_total ?? Infinity) - output,
        contextShare,
        request.generation?.maxTokens ?? request.model.route.defaults.limits?.output ?? Infinity))
      return Number.isFinite(maxTokens)
        ? LLM.updateRequest(request, { generation: { ...request.generation, maxTokens } })
        : request
    },
    complete,
    attempt(request: LLMRequest, prices: Prices = []) {
      if (performance.now() >= deadline) throw new RunBudgetExceeded("time")
      if (++turns > callLimit) throw new RunBudgetExceeded("turns")
      const estimatedInput = estimateInputTokens(request)
      if (!v2) {
        tokens += estimatedInput
        checkTokens()
        return estimatedInput
      }
      complete()
      const reservedOutput = request.generation?.maxTokens ?? request.model.route.defaults.limits?.output ?? 0
      if (estimatedInput + reservedOutput > (config.max_context_tokens ?? Infinity) ||
        tokens + estimatedInput > cumulativeLimit || output >= (config.max_output_tokens_total ?? Infinity))
        throw new RunBudgetExceeded("tokens")
      if (config.max_cost_usd_estimate !== undefined) {
        const projected = usageCost({ input: estimatedInput, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, prices)
        if (projected === undefined) throw new Error("Run cost budget requires catalog pricing for the selected model")
        if (cost >= config.max_cost_usd_estimate || cost + projected > config.max_cost_usd_estimate)
          throw new RunBudgetExceeded("tokens", "cost")
      }
      attempt = { input: estimatedInput, outputCharacters: 0, reasoningCharacters: 0, legacyOutput: 0, prices }
      return estimatedInput
    },
    observe(event: LLMEvent) {
      if (v2) {
        if (!attempt) return
        if (event.type === "step-finish" || event.type === "finish") {
          if (event.usage) attempt.usage = event.usage
          if (event.type === "finish") complete()
        } else if (event.type === "text-delta" || event.type === "reasoning-delta" || event.type === "tool-input-delta") {
          if (event.type === "reasoning-delta") attempt.reasoningCharacters += event.text.length
          else attempt.outputCharacters += event.text.length
          attempt.legacyOutput += Math.ceil(event.text.length / 4)
          if (tokens + attempt.input + attempt.legacyOutput > cumulativeLimit) throw new RunBudgetExceeded("tokens")
        }
        return
      }
      if (
        (event.type === "text-delta" || event.type === "reasoning-delta") &&
        "text" in event
      )
        tokens += Math.ceil(event.text.length / 4)
      if (event.type === "tool-input-delta")
        tokens += Math.ceil(event.text.length / 4)
      checkTokens()
    },
  }
}

export const Active = Context.Reference<ReturnType<typeof createRunBudget> | undefined>(
  "@phins/AgentRunBudget",
  {
    defaultValue: () => undefined,
  },
)
