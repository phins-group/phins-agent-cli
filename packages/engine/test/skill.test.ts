import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AgentRegistry } from "../src/agents/registry"
import { FileAccess } from "../src/workspace/files/access"
import { AbsolutePath } from "../src/shared/schema"
import { SkillRegistry } from "../src/agents/skills/registry"
import { SkillDiscovery } from "../src/agents/skills/discovery"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const urls = new Map<string, AbsolutePath[]>()
let pulls = 0
const discovery = Layer.succeed(
  SkillDiscovery.Service,
  SkillDiscovery.Service.of({
    pull: (url) => {
      pulls++
      return Effect.succeed(urls.get(url) ?? [])
    },
  }),
)
const it = testEffect(
  SkillRegistry.layer.pipe(
    Layer.provide(discovery),
    Layer.provide(FileAccess.defaultLayer),
    Layer.provideMerge(AgentRegistry.locationLayer),
  ),
)

function write(directory: string, name: string, description: string) {
  return fs.writeFile(
    path.join(directory, name, "SKILL.md"),
    `---
name: ${name}
description: ${description}
---
# ${name}`,
  )
}

describe("SkillV2", () => {
  it.live("inspection reports malformed skills and inventories scripts without executing them", () =>
    Effect.acquireRelease(Effect.promise(() => tmpdir()), (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]())).pipe(
      Effect.flatMap((tmp) => Effect.gen(function* () {
        const root = path.join(tmp.path, "bad")
        yield* Effect.promise(async () => {
          await fs.mkdir(path.join(root, "scripts"), { recursive: true })
          await fs.writeFile(path.join(root, "SKILL.md"), "---\nname: [\n---\nBad")
          await fs.writeFile(path.join(root, "scripts", "unsafe.sh"), `touch ${tmp.path}/executed`)
        })
        const service = yield* SkillRegistry.Service
        yield* service.transform((draft) => draft.source({ type: "directory", path: AbsolutePath.make(tmp.path) }))
        const items = yield* service.inspect!()
        expect(items).toHaveLength(1)
        expect(items[0].inspection).toMatchObject({ status: "invalid", executable: false, files: ["SKILL.md", "scripts/unsafe.sh"] })
        expect(yield* service.list()).toEqual([])
        expect(yield* Effect.promise(() => fs.access(path.join(tmp.path, "executed")).then(() => true, () => false))).toBe(false)
      })),
    ),
  )

  it.live("cold remote inspection does not fetch and remote failures preserve the active cache", () =>
    Effect.acquireRelease(Effect.promise(() => tmpdir()), (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]())).pipe(
      Effect.flatMap((tmp) => Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.mkdir(path.join(tmp.path, "review"))
          await write(tmp.path, "review", "Old")
        })
        const service = yield* SkillRegistry.Service
        const source = { type: "url" as const, url: "https://example.test/private/?token=hidden" }
        urls.set(source.url, [AbsolutePath.make(tmp.path)])
        pulls = 0
        yield* service.transform((draft) => draft.source(source))
        const cold = yield* service.inspect!()
        expect(pulls).toBe(0)
        expect(JSON.stringify(cold)).not.toContain("hidden")
        expect(cold[0].inspection?.sourceID).toBe(SkillRegistry.sourceID(source))
        const before = yield* service.list()
        expect(pulls).toBe(1)
        yield* service.refresh!(SkillRegistry.sourceID(source)).pipe(Effect.flip)
        expect(yield* service.list()).toEqual(before)
        yield* service.refresh!("not-configured").pipe(Effect.flip)
        expect(yield* service.list()).toEqual(before)
      })),
    ),
  )
  it.live("registers sources and resolves later source precedence", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const first = path.join(tmp.path, "first")
          const second = path.join(tmp.path, "second")
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(first, "review"), { recursive: true })
            await fs.mkdir(path.join(second, "review"), { recursive: true })
            await write(first, "review", "First")
            await write(second, "review", "Second")
            await fs.writeFile(path.join(first, "foo.md"), "---\nslash: true\n---\n# foo")
          })

          const skill = yield* SkillRegistry.Service
          yield* skill.transform((editor) => {
            editor.source({ type: "directory", path: AbsolutePath.make(first) })
            editor.source({ type: "directory", path: AbsolutePath.make(first) })
            editor.source({ type: "directory", path: AbsolutePath.make(second) })
            expect(editor.list()).toEqual([
              { type: "directory", path: AbsolutePath.make(first) },
              { type: "directory", path: AbsolutePath.make(second) },
            ])
          })

          expect(yield* skill.sources()).toEqual([
            { type: "directory", path: AbsolutePath.make(first) },
            { type: "directory", path: AbsolutePath.make(second) },
          ])
          expect(yield* skill.list()).toEqual([
            SkillRegistry.Info.make({
              name: "foo",
              slash: true,
              location: AbsolutePath.make(path.join(first, "foo.md")),
              content: "# foo",
            }),
            {
              name: "review",
              description: "Second",
              location: AbsolutePath.make(path.join(second, "review", "SKILL.md")),
              content: "# review",
            },
          ])
          const inspected = yield* skill.inspect!()
          const reviews = inspected.filter((item) => item.name === "review")
          expect(reviews).toHaveLength(2)
          expect(reviews[0].inspection?.active).toBe(false)
          expect(reviews[1].inspection?.active).toBe(true)
          expect(reviews[1].inspection?.shadowed).toBe(1)
          expect(reviews.map((item) => item.inspection?.priority)).toEqual([1, 2])
          yield* Effect.promise(() => write(second, "review", "Updated"))
          expect((yield* skill.list()).find((item) => item.name === "review")?.description).toBe("Second")
          yield* skill.reload()
          expect((yield* skill.list()).find((item) => item.name === "review")?.description).toBe("Updated")
        }),
      ),
    ),
  )

  it.live("loads URL sources and filters skills for agents", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(tmp.path, "deploy"), { recursive: true })
            await write(tmp.path, "deploy", "Deploy production")
          })
          pulls = 0
          urls.set("https://example.test/skills/", [AbsolutePath.make(tmp.path)])

          const agents = yield* AgentRegistry.Service
          yield* agents.transform((editor) =>
            editor.update(AgentRegistry.ID.make("reviewer"), (agent) => {
              agent.permissions.push({ action: "skill", resource: "deploy", effect: "deny" })
            }),
          )

          const skill = yield* SkillRegistry.Service
          yield* skill.transform((editor) => editor.source({ type: "url", url: "https://example.test/skills/" }))

          expect((yield* skill.list()).map((item) => item.name)).toEqual(["deploy"])
          expect((yield* skill.list()).map((item) => item.name)).toEqual(["deploy"])
          expect(pulls).toBe(1)
          expect(SkillRegistry.available(yield* skill.list(), (yield* agents.get(AgentRegistry.ID.make("reviewer")))!)).toEqual([])
        }),
      ),
    ),
  )
})
