import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import { Deferred, Effect, Fiber } from "effect"
import { Database } from "../../src/storage/database"
import { EventBus } from "../../src/runtime/events/bus"
import { Location } from "../../src/workspace/location"
import { AbsolutePath } from "../../src/shared/schema"
import { SessionManager } from "../../src/sessions/service"
import { SessionExecution } from "../../src/sessions/run/execution"
import { SessionRuntimeLocal } from "../../src/sessions/runtime"
import { Prompt } from "../../src/contracts/session/prompt"
import { SessionRunState } from "../../src/sessions/run/state"
import { AgentRegistry } from "../../src/agents/registry"

const delegationCases = ["complete", "stop", "ceiling", "budget", "nested", "limit",
  "serial-search", "parallel-search", "parallel-v2", "parallel-stop", "parallel-policy"] as const
let mode: typeof delegationCases[number] = "complete"
let parentCalls = 0,
  childCalls = 0
const ready = Deferred.makeUnsafe<void>()
const parallelReady = Deferred.makeUnsafe<void>()
let active = 0, peak = 0
const caps: number[] = []
const seen = new Map<string, number>()
const markers = ["ALPHA_OWNER", "BETA_POLICY", "GAMMA_ENTRY", "DELTA_HOOK"]
let serialMs = 0
let parallelMs = 0

