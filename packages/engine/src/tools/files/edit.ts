/**
 * Model-facing edit leaf. Relative paths resolve within the active
 * Location. Absolute paths inside that Location are accepted, while explicit
 * absolute external paths retain mutation capability through a separate
 * external_directory approval before edit approval.
 */
export * as EditTool from "./edit"

import { ToolFailure } from "../../inference/api"
import { Effect, Layer, Schema } from "effect"
import { FileMutation } from "../../workspace/files/mutation"
import { FileAccess } from "../../workspace/files/access"
import { LocationMutation } from "../../workspace/mutations"
import { PermissionPolicy } from "../../security/permissions/service"
import { Tool } from "../definition"
import { Tools } from "../registration"
import * as JobFiles from "../../jobs/files"

export const name = "edit"

export const Input = Schema.Struct({
  path: Schema.String.annotate({
    description:
      "File path to edit. Relative paths resolve within the active Location. Absolute paths inside that Location are accepted; external absolute paths require external_directory approval.",
  }),
  oldString: Schema.String.annotate({ description: "Exact text to replace" }),
  newString: Schema.String.annotate({ description: "Replacement text, which must differ from oldString" }),
  replaceAll: Schema.Boolean.pipe(Schema.optional).annotate({
    description: "Replace all exact occurrences of oldString (default false)",
  }),
})

export const Output = Schema.Struct({
  operation: Schema.Literal("write"),
  target: Schema.String,
  resource: Schema.String,
  existed: Schema.Boolean,
  replacements: Schema.Number,
  matchStrategy: Schema.Literals(["line-trimmed", "indentation", "block-anchor"]).pipe(Schema.optional),
})
export type Output = typeof Output.Type

const normalizeLineEndings = (text: string) => text.replaceAll("\r\n", "\n")
const detectLineEnding = (text: string): "\n" | "\r\n" => (text.includes("\r\n") ? "\r\n" : "\n")
const convertToLineEnding = (text: string, ending: "\n" | "\r\n") =>
  ending === "\n" ? normalizeLineEndings(text) : normalizeLineEndings(text).replaceAll("\n", "\r\n")

const splitBom = (text: string) =>
  text.startsWith("\uFEFF") ? { bom: true, text: text.slice(1) } : { bom: false, text }
const joinBom = (text: string, bom: boolean) => (bom ? `\uFEFF${text}` : text)
const decodeUtf8 = (content: Uint8Array) => {
  const bom = content[0] === 0xef && content[1] === 0xbb && content[2] === 0xbf
  return { bom, content, text: new TextDecoder().decode(bom ? content.slice(3) : content) }
}

const countOccurrences = (content: string, search: string) => {
  if (search === "") return content.length + 1
  let count = 0
  let offset = 0
  while ((offset = content.indexOf(search, offset)) !== -1) {
    count++
    offset += search.length
  }
  return count
}

const previewLines = (value: string, prefix: "+" | "-") => {
  const lines = normalizeLineEndings(value).split("\n")
  const shown = lines.slice(0, 6).map((line) => `${prefix}${line.length > 240 ? `${line.slice(0, 240)}...` : line}`)
  if (lines.length > shown.length) shown.push(`${prefix}...`)
  return shown
}

export const toModelOutput = (output: Output, oldString: string, newString: string) =>
  [
    `Edited file successfully: ${output.resource}`,
    `Replacements: ${output.replacements}`,
    ...(output.matchStrategy ? [`Fuzzy match used: ${output.matchStrategy}.`] : []),
    "```diff",
    ...previewLines(oldString, "-"),
    ...previewLines(newString, "+"),
    "```",
  ].join("\n")

