import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import fs from "fs/promises"
import path from "path"
import { MemoryContext } from "../src/agents/context/memory"
import { SystemContext } from "../src/agents/context/system"
import { SystemContextRegistry } from "../src/agents/context/registry"
import { AbsolutePath } from "../src/shared/schema"
import { FileAccess } from "../src/workspace/files/access"
import { Location } from "../src/workspace/location"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty)

describe("MemoryContext", () => {
  it.live("adds the project memory index to the stable prompt and reports later changes", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(Effect.flatMap((tmp) => Effect.gen(function* () {
      const project = tmp.path
      const indexFile = path.join(project, MemoryContext.index)
      const load = SystemContextRegistry.Service.pipe(
        Effect.flatMap((service) => service.load()),
        Effect.provide(MemoryContext.layer.pipe(Layer.provideMerge(SystemContextRegistry.layer))),
        Effect.provide(FileAccess.defaultLayer),
        Effect.provide(Layer.succeed(Location.Service, Location.Service.of(location(
          { directory: AbsolutePath.make(project) }, { projectDirectory: AbsolutePath.make(project) })))),
      )

      // No index: nothing is added.
      expect((yield* SystemContext.initialize(yield* load)).baseline).toBe("")

      yield* Effect.promise(async () => {
        await fs.mkdir(path.dirname(indexFile), { recursive: true })
        await fs.writeFile(indexFile, "- [Reports in Vietnamese](reports.md) — user preference\n")
      })
      const initialized = yield* SystemContext.initialize(yield* load)
      expect(initialized.baseline).toContain("Project memory index")
      expect(initialized.baseline).toContain("Reports in Vietnamese")

      yield* Effect.promise(() => fs.writeFile(indexFile, "- [Uses pnpm](tooling.md) — project convention\n"))
      expect(yield* SystemContext.reconcile(yield* load, initialized.snapshot)).toMatchObject({
        text: expect.stringContaining("Uses pnpm"),
      })
    }))))

  it.live("truncates an oversized index so the prompt prefix stays small", () =>
    Effect.sync(() => {
      const rendered = MemoryContext.render("- line\n".repeat(2000))
      expect(Buffer.byteLength(rendered)).toBeLessThan(MemoryContext.MAX_INDEX_BYTES + 400)
      expect(rendered).toContain("Index truncated")
    }))
})
