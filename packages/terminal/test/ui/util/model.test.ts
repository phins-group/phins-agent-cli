import { describe, expect, test } from "bun:test"
import { modelPriority, parseModelReference, recommendedModel, type ModelChoice } from "../../../src/shared/model-info"

describe("util.model", () => {
  test("splits provider from a nested model identifier", () => {
    expect(parseModelReference("provider/org/model")).toEqual({ providerID: "provider", modelID: "org/model" })
    expect(parseModelReference("invalid")).toEqual({ providerID: "invalid", modelID: "" })
  })

  test("ranks preset-listed Nebius models before other Nebius models and other providers", () => {
    const values = ["custom/own-model", "nebius/Qwen/Qwen3", "nebius/MiniMaxAI/MiniMax-M3"].map(parseModelReference)
    expect([...values].sort((a, b) => modelPriority(a) - modelPriority(b))).toEqual(values.toReversed())
    expect(modelPriority({ providerID: "custom", modelID: "MiniMaxAI/MiniMax-M3" })).toBe(2)
  })

  test("recommends the preset default, then other preset models in preset order, only with tools", () => {
    const choice = (id: string, providerID = "nebius", supportsTools = true): ModelChoice => ({
      title: id, value: { providerID, modelID: id }, providerName: providerID, supportsTools,
    })
    const minimax = choice("MiniMaxAI/MiniMax-M3")
    const deepseek = choice("deepseek-ai/DeepSeek-V4.1-Flash-1017")
    const gptOss = choice("openai/gpt-oss-120b")
    expect(recommendedModel([deepseek, minimax])).toBe(minimax)
    expect(recommendedModel([gptOss, deepseek, { ...minimax, supportsTools: false }])).toBe(deepseek)
    expect(recommendedModel([choice(minimax.value.modelID, "other"), choice("Qwen/Qwen3")])).toBeUndefined()
    expect(recommendedModel([{ ...minimax, supportsTools: undefined }])).toBeUndefined()
    expect(recommendedModel([])).toBeUndefined()
  })
})