export function findEdit(content: string, search: string, replacement: string, ending: string) {
  const lines = content.split(ending)
  const wanted = search.split(ending)
  const newLines = replacement.split(ending)
  const terminated = search.endsWith(ending) && replacement.endsWith(ending)
  if (terminated) { wanted.pop(); newLines.pop() }
  const indent = (line: string) => /^[\t ]*/.exec(line)![0]
  const linesWithoutBase = (block: string[]) => {
    const base = block.filter(line => line.trim()).reduce<string | undefined>((shortest, line) => {
      const prefix = indent(line)
      return shortest === undefined || prefix.length < shortest.length ? prefix : shortest
    }, undefined) ?? ""
    return block.map(line => line.trim() && line.startsWith(base) ? line.slice(base.length) : line.trimEnd())
  }
  const trim = (block: string[]) => block.map(line => line.trim()).join("\n")
  const anchored = wanted.filter(line => line.trim())
  if (!anchored.length || !wanted[0]?.trim() || !wanted.at(-1)?.trim()) return
  for (const strategy of ["line-trimmed", "indentation", "block-anchor"] as const) {
    if (strategy === "block-anchor" && anchored.length < 3) continue
    const expected = strategy === "indentation" ? linesWithoutBase(wanted).join("\n")
      : strategy === "block-anchor" ? trim(anchored) : wanted.map(line => line.trimEnd()).join("\n")
    let start = -1, size = 0
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]!.trim() !== wanted[0]!.trim()) continue
      let end = i + wanted.length
      if (strategy === "block-anchor") {
        let nonempty = 0
        end = i
        while (end < lines.length && end - i < wanted.length + 8 && nonempty < anchored.length) {
          if (lines[end++]!.trim()) nonempty++
        }
      }
      if (end > lines.length) continue
      if (terminated && end === lines.length) continue
      const block = lines.slice(i, end)
      const actual = strategy === "indentation" ? linesWithoutBase(block).join("\n")
        : strategy === "block-anchor" ? trim(block.filter(line => line.trim())) : block.map(line => line.trimEnd()).join("\n")
      if (actual !== expected) continue
      if (start !== -1) return "ambiguous" as const
      start = i
      size = end - i
    }
    if (start === -1) continue
    const from = indent(wanted[0]!)
    const to = indent(lines[start]!)
    const adjusted = newLines.map(line => line.trim() && line.startsWith(from) ? to + line.slice(from.length) : line)
    return { strategy, content: [...lines.slice(0, start), ...adjusted, ...lines.slice(start + size)].join(ending) }
  }
}

function nearbyLines(content: string, search: string) {
  const target = new Set((search.slice(0, 240).split("\n", 1)[0]?.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []))
  if (!target.size) return ""
  let best = 0, selected = -1
  const lines = normalizeLineEndings(content).split("\n")
  for (const [index, line] of lines.entries()) {
    const words = new Set(line.slice(0, 240).toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [])
    const shared = [...words].filter(word => target.has(word)).length
    const score = shared / Math.max(words.size, target.size)
    if (score > best) { best = score; selected = index }
  }
  if (selected < 0) return ""
  const start = Math.max(0, selected - 1)
  return "\nNearby file content (read again before editing):\n" + lines.slice(start, selected + 2)
    .map((line, offset) => `${start + offset + 1}: ${JSON.stringify(line.slice(0, 160))}`).join("\n")
}

