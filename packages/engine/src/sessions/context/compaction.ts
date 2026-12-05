export * as SessionCompaction from "./compaction"

import { LLM, LLMError, LLMEvent, Message, type LLMRequest, type Model } from "../../inference/api"
import { DateTime, Effect, Schema, Stream } from "effect"
import type { Config } from "../../settings/config"
import type { EventBus } from "../../runtime/events/bus"
import { SessionEvent } from "../../contracts/events/session"
import { SessionMessage } from "../messages/service"
import { Session as SessionSchema } from "../../contracts/session/info"
import * as RunBudget from "../run/budget"
import * as LocalPolicy from "../../security/launcher-policy"
const DEFAULT_KEEP_TOKENS = 8_000
const TOOL_OUTPUT_MAX_CHARS = 2_000
const SUMMARY_OUTPUT_TOKENS = 4_096
const SUMMARY_TEMPLATE = `Output exactly the Markdown structure shown inside <template> and keep the section order unchanged. Do not include the <template> tags in your response.
<template>
## Goal
- [single-sentence task summary]

## Constraints & Preferences
- [user constraints, preferences, specs, or "(none)"]

## Progress
### Done
- [completed work or "(none)"]

### In Progress
- [current work or "(none)"]

### Blocked
- [blockers or "(none)"]

## Key Decisions
- [decision and why, or "(none)"]

## Next Steps
- [ordered next actions or "(none)"]

## Critical Context
- [important technical facts, errors, open questions, or "(none)"]

## Relevant Files
- [file or directory path: why it matters, or "(none)"]
</template>

Rules:
- Keep every section, even when empty.
- Use terse bullets, not prose paragraphs.
- Preserve exact file paths, commands, error strings, and identifiers when known.
- Preserve any response language explicitly requested by the user in Constraints & Preferences.
- Do not mention the summary process or that context was compacted.`

type Entry = {
  readonly seq: number
  readonly message: SessionMessage.Message
}

type Settings = {
  readonly auto: boolean
  readonly prune?: boolean
  readonly buffer?: number
  readonly tokens: number
}

type Dependencies = {
  readonly events: EventBus.Interface
  readonly llm: {
    readonly stream: (request: LLMRequest) => Stream.Stream<LLMEvent, LLMError>
  }
  readonly config: readonly Config.Entry[]
}

type Input = {
  readonly sessionID: SessionSchema.ID
  readonly entries: readonly Entry[]
  readonly model: Model & { readonly cost?: RunBudget.Prices }
  /** Resolves an optional cheaper summary model (`agents.compaction.model`) only when a summary is needed. */
  readonly summaryModel?: Effect.Effect<(Model & { readonly cost?: RunBudget.Prices }) | undefined>
  readonly request: LLMRequest
}

export class FailedError extends Schema.TaggedErrorClass<FailedError>()("SessionCompaction.FailedError", {
  message: Schema.String,
}) {}

// The coding workload includes compact code and tool logs, whose token density can exceed four characters per token.
const CHARS_PER_TOKEN = 3
const estimate = (value: unknown, charactersPerToken: number) => Math.ceil(JSON.stringify(value).length / charactersPerToken)
const estimateRequest = (request: LLMRequest, charactersPerToken: number) =>
  estimate({ system: request.system, messages: request.messages, tools: request.tools }, charactersPerToken)

export const inputLimit = (context: number, output: number, buffer?: number) =>
  Math.max(0, buffer === undefined
    ? Math.min(Math.floor(context * 0.9), Math.floor(context * 0.95) - output)
    : context - Math.max(output, buffer))

const outputLimit = (request: LLMRequest) => request.generation?.maxTokens ?? request.model.route.defaults.limits?.output ?? 0

const truncate = (value: string) =>
  value.length <= TOOL_OUTPUT_MAX_CHARS ? value : `${value.slice(0, TOOL_OUTPUT_MAX_CHARS)}\n[truncated]`

