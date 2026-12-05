import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { createHash } from "node:crypto"
import { Effect, Fiber, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/unstable/http"
import { SkillDiscovery } from "../src/agents/skills/discovery"
import { FileAccess } from "../src/workspace/files/access"
import { AppPaths } from "../src/runtime/paths"
import { tmpdir } from "./fixture/tmpdir"

const base = "https://skills.example.test/"
const text = "---\nname: review\ndescription: Review code\n---\nReview code"
const hash = createHash("sha256").update(text).digest("hex")
const index = JSON.stringify({ skills: [{ name: "review", files: [{ path: "SKILL.md", sha256: hash }, "references/guide.md"] }] })

function layer(cache: string, response: (url: string) => Effect.Effect<string>) {
  return SkillDiscovery.layer.pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, HttpClient.make((request) => response(request.url).pipe(
      Effect.map((body) => HttpClientResponse.fromWeb(request, new Response(body))),
    )))),
    Layer.provide(FileAccess.defaultLayer), Layer.provide(AppPaths.layerWith({ cache })),
  )
}

test("refresh cancellation removes only the incomplete snapshot and retains old bytes", async () => {
  await using tmp = await tmpdir()
  const started = Promise.withResolvers<void>()
  const old = path.join(tmp.path, "existing-cache.txt")
  await fs.writeFile(old, "old cache")
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const service = yield* SkillDiscovery.Service
    const running = yield* service.refresh!(base).pipe(Effect.forkChild)
    yield* Effect.promise(() => started.promise)
    yield* Fiber.interrupt(running)
  })).pipe(Effect.provide(layer(tmp.path, (url) => {
    if (url.endsWith("index.json")) return Effect.succeed(index)
    if (url.endsWith("SKILL.md")) return Effect.succeed(text)
    return Effect.sync(() => started.resolve()).pipe(Effect.andThen(Effect.never))
  }))))
  expect(await fs.readFile(old, "utf8")).toBe("old cache")
  expect(await fs.readdir(path.join(tmp.path, "skills", "snapshots"))).toEqual([])
})

test("concurrent refreshes serialize and publish separate complete snapshots", async () => {
  await using tmp = await tmpdir()
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  let reads = 0
  const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const service = yield* SkillDiscovery.Service
    const first = yield* service.refresh!(base).pipe(Effect.forkChild)
    yield* Effect.promise(() => entered.promise)
    const second = yield* service.refresh!(base).pipe(Effect.forkChild)
    yield* Effect.yieldNow
    expect(reads).toBe(1)
    release.resolve()
    return [yield* Fiber.join(first), yield* Fiber.join(second)]
  })).pipe(Effect.provide(layer(tmp.path, (url) => {
    if (url.endsWith("index.json")) return Effect.sync(() => { reads++; return index })
    if (url.endsWith("SKILL.md")) return Effect.succeed(text)
    return Effect.sync(() => entered.resolve()).pipe(Effect.andThen(Effect.promise(() => release.promise)), Effect.as("Guide"))
  }))))
  expect(reads).toBe(2)
  expect(result[0][0]).not.toBe(result[1][0])
  for (const directories of result) expect(await fs.readFile(path.join(directories[0], "SKILL.md"), "utf8")).toBe(text)
})
