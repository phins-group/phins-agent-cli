export * as TaskTool from "./task"

import { Effect, Layer, Schema } from "effect"
import { ToolFailure } from "../inference/api"
import { AgentRegistry } from "../agents/registry"
import { PermissionPolicy } from "../security/permissions/service"
import { Config } from "../settings/config"
import * as LocalPolicy from "../security/launcher-policy"
import * as Subtasks from "../sessions/run/subtasks"
import { Tool } from "./definition"
import { Tools } from "./registration"

const Description = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))
const Prompt = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32_000))

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const agents = yield* AgentRegistry.Service
    const permission = yield* PermissionPolicy.Service
    yield* tools
      .register({
        task: Tool.make({
          description:
            "Delegate a bounded foreground task to a local subagent (general or explore). Waits for its result; stopping the parent stops the child. No background execution or recursive delegation.",
          input: Schema.Struct({
            description: Description,
            prompt: Prompt,
            subagent_type: Schema.String.check(
              Schema.isMinLength(1),
              Schema.isMaxLength(128),
            ),
          }),
          output: Schema.Struct({
            sessionID: Schema.String,
            text: Schema.String,
          }),
          toModelOutput: ({ output }) => [
            {
              type: "text",
              text: `Subtask ${output.sessionID}\n${output.text}`,
            },
          ],
          execute: (input, context) =>
            Effect.gen(function* () {
              const runtime = yield* Subtasks.Current
              if (!runtime || runtime.parentID !== context.sessionID)
                return yield* new ToolFailure({
                  message:
                    "Foreground delegation is unavailable outside a local root run",
                })
              const agent = yield* agents.resolve(input.subagent_type)
              const parent = yield* agents.resolve(context.agent)
              if (!agent || agent.hidden || agent.mode === "primary" || !parent)
                return yield* new ToolFailure({
                  message: "Choose an available local subagent",
                })
              yield* permission
                .assert({
                  action: "task",
                  resources: [agent.id],
                  save: [agent.id],
                  sessionID: context.sessionID,
                  agent: context.agent,
                  source: {
                    type: "tool",
                    messageID: context.assistantMessageID,
                    callID: context.toolCallID,
                  },
                })
                .pipe(
                  Effect.mapError(
                    () =>
                      new ToolFailure({
                        message: "Subtask permission was not granted",
                      }),
                  ),
                )
              return yield* runtime
                .run({
                  parentID: context.sessionID,
                  key: `${context.assistantMessageID}:${context.toolCallID}`,
                  agent: agent.id,
                  rules: parent.permissions,
                  model: agent.model,
                  description: input.description,
                  prompt: input.prompt,
                })
                .pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: error.message }),
                  ),
                )
            }),
        }),
      })
      .pipe(Effect.orDie)

    const entries = yield* Config.Service.use(config => config.entries())
    if (LocalPolicy.enabled || !Config.latest(entries, "experimental")?.parallel_explore) return
    yield* tools.register({
      explore: Tool.make({
        description: "Run two to four independent, read-only codebase searches using Explore. Give each search a distinct question. The parent waits for the results and can stop all searches.",
        input: Schema.Struct({
          searches: Schema.Array(Schema.Struct({ description: Description, prompt: Prompt })).check(
            Schema.isMinLength(2), Schema.isMaxLength(Subtasks.maxSubtasks),
          ),
        }),
        output: Schema.Struct({
          results: Schema.Array(Schema.Union([
            Schema.Struct({ status: Schema.Literal("completed"), sessionID: Schema.String, text: Schema.String }),
            Schema.Struct({ status: Schema.Literal("failed"), text: Schema.String }),
          ])),
        }),
        execute: (input, context) => Effect.gen(function* () {
          const runtime = yield* Subtasks.Current
          const agent = yield* agents.resolve(AgentRegistry.ID.make("explore"))
          const parent = yield* agents.resolve(context.agent)
          if (!runtime || runtime.parentID !== context.sessionID || !agent || agent.hidden ||
            agent.mode !== "subagent" || !parent)
            return yield* new ToolFailure({ message: "Explore is unavailable for this session" })
          for (const action of ["explore", "task"]) {
            yield* permission.assert({
              action, resources: [agent.id], save: [agent.id],
              sessionID: context.sessionID, agent: context.agent,
              source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
            })
          }
          const results = yield* runtime.explore(input.searches.map((search, index) => ({
            ...search, parentID: context.sessionID,
            key: `${context.assistantMessageID}:${context.toolCallID}:${index}`,
            agent: agent.id, rules: parent.permissions,
          })))
          return { results }
        }).pipe(Effect.mapError(error => new ToolFailure({ message: error.message }))),
      }),
    }).pipe(Effect.orDie)
  }),
)
