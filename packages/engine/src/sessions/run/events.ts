import { ToolOutput, type LLMEvent, type ProviderMetadata, type ToolResultValue, type Usage } from "../../inference/api"
import { DateTime, Effect } from "effect"
import { EventBus } from "../../runtime/events/bus"
import { CatalogModel } from "../../inference/catalog/model"
import { SessionEvent } from "../../contracts/events/session"
import { SessionMessage } from "../messages/service"
import { Session as SessionSchema } from "../../contracts/session/info"
import { usageCost } from "../usage/cost"

export const MAX_TOOL_CALLS_PER_TURN = EventBus.MAX_ATOMIC_BATCH_EVENTS - 1
export const MAX_TERMINAL_ERROR_BYTES = 16 * 1024

const TERMINAL_ERROR_TRUNCATED = "\n…[truncated]"

export const boundedTerminalMessage = (value: string) => {
  if (Buffer.byteLength(value, "utf8") <= MAX_TERMINAL_ERROR_BYTES) return value
  const contentBudget = MAX_TERMINAL_ERROR_BYTES - Buffer.byteLength(TERMINAL_ERROR_TRUNCATED, "utf8")
  let bytes = 0
  let content = ""
  for (const character of value) {
    const size = Buffer.byteLength(character, "utf8")
    if (bytes + size > contentBudget) return `${content}${TERMINAL_ERROR_TRUNCATED}`
    content += character
    bytes += size
  }
  return content
}

type Input = {
  readonly sessionID: SessionSchema.ID
  readonly agent: string
  readonly model: CatalogModel.Ref
  readonly snapshot?: string
}

const safe = (value: number | undefined) => Math.max(0, Number.isFinite(value) ? (value ?? 0) : 0)