export const serializeToolContent = (content: SessionMessage.ToolStateCompleted["content"]) =>
  content
    .map((item) =>
      item.type === "text" ? item.text : `[Attached ${item.mime}${item.name === undefined ? "" : `: ${item.name}`}]`,
    )
    .join("\n")

const serialize = (message: SessionMessage.Message) => {
  if (message.type === "user") {
    const files = message.files?.map((file) => `[Attached ${file.mime}: ${file.name ?? file.uri}]`) ?? []
    return [`[User]: ${message.text}`, ...files].join("\n")
  }
  if (message.type === "assistant") {
    return message.content
      .flatMap((part) => {
        if (part.type === "text") return [`[Assistant]: ${part.text}`]
        if (part.type === "reasoning") return part.text ? [`[Assistant reasoning]: ${part.text}`] : []
        const input = typeof part.state.input === "string" ? part.state.input : JSON.stringify(part.state.input)
        if (part.state.status === "completed")
          return [
            `[Assistant tool call]: ${part.name}(${input})`,
            `[Tool result]: ${truncate(serializeToolContent(part.state.content))}`,
          ]
        if (part.state.status === "error")
          return [`[Assistant tool call]: ${part.name}(${input})`, `[Tool error]: ${part.state.error.message}`]
        return [`[Assistant tool call]: ${part.name}(${input})`]
      })
      .join("\n")
  }
  if (message.type === "system") return `[System update]: ${message.text}`
  if (message.type === "synthetic") return `[Synthetic context]: ${message.text}`
  if (message.type === "shell") return `[Shell]: ${message.command}\n${truncate(message.output)}`
  return ""
}

const settings = (documents: readonly Config.Entry[]) => {
  const configured = documents
    .filter((entry): entry is Config.Document => entry.type === "document")
    .flatMap((entry) => (entry.info.compaction ? [entry.info.compaction] : []))
  return configured.reduce<Settings>(
    (result, current) => ({
      auto: current.auto ?? result.auto,
      prune: current.prune ?? result.prune,
      buffer: current.buffer ?? result.buffer,
      tokens: current.keep?.tokens ?? result.tokens,
    }),
    { auto: true, tokens: DEFAULT_KEEP_TOKENS },
  )
}

const select = (
  entries: readonly Entry[],
  tokens: number,
  charactersPerToken: number,
): { readonly head: string; readonly recent: string } | undefined => {
  const conversation = entries
    .filter((entry) => entry.message.type !== "compaction")
    .map((entry) => serialize(entry.message))
    .filter(Boolean)
  if (conversation.length === 0) return
  let total = 0
  let split = conversation.length
  let splitPrefix = ""
  let splitSuffix = ""
  for (let index = conversation.length - 1; index >= 0; index--) {
    const next = total + Math.round(conversation[index].length / charactersPerToken)
    if (next > tokens) {
      const remaining = Math.max(0, tokens - total) * charactersPerToken
      if (remaining > 0) {
        splitPrefix = conversation[index].slice(0, -remaining)
        splitSuffix = conversation[index].slice(-remaining)
        split = index
      }
      break
    }
    total = next
    split = index
  }
  return {
    head: [...conversation.slice(0, split), splitPrefix].filter(Boolean).join("\n\n"),
    recent: [splitSuffix, ...conversation.slice(split + (splitSuffix ? 1 : 0))].filter(Boolean).join("\n\n"),
  }
}

const CONTINUATION_PROMPT = [
  "Pause the task. Write a continuation summary of the entire conversation above so the work can resume from the summary alone.",
  "Reply with the summary text only, following this template; do not call tools.",
  SUMMARY_TEMPLATE,
].join("\n\n")

export const buildPrompt = (input: { readonly previousSummary?: string; readonly context: readonly string[] }) =>
  [
    input.previousSummary
      ? `Update the anchored summary below using the conversation history above.\nPreserve still-true details, remove stale details, and merge in the new facts.\n<previous-summary>\n${input.previousSummary}\n</previous-summary>`
      : "Create a new anchored summary from the conversation history.",
    SUMMARY_TEMPLATE,
    ...input.context,
  ].join("\n\n")

