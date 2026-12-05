import { Effect, Schema } from "effect"
import { Endpoint, Framing, Protocol, Route } from "../request/api"
import { LLMEvent, Usage, type CacheHint, type FinishReason, type LLMRequest } from "../schema"
import { eventError, parseToolInput, toolResultText, unsupportedContent, wrappedSystemUpdate } from "./shared"
import * as Lifecycle from "./utils/lifecycle"
import { ToolStream } from "./utils/tool-stream"

const id = "anthropic-messages"
const Body = Schema.Struct({
  model: Schema.String,
  stream: Schema.Literal(true),
  max_tokens: Schema.Int,
  system: Schema.optional(Schema.Array(Schema.Unknown)),
  messages: Schema.Array(Schema.Unknown),
  tools: Schema.optional(Schema.Array(Schema.Unknown)),
  tool_choice: Schema.optional(Schema.Unknown),
  temperature: Schema.optional(Schema.Number),
})
const Meter = Schema.Struct({
  input_tokens: Schema.optional(Schema.Int),
  output_tokens: Schema.optional(Schema.Int),
  cache_read_input_tokens: Schema.optional(Schema.Int),
  cache_creation_input_tokens: Schema.optional(Schema.Int),
})
const Event = Schema.Struct({
  type: Schema.String,
  index: Schema.optional(Schema.Int),
  message: Schema.optional(Schema.Struct({ usage: Schema.optional(Meter) })),
  usage: Schema.optional(Meter),
  content_block: Schema.optional(Schema.Struct({
    type: Schema.String, id: Schema.optional(Schema.String), name: Schema.optional(Schema.String),
    input: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)), text: Schema.optional(Schema.String),
  })),
  delta: Schema.optional(Schema.Struct({
    type: Schema.optional(Schema.String), text: Schema.optional(Schema.String),
    partial_json: Schema.optional(Schema.String), stop_reason: Schema.optional(Schema.NullOr(Schema.String)),
  })),
})

const cache = (hint?: CacheHint) => hint ? {
  cache_control: { type: "ephemeral", ...(hint.ttlSeconds && hint.ttlSeconds >= 3600 ? { ttl: "1h" } : {}) },
} : {}
const textBlock = (part: { text: string; cache?: CacheHint }) => ({
  type: "text", text: part.text, ...cache(part.cache),
})

const body = Effect.fnUntraced(function* (request: LLMRequest) {
  const messages: { role: "user" | "assistant"; content: unknown[] }[] = []
  for (const message of request.messages) {
    const role = message.role === "assistant" ? "assistant" : "user"
    const content: unknown[] = []
    if (message.role === "system") {
      content.push(textBlock(yield* wrappedSystemUpdate(id, message)))
    } else for (const part of message.content) {
      if (part.type === "text" && message.role !== "tool") {
        content.push(textBlock(part))
      } else if (part.type === "tool-call" && role === "assistant" && !part.providerExecuted) {
        // Anthropic requires an object; malformed arguments kept as raw text are replayed as empty.
        content.push({ type: "tool_use", id: part.id, name: part.name,
          input: typeof part.input === "object" && part.input !== null ? part.input : {} })
      } else if (part.type === "tool-result" && message.role === "tool" && !part.providerExecuted) {
        content.push({ type: "tool_result", tool_use_id: part.id, content: toolResultText(part),
          is_error: part.result.type === "error", ...cache(part.cache) })
      } else {
        return yield* unsupportedContent(id, message.role, ["text", "tool-call", "tool-result"])
      }
    }
    if (content.length === 0) continue
    const previous = messages.at(-1)
    if (previous?.role === role) previous.content.push(...content)
    else messages.push({ role, content })
  }
  const choice = request.toolChoice
  return {
    model: request.model.id,
    stream: true as const,
    max_tokens: request.generation?.maxTokens ?? request.model.route.defaults.limits?.output ?? 4096,
    system: request.system.length ? request.system.map(textBlock) : undefined,
    messages,
    tools: request.tools.length ? request.tools.map(tool => ({
      name: tool.name, description: tool.description, input_schema: tool.inputSchema, ...cache(tool.cache),
    })) : undefined,
    tool_choice: choice?.type === "tool" ? { type: "tool", name: choice.name }
      : choice ? { type: choice.type === "required" ? "any" : choice.type } : undefined,
    temperature: request.generation?.temperature,
  }
})

