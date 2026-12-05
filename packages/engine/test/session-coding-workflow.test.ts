import { expect, test } from "bun:test"
import { Active, make, wrap } from "../src/sessions/run/coding-workflow"
import { Effect } from "effect"
const read = { name: "read", input: { path: "src/a.ts" } }
const plan = { name: "todowrite", input: {} }
const edit = { name: "edit", input: { path: "src/a.ts" } }
const check = { name: "bash", input: { command: "node --test" } }
const okay = { type: "json" as const, value: {} }
const testResult = (exitCode: number) => ({ type: "json" as const, value: { exitCode } })
function ready(max = 3) {
  const flow = make(["node --test"], max)
  flow.observe(read, okay)
  flow.observe(plan, { type: "json", value: { todos: [{ content: "Fix bug and validate", status: "in_progress" }] } })
  flow.observe(check, testResult(1))
  return flow
}
test("mutation requires successful inspection, actionable plan and actual baseline", () => {
  const flow = make(["node --test"])
  expect(flow.before(edit)).toContain("Read")
  flow.observe(read, { type: "error", value: "denied" })
  expect(flow.before(edit)).toContain("Read")
  flow.observe(read, okay)
  expect(flow.before(edit)).toContain("todowrite")
  flow.observe(plan, { type: "json", value: { todos: [] } })
  expect(flow.before(edit)).toContain("todowrite")
  flow.observe(plan, { type: "json", value: { todos: [{ content: "Repair" }] } })
  expect(flow.before(edit)).toContain("baseline")
  flow.observe(check, { type: "json", value: { output: "all tests passed" } })
  expect(flow.before(edit)).toContain("baseline")
  flow.observe(check, testResult(1))
  expect(flow.before(edit)).toBeUndefined()
})

test("a Folder without reviewed commands still requires inspection and a plan", () => {
  const flow = make([], 3, undefined, true, true)
  expect(flow.before(edit)).toContain("Read")
  flow.observe(read, okay)
  expect(flow.before(edit)).toContain("todowrite")
  flow.observe(plan, { type: "json", value: { todos: [{ content: "Repair" }] } })
  expect(flow.before(edit)).toBeUndefined()
  flow.observe(edit, okay)
  expect(() => flow.finish()).not.toThrow()
  expect(flow.summary().testStatus).toBe("not-passed")
})
test("failed edit is not a mutation; failures permit only bounded corrections", () => {
  const flow = ready(1)
  flow.observe(edit, { type: "error", value: "denied" })
  expect(flow.summary().mutationEpoch).toBe(0)
  flow.observe(edit, okay)
  flow.observe(check, testResult(1))
  expect(flow.before(edit)).toBeUndefined()
  flow.observe(edit, okay)
  flow.observe(check, testResult(1))
  expect(flow.before(edit)).toContain("exhausted")
})
test("passing checks become stale after an edit and never imply independent verification", () => {
  const flow = ready()
  flow.observe(edit, okay)
  flow.observe(check, testResult(0))
  expect(flow.summary().testStatus).toBe("passed-in-agent-loop")
  expect(flow.summary().verification).toBe("requires-independent-receipt")
  flow.observe(edit, okay)
  expect(flow.summary().testStatus).toBe("not-passed")
  expect(flow.summary().changedFiles).toEqual(["src/a.ts"])
})
test("automatic checks use the reviewed commands and run once per eligible state", () => {
  const typecheck = { name: "bash", input: { command: "npx tsc --noEmit" } }
  const flow = make([check.input.command, typecheck.input.command])
  expect(flow.takeBaselines(edit)).toEqual([])
  flow.observe(read, okay)
  flow.observe(plan, { type: "json", value: { todos: [{ content: "Repair" }] } })
  expect(flow.takeBaselines(edit)).toEqual([check.input.command, typecheck.input.command])
  expect(flow.takeBaselines(edit)).toEqual([])
  expect(flow.requestMissingChecks()).toBeUndefined()
  flow.observe(check, testResult(1))
  flow.observe(typecheck, testResult(0))
  expect(flow.before(edit)).toBeUndefined()

  flow.observe(edit, okay)
  flow.observe(typecheck, testResult(0))
  expect(flow.requestMissingChecks()).toEqual([check.input.command])
  flow.observe(check, testResult(1))
  expect(flow.requestMissingChecks()).toBeUndefined()
  expect(() => flow.finish()).toThrow("without passing")

  flow.observe(edit, okay)
  expect(flow.requestMissingChecks()).toEqual([check.input.command, typecheck.input.command])
  flow.observe(check, testResult(0))
  flow.observe(typecheck, testResult(0))
  expect(() => flow.finish()).not.toThrow()
})
test("one multi-file patch invalidates checks once and persists every changed resource", () => {
  const flow = ready(1)
  const patch = { name: "apply_patch", input: { patchText: "fixture" } }
  flow.observe(check, testResult(0))
  flow.observe(patch, { type: "text", value: "Applied patch sequentially" }, {
    applied: [{ type: "add", resource: "src/b.ts" }, { type: "update", resource: "src/a.ts" },
      { type: "delete", resource: "src/old.ts" }],
  })
  const restored = make(["node --test"], 1, JSON.parse(JSON.stringify(flow.snapshot())))
  expect(restored.summary()).toMatchObject({ mutationEpoch: 1, correctionAttempts: 0, testStatus: "not-passed" })
  expect(restored.summary().changedFiles.sort()).toEqual(["src/a.ts", "src/b.ts", "src/old.ts"])
  expect(() => restored.finish()).toThrow("without passing")
  restored.observe(check, testResult(0))
  expect(() => restored.finish()).not.toThrow()
})
test("unapproved commands and timeout cannot satisfy the test gate", () => {
  const flow = ready()
  flow.observe(edit, okay)
  flow.observe({ name: "bash", input: { command: "echo passed" } }, testResult(0))
  flow.observe(check, { type: "json", value: { exitCode: 0, timedOut: true } })
  expect(flow.summary().testStatus).toBe("not-passed")
  expect(() => make(["node --test"], Infinity)).toThrow()
})

