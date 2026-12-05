/** Request-local deduplication; durable history and permission evidence stay intact. */
import { createHash } from "node:crypto"
import { Message, type ToolResultPart } from "../../inference/schema/messages"
// Results that carry instructions or the agent's own plan stay in context.
const KEEP_TOOLS = new Set(["skill", "todowrite", "task", "question", "plan_enter", "plan_exit"])
const MIN_PRUNE_BYTES = 1024

const resultBytes = (part: ToolResultPart) =>
  part.result.type === "error" || (part.result.type === "content" && part.result.value.some((item: { readonly type: string }) => item.type !== "text"))
    ? 0
    : Buffer.byteLength(typeof part.result.value === "string" ? part.result.value : JSON.stringify(part.result.value) ?? "")

/**
 * Replaces older large tool results with a short note. Recent results (about a quarter of the
 * context window) stay intact. Older results are pruned in whole batches counted from the oldest,
 * so the request prefix only changes once per batch and provider prompt caches stay warm.
 */
function pruneToolResults(messages: readonly Message[], contextTokens: number | undefined) {
  const protect = Math.min(160_000, Math.max(16_000, contextTokens ?? 160_000))
  const batch = protect / 2
  const results = messages.flatMap((message, m) => message.content.flatMap((part, p) =>
    part.type === "tool-result" && !part.providerExecuted ? [{ m, p, part, bytes: resultBytes(part) }] : []))
  let recent = 0, boundary = results.length
  while (boundary > 0 && recent + results[boundary - 1]!.bytes <= protect) recent += results[--boundary]!.bytes
  const candidates = results.slice(0, boundary).filter((item) => item.bytes >= MIN_PRUNE_BYTES && !KEEP_TOOLS.has(item.part.name))
  const total = candidates.reduce((sum, item) => sum + item.bytes, 0)
  const limit = Math.floor(total / batch) * batch
  const pruned = new Map<number, Map<number, ToolResultPart>>()
  let cumulative = 0, removedBytes = 0
  for (const item of candidates) {
    if (cumulative + item.bytes > limit) break
    cumulative += item.bytes
    const value = `[Older ${item.part.name} result (${item.bytes} bytes) omitted to save context. Run the tool again if you need it.]`
    removedBytes += item.bytes - Buffer.byteLength(value)
    const parts = pruned.get(item.m) ?? new Map<number, ToolResultPart>()
    parts.set(item.p, { ...item.part, result: { type: "text", value } })
    pruned.set(item.m, parts)
  }
  if (pruned.size === 0) return { messages, prunedResults: 0, prunedBytes: 0 }
  return {
    messages: messages.map((message, m) => {
      const parts = pruned.get(m)
      return parts ? new Message({ ...message, content: message.content.map((part, p) => parts.get(p) ?? part) }) : message
    }),
    prunedResults: [...pruned.values()].reduce((sum, parts) => sum + parts.size, 0),
    prunedBytes: removedBytes,
  }
}

export function selectContext(messages: readonly Message[], options: { prune?: boolean; contextTokens?: number } = {}) {
  const calls = new Map<string, string>()
  const seen = new Map<string, string>()
  let duplicateReads = 0, removedBytes = 0
  const selected = messages.map((message) => {
    let changed = false
    const content = message.content.map((part) => {
      if (part.type === "tool-call" && part.name === "read" && !part.providerExecuted)
        calls.set(part.id, JSON.stringify(part.input))
      if (part.type !== "tool-result" || part.name !== "read" || part.providerExecuted ||
        part.result.type !== "text" || typeof part.result.value !== "string" || !calls.has(part.id)) return part
      const text = part.result.value
      if (Buffer.byteLength(text) < 1024) return part
      const hash = createHash("sha256").update(calls.get(part.id)!).update("\0").update(text).digest("hex")
      const previous = seen.get(hash)
      if (!previous) { seen.set(hash, part.id); return part }
      // The referenced full result is in this very request, not an external cache.
      const value = `[Identical read result to tool call ${previous}; sha256 ${hash}. Full content is retained above.]`
      duplicateReads++
      removedBytes += Buffer.byteLength(text) - Buffer.byteLength(value)
      changed = true
      return { ...part, result: { type: "text" as const, value } }
    })
    return changed ? new Message({ ...message, content }) : message
  })
  if (!options.prune) return { messages: selected, duplicateReads, removedBytes, prunedResults: 0 }
  const pruned = pruneToolResults(selected, options.contextTokens)
  return { messages: pruned.messages, duplicateReads, removedBytes: removedBytes + pruned.prunedBytes, prunedResults: pruned.prunedResults }
}
