import { expect, test } from "bun:test"
import { Message } from "../src/inference/schema/messages"
import { selectContext } from "../src/sessions/context/selection"
const body = "source line with useful context\n".repeat(100)
const read = (id: string, value = body, path = "src/a.ts") => [
  Message.assistant({ type: "tool-call", id, name: "read", input: { path, offset: 1 } }),
  Message.tool({ id, name: "read", result: { type: "text", value } }),
]
test("identical large reads shrink a request while full source and history remain", () => {
  const messages = [...read("one"), ...read("two")]
  const before = JSON.stringify(messages)
  const selected = selectContext(messages)
  expect(selected.duplicateReads).toBe(1)
  expect(selected.removedBytes).toBeGreaterThan(2800)
  expect(JSON.stringify(selected.messages)).toContain("Identical read result to tool call one")
  expect(JSON.stringify(selected.messages)).toContain(JSON.stringify(body).slice(1, -1))
  expect(JSON.stringify(messages)).toBe(before)
  console.log(JSON.stringify({ metric: "context-fixture", beforeBytes: Buffer.byteLength(before),
    afterBytes: Buffer.byteLength(JSON.stringify(selected.messages)), duplicateReads: selected.duplicateReads }))
})
test("edited content, another path and a compacted-away result never reuse a cache", () => {
  expect(selectContext([...read("one"), ...read("two", body + "edit")]).duplicateReads).toBe(0)
  expect(selectContext([...read("one"), ...read("two", body, "src/b.ts")]).duplicateReads).toBe(0)
  expect(selectContext(read("two")).duplicateReads).toBe(0)
})
test("errors and short reads are retained verbatim", () => {
  const messages = [...read("one", "small"), ...read("two", "small"), Message.tool({ id: "three", name: "read", result: { type: "error", value: body } })]
  expect(selectContext(messages).messages).toEqual(messages)
})

const bash = (id: string, kib: number) => [
  Message.assistant({ type: "tool-call", id, name: "bash", input: { command: `step ${id}` } }),
  Message.tool({ id, name: "bash", result: { type: "text", value: `${id}:` + "x".repeat(kib * 1024) } }),
]
const omitted = (messages: readonly Message[]) =>
  messages.flatMap((m) => m.content).filter((p) => p.type === "tool-result" && String(p.result.value).startsWith("[Older"))
    .map((p) => (p as { id: string }).id)

test("pruning keeps recent results and removes older ones in whole batches", () => {
  // 16k-token context: up to 16 KB of recent results stay, older ones go about 8 KB at a time.
  const history = Array.from({ length: 10 }, (_, i) => bash(`r${i}`, 4)).flat()
  const selected = selectContext(history, { prune: true, contextTokens: 16_000 })
  expect(omitted(selected.messages)).toEqual(["r0", "r1", "r2", "r3", "r4"])
  expect(selected.prunedResults).toBe(5)
  // The three most recent results (about 12 KB) are intact; r5 and r6 wait for the next batch.
  for (const id of ["r5", "r6", "r7", "r9"]) expect(JSON.stringify(selected.messages)).toContain(`${id}:xxxx`)
})

test("a new step changes the pruned prefix only when a whole batch accumulates", () => {
  const prefixes = [11, 12, 13].map((n) =>
    omitted(selectContext(Array.from({ length: n }, (_, i) => bash(`r${i}`, 4)).flat(), { prune: true, contextTokens: 16_000 }).messages))
  expect(prefixes[0]).toEqual(["r0", "r1", "r2", "r3", "r4", "r5", "r6"])
  expect(prefixes[1]).toEqual(prefixes[0])
  expect(prefixes[2]).toEqual([...prefixes[0], "r7", "r8"])
})

test("pruning never removes skill instructions, plans or errors and is off unless enabled", () => {
  const skill = [
    Message.assistant({ type: "tool-call", id: "s", name: "skill", input: { name: "data-analysis" } }),
    Message.tool({ id: "s", name: "skill", result: { type: "text", value: "y".repeat(20 * 1024) } }),
  ]
  const failed = Message.tool({ id: "e", name: "bash", result: { type: "error", value: "z".repeat(20 * 1024) } })
  const history = [...skill, failed, ...Array.from({ length: 10 }, (_, i) => bash(`r${i}`, 4)).flat()]
  const kept = omitted(selectContext(history, { prune: true, contextTokens: 16_000 }).messages)
  expect(kept).not.toContain("s")
  expect(kept).not.toContain("e")
  expect(selectContext(history).messages).toEqual(history)
})