// Formatting is an explicit tool with separate command approval.
// TODO: Publish watcher/file-edit events after V2 watcher integration exists.
// TODO: Add snapshots / undo after design exists.

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const mutation = yield* LocationMutation.Service
    const files = yield* FileMutation.Service
    const fs = yield* FileAccess.Service
    const permission = yield* PermissionPolicy.Service

    yield* tools
      .register({
        [name]: Tool.withJobPermission(Tool.withOriginPermission(
          Tool.withPermission(
            Tool.make({
              description:
                "Replace text in one file. Read the file first and provide unique surrounding context. Exact text has priority; a unique whole-line whitespace or anchored block match may be used if exact text is missing. replaceAll applies to exact text only. Read again after a mismatch. External absolute paths require external_directory approval before edit approval.",
              input: Input,
              output: Output,
              toModelOutput: ({ input, output }) => [
                { type: "text", text: toModelOutput(output, input.oldString, input.newString) },
              ],
              execute: (input, context) => {
                const unableToEdit = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                  effect.pipe(
                    Effect.mapError((error) =>
                      error instanceof FileMutation.StaleContentError
                        ? new ToolFailure({
                            message: "File changed after permission approval. Read it again before editing.",
                          })
                        : new ToolFailure({ message: `Unable to edit ${input.path}` }),
                    ),
                  )

                return Effect.gen(function* () {
                  const permissionSource = {
                    type: "tool" as const,
                    messageID: context.assistantMessageID,
                    callID: context.toolCallID,
                  }
                  if (input.oldString === input.newString) {
                    return yield* new ToolFailure({
                      message: "No changes to apply: oldString and newString are identical.",
                    })
                  }
                  if (input.oldString === "") {
                    return yield* new ToolFailure({
                      message: "oldString must not be empty. Use write to create or overwrite a file.",
                    })
                  }

                  const jobTarget = yield* JobFiles.check(input.path, true)
                  const target = yield* unableToEdit(mutation.resolve({ path: input.path, kind: "file" }))
                  const external = target.externalDirectory
                  if (external && !jobTarget) {
                    yield* unableToEdit(
                      permission.assert({
                        ...LocationMutation.externalDirectoryPermission(external),
                        sessionID: context.sessionID,
                        agent: context.agent,
                        source: permissionSource,
                      }),
                    )
                  }

                  yield* unableToEdit(
                    permission.assert({
                      action: "edit",
                      resources: [target.resource],
                      save: ["*"],
                      sessionID: context.sessionID,
                      agent: context.agent,
                      source: permissionSource,
                      ...(jobTarget ? { metadata: { jobTarget: target.canonical } } : {}),
                    }),
                  )
                  yield* JobFiles.check(input.path, false)
                  const source = decodeUtf8(yield* unableToEdit(fs.readFile(target.canonical)))
                  const ending = detectLineEnding(source.text)
                  const oldString = convertToLineEnding(input.oldString, ending)
                  const newString = convertToLineEnding(input.newString, ending)
                  const exact = countOccurrences(source.text, oldString)
                  const fuzzy = exact === 0 && !input.replaceAll ? findEdit(source.text, oldString, newString, ending) : undefined
                  if (exact === 0 && (!fuzzy || fuzzy === "ambiguous")) {
                    const nearby = fuzzy === "ambiguous" || external || jobTarget ? "" : nearbyLines(source.text, oldString)
                    const hint = !nearby ? "" : yield* permission.assert({
                      action: "read", resources: [target.resource], save: [], sessionID: context.sessionID,
                      agent: context.agent, source: permissionSource,
                    }).pipe(Effect.as(true), Effect.catch(() => Effect.succeed(false)),
                      Effect.map(allowed => allowed ? nearby : ""))
                    return yield* new ToolFailure({
                      message: fuzzy === "ambiguous"
                        ? "Could not find oldString uniquely. Multiple fuzzy matches; read the file and provide more context."
                        : "Could not find oldString in the file. Read the file and copy its current text exactly." + hint,
                    })
                  }
                  if (exact > 1 && input.replaceAll !== true) {
                    return yield* new ToolFailure({
                      message:
                        "Found multiple exact matches for oldString. Provide more surrounding context or set replaceAll to true.",
                    })
                  }

                  const matched = fuzzy && fuzzy !== "ambiguous" ? fuzzy : undefined
                  const replaced = matched?.content ?? (input.replaceAll === true
                    ? source.text.replaceAll(oldString, () => newString)
                    : source.text.replace(oldString, () => newString))
                  if (replaced === source.text) return yield* new ToolFailure({ message: "No changes to apply after matching file content." })
                  const next = splitBom(replaced)
                  yield* JobFiles.check(input.path, true)
                  yield* JobFiles.startMutation
                  const result = yield* unableToEdit(
                    files.writeIfUnchanged({
                      target,
                      expected: source.content,
                      content: joinBom(next.text, source.bom || next.bom),
                    }),
                  )
                  return { ...result, replacements: matched ? 1 : exact,
                    ...(matched ? { matchStrategy: matched.strategy } : {}) } satisfies Output
                })
              },
            }),
            "edit",
          ),
        )),
      })
      .pipe(Effect.orDie)
  }),
)