const tokens = (usage: Usage | undefined) => {
  const reasoning = safe(usage?.reasoningTokens)
  const read = safe(usage?.cacheReadInputTokens)
  const write = safe(usage?.cacheWriteInputTokens)
  return {
    input: safe(usage?.nonCachedInputTokens ?? (safe(usage?.inputTokens) - read - write)),
    output: safe(usage?.visibleOutputTokens),
    reasoning,
    cache: { read, write },
  }
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : { value }

const message = (value: unknown) => {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

type SettledOutput =
  | {
      readonly structured: Record<string, unknown>
      readonly content: ToolOutput["content"]
    }
  | { readonly error: { readonly type: "unknown"; readonly message: string } }

const settledOutput = (value: ToolOutput | undefined, result: ToolResultValue): SettledOutput => {
  if (result.type === "error") return { error: { type: "unknown", message: message(result.value) } }
  const settled = value ?? ToolOutput.fromResultValue(result)
  if (!settled) throw new Error(`Unsupported tool result: ${message(result)}`)
  return { structured: record(settled.structured), content: settled.content }
}

/** Persist one provider turn without executing tools or starting a continuation turn. */
export const createLLMEventPublisher = (
  events: EventBus.Interface,
  input: Input,
  prices: CatalogModel.Info["cost"] = [],
) => {
  const tools = new Map<
    string,
    {
      readonly assistantMessageID: SessionMessage.ID
      readonly name: string
      inputEnded: boolean
      called: boolean
      settled: boolean
      providerExecuted: boolean
      providerMetadata?: ProviderMetadata
    }
  >()
  const timestamp = DateTime.now
  let assistantMessageID: SessionMessage.ID | undefined
  let assistantActive = false
  let assistantFailed = false
  let assistantEnded = false
  let providerFailed = false
  let stepSettlement: { readonly finish: string; readonly tokens: ReturnType<typeof tokens> } | undefined

  const startAssistant = Effect.fnUntraced(function* () {
    if (assistantMessageID !== undefined) return assistantMessageID
    const startedMessageID = SessionMessage.ID.create()
    yield* events.publish(SessionEvent.Step.Started, {
      ...input,
      assistantMessageID: startedMessageID,
      timestamp: yield* timestamp,
      snapshot: input.snapshot,
    })
    assistantMessageID = startedMessageID
    assistantActive = true
    return startedMessageID
  })
  const currentAssistantMessageID = () =>
    assistantMessageID === undefined
      ? Effect.die("Tool event before assistant step start")
      : Effect.succeed(assistantMessageID)

  const fragments = (
    name: string,
    ended: (id: string, value: string, providerMetadata?: ProviderMetadata) => Effect.Effect<void>,
  ) => {
    const chunks = new Map<string, string[]>()
    const start = (id: string) =>
      Effect.suspend(() => {
        if (chunks.has(id)) return Effect.die(`Duplicate ${name} start: ${id}`)
        chunks.set(id, [])
        return Effect.void
      })
    const append = (id: string, value: string) =>
      Effect.suspend(() => {
        const current = chunks.get(id)
        if (!current) return Effect.die(`${name} delta before start: ${id}`)
        current.push(value)
        return Effect.void
      })
    const end = Effect.fnUntraced(function* (id: string, providerMetadata?: ProviderMetadata) {
      const current = chunks.get(id)
      if (!current) return yield* Effect.die(`${name} end before start: ${id}`)
      yield* ended(id, current.join(""), providerMetadata)
      chunks.delete(id)
    })
    const flush = Effect.fnUntraced(function* () {
      for (const id of chunks.keys()) yield* end(id)
    })
    return { start, append, end, flush }
  }

  const text = fragments("text", (textID, value) =>
    Effect.gen(function* () {
      yield* events.publish(SessionEvent.Text.Ended, {
        sessionID: input.sessionID,
        assistantMessageID: yield* currentAssistantMessageID(),
        timestamp: yield* timestamp,
        textID,
        text: value,
      })
    }),
  )
  const reasoning = fragments("reasoning", (reasoningID, value, providerMetadata) =>
    Effect.gen(function* () {
      yield* events.publish(SessionEvent.Reasoning.Ended, {
        sessionID: input.sessionID,
        assistantMessageID: yield* currentAssistantMessageID(),
        timestamp: yield* timestamp,
        reasoningID,
        text: value,
        providerMetadata,
      })
    }),
  )
  const toolInput = fragments("tool input", (callID, value) =>
    Effect.gen(function* () {
      const tool = tools.get(callID)
      if (!tool) return yield* Effect.die(`Tool input end before start: ${callID}`)
      yield* events.publish(SessionEvent.Tool.Input.Ended, {
        sessionID: input.sessionID,
        timestamp: yield* timestamp,
        assistantMessageID: tool.assistantMessageID,
        callID,
        text: value,
      })
      tool.inputEnded = true
    }),
  )

  const flushFragments = Effect.fnUntraced(function* () {
    yield* text.flush()
    yield* reasoning.flush()
    yield* toolInput.flush()
  })

  const startToolInput = Effect.fnUntraced(function* (event: { readonly id: string; readonly name: string }) {
    if (tools.has(event.id)) return yield* Effect.die(`Duplicate tool input start: ${event.id}`)
    if (tools.size >= MAX_TOOL_CALLS_PER_TURN)
      return yield* Effect.die(`Provider exceeded the ${MAX_TOOL_CALLS_PER_TURN} tool-call limit for one turn`)
    const assistantMessageID = yield* startAssistant()
    tools.set(event.id, {
      assistantMessageID,
      name: event.name,
      inputEnded: false,
      called: false,
      settled: false,
      providerExecuted: false,
    })
    yield* toolInput.start(event.id)
    yield* events.publish(SessionEvent.Tool.Input.Started, {
      sessionID: input.sessionID,
      timestamp: yield* timestamp,
      assistantMessageID,
      callID: event.id,
      name: event.name,
    })
  })

  const endToolInput = Effect.fnUntraced(function* (event: { readonly id: string; readonly name: string }) {
    const tool = tools.get(event.id)
    if (!tool) return yield* Effect.die(`Tool input end before start: ${event.id}`)
    if (tool.name !== event.name)
      return yield* Effect.die(`Tool input name changed for ${event.id}: ${tool.name} -> ${event.name}`)
    if (tool.inputEnded) return yield* Effect.die(`Duplicate tool input end: ${event.id}`)
    yield* toolInput.end(event.id)
  })

  const flush = Effect.fn("SessionRunner.flush")(function* () {
    yield* flushFragments()
  })

  const failUnsettledTools = Effect.fn("SessionRunner.failUnsettledTools")(function* (
    message: string,
    hostedOnly = false,
  ) {
    const failureMessage = boundedTerminalMessage(message)
    const unsettled = Array.from(tools).filter(([, tool]) => !tool.settled && (!hostedOnly || tool.providerExecuted))
    if (unsettled.length === 0) return
    yield* events.publishBatch(
      yield* Effect.forEach(unsettled, ([callID, tool]) =>
        Effect.gen(function* () {
          return {
            definition: SessionEvent.Tool.Failed,
            data: {
              sessionID: input.sessionID,
              timestamp: yield* timestamp,
              assistantMessageID: tool.assistantMessageID,
              callID,
              error: { type: "unknown", message: failureMessage },
              provider: { executed: tool.providerExecuted },
            },
          } satisfies EventBus.PublishBatchItem
        }),
      ),
    )
    for (const [, tool] of unsettled) tool.settled = true
  })

  const failTurnAtomically = Effect.fn("SessionRunner.failTurnAtomically")(function* (failure: {
    readonly stepMessage: string
    readonly toolMessage: string
    readonly rejected?: {
      readonly callID: string
      readonly message: string
      readonly result: ToolResultValue
    }
  }) {
    if (assistantFailed || assistantEnded) return
    yield* flush()
    const stepMessage = boundedTerminalMessage(failure.stepMessage)
    const toolMessage = boundedTerminalMessage(failure.toolMessage)
    const rejectedMessage = failure.rejected && boundedTerminalMessage(failure.rejected.message)
    const rejectedResult =
      failure.rejected?.result.type === "error" && typeof failure.rejected.result.value === "string"
        ? { ...failure.rejected.result, value: boundedTerminalMessage(failure.rejected.result.value) }
        : failure.rejected?.result
    const startsAssistant = assistantMessageID === undefined
    const terminalAssistantMessageID = assistantMessageID ?? SessionMessage.ID.create()
    const unsettled = Array.from(tools).filter(([, tool]) => !tool.settled)
    const batch = new Array<EventBus.PublishBatchItem>()
    if (startsAssistant)
      batch.push({
        definition: SessionEvent.Step.Started,
        data: {
          ...input,
          assistantMessageID: terminalAssistantMessageID,
          timestamp: yield* timestamp,
          snapshot: input.snapshot,
        },
      })
    for (const [callID, tool] of unsettled) {
      const rejectedCall = failure.rejected?.callID === callID
      batch.push({
        definition: SessionEvent.Tool.Failed,
        data: {
          sessionID: input.sessionID,
          timestamp: yield* timestamp,
          assistantMessageID: tool.assistantMessageID,
          callID,
          error: {
            type: "unknown",
            message: rejectedCall ? rejectedMessage! : toolMessage,
          },
          ...(rejectedCall ? { result: rejectedResult! } : {}),
          provider: { executed: tool.providerExecuted },
        },
      })
    }
    batch.push({
      definition: SessionEvent.Step.Failed,
      data: {
        sessionID: input.sessionID,
        timestamp: yield* timestamp,
        assistantMessageID: terminalAssistantMessageID,
        error: { type: "unknown", message: stepMessage },
      },
    })
    yield* events.publishBatch(batch)
    if (startsAssistant) assistantMessageID = terminalAssistantMessageID
    for (const [, tool] of unsettled) tool.settled = true
    assistantActive = false
    assistantFailed = true
  })

  const endTurnAtomically = Effect.fn("SessionRunner.endTurnAtomically")(function* (settlement: {
    readonly finish: string
    readonly tokens: ReturnType<typeof tokens>
    readonly snapshot?: string
    readonly files?: ReadonlyArray<string>
    readonly unresolvedToolMessage: string
    readonly preservePending?: boolean
  }) {
    if (assistantFailed || assistantEnded) return
    yield* flush()
    const unresolvedToolMessage = boundedTerminalMessage(settlement.unresolvedToolMessage)
    const startsAssistant = assistantMessageID === undefined
    const terminalAssistantMessageID = assistantMessageID ?? SessionMessage.ID.create()
    const unsettled = settlement.preservePending ? [] : Array.from(tools).filter(([, tool]) => !tool.settled)
    const batch = new Array<EventBus.PublishBatchItem>()
    if (startsAssistant)
      batch.push({
        definition: SessionEvent.Step.Started,
        data: {
          ...input,
          assistantMessageID: terminalAssistantMessageID,
          timestamp: yield* timestamp,
          snapshot: input.snapshot,
        },
      })
    for (const [callID, tool] of unsettled)
      batch.push({
        definition: SessionEvent.Tool.Failed,
        data: {
          sessionID: input.sessionID,
          timestamp: yield* timestamp,
          assistantMessageID: tool.assistantMessageID,
          callID,
          error: {
            type: "unknown",
            message: unresolvedToolMessage,
          },
          provider: { executed: tool.providerExecuted },
        },
      })
    batch.push({
      definition: SessionEvent.Step.Ended,
      data: {
        sessionID: input.sessionID,
        timestamp: yield* timestamp,
        assistantMessageID: terminalAssistantMessageID,
        finish: settlement.finish,
        cost: usageCost(settlement.tokens, prices) ?? 0,
        tokens: settlement.tokens,
        snapshot: settlement.snapshot,
        files: settlement.files,
      },
    })
    yield* events.publishBatch(batch)
    if (startsAssistant) assistantMessageID = terminalAssistantMessageID
    for (const [, tool] of unsettled) tool.settled = true
    assistantActive = false
    assistantEnded = true
  })

  const assistantMessageIDForTool = (callID: string) => {
    const tool = tools.get(callID)
    return tool ? Effect.succeed(tool.assistantMessageID) : Effect.die(`Unknown tool call: ${callID}`)
  }

  const publish = Effect.fn("SessionRunner.publishLLMEvent")(function* (
    event: LLMEvent,
    outputPaths: ReadonlyArray<string> = [],
  ) {
    switch (event.type) {
      case "step-start":
        return
      case "text-start":
        yield* text.start(event.id)
        yield* events.publish(SessionEvent.Text.Started, {
          sessionID: input.sessionID,
          assistantMessageID: yield* startAssistant(),
          timestamp: yield* timestamp,
          textID: event.id,
        })
        return
      case "text-delta":
        yield* text.append(event.id, event.text)
        yield* events.publish(SessionEvent.Text.Delta, {
          sessionID: input.sessionID,
          assistantMessageID: yield* currentAssistantMessageID(),
          timestamp: yield* timestamp,
          textID: event.id,
          delta: event.text,
        })
        return
      case "text-end":
        yield* text.end(event.id)
        return
      case "reasoning-start":
        yield* reasoning.start(event.id)
        yield* events.publish(SessionEvent.Reasoning.Started, {
          sessionID: input.sessionID,
          assistantMessageID: yield* startAssistant(),
          timestamp: yield* timestamp,
          reasoningID: event.id,
          providerMetadata: event.providerMetadata,
        })
        return
      case "reasoning-delta":
        yield* reasoning.append(event.id, event.text)
        yield* events.publish(SessionEvent.Reasoning.Delta, {
          sessionID: input.sessionID,
          assistantMessageID: yield* currentAssistantMessageID(),
          timestamp: yield* timestamp,
          reasoningID: event.id,
          delta: event.text,
        })
        return
      case "reasoning-end":
        yield* reasoning.end(event.id, event.providerMetadata)
        return
      case "tool-input-start":
        yield* startToolInput(event)
        return
      case "tool-input-delta": {
        const tool = tools.get(event.id)
        if (!tool) return yield* Effect.die(`Tool input delta before start: ${event.id}`)
        if (tool.name !== event.name)
          return yield* Effect.die(`Tool input name changed for ${event.id}: ${tool.name} -> ${event.name}`)
        if (tool.inputEnded) return yield* Effect.die(`Tool input delta after end: ${event.id}`)
        yield* toolInput.append(event.id, event.text)
        yield* events.publish(SessionEvent.Tool.Input.Delta, {
          sessionID: input.sessionID,
          timestamp: yield* timestamp,
          assistantMessageID: tool.assistantMessageID,
          callID: event.id,
          delta: event.text,
        })
        return
      }
      case "tool-input-end":
        yield* endToolInput(event)
        return
      case "tool-call": {
        if (!tools.has(event.id)) yield* startToolInput(event)
        const tool = tools.get(event.id)!
        if (!tool.inputEnded) yield* endToolInput(event)
        if (tool.name !== event.name)
          return yield* Effect.die(`Tool call name changed for ${event.id}: ${tool.name} -> ${event.name}`)
        if (tool.called) return yield* Effect.die(`Duplicate tool call: ${event.id}`)
        tool.called = true
        tool.providerExecuted = event.providerExecuted === true
        tool.providerMetadata = event.providerMetadata
        yield* events.publish(SessionEvent.Tool.Called, {
          sessionID: input.sessionID,
          timestamp: yield* timestamp,
          assistantMessageID: tool.assistantMessageID,
          callID: event.id,
          tool: event.name,
          input: record(event.input),
          provider: {
            executed: tool.providerExecuted,
            ...(event.providerMetadata === undefined ? {} : { metadata: event.providerMetadata }),
          },
        })
        return
      }
      case "tool-result": {
        const tool = tools.get(event.id)
        if (!tool?.called) return yield* Effect.die(`Tool result before call: ${event.id}`)
        if (tool.name !== event.name)
          return yield* Effect.die(`Tool result name changed for ${event.id}: ${tool.name} -> ${event.name}`)
        if (tool.settled) {
          if (event.result.type === "error") return
          return yield* Effect.die(`Duplicate tool result: ${event.id}`)
        }
        const result = settledOutput(event.output, event.result)
        const provider = {
          executed: event.providerExecuted === true || tool.providerExecuted,
          ...(event.providerMetadata === undefined ? {} : { metadata: event.providerMetadata }),
        }
        if ("error" in result) {
          yield* events.publish(SessionEvent.Tool.Failed, {
            sessionID: input.sessionID,
            timestamp: yield* timestamp,
            assistantMessageID: tool.assistantMessageID,
            callID: event.id,
            error: result.error,
            result: event.result,
            provider,
          })
          tool.settled = true
          return
        }
        yield* events.publish(SessionEvent.Tool.Success, {
          sessionID: input.sessionID,
          timestamp: yield* timestamp,
          assistantMessageID: tool.assistantMessageID,
          callID: event.id,
          ...result,
          outputPaths,
          ...(provider.executed ? { result: event.result } : {}),
          provider,
        })
        tool.settled = true
        return
      }
      case "tool-error": {
        const tool = tools.get(event.id)
        if (!tool?.called) return yield* Effect.die(`Tool error before call: ${event.id}`)
        if (tool.name !== event.name)
          return yield* Effect.die(`Tool error name changed for ${event.id}: ${tool.name} -> ${event.name}`)
        if (tool.settled) return yield* Effect.die(`Duplicate tool error: ${event.id}`)
        yield* events.publish(SessionEvent.Tool.Failed, {
          sessionID: input.sessionID,
          timestamp: yield* timestamp,
          assistantMessageID: tool.assistantMessageID,
          callID: event.id,
          error: { type: "unknown", message: event.message },
          provider: {
            executed: tool.providerExecuted,
            ...(event.providerMetadata === undefined ? {} : { metadata: event.providerMetadata }),
          },
        })
        tool.settled = true
        return
      }
      case "step-finish":
        yield* flush()
        if (stepSettlement) return yield* Effect.die("Duplicate step finish")
        stepSettlement = { finish: event.reason, tokens: tokens(event.usage) }
        return
      case "finish":
        return
      case "provider-error":
        providerFailed = true
        return
    }
  })

  return {
    publish,
    flush,
    failUnsettledTools,
    failTurnAtomically,
    endTurnAtomically,
    suspendTurn: () => endTurnAtomically({ finish: "tool-calls", tokens: stepSettlement?.tokens ?? tokens(undefined),
      unresolvedToolMessage: "Waiting for job approval", preservePending: true }),
    hasActiveAssistant: () => assistantActive,
    hasAssistantStarted: () => assistantMessageID !== undefined,
    hasProviderError: () => providerFailed,
    stepSettlement: () => stepSettlement,
    startAssistant,
    assistantMessageID: assistantMessageIDForTool,
    canRegisterTool: (callID: string) => tools.has(callID) || tools.size < MAX_TOOL_CALLS_PER_TURN,
  }
}
