/** Existing headless CLI owns its work and cancels it on unconfirmed exit. */
import type { SessionMessage } from "@phins/engine/contracts/session/message"
import { assessChangeImpact } from "@phins/engine/sessions/impact-assessment"
import { readSessionSnapshot } from "@phins/engine/transport/client/connection"
import { Effect, Option } from "effect"
import { randomUUID } from "node:crypto"
import { Commands } from "../commands"
import { CommandDispatcher } from "../dispatcher"
import { connectTarget } from "../../agent/session-target"
import { summarizeTools } from "../../shared/coding-report"
import { formatImpactAssessment, impactPrompt } from "../../shared/impact-report"

export default CommandDispatcher.defineHandler(
  Commands.commands.ask,
  Effect.fn("cli.ask")(function* (input) {
    const text = input.message.join(" ")
    const id = Option.getOrElse(input.id, () => `msg_${randomUUID()}`)
    if (!text.trim())
      return yield* Effect.fail(new Error("Prompt text must not be empty"))
    if (!id.startsWith("msg_"))
      return yield* Effect.fail(new Error("--id must start with msg_"))
    const agent = Option.getOrUndefined(input.agent)
    if (input.impact && agent && agent !== "plan")
      return yield* Effect.fail(new Error("--impact uses the plan agent"))
    const target = yield* connectTarget(
      {
        project: Option.getOrUndefined(input.project),
        session: Option.getOrUndefined(input.session),
        model: Option.getOrUndefined(input.model),
        agent: input.impact ? "plan" : agent,
      },
    )
    const result = yield* Effect.tryPromise({
      try: async (signal) => {
        const sessionID = target.session.id
        process.stderr.write(
          JSON.stringify({ event: "prompt.submitting", sessionID, id }) + "\n",
        )
        const admitted = await target.client.v2.session.prompt(
          {
            sessionID,
            id,
            prompt: { text: input.impact ? impactPrompt(text) : text },
            delivery: "queue",
            resume: !input.recordOnly,
          },
          { signal, throwOnError: true },
        )
        if (input.recordOnly)
          return { sessionID, id, status: "accepted" as const, admission: admitted.data }
        // A headless run has nobody to answer approvals or questions: decline them so the agent
        // can continue or explain, instead of waiting until its budget ends. Grants belong in config.
        const decline = async () => {
          const [permissions, questions] = await Promise.all([
            target.client.v2.session.permission.list({ sessionID }, { signal }),
            target.client.v2.session.question.list({ sessionID }, { signal }),
          ])
          for (const request of permissions.data?.data ?? []) {
            process.stderr.write(JSON.stringify({ event: "permission.declined", action: request.action, resources: request.resources }) + "\n")
            await target.client.v2.session.permission.reply({
              sessionID, requestID: request.id, reply: "reject",
              message: "phins ask cannot ask for approval. Continue without this action, or tell the user which permission to grant in the configuration.",
            }, { signal })
          }
          for (const request of questions.data?.data ?? [])
            await target.client.v2.session.question.reject({ sessionID, requestID: request.id }, { signal })
        }
        const declining = setInterval(() => void decline().catch(() => undefined), 500)
        try {
          await target.client.v2.session.wait(
            { sessionID },
            { signal, throwOnError: true },
          )
        } finally {
          clearInterval(declining)
        }
        const { data } = await readSessionSnapshot(
          target.connection,
          { sessionID, limit: 200 },
          { signal },
        )
        if (data.runState?.status === "terminal-failure")
          throw new Error(`Run failed: ${data.runState.error.message}`)
        if (data.runState && data.runState.status !== "idle")
          throw new Error(
            "Execution has not completed; inspect the session before retrying",
          )
        // Snapshot pages are newest-first; inspect this input's answers in
        // durable chronological order and stop before the next user input.
        const messages = [...data.messages.data].reverse()
        const index = messages.findIndex(
          (message) => message.id === id && message.type === "user",
        )
        if (index < 0)
          throw new Error(
            "Input outcome could not be confirmed; inspect the session before retrying",
          )
        const answer: string[] = []
        let finalAnswer = ""
        const tools: (typeof SessionMessage.AssistantTool.Encoded)[] = []
        const usage = { input: 0, output: 0, reasoning: 0 }
        let estimatedUSD: number | undefined
        let lastFinish: string | undefined
        for (const message of messages.slice(index + 1)) {
          if (message.type === "user") break
          if (message.type === "assistant") {
            if (message.error || !message.time.completed)
              throw new Error(
                "The recorded answer failed or is incomplete; inspect the session before retrying",
              )
            if (message.tokens) {
              usage.input += message.tokens.input
              usage.output += message.tokens.output
              usage.reasoning += message.tokens.reasoning
            }
            if (message.cost !== undefined) estimatedUSD = (estimatedUSD ?? 0) + message.cost
            lastFinish = message.finish
            if (input.impact) {
              const lastTool = message.content.findLastIndex((part) => part.type === "tool")
              finalAnswer = message.content.slice(lastTool + 1)
                .flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")
            }
            for (const part of message.content) {
              if (part.type === "text") answer.push(part.text)
              if (part.type === "tool" && !part.provider?.executed) tools.push(part)
            }
          }
        }
        if (!answer.length && !input.impact)
          throw new Error(lastFinish === "length"
            ? "The model reached its output token limit before answering; raise the model's limit.output (reasoning models need more) and retry"
            : "No completed answer was recorded; inspect the session before retrying")
        const history = await target.client.v2.session.verificationHistory(
          { sessionID }, { signal, throwOnError: true },
        )
        const independentCheck = history.data.data.find((item) =>
          data.runState?.status === "idle" && item.time.requested >= data.runState.time.started &&
          item.time.completed !== undefined && item.time.completed <= data.runState.time.settled,
        )
        const impact = input.impact ? assessChangeImpact(finalAnswer, target.session.location.directory, tools) : undefined
        const evidence = summarizeTools(tools.map(({ name, state }) => ({
          name,
          status: state.status,
          input: state.status === "pending" ? {} : state.input,
          output: state.status === "pending" ? {} : state.structured,
        })))
        return { sessionID, id, status: "completed" as const,
          text: impact ? formatImpactAssessment(impact) : answer.join("\n"),
          ...(impact ? { impact } : {}),
          evidence: { ...evidence, independentCheck, usage, estimatedUSD,
            model: target.session.model, durationMs: data.runState?.status === "idle"
              ? data.runState.time.settled - data.runState.time.started : undefined } }
      },
      catch: (cause) =>
        cause instanceof Error
          ? cause
          : new Error(
              "Node execution outcome is unknown; inspect the session before retrying",
            ),
    })
    yield* Effect.sync(() =>
      process.stdout.write(
        input.format === "json" || result.status === "accepted"
          ? JSON.stringify(result) + "\n"
          : result.text + "\n" + (result.evidence?.edits
            ? `Evidence: ${result.evidence.edits} edits; ${result.evidence.correctionAttempts} corrections; independent check ${result.evidence.independentCheck?.verdict ?? "unavailable"}; current filesystem freshness unverified.\n`
            : ""),
      ),
    )
  }),
)