export const make = (dependencies: Dependencies) => {
  const config = settings(dependencies.config)
  const compact = Effect.fn("SessionCompaction.compact")(function* (input: Input, reason: "auto" | "manual", reuseRequest = false) {
    const unavailable = (message: string) =>
      reason === "manual" ? Effect.fail(new FailedError({ message })) : Effect.succeed(false)
    const budget = yield* RunBudget.Active
    const context = contextLimit(input.model, budget?.limits.max_context_tokens)
    if (reason === "auto" && (context === undefined || context <= 0)) return false
    const output = outputLimit(budget?.limitRequest(input.request) ?? input.request)
    const explicitRetention = reason === "manual" || config.buffer !== undefined
    const charactersPerToken = explicitRetention ? 4 : CHARS_PER_TOKEN
    const historyBudget = explicitRetention || context === undefined || context <= 0
      ? config.tokens
      : Math.max(0, inputLimit(context, output, config.buffer) - estimate({
        system: input.request.system,
        tools: input.request.tools,
      }, charactersPerToken))
    // When fixed context leaves too little room for history, every step would need a new paid summary.
    if (reason === "auto" && !explicitRetention && context !== undefined && historyBudget < context / 4) return false
    const summaryBudget = explicitRetention ? SUMMARY_OUTPUT_TOKENS : Math.max(1, Math.floor(historyBudget / 3))
    const summaryOutput = Math.min(output || SUMMARY_OUTPUT_TOKENS, SUMMARY_OUTPUT_TOKENS, summaryBudget)
    // Automatic compaction keeps at most half of the history budget so later steps have room before the next summary.
    const recentTokens = explicitRetention
      ? config.tokens
      : Math.min(config.tokens, Math.max(0, Math.floor(historyBudget / 2) - summaryOutput))
    const latest = input.entries.at(-1)?.message
    // Preserve a newly submitted request intact even when the older history needs compression.
    const required = !explicitRetention && latest?.type === "user" ? Math.ceil(serialize(latest).length / charactersPerToken) : 0
    let selected = select(input.entries, Math.max(recentTokens, required), charactersPerToken)
    const previousSummary = input.entries.find((entry) => entry.message.type === "compaction")?.message
    if (!selected) return false
    if (selected.head.length === 0) {
      if (reason === "auto" && previousSummary?.type !== "compaction") return false
      // Manual compaction also folds a short new exchange into an existing summary.
      if (reason === "manual") selected = { head: selected.recent, recent: "" }
    }
    const summaryPrompt = buildPrompt({
      previousSummary: previousSummary?.type === "compaction" ? previousSummary.summary : undefined,
      context: [previousSummary?.type === "compaction" ? previousSummary.recent : "", selected.head].filter(Boolean),
    })
    const summarizer = (input.summaryModel ? yield* input.summaryModel : undefined) ?? input.model
    const serialized = LLM.request({
      model: summarizer,
      messages: [Message.user(summaryPrompt)],
      tools: [],
      generation: { maxTokens: summaryOutput },
    })
    // Summarizing from the request just sent reuses its cached prefix (system, tools and history),
    // so most input is billed at the provider's cache rate. Tool choice stays unchanged because some
    // servers render the prompt differently without tools. The serialized request is the fallback.
    const cached = reuseRequest && summarizer === input.model && input.request.messages.length > 0
      ? LLM.request({
        model: input.request.model,
        system: input.request.system,
        tools: input.request.tools,
        providerOptions: input.request.providerOptions,
        messages: [...input.request.messages, Message.user(CONTINUATION_PROMPT)],
        generation: { maxTokens: summaryOutput },
      })
      : undefined
    const fits = (request: LLMRequest) => {
      const limit = contextLimit(request.model, budget?.limits.max_context_tokens)
      const limited = budget?.limitRequest(request) ?? request
      return limit === undefined || limit <= 0 || estimateRequest(limited, charactersPerToken) <= limit - outputLimit(limited)
    }
    const attempts = [cached, serialized].filter((request): request is LLMRequest => request !== undefined && fits(request))
    if (attempts.length === 0) return yield* unavailable("Conversation exceeds the model's summary context limit")
    const messageID = SessionMessage.ID.create()
    yield* dependencies.events.publish(SessionEvent.Compaction.Started, {
      sessionID: input.sessionID,
      messageID,
      timestamp: yield* DateTime.now,
      reason,
    })

    const summarizeWith = Effect.fnUntraced(function* (request: LLMRequest) {
      const chunks: string[] = []
      let failed = false
      const summarize = Effect.gen(function* () {
        const dispatched = budget?.limitRequest(request) ?? request
        yield* Effect.sync(() => budget?.attempt(dispatched, (request.model as { cost?: RunBudget.Prices }).cost))
        return yield* dependencies.llm.stream(dispatched).pipe(
          Stream.runForEach((event) => Effect.sync(() => {
            budget?.observe(event)
            if (LLMEvent.is.providerError(event) || LLMEvent.is.toolCall(event)) failed = true
            if (LLMEvent.is.textDelta(event)) chunks.push(event.text)
          })),
          Effect.tap(() => Effect.sync(() => budget?.complete())),
          Effect.as(true),
          Effect.catchTag("LLM.Error", (error) => (reason === "auto" ? Effect.succeed(false) : Effect.fail(error))),
        )
      })
      const summarized = yield* (budget?.withProviderAttempt(summarize) ?? summarize)
      const text = chunks.join("")
      return summarized && !failed && text.trim() ? text : undefined
    })
    let summary: string | undefined
    for (const request of attempts) {
      summary = yield* summarizeWith(request)
      if (summary) break
    }
    if (!summary) return yield* unavailable("Provider did not return a valid compaction summary")
    yield* dependencies.events.publish(SessionEvent.Compaction.Ended, {
      sessionID: input.sessionID,
      messageID,
      timestamp: yield* DateTime.now,
      reason,
      text: summary,
      recent: selected.recent,
    })
    return true
  })
  const compactAuto = (input: Input, reuseRequest: boolean) =>
    compact(input, "auto", reuseRequest).pipe(
      Effect.catchTags({
        "LLM.Error": () => Effect.succeed(false),
        "SessionCompaction.FailedError": () => Effect.succeed(false),
      }),
    )
  // After a provider overflow the request prefix itself is too large, so only the serialized summary is tried.
  const compactAfterOverflow = Effect.fn("SessionCompaction.compactAfterOverflow")((input: Input) => compactAuto(input, false))
  const compactIfNeeded = Effect.fn("SessionCompaction.compactIfNeeded")(function* (input: Input) {
    if (!config.auto) return false
    const budget = yield* RunBudget.Active
    const context = contextLimit(input.model, budget?.limits.max_context_tokens)
    if (context === undefined || context <= 0) return false
    const charactersPerToken = config.buffer === undefined ? CHARS_PER_TOKEN : 4
    if (estimateRequest(input.request, charactersPerToken) <= inputLimit(context, outputLimit(input.request), config.buffer)) return false
    return yield* compactAuto(input, true)
  })
  return {
    /** Request-local pruning of older tool results; on by default except under a launcher (Orbit), which opts in. */
    prune: config.prune ?? !LocalPolicy.enabled,
    compact: (input: Input) => compact(input, "manual"),
    compactIfNeeded,
    compactAfterOverflow,
    fitsContext: (request: LLMRequest, maximum?: number) => {
      const context = contextLimit(request.model, maximum)
      const charactersPerToken = config.buffer === undefined ? CHARS_PER_TOKEN : 4
      return !context || estimateRequest(request, charactersPerToken) + outputLimit(request) <= context
    },
  }
}

function contextLimit(model: Model, maximum?: number) {
  const catalog = model.route.defaults.limits?.context
  return maximum === undefined ? catalog : Math.min(catalog && catalog > 0 ? catalog : Infinity, maximum)
}
