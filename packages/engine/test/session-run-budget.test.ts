import { expect, spyOn, test } from "bun:test"
import { LLM, LLMEvent, Model } from "../src/inference/api"
import * as OpenAIChat from "../src/inference/protocols/openai-chat"
import * as Budget from "../src/sessions/run/budget"

const request = LLM.request({
  model: Model.make({
    id: "fixture",
    provider: "fixture",
    route: OpenAIChat.route,
  }),
  messages: [],
})

test("all runs have finite positive defaults and cannot opt into infinity", () => {
  expect(Budget.createRunBudget().limits).toEqual(Budget.defaults)
  for (const value of [0, -1, Infinity, NaN, 1.1])
    expect(() => Budget.createRunBudget({ max_turns: value })).toThrow()
})
test("provider attempts including retries consume the same turn budget", () => {
  const budget = Budget.createRunBudget({ max_turns: 2 })
  budget.attempt(request)
  budget.attempt(request)
  expect(() => budget.attempt(request)).toThrow("turns budget")
})
test("a shared budget retains its monotonic deadline across continuations", () => {
  const clock = spyOn(performance, "now").mockReturnValue(100)
  try {
    const budget = Budget.createRunBudget({ max_duration_ms: 1000 })
    clock.mockReturnValue(900)
    expect(budget.remainingDurationMs()).toBe(200)
    clock.mockReturnValue(1101)
    expect(budget.remainingDurationMs()).toBe(0)
    expect(() => budget.attempt(request)).toThrow("time budget")
  } finally {
    clock.mockRestore()
  }
})
test("input estimates and live output stop before an unbounded continuation", () => {
  expect(() => Budget.createRunBudget({ max_tokens: 1 }).attempt(request)).toThrow(
    "tokens budget",
  )
  const budget = Budget.createRunBudget({ max_tokens: 10 })
  expect(() =>
    budget.observe(LLMEvent.textDelta({ id: "text", text: "x".repeat(100) })),
  ).toThrow("tokens budget")
})

test("v2 reconciles streamed text with reported output once, including reasoning", () => {
  const budget = Budget.createRunBudget({ max_output_tokens_total: 12, max_model_calls: 3 })
  budget.attempt(budget.limitRequest(request))
  budget.observe(LLMEvent.textDelta({ id: "text", text: "x".repeat(100) }))
  const usage = { inputTokens: 80, outputTokens: 7, reasoningTokens: 3 }
  budget.observe(LLMEvent.stepFinish({ index: 0, reason: "stop", usage }))
  budget.observe(LLMEvent.finish({ reason: "stop", usage }))
  expect(budget.limitRequest(request).generation?.maxTokens).toBe(5)
  budget.attempt(budget.limitRequest(request))
  budget.observe(LLMEvent.textDelta({ id: "fallback", text: "x".repeat(20) }))
  budget.observe(LLMEvent.finish({ reason: "stop" }))
  expect(() => budget.attempt(request)).toThrow("tokens budget")

  const partial = Budget.createRunBudget({ max_output_tokens_total: 11 })
  partial.attempt(request)
  partial.observe(LLMEvent.textDelta({ id: "partial", text: "x".repeat(16) }))
  partial.observe(LLMEvent.finish({ reason: "stop", usage: { reasoningTokens: 7 } }))
  expect(() => partial.attempt(request)).toThrow("tokens budget")
})

test("a fixed context caps each request's output at a quarter so a large model output limit cannot block it", () => {
  const large = LLM.updateRequest(request, { generation: { maxTokens: 16_384 } })
  const budget = Budget.createRunBudget({ max_context_tokens: 16_000 })
  expect(() => budget.attempt(large)).toThrow("tokens budget")
  const limited = budget.limitRequest(large)
  expect(limited.generation?.maxTokens).toBe(4_000)
  expect(() => budget.attempt(limited)).not.toThrow()
  const small = LLM.updateRequest(request, { generation: { maxTokens: 1_000 } })
  expect(budget.limitRequest(small).generation?.maxTokens).toBe(1_000)
})

test("v2 keeps call, context, and priced usage limits independent", () => {
  const context = Budget.createRunBudget({ max_context_tokens: 1 })
  expect(() => context.attempt(request)).toThrow("tokens budget")
  const calls = Budget.createRunBudget({ max_model_calls: 1 })
  calls.attempt(request)
  expect(() => calls.attempt(request)).toThrow("turns budget")

  const priced = Budget.createRunBudget({ max_cost_usd_estimate: 0.001 })
  expect(() => priced.attempt(request)).toThrow("requires catalog pricing")
  priced.attempt(request, [{ input: 1, output: 10, cache: { read: 0.2, write: 2 } }])
  expect(() => priced.observe(LLMEvent.finish({ reason: "stop", usage: {
    inputTokens: 100, outputTokens: 120, cacheReadInputTokens: 100,
  } }))).toThrow("cost budget")
})

test("v2 preserves an explicitly configured legacy cumulative limit", () => {
  const budget = Budget.createRunBudget({ max_tokens: 25, max_output_tokens_total: 500 })
  budget.attempt(request)
  expect(() => budget.observe(LLMEvent.textDelta({ id: "text", text: "x".repeat(100) }))).toThrow("tokens budget")
})