function reply(calls: readonly { name: string; input: object }[], text = "") {
  const events = [
    { choices: [{ delta: { role: "assistant" } }] },
    { choices: [{ delta: calls.length ? {
      tool_calls: calls.map(({ name, input }, index) => ({ index, id: `fixture_${index}`,
        type: "function", function: { name, arguments: JSON.stringify(input) } })),
    } : { content: text } }] },
    { choices: [{ delta: {}, finish_reason: calls.length ? "tool_calls" : "stop" }] },
    { choices: [], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } },
  ]
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } })
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request, server) {
    const body = (await request.json()) as {
      messages: Array<{ role: string; content: unknown }>
      tools: Array<{ function: { name: string } }>
      max_tokens?: number
    }
    if (mode === "serial-search" || mode.startsWith("parallel-")) {
      const input = body.messages.find(message => message.role === "user" &&
        typeof message.content === "string" && message.content.startsWith("SEARCH_BRANCH_"))?.content
      if (mode === "parallel-v2") caps.push(body.max_tokens!)
      if (typeof input !== "string") {
        parentCalls++
        assert.equal(body.tools.some(tool => tool.function.name === "explore"), mode !== "serial-search")
        const searches = markers.map((_, index) => ({
          description: `Inspect branch ${index}`, prompt: `SEARCH_BRANCH_${index}`,
        }))
        return parentCalls === 1
          ? reply(mode === "serial-search"
            ? searches.map(search => ({ name: "task", input: { ...search, subagent_type: "explore" } }))
            : [{ name: "explore", input: { searches } }])
          : reply([], "ALL_BRANCHES_REPORTED")
      }
      childCalls++
      const calls = seen.get(input) ?? 0
      seen.set(input, calls + 1)
      if (mode !== "serial-search")
        assert.deepEqual(body.tools.map(tool => tool.function.name).sort(), ["glob", "grep", "read"])
      if (mode === "parallel-stop") {
        server.timeout(request, 0)
        if (childCalls === 2) Deferred.doneUnsafe(parallelReady, Effect.void)
        return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } })
      }
      peak = Math.max(peak, ++active)
      await Bun.sleep(150)
      active--
      const index = Number(input.slice("SEARCH_BRANCH_".length))
      if (calls === 0) return reply([
        { name: "read", input: { path: `branch-${index}.txt` } },
        ...(mode === "parallel-policy" ? [
          { name: "bash", input: { command: "touch forbidden-child-write" } },
          { name: "glob", input: { pattern: "**/*", path: "outside" } },
          { name: "grep", input: { pattern: "PRIVATE", path: "outside" } },
          { name: "read", input: { path: "../outside/secret.txt" } },
          { name: "task", input: { subagent_type: "general", description: "Nested", prompt: "Nested" } },
        ] : []),
      ])
      const history = JSON.stringify(body.messages)
      assert.ok(history.includes(markers[index]!))
      if (mode === "parallel-policy") {
        assert.ok(!history.includes("PRIVATE_OUTSIDE_MARKER"))
        assert.ok(!history.includes("secret.txt\n"))
        assert.ok(history.includes("Tool is not available for permission-constrained execution"))
      }
      return reply([], markers[index])
    }
    const child = body.messages.some(
      (message) =>
        message.role === "user" &&
        typeof message.content === "string" &&
        message.content.startsWith("CHILD_TASK_PROMPT"),
    )
    if (child) childCalls++
    else parentCalls++
    if (child && mode === "stop") {
      server.timeout(request, 0)
      Deferred.doneUnsafe(ready, Effect.void)
      return new Response(new ReadableStream(), {
        headers: { "content-type": "text/event-stream" },
      })
    }
    const task =
      (!child && parentCalls <= (mode === "limit" ? 5 : 1)) ||
      (child && mode === "nested" && childCalls === 1)
    const shell = child && mode === "ceiling" && childCalls === 1
    const call = task
      ? {
          name: "task",
          arguments: JSON.stringify({
            description: `Inspect local fixture ${parentCalls}`,
            prompt: `CHILD_TASK_PROMPT ${parentCalls}`,
            subagent_type: "general",
          }),
        }
      : shell
        ? {
            name: "bash",
            arguments: JSON.stringify({
              command: "touch forbidden-child-write",
            }),
          }
        : undefined
    const chunks = [
      { delta: { role: "assistant" }, finish_reason: null },
      {
        delta: call
          ? {
              tool_calls: [
                {
                  index: 0,
                  id: task ? "delegate" : "forbidden",
                  type: "function",
                  function: call,
                },
              ],
            }
          : { content: child ? "CHILD_TASK_RESULT" : "PARENT_TASK_RESULT" },
        finish_reason: null,
      },
      { delta: {}, finish_reason: call ? "tool_calls" : "stop" },
    ]
    return new Response(
      chunks
        .map(
          (choice) =>
            `data: ${JSON.stringify({ id: "fixture", choices: [choice] })}\n\n`,
        )
        .join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    )
  },
})
try {
  for (const name of delegationCases) {
    mode = name
    const batch = name === "serial-search" || name.startsWith("parallel-")
    parentCalls = childCalls = 0
    active = peak = 0
    caps.length = 0
    seen.clear()
    const directory = path.join(process.cwd(), name)
    await fs.mkdir(directory)
    if (batch) {
      for (const [index, marker] of markers.entries())
        await fs.writeFile(path.join(directory, `branch-${index}.txt`), marker)
      if (name === "parallel-policy") {
        const outside = path.join(process.cwd(), "outside")
        await fs.mkdir(outside)
        await fs.writeFile(path.join(outside, "secret.txt"), "PRIVATE_OUTSIDE_MARKER")
        await fs.symlink(outside, path.join(directory, "outside"), "dir")
      }
    }
    await fs.writeFile(
      path.join(directory, "phins.json"),
      JSON.stringify({
        model: "fixture/fixture",
        snapshots: false,
        run_budget: name === "parallel-v2" ? { max_model_calls: 10, max_output_tokens_total: 52 }
          : { max_turns: name === "budget" ? 2 : 10 },
        experimental: name.startsWith("parallel-") ? { parallel_explore: true } : undefined,
        providers: {
          fixture: {
            api: {
              type: "aisdk",
              package: "@ai-sdk/openai-compatible",
              url: `${server.url}v1`,
            },
            models: {
              fixture: {
                capabilities: {
                  tools: true,
                  input: ["text"],
                  output: ["text"],
                },
                limit: { context: 100000, output: 256 },
              },
            },
          },
        },
      }),
    )
    await Effect.gen(function* () {
      const sessions = yield* SessionManager.Service
      const execution = yield* SessionExecution.Service
      const { db } = yield* Database.Service
      const session = yield* sessions.create({
        location: Location.Ref.make({
          directory: AbsolutePath.make(directory),
        }),
        agent: name === "ceiling" ? AgentRegistry.ID.make("plan") : undefined,
      })
      yield* sessions.prompt({
        sessionID: session.id,
        prompt: Prompt.make({ text: "Delegate fixture task" }),
        resume: false,
      })
      const started = performance.now()
      const run = yield* execution.resume(session.id).pipe(Effect.forkChild)
      if (name === "stop") {
        yield* Deferred.await(ready).pipe(Effect.timeout("10 seconds"))
        yield* execution.interrupt(session.id)
      }
      if (name === "parallel-stop") {
        yield* Deferred.await(parallelReady).pipe(Effect.timeout("10 seconds"))
        yield* execution.interrupt(session.id)
      }
      yield* Fiber.await(run)
      const elapsed = Math.round(performance.now() - started)
      const all = yield* sessions.list({
        directory: AbsolutePath.make(directory),
      })
      const children = all.filter((item) => item.parentID === session.id)
      if (batch) {
        assert.equal(children.length, name === "parallel-stop" ? 2 : 4)
        assert.equal(all.filter(item => item.parentID).length, children.length)
        const stopped = name === "parallel-stop"
        for (const child of children) {
          assert.equal((yield* SessionRunState.load(db, child.id).pipe(Effect.orDie))?.status, stopped ? "interrupted" : "idle")
          assert.equal(child.id.startsWith("ses_explore_"), name !== "serial-search")
        }
        assert.equal((yield* SessionRunState.load(db, session.id).pipe(Effect.orDie))?.status, stopped ? "interrupted" : "idle")
        if (stopped) assert.equal(childCalls, 2)
        else {
          const result = JSON.stringify(yield* sessions.messages({ sessionID: session.id }))
          for (const marker of markers) assert.ok(result.includes(marker), `missing ${marker}`)
          assert.equal(childCalls, 8)
          assert.equal(parentCalls, 2)
          assert.equal(peak, name === "serial-search" || name === "parallel-v2" ? 1 : 2)
        }
        if (name === "serial-search") serialMs = elapsed
        if (name === "parallel-search") parallelMs = elapsed
        if (name === "parallel-v2") assert.deepEqual(caps, [52,47,42,37,32,27,22,17,12,7])
        if (name === "parallel-policy") {
          assert.equal((yield* Effect.exit(execution.shell({
            sessionID: children[0]!.id,
            command: "touch forbidden-child-write",
          })))._tag, "Failure")
          assert.equal(yield* Effect.promise(() => Bun.file(path.join(directory, "forbidden-child-write")).exists()), false)
          yield* sessions.prompt({
            sessionID: children[0]!.id,
            prompt: Prompt.make({ text: "Resume a concluded Explore branch" }),
            resume: false,
          })
          yield* Effect.exit(execution.resume(children[0]!.id))
          assert.equal(childCalls, 8)
        }
        yield* execution.awaitIdle.pipe(Effect.timeout("1 second"))
        return
      }
      assert.equal(
        children.length,
        name === "limit" ? 4 : 1,
        `${name}: bounded canonical children`,
      )
      assert.equal(
        all.filter((item) => item.parentID).length,
        children.length,
        "Delegation cannot recursively create grandchildren",
      )
      const child = children[0]!
      const childState = yield* SessionRunState.load(db, child.id).pipe(
        Effect.orDie,
      )
      const parentState = yield* SessionRunState.load(db, session.id).pipe(
        Effect.orDie,
      )
      if (name === "stop") {
        assert.equal(childState?.status, "interrupted")
        assert.equal(parentState?.status, "interrupted")
      } else {
        assert.equal(childState?.status, "idle")
        const messages = yield* sessions.messages({ sessionID: child.id })
        assert.ok(JSON.stringify(messages).includes("CHILD_TASK_RESULT"))
        assert.equal(
          parentState?.status,
          name === "budget" ? "terminal-failure" : "idle",
        )
      }
      if (name === "ceiling")
        assert.equal(
          yield* Effect.promise(() =>
            Bun.file(path.join(directory, "forbidden-child-write")).exists(),
          ),
          false,
        )
      if (name === "budget")
        assert.equal(
          parentCalls + childCalls,
          2,
          "child consumes the parent's run budget",
        )
      yield* execution.awaitIdle.pipe(Effect.timeout("1 second"))
    }).pipe(
      Effect.provide(SessionRuntimeLocal.defaultLayer),
      Effect.provide(Database.defaultLayer),
      Effect.provide(EventBus.defaultLayer),
      Effect.scoped,
      Effect.runPromise,
    )
  }
  console.log(
    "subtasks: canonical history, permission ceiling, Stop and shared budget passed",
  )
  console.log(JSON.stringify({ fixture: "independent-searches", serialMs, parallelMs, serialPeak: 1, parallelPeak: 2, verified: 4 }))
} finally {
  server.stop(true)
}
