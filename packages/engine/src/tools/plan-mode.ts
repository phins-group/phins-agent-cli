export * as PlanModeTool from "./plan-mode"

import { DateTime, Effect, Layer, Schema } from "effect"
import { AgentRegistry } from "../agents/registry"
import { UserQuestions } from "../agents/questions"
import { SessionEvent } from "../contracts/events/session"
import { SessionMessage } from "../sessions/messages/service"
import { SessionStore } from "../sessions/store"
import { SessionInputOrigin } from "../sessions/input/origin"
import * as SessionInputTurns from "../sessions/input/turns"
import { Database } from "../storage/database"
import { EventBus } from "../runtime/events/bus"
import { ToolFailure } from "../inference/api"
import { Config } from "../settings/config"
import { PermissionPolicy } from "../security/permissions/service"
import * as LocalPolicy from "../security/launcher-policy"
import { interactiveProfile } from "../security/profiles/interactive"
import { JobContext } from "../jobs/context"
import { Tool } from "./definition"
import { Tools } from "./registration"

export const plan = AgentRegistry.ID.make("plan")
export const enter = "plan_enter"
export const exit = "plan_exit"
const approve = "Approve plan"
const keep = "Keep planning"
export const readOnlyTools: ReadonlySet<string> = new Set([
  "read", "glob", "grep", "explore", "question", "todoread", "todowrite", exit,
])
const Output = Schema.Struct({ agent: Schema.String, changed: Schema.Boolean })
const isOutput = Schema.is(Output)
export const wasChanged = (value: unknown) => isOutput(value) && value.changed
class PlanConflict extends Error {}

export const layer = Layer.effectDiscard(Effect.gen(function* () {
  const config = yield* Config.Service
  if (LocalPolicy.enabled || interactiveProfile || !Config.latest(yield* config.entries(), "experimental")?.plan_mode) return
  const tools = yield* Tools.Service
  const agents = yield* AgentRegistry.Service
  const store = yield* SessionStore.Service
  const events = yield* EventBus.Service
  const permission = yield* PermissionPolicy.Service
  const questions = yield* UserQuestions.Service
  const database = yield* Database.Service
  const { db } = database

  const transition = Effect.fnUntraced(function* (
    name: typeof enter | typeof exit, summary: string | undefined, context: Tool.Context,
  ) {
    // Plan mode returns to the workspace's main agent (`phins`, or `default_agent`).
    const primary = (yield* agents.default())?.id ?? AgentRegistry.defaultID
    const from = name === enter ? primary : plan
    const to = name === enter ? plan : primary
    const unavailable = () => new PlanConflict("Session mode changed or this session cannot switch modes")
    const guard = Effect.gen(function* () {
      const session = yield* store.get(context.sessionID)
      if (!session || session.parentID || session.location.scope === "chat-v1" ||
        (session.agent ?? primary) !== from || context.agent !== from || (yield* JobContext.Current))
        return yield* Effect.die(unavailable())
      yield* SessionInputOrigin.requireLocalRun(db, context.sessionID)
        .pipe(Effect.mapError(unavailable), Effect.orDie)
      const state = yield* store.runState(context.sessionID).pipe(Effect.orDie)
      const pending = yield* SessionInputTurns.pending(context.sessionID, undefined, state?.runID).pipe(
        Effect.provideService(Database.Service, database), Effect.mapError(unavailable), Effect.orDie,
      )
      if (pending.length)
        return yield* Effect.die(new PlanConflict("A queued instruction is waiting. Review it before switching modes."))
    })
    yield* guard
    const target = yield* agents.resolve(to)
    if (!target || target.hidden || target.mode !== "primary") return yield* new ToolFailure({ message: "Target mode is unavailable" })
    const source = {
      type: "tool" as const, messageID: context.assistantMessageID, callID: context.toolCallID,
    }
    const authorize = (action: string) => permission.assert({
      action, resources: ["*"], save: ["*"],
      sessionID: context.sessionID, agent: context.agent, source,
    }).pipe(Effect.mapError(() => new ToolFailure({ message: "Plan mode permission was denied" })))
    yield* authorize(name)
    if (name === exit) {
      yield* authorize("question")
      const answers = yield* questions.ask({
        sessionID: context.sessionID, tool: { messageID: source.messageID, callID: source.callID },
        questions: [{
          header: "Review plan",
          question: "Review the proposed plan. Approving switches this session back to the main agent for your next instruction.\n\n" + summary,
          custom: false,
          options: [
            { label: approve, description: "Switch back to the main agent and wait for your next instruction" },
            { label: keep, description: "Stay in Plan mode" },
          ],
        }],
      }).pipe(Effect.orDie)
      if (answers.length !== 1 || answers[0]?.length !== 1 || answers[0][0] !== approve)
        return { agent: from, changed: false }
    }
    yield* events.publish(SessionEvent.AgentSwitched, {
      sessionID: context.sessionID, messageID: SessionMessage.ID.create(),
      timestamp: yield* DateTime.now, agent: to,
    }, { guard })
    return { agent: to, changed: true }
  }, Effect.catchDefect(error => error instanceof PlanConflict
    ? Effect.fail(new ToolFailure({ message: error.message })) : Effect.die(error)))

  yield* tools.register({
    [enter]: Tool.make({
      description: "Switch from the main agent to read-only Plan mode and wait for the user's next instruction. Call this before attempting project changes when the user requests planning.",
      input: Schema.Struct({}), output: Output,
      execute: (_, context) => transition(enter, undefined, context),
    }),
    [exit]: Tool.make({
      description: "Present the completed plan for explicit user approval. On approval, switch back to the main agent and wait for the user's next instruction.",
      input: Schema.Struct({ plan: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4_000)) }),
      output: Output, execute: (input, context) => transition(exit, input.plan, context),
    }),
  }).pipe(Effect.orDie)
}))
