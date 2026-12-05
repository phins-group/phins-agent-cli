import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { AgentRegistry } from "../src/agents/registry"
import { SkillDiscovery } from "../src/agents/skills/discovery"
import { SkillRegistry } from "../src/agents/skills/registry"
import { AgentPlugin } from "../src/extensions/agents"
import { SkillPlugin } from "../src/extensions/skills"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { MemoryContext } from "../src/agents/context/memory"
import { SystemContext } from "../src/agents/context/system"
import { SystemContextRegistry } from "../src/agents/context/registry"
import { SessionCompaction } from "../src/sessions/context/compaction"
import { LLM } from "../src/inference/api"
import * as OpenAIChat from "../src/inference/protocols/openai-chat"
import * as RunBudget from "../src/sessions/run/budget"
import { Config } from "../src/settings/config"
import { ConfigCompaction } from "../src/settings/compaction"
import { AbsolutePath } from "../src/shared/schema"
import { FileAccess } from "../src/workspace/files/access"
import { Location } from "../src/workspace/location"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"
import { agentHost, host } from "./plugin/host"

// Launcher policy is read once at import, so the managed case runs in a child process.
const managed = process.env.PHINS_SAFE_MODE === "1"

describe("launcher-managed agent defaults", () => {
  test.skipIf(managed)("local launches prune older tool results by default", () => {
    expect(SessionCompaction.make({ events: {} as never, llm: {} as never, config: [] }).prune).toBe(true)
  })

  test.skipIf(managed)("Orbit-style launches keep build and the existing skill catalog", () => {
    const child = Bun.spawnSync([process.execPath, "test", import.meta.path], {
      cwd: import.meta.dir,
      env: { ...process.env, PHINS_SAFE_MODE: "1" },
      stdout: "pipe",
      stderr: "pipe",
    })
    const output = child.stdout.toString() + child.stderr.toString()
    expect(output).toContain(" 3 pass")
    expect(child.exitCode).toBe(0)
  })

  const it = testEffect(
    SkillRegistry.layer.pipe(
      Layer.provide(FileAccess.defaultLayer),
      Layer.provide(SkillDiscovery.defaultLayer),
      Layer.provideMerge(AgentRegistry.locationLayer),
    ),
  )
  ;(managed ? it.effect : it.effect.skip)("managed: build stays default and general skills stay off", () =>
    Effect.gen(function* () {
      const agent = yield* AgentRegistry.Service
      const skill = yield* SkillRegistry.Service
      yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(agent) })).pipe(
        Effect.provideService(
          Location.Service,
          Location.Service.of(location({ directory: AbsolutePath.make("/project") })),
        ),
      )
      yield* SkillPlugin.Plugin.effect(host({ skill: { ...skill, reload: skill.reload } }))

      expect((yield* agent.default())?.id).toBe(AgentRegistry.defaultID)
      expect(yield* agent.get(AgentPlugin.generalID)).toBeDefined()
      expect((yield* skill.list()).map((item) => item.name)).toEqual(["customize-phins"])
      // Orbit keeps full tool results unless it opts in to pruning.
      const compaction = (config: Config.Entry[]) =>
        SessionCompaction.make({ events: {} as never, llm: {} as never, config })
      expect(compaction([]).prune).toBe(false)
      expect(compaction([new Config.Document({ type: "document", info: new Config.Info({
        compaction: new ConfigCompaction.Info({ prune: true }) }) })]).prune).toBe(true)
    }),
  )

  ;(managed ? it.effect : it.effect.skip)("managed: the project memory index stays out of the prompt", () =>
    Effect.gen(function* () {
      const project = yield* Effect.promise(() => mkdtemp(path.join(tmpdir(), "phins-managed-memory-")))
      yield* Effect.promise(async () => {
        await mkdir(path.join(project, ".phins", "memory"), { recursive: true })
        await writeFile(path.join(project, MemoryContext.index), "- [Note](note.md) — hook\n")
      })
      const context = yield* SystemContextRegistry.Service.pipe(
        Effect.flatMap((service) => service.load()),
        Effect.provide(MemoryContext.layer.pipe(Layer.provideMerge(SystemContextRegistry.layer))),
        Effect.provide(FileAccess.defaultLayer),
        Effect.provide(Layer.succeed(Location.Service, Location.Service.of(location(
          { directory: AbsolutePath.make(project) }, { projectDirectory: AbsolutePath.make(project) })))),
      )
      expect((yield* SystemContext.initialize(context)).baseline).toBe("")
    }),
  )

  ;(managed ? it.effect : it.effect.skip)("managed: a fixed context does not shrink the request's output limit", () =>
    Effect.sync(() => {
      const request = LLM.request({
        model: OpenAIChat.route.with({ endpoint: { baseURL: "https://provider.test/v1" } }).model({ id: "m" }),
        prompt: "hi", generation: { maxTokens: 8_192 },
      })
      expect(RunBudget.createRunBudget({ max_context_tokens: 20_000 }).limitRequest(request).generation?.maxTokens).toBe(8_192)
    }),
  )
})

