import { Effect, Schema } from "effect"
import { Endpoint, Framing, Protocol, Route } from "../request/api"
import { LLMEvent, Usage, type LLMRequest } from "../schema"
import { encodeJson, eventError, joinText, parseToolInput, toolResultText, unsupportedContent } from "./shared"
import * as Lifecycle from "./utils/lifecycle"

const id = "openai-responses"
const Body = Schema.Struct({
  model: Schema.String,
  stream: Schema.Literal(true),
  store: Schema.Literal(false),
  instructions: Schema.optional(Schema.String),
  input: Schema.Array(Schema.Unknown),
  tools: Schema.optional(Schema.Array(Schema.Unknown)),
  tool_choice: Schema.optional(Schema.Unknown),
  max_output_tokens: Schema.optional(Schema.Int),
  temperature: Schema.optional(Schema.Number),
})
const UsageBlock = Schema.Struct({
  input_tokens: Schema.Int,
  output_tokens: Schema.Int,
  total_tokens: Schema.optional(Schema.Int),
  input_tokens_details: Schema.optional(Schema.NullOr(Schema.Struct({ cached_tokens: Schema.optional(Schema.Int) }))),
  output_tokens_details: Schema.optional(Schema.NullOr(Schema.Struct({ reasoning_tokens: Schema.optional(Schema.Int) }))),
})
const Item = Schema.Struct({
  type: Schema.String, call_id: Schema.optional(Schema.String), name: Schema.optional(Schema.String),
  arguments: Schema.optional(Schema.String),
})
const Event = Schema.Struct({
  type: Schema.String,
  delta: Schema.optional(Schema.String),
  item_id: Schema.optional(Schema.String),
  output_index: Schema.optional(Schema.Int),
  content_index: Schema.optional(Schema.Int),
  response: Schema.optional(Schema.Struct({
    output: Schema.optional(Schema.Array(Item)),
    usage: Schema.optional(Schema.NullOr(UsageBlock)),
    incomplete_details: Schema.optional(Schema.NullOr(Schema.Struct({ reason: Schema.String }))),
  })),
})

const body = Effect.fnUntraced(function* (request: LLMRequest) {
  const input: unknown[] = []
  for (const message of request.messages) {
    for (const part of message.content) {
      if (part.type === "text" && message.role !== "tool") {
        // Use input_text for prompt roles; preserve role and message order.
        input.push({ type: "message", role: message.role, content: part.text })
      } else if (part.type === "tool-call" && message.role === "assistant" && !part.providerExecuted) {
        input.push({ type: "function_call", call_id: part.id, name: part.name, arguments: encodeJson(part.input) })
      } else if (part.type === "tool-result" && message.role === "tool" && !part.providerExecuted) {
        input.push({ type: "function_call_output", call_id: part.id, output: toolResultText(part) })
      } else {
        return yield* unsupportedContent(id, message.role, ["text", "tool-call", "tool-result"])
      }
    }
  }
  const choice = request.toolChoice
  return {
    model: request.model.id, stream: true as const, store: false as const,
    instructions: request.system.length ? joinText(request.system) : undefined,
    input, tools: request.tools.length ? request.tools.map(tool => ({
      type: "function", name: tool.name, description: tool.description, parameters: tool.inputSchema, strict: false,
    })) : undefined,
    tool_choice: choice?.type === "tool" ? { type: "function", name: choice.name } : choice?.type,
    max_output_tokens: request.generation?.maxTokens ?? request.model.route.defaults.limits?.output,
    temperature: request.generation?.temperature,
  }
})

const terminal = (event: typeof Event.Type) =>
  ["response.completed", "response.incomplete", "response.failed", "error"].includes(event.type)

const step = Effect.fnUntraced(function* (state: Lifecycle.State, frame: typeof Event.Type) {
  const events: LLMEvent[] = []
  const textId = `${frame.item_id ?? frame.output_index ?? 0}:${frame.content_index ?? 0}`
  if (frame.type === "response.output_text.delta" && frame.delta)
    return [Lifecycle.textDelta(state, events, textId, frame.delta), events] as const
  if (frame.type === "response.output_text.done")
    return [Lifecycle.textEnd(state, events, textId), events] as const
  if (frame.type === "error" || frame.type === "response.failed")
    return yield* eventError(id, "Provider rejected the Responses stream")
  if (!terminal(frame)) return [state, events] as const
  if (!frame.response) return yield* eventError(id, "Missing completed response")
  const calls = frame.type === "response.completed"
    ? (frame.response.output ?? []).filter(item => item.type === "function_call") : []
  if (calls.length) state = Lifecycle.stepStart(state, events)
  const seen = new Set<string>()
  for (const call of calls) {
    if (!call.call_id || !call.name || call.arguments === undefined || seen.has(call.call_id))
      return yield* eventError(id, "Invalid completed function call")
    seen.add(call.call_id)
    const input = yield* parseToolInput(id, call.name, call.arguments)
    events.push(LLMEvent.toolCall({ id: call.call_id, name: call.name, input }))
  }
  const raw = frame.response.usage
  const cached = raw?.input_tokens_details?.cached_tokens
  const usage = raw ? new Usage({
    inputTokens: raw.input_tokens, outputTokens: raw.output_tokens,
    totalTokens: raw.total_tokens ?? raw.input_tokens + raw.output_tokens,
    cacheReadInputTokens: cached,
    nonCachedInputTokens: cached === undefined ? undefined : Math.max(0, raw.input_tokens - cached),
    reasoningTokens: raw.output_tokens_details?.reasoning_tokens,
  }) : undefined
  const reason = frame.type === "response.incomplete"
    ? frame.response.incomplete_details?.reason === "max_output_tokens" ? "length" : "error"
    : calls.length ? "tool-calls" : "stop"
  return [Lifecycle.finish(state, events, { reason, usage }), events] as const
})

export const protocol = Protocol.make({
  id, body: { schema: Body, from: body },
  stream: { event: Protocol.jsonEvent(Event), initial: Lifecycle.initial, step, terminal },
})
export const route = Route.make({ id, protocol, endpoint: Endpoint.path("/responses"), framing: Framing.sse })
