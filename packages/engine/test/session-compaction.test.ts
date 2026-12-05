import { expect, test } from "bun:test"
import { SessionCompaction } from "../src/sessions/context/compaction"

test("compaction describes tool media without embedding base64", () => {
  const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"
  const serialized = SessionCompaction.serializeToolContent([
    { type: "text", text: "Image read successfully" },
    {
      type: "file",
      uri: `data:image/png;base64,${base64}`,
      mime: "image/png",
      name: "pixel.png",
    },
  ])

  expect(serialized).toBe("Image read successfully\n[Attached image/png: pixel.png]")
  expect(serialized).not.toContain(base64)
})


test("the automatic input threshold reserves output and model headroom", () => {
  expect(SessionCompaction.inputLimit(16_384, 4_096)).toBe(11_468)
  expect(SessionCompaction.inputLimit(32_768, 4_096)).toBe(27_033)
  expect(SessionCompaction.inputLimit(65_536, 1_024)).toBe(58_982)
  expect(SessionCompaction.inputLimit(32_768, 4_096, 20_000)).toBe(12_768)
})

test("a configured summary model receives the compaction request instead of the session model", async () => {
  const { Effect, Stream } = await import("effect")
  const { LLM, LLMEvent } = await import("../src/inference/api")
  const OpenAIChat = await import("../src/inference/protocols/openai-compatible-chat")
  const model = (id: string) => OpenAIChat.route
    .with({ provider: "fixture", endpoint: { baseURL: "http://127.0.0.1:1/v1" }, limits: { context: 100_000, output: 1_000 } })
    .model({ id })
  const requested: string[] = []
  const compaction = SessionCompaction.make({
    events: { publish: () => Effect.void } as never,
    llm: {
      stream: (request) => {
        requested.push(request.model.id)
        return Stream.fromIterable([LLMEvent.textDelta({ id: "summary", text: "## Goal\n- Fixture" })])
      },
    },
    config: [],
  })
  const main = model("session-model")
  const entries = [
    { seq: 1, message: { type: "user", text: "Analyse the fixture data" } },
    { seq: 2, message: { type: "assistant", content: [{ type: "text", text: "Done" }] } },
  ] as never
  const input = { sessionID: "ses_fixture" as never, entries, model: main, request: LLM.request({ model: main, messages: [], tools: [] }) }

  expect(await Effect.runPromise(compaction.compact({ ...input, summaryModel: Effect.succeed(model("cheap-model")) }))).toBe(true)
  expect(await Effect.runPromise(compaction.compact(input))).toBe(true)
  expect(requested).toEqual(["cheap-model", "session-model"])
})

test("automatic compaction declines when fixed context leaves too little history room", async () => {
  const { Effect, Stream } = await import("effect")
  const { LLM, LLMEvent, SystemPart } = await import("../src/inference/api")
  const OpenAIChat = await import("../src/inference/protocols/openai-compatible-chat")
  const model = OpenAIChat.route
    .with({ provider: "fixture", endpoint: { baseURL: "http://127.0.0.1:1/v1" }, limits: { context: 14_000, output: 4_096 } })
    .model({ id: "small-context" })
  let calls = 0
  const compaction = SessionCompaction.make({
    events: { publish: () => Effect.void } as never,
    llm: { stream: () => (calls++, Stream.fromIterable([LLMEvent.textDelta({ id: "s", text: "## Goal" })])) },
    config: [],
  })
  const entries = [
    { seq: 1, message: { type: "user", text: "x".repeat(6_000) } },
    { seq: 2, message: { type: "assistant", content: [{ type: "text", text: "y".repeat(6_000) }] } },
    { seq: 3, message: { type: "user", text: "continue" } },
  ] as never
  // About 7,000 tokens of system context leaves under a quarter of the window for history.
  const request = LLM.request({ model, system: [SystemPart.make("s".repeat(21_000))], messages: [], tools: [] })
  expect(await Effect.runPromise(compaction.compactAfterOverflow({ sessionID: "ses_fixture" as never, entries, model, request }))).toBe(false)
  expect(calls).toBe(0)
})

const proactive = async (firstReply: "summary" | "tool-call") => {
  const { Effect, Stream } = await import("effect")
  const { LLM, LLMEvent, Message } = await import("../src/inference/api")
  const OpenAIChat = await import("../src/inference/protocols/openai-compatible-chat")
  const model = OpenAIChat.route
    .with({ provider: "fixture", endpoint: { baseURL: "http://127.0.0.1:1/v1" }, limits: { context: 20_000, output: 1_000 } })
    .model({ id: "session-model" })
  const requests: { messages: number; last: string }[] = []
  const compaction = SessionCompaction.make({
    events: { publish: () => Effect.void } as never,
    llm: {
      stream: (request) => {
        const last = request.messages.at(-1)?.content.at(-1)
        requests.push({ messages: request.messages.length, last: last?.type === "text" ? last.text : "" })
        if (requests.length === 1 && firstReply === "tool-call")
          return Stream.fromIterable([LLMEvent.toolCall({ id: "c", name: "read", input: { path: "a" } })])
        return Stream.fromIterable([LLMEvent.textDelta({ id: "s", text: "## Goal\n- Fixture" })])
      },
    },
    config: [],
  })
  const history = "h".repeat(55_000)
  const entries = [
    { seq: 1, message: { type: "user", text: history } },
    { seq: 2, message: { type: "assistant", content: [{ type: "text", text: "noted" }] } },
    { seq: 3, message: { type: "user", text: "continue" } },
  ] as never
  const request = LLM.request({ model, messages: [Message.user(history), Message.assistant("noted"), Message.user("continue")], tools: [] })
  const compacted = await Effect.runPromise(compaction.compactIfNeeded({ sessionID: "ses_fixture" as never, entries, model, request }))
  return { compacted, requests }
}

test("proactive compaction summarizes from the cached request prefix", async () => {
  const { compacted, requests } = await proactive("summary")
  expect(compacted).toBe(true)
  expect(requests).toHaveLength(1)
  expect(requests[0]!.messages).toBe(4)
  expect(requests[0]!.last).toContain("continuation summary")
})

test("proactive compaction falls back to the serialized summary when the model calls a tool", async () => {
  const { compacted, requests } = await proactive("tool-call")
  expect(compacted).toBe(true)
  expect(requests.map((r) => r.messages)).toEqual([4, 1])
})
