import path from "node:path"
import { Option, Schema } from "effect"
import type { SessionMessage } from "../contracts/session/message"

const SourceLine = Schema.Struct({
  path: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4096), Schema.isPattern(/^[^\p{Cc}]+$/u)),
  line: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  text: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2000)),
})
type SourceLine = typeof SourceLine.Type
type AssistantTool = typeof SessionMessage.AssistantTool.Encoded
const Sources = Schema.Array(SourceLine).check(Schema.isMaxLength(32))
const decodeDraft = Schema.decodeUnknownOption(Schema.Struct({
  current: Sources,
  target: Sources,
  proposal: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(2000)))),
  timeout: Schema.optional(Schema.NullOr(Schema.Struct({
    callerMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    targetSeconds: Schema.Finite,
  }))),
}))

function parseDraft(answer: string) {
  if (answer.length > 32_000) return undefined
  const trimmed = answer.trim()
  const fenced = /^```(?:json)?\s*\n([\s\S]*)\n```$/i.exec(trimmed)
  try {
    return Option.getOrUndefined(decodeDraft(JSON.parse(fenced?.[1] ?? trimmed)))
  } catch {
    return undefined
  }
}

function projectPath(directory: string, value: string) {
  const relative = path.relative(directory, path.resolve(directory, value))
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return
  return relative.split(path.sep).join("/")
}

function readPages(directory: string, tools: readonly AssistantTool[]) {
  const pages = new Map<string, { offset: number; lines: string[] }[]>()
  for (const { name, provider, state, time } of tools) {
    if (name !== "read" || provider?.executed || state.status !== "completed" || time.pruned || state.outputPaths?.length)
      continue
    const { path: inputPath } = state.input
    const { content, encoding, type, offset } = state.structured
    if (typeof inputPath !== "string" || typeof content !== "string") continue
    const file = projectPath(directory, inputPath)
    if (!file) continue
    const start = encoding === "utf8" ? 1 : offset
    if (encoding !== "utf8" && type !== "text-page") continue
    if (typeof start !== "number" || start < 1 || !Number.isSafeInteger(start)) continue
    const page = { offset: start, lines: content.split("\n") }
    const previous = pages.get(file)
    if (previous) previous.push(page)
    else pages.set(file, [page])
  }
  return pages
}

/** Check the model's quoted lines against local reads from this request. */
export function assessChangeImpact(answer: string, directory: string, tools: readonly AssistantTool[]) {
  const draft = parseDraft(answer)
  if (!draft) return { status: "unverified", reason: "invalid-report", current: [], target: [] } as const
  const pages = readPages(directory, tools)
  const match = (refs: readonly SourceLine[]) => refs.flatMap((ref) => {
    const file = projectPath(directory, ref.path)
    const text = ref.text.trim()
    if (!file || !text || !pages.get(file)?.some((page) => page.lines[ref.line - page.offset]?.trim() === text))
      return []
    return [{ path: file, line: ref.line, text }]
  })
  const current = match(draft.current)
  const target = match(draft.target)
  const sources = { current, target }
  if (current.length !== draft.current.length || target.length !== draft.target.length)
    return { ...sources, status: "unverified", reason: "unread-citation" } as const
  if (!current.length)
    return { ...sources, status: "unverified", reason: "missing-current-source" } as const
  if (target.every((source) => current.some((item) => item.path === source.path && item.line === source.line)))
    return { ...sources, status: "unverified", reason: "missing-target-source" } as const
  if (draft.timeout) {
    const { callerMs, targetSeconds } = draft.timeout
    const expectedSeconds = callerMs / 1000
    const timeout = { callerMs, targetSeconds, expectedSeconds }
    if (targetSeconds !== expectedSeconds)
      return { ...sources, timeout, status: "unverified", reason: "timeout-mismatch" } as const
    return { ...sources, timeout, status: "sources-matched" } as const
  }
  return { ...sources, proposal: draft.proposal ?? undefined, status: "sources-matched" } as const
}

export type ImpactAssessment = ReturnType<typeof assessChangeImpact>