test("a timed-out rerun invalidates a pass of the same reviewed check", () => {
  const flow = ready()
  flow.observe(edit, okay)
  flow.observe(check, testResult(0))
  expect(() => flow.finish()).not.toThrow()

  flow.observe(check, { type: "text", value: "Command timed out" }, { timedOut: true })
  expect(flow.summary()).toMatchObject({ testStatus: "not-passed", passedChecks: [] })
  expect(() => flow.finish()).toThrow("without passing")

  flow.observe(check, testResult(0))
  expect(() => flow.finish()).not.toThrow()
})

test("structured tool settlement is used and forged completion fails", () => {
  const flow = make(["node --test"])
  flow.observe(read, { type: "text", value: "source text" }, {})
  flow.observe(plan, { type: "text", value: "human display" }, { todos: [{ content: "Fix" }] })
  flow.observe(check, { type: "text", value: "real compiler error" }, { exitCode: 1 })
  expect(flow.before(edit)).toBeUndefined()
  flow.observe(edit, okay)
  expect(() => flow.finish()).toThrow("without passing")
  flow.observe(check, testResult(1))
  flow.observe(edit, okay)
  expect(flow.summary().correctionAttempts).toBe(1)
  flow.observe(check, testResult(0))
  expect(() => flow.finish()).not.toThrow()
})

test("stale exact edits require a fresh read before another mutation", () => {
  const flow = ready()
  flow.observe(edit, { type: "error", value: "Could not find oldString in the file. It must match exactly." })
  expect(flow.before(edit)).toContain("Read")
  flow.observe(read, okay)
  expect(flow.before(edit)).toBeUndefined()
  flow.observe(edit, { type: "error", value: "File changed after permission approval. Read it again before editing." })
  expect(flow.before(edit)).toContain("Read")
})

test("stale edits require rereading their target without blocking another inspected file", () => {
  const flow = ready()
  const readOther = { name: "read", input: { path: "src/b.ts" } }
  const editOther = { name: "edit", input: { path: "src/b.ts" } }
  flow.observe(readOther, okay)
  flow.observe(edit, { type: "error", value: "Could not find oldString in the file. It must match exactly." })

  expect(flow.before(editOther)).toBeUndefined()
  flow.observe(readOther, okay)
  expect(flow.before(edit)).toContain("a.ts")
  const restored = make(["node --test"], 3, JSON.parse(JSON.stringify(flow.snapshot())))
  expect(restored.before(editOther)).toBeUndefined()
  expect(restored.before(edit)).toContain("a.ts")
  expect(restored.before({ name: "apply_patch", input: { patchText: "fixture" } })).toContain("a.ts")
  restored.observe({ name: "read", input: { path: "./src/a.ts" } }, okay)
  expect(restored.before(edit)).toBeUndefined()
})

test("serialized coding progress retains baselines, failed rounds and the correction bound", () => {
  const first = ready(1)
  first.observe(edit, okay)
  first.observe(check, testResult(1))
  const resumed = make(["node --test"], 1, JSON.parse(JSON.stringify(first.snapshot())))
  expect(resumed.summary()).toEqual(first.summary())
  expect(resumed.before(edit)).toBeUndefined()
  resumed.observe(edit, okay)
  resumed.observe(check, testResult(1))
  const reopened = make(["node --test"], 1, resumed.snapshot())
  expect(reopened.before(edit)).toContain("exhausted")
  expect(reopened.summary()).toMatchObject({ mutationEpoch: 2, failedRounds: 2, correctionAttempts: 1 })
  expect(() => reopened.finish()).toThrow("without passing")
  expect(() => make(["different"], 1, resumed.snapshot())).toThrow("checkpoint")
  expect(() => make(["node --test"], 0, resumed.snapshot())).toThrow("checkpoint")
  expect(() => make(["node --test"], 1, { ...resumed.snapshot(), epoch: Infinity })).toThrow()
})

test("runner wrapping retains a supplied durable workflow and its finish gate", async () => {
  const workflow = ready()
  workflow.observe(edit, okay)
  const work = wrap(Active.pipe(Effect.map((active) => active?.summary())), workflow)
  expect((await Effect.runPromiseExit(work))._tag).toBe("Failure")
  workflow.observe(check, testResult(0))
  expect(await Effect.runPromise(work)).toEqual(workflow.summary())
})
