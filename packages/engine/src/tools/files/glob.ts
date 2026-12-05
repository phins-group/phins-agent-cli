export * as GlobTool from "./glob"

import { ToolFailure } from "../../inference/api"
import { Effect, Layer, Schema } from "effect"
import path from "path"
import * as LocalPolicy from "../../security/launcher-policy"
import * as Delegation from "../../security/permissions/delegation"
import { FileSystem } from "../../workspace/files/service"
import { Location } from "../../workspace/location"
import { Ripgrep } from "../../workspace/search/ripgrep"
import { RelativePath } from "../../shared/schema"
import { PermissionPolicy } from "../../security/permissions/service"
import { Tool } from "../definition"
import { Tools } from "../registration"
import * as JobSearch from "../../jobs/search"

export const name = "glob"

export const Input = Schema.Struct({
  pattern: FileSystem.GlobInput.fields.pattern.annotate({
    description: 'Glob relative to the search directory. Use "*.ts" with path "src", or "src/*.ts" with no path.',
  }),
  path: RelativePath.pipe(Schema.optional).annotate({
    description: "Relative directory to search. Defaults to the active Location.",
  }),
  limit: FileSystem.GlobInput.fields.limit.annotate({
    description: "Maximum results to return",
  }),
})

export const Output = Schema.Array(FileSystem.Entry)
type ModelOutput = typeof Output.Encoded

/** Format raw search results into the concise line-oriented output models expect. */
export const toModelOutput = (output: ModelOutput, scoped: boolean) => {
  if (output.length) return output.map((item) => item.path).join("\n")
  return scoped
    ? "No files matched in the search directory. Interpret the pattern relative to path. Omit path for a project-relative pattern, or use read for a known file."
    : "No files found"
}

/** Glob leaf that defaults its filesystem root to the active Location. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const ripgrep = yield* Ripgrep.Service
    const location = yield* Location.Service
    const permission = yield* PermissionPolicy.Service

    yield* tools
      .register({
        [name]: Tool.withJobPermission(Tool.withOriginPermission(
          Tool.make({
            parallel: true,
            description:
              "Find files by glob pattern within the active Location. A search path changes the directory where the pattern is matched. Use limit to bound the result count.",
            input: Input,
            output: Output,
            toModelOutput: ({ input, output }) => [
              {
                type: "text",
                text: toModelOutput(
                  output.map((entry) => ({ ...entry, path: path.resolve(location.directory, entry.path) })),
                  input.path !== undefined && input.path !== ".",
                ),
              },
            ],
            execute: (input, context) =>
              Effect.gen(function* () {
                const jobTarget = yield* JobSearch.prepare(input.path)
                yield* permission.assert({
                  action: name,
                  resources: [input.pattern],
                  save: ["*"],
                  metadata: {
                    root: input.path ?? ".",
                    path: input.path,
                    limit: input.limit,
                    ...(jobTarget ? { jobSearch: jobTarget.absolute } : {}),
                  },
                  sessionID: context.sessionID,
                  agent: context.agent,
                  source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
                })
                if (jobTarget) return yield* JobSearch.glob(input)
                const cwd = path.resolve(location.directory, input.path ?? ".")
                yield* LocalPolicy.assertPath(location.directory, cwd)
                const explore = (yield* Delegation.Current)?.explore
                if (explore && !Delegation.explorePath(location.directory, cwd))
                  return yield* new ToolFailure({ message: "Explore searches only within the selected project" })
                return yield* ripgrep
                  .glob({
                    cwd,
                    pattern: input.pattern,
                    limit: Math.min(input.limit ?? Number.MAX_SAFE_INTEGER, explore ? 100 : Infinity),
                  })
                  .pipe(
                    Effect.map((result) =>
                      result.filter((entry) => {
                        const target = path.resolve(cwd, entry.path)
                        return explore ? Delegation.explorePath(location.directory, target)
                          : !LocalPolicy.enabled || LocalPolicy.permitted(location.directory, target)
                      }).map((entry) =>
                        FileSystem.Entry.make({
                          ...entry,
                          path: RelativePath.make(path.relative(location.directory, path.resolve(cwd, entry.path))),
                        }),
                      ),
                    ),
                  )
              }).pipe(
                Effect.mapError(() => new ToolFailure({ message: `Unable to find files matching ${input.pattern}` })),
              ),
          }),
        )),
      })
      .pipe(Effect.orDie)
  }),
)
