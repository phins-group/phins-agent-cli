/** Finite work per explicit run; estimates are safety limits, not billing data. */
import { Context } from "effect"
import type { LLMEvent, LLMRequest } from "../../inference/api"
import { interactiveProfile } from "../../security/profiles/interactive"

export const defaults = {
  max_turns: 100,
  max_tokens: 1_000_000,
  max_duration_ms: 30 * 60_000,
}
export type Limits = typeof defaults

function estimateInputTokens(request: LLMRequest) {
  return Math.ceil(JSON.stringify({
    system: request.system,
    messages: request.messages,
    tools: request.tools,
  }).length / 4)
}

export class RunBudgetExceeded extends Error {
  readonly reason: "turns" | "tokens" | "time"

  constructor(reason: RunBudgetExceeded["reason"]) {
    super(
      `Agent stopped: ${reason} budget reached. Review the result before explicitly continuing.`,
    )
    this.name = "AgentRunBudgetExceeded"
    this.reason = reason
  }
}

export function createRunBudget(limits: Partial<Limits> = {}) {
  const config = { ...defaults, ...limits }
  for (const value of Object.values(config))
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new Error("Agent run budgets must be positive finite integers")
  const profileLimits = interactiveProfile?.limits
  if (profileLimits) {
    config.max_turns = Math.min(config.max_turns, profileLimits.maxModelCalls)
    config.max_tokens = Math.min(config.max_tokens, profileLimits.maxEstimatedTokens)
    config.max_duration_ms = Math.min(config.max_duration_ms, profileLimits.maxActiveSeconds * 1000)
  }
  let turns = 0,
    tokens = 0
  const deadline = performance.now() + config.max_duration_ms
  return {
    limits: config,
    remainingDurationMs: () => Math.max(0, deadline - performance.now()),
    attempt(request: LLMRequest) {
      if (performance.now() >= deadline) throw new RunBudgetExceeded("time")
      if (++turns > config.max_turns) throw new RunBudgetExceeded("turns")
      const estimatedInput = estimateInputTokens(request)
      tokens += estimatedInput
      if (tokens > config.max_tokens) throw new RunBudgetExceeded("tokens")
      return estimatedInput
    },
    observe(event: LLMEvent) {
      if (
        (event.type === "text-delta" || event.type === "reasoning-delta") &&
        "text" in event
      )
        tokens += Math.ceil(event.text.length / 4)
      if (event.type === "tool-input-delta")
        tokens += Math.ceil(event.text.length / 4)
      if (tokens > config.max_tokens) throw new RunBudgetExceeded("tokens")
    },
  }
}

export const Active = Context.Reference<ReturnType<typeof createRunBudget> | undefined>(
  "@phins/AgentRunBudget",
  {
    defaultValue: () => undefined,
  },
)
