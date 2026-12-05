import { describe, expect } from "bun:test"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Layer } from "effect"
import { ProcessRunner } from "../src/execution/process/runner"
import { PermissionPolicy } from "../src/security/permissions/service"
import { SessionManager } from "../src/sessions/service"
import { ToolRegistry } from "../src/tools/registry"
import { PythonEnvTool } from "../src/tools/python-env"
import { AbsolutePath } from "../src/shared/schema"
import { Location } from "../src/workspace/location"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"
import { executeTool, toolIdentity } from "./lib/tool"

// Real uv and PyPI: the CI runners that set this switch have uv installed and network access.
const enabled = process.env.PHINS_TEST_REAL_UV === "1"
const root = await mkdtemp(path.join(tmpdir(), "phins-python-uv-"))
const permission = Layer.succeed(PermissionPolicy.Service, PermissionPolicy.Service.of({
  assert: () => Effect.void,
  ask: () => Effect.die("unused"),
  reply: () => Effect.die("unused"),
  get: () => Effect.die("unused"),
  forSession: () => Effect.die("unused"),
  list: () => Effect.die("unused"),
}))
const place = Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(root) })))
const registry = ToolRegistry.defaultLayer.pipe(Layer.provide(permission))
const tool = PythonEnvTool.layer.pipe(Layer.provide(Layer.mergeAll(registry, permission, ProcessRunner.defaultLayer, place)))
const it = testEffect(Layer.mergeAll(registry, tool))

describe("PythonEnvTool with real uv", () => {
  (enabled ? it.effect : it.effect.skip)("creates the project environment, installs a hash-locked wheel and runs it", () =>
    Effect.gen(function* () {
      const result = yield* executeTool(yield* ToolRegistry.Service, {
        sessionID: SessionManager.ID.make("ses_python_uv_test"), ...toolIdentity,
        call: { type: "tool-call" as const, id: "call-uv", name: PythonEnvTool.name, input: { action: "install", packages: ["six==1.17.0"] } },
      })
      expect(result.type, JSON.stringify(result)).toBe("text")
      expect(JSON.stringify(result)).toContain("six==1.17.0")
      const run = Bun.spawnSync([PythonEnvTool.interpreter(root), "-c", "import six; print(six.__version__)"], { stdout: "pipe", stderr: "pipe" })
      expect(run.stdout.toString().trim(), run.stderr.toString()).toBe("1.17.0")
    }), 300_000)
})