interface State {
  readonly lifecycle: Lifecycle.State
  readonly tools: ToolStream.State<number>
  readonly completed: readonly LLMEvent[]
  readonly usage?: typeof Meter.Type
  readonly reason?: FinishReason
}
const initial = (): State => ({ lifecycle: Lifecycle.initial(), tools: ToolStream.empty<number>(), completed: [] })
const step = Effect.fnUntraced(function* (state: State, event: typeof Event.Type) {
  const events: LLMEvent[] = []
  const index = event.index
  if (event.type === "error") return yield* eventError(id, "Provider rejected the Messages stream")
  if (event.type === "message_start") return [{ ...state, usage: event.message?.usage }, events] as const
  if (event.type === "message_delta") {
    const stop = event.delta?.stop_reason
    const reason: FinishReason | undefined = stop === "max_tokens" ? "length"
      : stop === "tool_use" ? "tool-calls" : stop === "refusal" ? "content-filter"
        : stop ? "stop" : state.reason
    return [{ ...state, usage: { ...state.usage, ...event.usage }, reason }, events] as const
  }
  if (event.type === "message_stop") {
    if (!state.reason || Object.keys(state.tools).length) return yield* eventError(id, "Incomplete Messages stream")
    const raw = state.usage
    const read = raw?.cache_read_input_tokens ?? 0
    const write = raw?.cache_creation_input_tokens ?? 0
    const input = raw?.input_tokens
    const output = raw?.output_tokens
    const usage = raw ? new Usage({ inputTokens: input === undefined ? undefined : input + read + write,
      outputTokens: output, nonCachedInputTokens: input, cacheReadInputTokens: read, cacheWriteInputTokens: write }) : undefined
    let lifecycle = state.lifecycle
    if (state.reason === "tool-calls" || state.reason === "stop" && state.completed.length) {
      lifecycle = Lifecycle.stepStart(lifecycle, events)
      events.push(...state.completed)
    }
    return [{ ...state, lifecycle: Lifecycle.finish(lifecycle, events, {
      reason: state.reason === "stop" && state.completed.length ? "tool-calls" : state.reason, usage,
    }) }, events] as const
  }

  if (index === undefined) return [state, events] as const
  const block = event.content_block
  if (event.type === "content_block_start" && block?.type === "tool_use") {
    if (!block.id || !block.name || state.tools[index]) return yield* eventError(id, "Invalid tool block")
    const input = block.input && Object.keys(block.input).length ? JSON.stringify(block.input) : undefined
    return [{ ...state, tools: ToolStream.start(state.tools, index, { id: block.id, name: block.name, input }) }, events] as const
  }
  if (event.type === "content_block_delta" && event.delta?.type === "input_json_delta") {
    const appended = ToolStream.appendExisting(id, state.tools, index, event.delta.partial_json ?? "", "Missing tool block for input delta")
    if (ToolStream.isError(appended)) return yield* appended
    return [{ ...state, tools: appended.tools }, events] as const
  }
  if (event.type === "content_block_stop" && state.tools[index]) {
    const tool = state.tools[index]!
    const input = yield* parseToolInput(id, tool.name, tool.input)
    const tools = { ...state.tools }
    delete tools[index]
    const call = LLMEvent.toolCall({ id: tool.id, name: tool.name, input })
    return [{ ...state, tools, completed: [...state.completed, call] }, events] as const
  }
  const text = event.type === "content_block_start" && block?.type === "text" ? block.text
    : event.type === "content_block_delta" && event.delta?.type === "text_delta" ? event.delta.text : undefined
  const lifecycle = text ? Lifecycle.textDelta(state.lifecycle, events, String(index), text)
    : event.type === "content_block_stop" ? Lifecycle.textEnd(state.lifecycle, events, String(index)) : state.lifecycle
  return [{ ...state, lifecycle }, events] as const
})

export const protocol = Protocol.make({
  id, body: { schema: Body, from: body },
  stream: { event: Protocol.jsonEvent(Event), initial, step,
    terminal: event => event.type === "message_stop" || event.type === "error" },
})
export const route = Route.make({
  id, protocol, endpoint: Endpoint.path("/messages"), framing: Framing.sse,
  defaults: { headers: { "anthropic-version": "2023-06-01" } },
})
