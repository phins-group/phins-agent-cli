import { expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { LLM } from "../../src/inference/api"
import { applyCachePolicy } from "../../src/inference/cache-policy"
import { Message, ToolCallPart, ToolDefinition } from "../../src/inference/schema"
import * as Responses from "../../src/inference/protocols/openai-responses"
import * as Messages from "../../src/inference/protocols/anthropic-messages"
import * as OpenAIChat from "../../src/inference/protocols/openai-chat"

const tool = ToolDefinition.make({ name: "read", description: "Read fixture", inputSchema: { type: "object" } })
const request = (route: typeof Responses.route | typeof Messages.route) => LLM.request({
  model: route.with({ provider: "fixture", endpoint: { baseURL: "http://127.0.0.1:1/v1" } }).model({ id: "fixture" }),
  system: "System prefix",
  messages: [Message.user("Inspect the fixture"), Message.assistant(ToolCallPart.make({ id: "call_one", name: "read", input: {} })),
    Message.tool({ id: "call_one", name: "read", result: "fixture output", resultType: "text" })],
  tools: [tool],
  generation: { maxTokens: 128 },
})

test("Responses sends stateless text and function history", async () => {
  const body = await Effect.runPromise(Responses.protocol.body.from(request(Responses.route)))
  expect(body).toMatchObject({ store: false, instructions: "System prefix", max_output_tokens: 128,
    input: [
      { type: "message", role: "user", content: "Inspect the fixture" },
      { type: "function_call", call_id: "call_one", name: "read", arguments: "{}" },
      { type: "function_call_output", call_id: "call_one", output: "fixture output" },
    ],
  })
})

test("Responses dispatches only completed tool calls and preserves cache usage", async () => {
  const p = Responses.protocol.stream
  const decode = Schema.decodeUnknownSync(p.event)
  const state = p.initial(request(Responses.route))
  const [waiting, partial] = await Effect.runPromise(p.step(state, decode(JSON.stringify({
    type: "response.output_item.done", item: { type: "function_call", call_id: "call_one" },
  }))))
  expect(partial).toEqual([])
  const [, events] = await Effect.runPromise(p.step(waiting, decode(JSON.stringify({
    type: "response.completed", response: {
      output: [{ type: "function_call", name: "read", call_id: "call_one", arguments: "{}" }],
      usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 60 } },
    },
  }))))
  expect(events).toContainEqual(expect.objectContaining({ type: "tool-call", id: "call_one", input: {} }))
  expect(events.at(-1)).toMatchObject({ type: "finish", reason: "tool-calls",
    usage: { inputTokens: 100, cacheReadInputTokens: 60 } })
})

test("Messages applies cache hints and merges consecutive user blocks", async () => {
  const p = Messages.protocol.body
  const body = await Effect.runPromise(p.from(applyCachePolicy(request(Messages.route))))
  expect(body).toMatchObject({
    max_tokens: 128,
    system: [{ type: "text", text: "System prefix", cache_control: { type: "ephemeral" } }],
    messages: [
      { role: "user", content: [{ text: "Inspect the fixture", cache_control: { type: "ephemeral" } }] },
      { role: "assistant", content: [{ type: "tool_use", id: "call_one" }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_one", content: "fixture output",
        cache_control: { type: "ephemeral" } }] },
    ],
    tools: [{ name: "read", cache_control: { type: "ephemeral" } }],
  })
})

test("auto cache policy rolls a breakpoint onto the newest tool result within Anthropic's limit", async () => {
  const body = await Effect.runPromise(Messages.protocol.body.from(applyCachePolicy(request(Messages.route))))
  const marked = JSON.stringify(body).match(/"cache_control"/g) ?? []
  expect(marked.length).toBe(4)

  // Without tool results the latest user message is also the final message: one breakpoint, not two.
  const first = LLM.updateRequest(request(Messages.route), { messages: [Message.user("Inspect the fixture")] })
  const single = await Effect.runPromise(Messages.protocol.body.from(applyCachePolicy(first)))
  expect(JSON.stringify(single).match(/"cache_control"/g)?.length).toBe(3)
})

test("Messages dispatches fragmented tool JSON only after message_stop", async () => {
  const p = Messages.protocol.stream
  const decode = Schema.decodeUnknownSync(p.event)
  let state = p.initial(request(Messages.route))
  for (const frame of [
    { type: "message_start", message: { usage: { input_tokens: 50, cache_read_input_tokens: 20 } } },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tool_one", name: "read", input: {} } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":' } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"file.ts"}' } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 10 } },
  ]) {
    const [next, events] = await Effect.runPromise(p.step(state, decode(JSON.stringify(frame))))
    expect(events).toEqual([])
    state = next
  }
  const [, events] = await Effect.runPromise(p.step(state, decode('{"type":"message_stop"}')))
  expect(events).toContainEqual(expect.objectContaining({ type: "tool-call", id: "tool_one", input: { path: "file.ts" } }))
  expect(events.at(-1)).toMatchObject({ type: "finish", reason: "tool-calls", usage: { inputTokens: 70, outputTokens: 10 } })
})

test("OpenAI Chat keeps Gemini thought signatures on tool calls and sends them back", async () => {
  const p = OpenAIChat.protocol
  const model = OpenAIChat.route.with({ provider: "gemini", endpoint: { baseURL: "http://127.0.0.1:1/v1" } })
    .model({ id: "gemini-3.8-flash" })
  const decode = Schema.decodeUnknownSync(p.stream.event)
  const chunk = (delta: unknown, finish_reason?: string) =>
    decode(JSON.stringify({ choices: [{ delta, ...(finish_reason ? { finish_reason } : {}) }] }))
  const state = p.stream.initial(LLM.request({ model, prompt: "Read it" }))
  // Gemini sends the signature only on the first call of a parallel step.
  const [next] = await Effect.runPromise(p.stream.step(state, chunk({ tool_calls: [
    { index: 0, id: "call_one", type: "function", function: { name: "read", arguments: "{}" },
      extra_content: { google: { thought_signature: "sig-A" } } },
    { index: 1, id: "call_two", type: "function", function: { name: "read", arguments: "{}" } },
  ] })))
  const [done] = await Effect.runPromise(p.stream.step(next, chunk({}, "tool_calls")))
  const calls = p.stream.onHalt!(done).filter((event) => event.type === "tool-call")
  expect(calls.map((call) => call.providerMetadata)).toEqual([{ google: { thoughtSignature: "sig-A" } }, undefined])

  const body = await Effect.runPromise(p.body.from(LLM.request({ model, messages: [
    Message.user("Read it"),
    Message.assistant([
      ToolCallPart.make({ id: "call_one", name: "read", input: {}, providerMetadata: { google: { thoughtSignature: "sig-A" } } }),
      ToolCallPart.make({ id: "call_two", name: "read", input: {} }),
    ]),
  ] })))
  expect(body.messages[1]).toMatchObject({ role: "assistant", tool_calls: [
    { id: "call_one", extra_content: { google: { thought_signature: "sig-A" } } },
    { id: "call_two" },
  ] })
  expect(JSON.stringify(body.messages[1]).match(/thought_signature/g)).toHaveLength(1)
})
