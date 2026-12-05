export * as GrepTool from "./grep"

import { ToolFailure } from "../../inference/api"
import { Effect, Layer, Schema } from "effect"
import path from "path"
import * as LocalPolicy from "../../security/launcher-policy"
import * as Delegation from "../../security/permissions/delegation"
import { FileSystem } from "../../workspace/files/service"
import { FileAccess } from "../../workspace/files/access"
import { Location } from "../../workspace/location"
import { PermissionPolicy } from "../../security/permissions/service"
import { Ripgrep } from "../../workspace/search/ripgrep"
import { RelativePath } from "../../shared/schema"
import { Tool } from "../definition"
import { Tools } from "../registration"
import * as JobSearch from "../../jobs/search"

export const name = "grep"

export const Input = Schema.Struct({
  pattern: FileSystem.GrepInput.fields.pattern.annotate({
    description: "Regex pattern to search for in file contents",
  }),
  path: RelativePath.pipe(Schema.optional).annotate({
    description: "Relative directory to search. Defaults to the active Location.",
  }),
  include: FileSystem.GrepInput.fields.include.annotate({
    description: 'File glob to include in the search (for example, "*.js" or "*.{ts,tsx}")',
  }),
  limit: FileSystem.GrepInput.fields.limit.annotate({
    description: "Maximum matches to return",
  }),
})

export const Output = Schema.Array(FileSystem.Match)
type ModelOutput = typeof Output.Encoded

/** Format raw search matches into the familiar concise model output. */
export const toModelOutput = (output: ModelOutput) => {
  const lines = output.length === 0 ? ["No files found"] : [`Found ${output.length} matches`]
  let current = ""
  for (const match of output) {
    if (current !== match.entry.path) {
      if (current) lines.push("")
      current = match.entry.path
      lines.push(`${match.entry.path}:`)
    }
    lines.push(`  Line ${match.line}: ${match.text}`)
  }
  return lines.join("\n")
}

/** Grep leaf that defaults its filesystem root to the active Location. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const fs = yield* FileAccess.Service
    const ripgrep = yield* Ripgrep.Service
    const location = yield* Location.Service
    const permission = yield* PermissionPolicy.Service

    yield* tools
      .register({
        [name]: Tool.withJobPermission(Tool.withOriginPermission(
          Tool.make({
            parallel: true,
            description:
              "Search file contents by regular expression within the active Location or an absolute managed tool-output file. Use a path to narrow the search, include to filter files by glob, and limit to bound the match count. Returns concise file resources, line numbers, and bounded line previews.",
            input: Input,
            output: Output,
            toModelOutput: ({ output }) => [
              {
                type: "text",
                text: toModelOutput(
                  output.map((match) => ({
                    ...match,
                    entry: { ...match.entry, path: path.resolve(location.directory, match.entry.path) },
                  })),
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
                    root: ".",
                    path: input.path,
                    include: input.include,
                    limit: input.limit,
                    ...(jobTarget ? { jobSearch: jobTarget.absolute } : {}),
                  },
                  sessionID: context.sessionID,
                  agent: context.agent,
                  source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
                })
                if (jobTarget) return yield* JobSearch.grep(input, ripgrep)
                const target = path.resolve(location.directory, input.path ?? ".")
                yield* LocalPolicy.assertPath(location.directory, target)
                const explore = (yield* Delegation.Current)?.explore
                if (explore && !Delegation.explorePath(location.directory, target))
                  return yield* new ToolFailure({ message: "Explore searches only within the selected project" })
                const info = yield* fs.stat(target).pipe(Effect.catch(() => Effect.succeed(undefined)))
                if (explore && info?.type !== "Directory" && info?.type !== "File")
                  return yield* new ToolFailure({ message: "Explore requires a project file or directory" })
                const cwd = info?.type === "Directory" ? target : path.dirname(target)
                return yield* ripgrep
                  .grep({
                    cwd,
                    pattern: input.pattern,
                    file: info?.type === "File" ? path.basename(target) : undefined,
                    include: input.include,
                    limit: Math.min(input.limit ?? Number.MAX_SAFE_INTEGER, explore ? 100 : Infinity),
                  })
                  .pipe(
                    Effect.map((result) =>
                      result.filter((match) => {
                        const target = path.resolve(cwd, match.entry.path)
                        return explore ? Delegation.explorePath(location.directory, target)
                          : !LocalPolicy.enabled || LocalPolicy.permitted(location.directory, target)
                      }).map((match) =>
                        FileSystem.Match.make({
                          ...match,
                          entry: FileSystem.Entry.make({
                            ...match.entry,
                            path: RelativePath.make(
                              path.relative(
                                location.directory,
                                path.resolve(cwd, match.entry.path),
                              ),
                            ),
                          }),
                        }),
                      ),
                    ),
                  )
              }).pipe(Effect.mapError(() => new ToolFailure({ message: `Unable to grep for ${input.pattern}` }))),
          }),
        )),
      })
      .pipe(Effect.orDie)
  }),
)
