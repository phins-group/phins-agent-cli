/**
 * Model-facing V2 file-write leaf. Relative paths resolve within the active
 * Location. Absolute paths inside that Location are accepted, while explicit
 * absolute external paths retain mutation capability through a separate
 * external_directory approval before edit approval.
 */
export * as WriteTool from "./write"

import { ToolFailure } from "../../inference/api"
import { Effect, Layer, Schema } from "effect"
import { FileMutation } from "../../workspace/files/mutation"
import { LocationMutation } from "../../workspace/mutations"
import { PermissionPolicy } from "../../security/permissions/service"
import { Tool } from "../definition"
import { Tools } from "../registration"
import * as JobFiles from "../../jobs/files"
import { JobContext } from "../../jobs/context"

export const name = "write"

// TODO: Revisit whether model-facing mutation schemas should prefer absolute `filePath` naming for trained-in compatibility after evaluating model behavior.
export const Input = Schema.Struct({
  path: Schema.String.annotate({
    description:
      "File path to write. Relative paths resolve within the active Location. Absolute paths inside that Location are accepted; external absolute paths require external_directory approval.",
  }),
  content: Schema.String.annotate({ description: "Content to write to the file" }),
})

export const Output = Schema.Struct({
  operation: Schema.Literal("write"),
  target: Schema.String,
  resource: Schema.String,
  existed: Schema.Boolean,
})
export type Output = typeof Output.Type

export const toModelOutput = (output: Output) =>
  `${output.existed ? "Wrote" : "Created"} file successfully: ${output.resource}`

/** Deferred V2 write UX integrations remain visible at the model-facing seam. */
// Formatting is an explicit tool with separate command approval.
// TODO: Publish watcher/file-edit events after V2 watcher integration exists.
// TODO: Add snapshots / undo after design exists.

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const mutation = yield* LocationMutation.Service
    const files = yield* FileMutation.Service
    const permission = yield* PermissionPolicy.Service

    yield* tools
      .register({
        [name]: Tool.withJobPermission(Tool.withOriginPermission(
          Tool.withPermission(
            Tool.make({
              description:
                "Write content to one file. Relative paths resolve within the active Location. Absolute paths inside the Location are accepted. Explicit external absolute paths require external_directory approval before edit approval.",
              input: Input,
              output: Output,
              toModelOutput: ({ output }) => [{ type: "text", text: toModelOutput(output) }],
              execute: (input, context) =>
                Effect.gen(function* () {
                  const jobTarget = yield* JobFiles.check(input.path, true)
                  const source = {
                    type: "tool" as const,
                    messageID: context.assistantMessageID,
                    callID: context.toolCallID,
                  }
                  const target = yield* mutation.resolve({ path: input.path, kind: "file" })
                  const importScope = yield* JobContext.Import
                  const external = target.externalDirectory
                  if (external && !jobTarget)
                    yield* permission.assert({
                      ...LocationMutation.externalDirectoryPermission(external),
                      sessionID: context.sessionID,
                      agent: context.agent,
                      source,
                    })
                  if (importScope?.before !== null && importScope) yield* permission.assert({
                    action: "read", resources: [target.resource], save: ["*"], sessionID: context.sessionID,
                    agent: context.agent, source, metadata: { jobTarget: target.canonical },
                  })
                  yield* permission.assert({
                    action: "edit",
                    resources: [target.resource],
                    save: ["*"],
                    sessionID: context.sessionID,
                    agent: context.agent,
                    source,
                    ...(jobTarget ? { metadata: { jobTarget: target.canonical } } : {}),
                  })
                  yield* JobFiles.check(input.path, true)
                  const importing = yield* JobContext.Import
                  if (importing) {
                    if (importing.after === null || importing.after !== input.content) return yield* Effect.die("Import content changed")
                    yield* JobFiles.startMutation
                    yield* JobFiles.check(input.path, true)
                    return yield* importing.before === null
                      ? files.create({ target, content: input.content })
                      : files.writeIfUnchanged({ target, expected: Buffer.from(importing.before), content: input.content })
                  }
                  return yield* files.writeTextPreservingBom({ target, content: input.content })
                }).pipe(Effect.mapError(() => new ToolFailure({ message: `Unable to write ${input.path}` }))),
            }),
            "edit",
          ),
        )),
      })
      .pipe(Effect.orDie)
  }),
)
