import { describe, expect } from "bun:test"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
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

const sessionID = SessionManager.ID.make("ses_python_env_test")
const root = await mkdtemp(path.join(tmpdir(), "phins-python-env-"))
const assertions: PermissionPolicy.AssertInput[] = []
const commands: { args: string[]; stdin?: string; env: Record<string, string> }[] = []
let deny = false

const permission = Layer.succeed(PermissionPolicy.Service, PermissionPolicy.Service.of({
  assert: (input) => Effect.suspend(() => {
    assertions.push(input)
    return deny ? Effect.fail(new PermissionPolicy.RejectedError()) : Effect.void
  }),
  ask: () => Effect.die("unused"),
  reply: () => Effect.die("unused"),
  get: () => Effect.die("unused"),
  forSession: () => Effect.die("unused"),
  list: () => Effect.die("unused"),
}))
const processes = Layer.mock(ProcessRunner.Service, {
  run: (command, options) => Effect.promise(async () => {
    const { args, options: spawn } = command as unknown as { args: string[]; options: { env: Record<string, string> } }
    commands.push({ args, stdin: options?.stdin as string | undefined, env: spawn.env })
    if (args[0] === "venv") {
      await mkdir(path.dirname(PythonEnvTool.interpreter(root)), { recursive: true })
      await writeFile(PythonEnvTool.interpreter(root), "")
    }
    const stdout = args[1] === "list" ? JSON.stringify([{ name: "tabulate", version: "0.10.0" }]) : ""
    return { command: "uv", exitCode: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), stdoutTruncated: false, stderrTruncated: false }
  }),
})
const place = Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(root) })))
const registry = ToolRegistry.defaultLayer.pipe(Layer.provide(permission))
const tool = PythonEnvTool.layer.pipe(Layer.provide(Layer.mergeAll(registry, permission, processes, place)))
const it = testEffect(Layer.mergeAll(registry, tool))

const call = (input: unknown) => Effect.gen(function* () {
  return yield* executeTool(yield* ToolRegistry.Service, {
    sessionID, ...toolIdentity,
    call: { type: "tool-call" as const, id: `call-${commands.length}-${assertions.length}`, name: PythonEnvTool.name, input },
  })
})

describe("PythonEnvTool", () => {
  it.effect("rejects URLs, options and paths before asking or running anything", () =>
    Effect.gen(function* () {
      for (const packages of [["https://evil.example/x.whl"], ["--index-url=http://x"], ["../pkg"], []])
        expect((yield* call({ action: "install", packages })).type).toBe("error")
      expect(assertions).toEqual([])
      expect(commands).toEqual([])
    }))

  it.effect("does not touch the environment when the user rejects the packages", () =>
    Effect.gen(function* () {
      deny = true
      const result = yield* call({ action: "install", packages: ["pandas"] })
      deny = false
      expect(result).toMatchObject({ type: "error" })
      expect(String((result as { value: unknown }).value)).toContain("not permitted")
      expect(assertions.at(-1)).toMatchObject({ action: "python_env", resources: ["pandas"] })
      expect(commands).toEqual([])
    }))

  it.effect("locks hashes, installs only wheels and passes no secrets to uv", () =>
    Effect.gen(function* () {
      process.env.NEBIUS_API_KEY = "secret-for-test"
      const result = yield* call({ action: "install", packages: ["tabulate", "tabulate"] })
      delete process.env.NEBIUS_API_KEY
      expect(result.type).toBe("text")
      expect(commands.map((c) => c.args.slice(0, 2).join(" "))).toEqual(["venv " + path.join(root, PythonEnvTool.directory), "pip compile", "pip install", "pip list"])
      const [, compile, install] = commands
      expect(compile!.args).toEqual(expect.arrayContaining(["--generate-hashes", "--only-binary", ":all:"]))
      expect(compile!.stdin).toBe("tabulate\n")
      expect(install!.args).toEqual(expect.arrayContaining(["--require-hashes", "--only-binary", ":all:"]))
      expect(commands.every((c) => !("NEBIUS_API_KEY" in c.env))).toBe(true)
    }).pipe(Effect.andThen(Effect.promise(async () =>
      expect(await readFile(path.join(root, PythonEnvTool.directory, "requirements.in"), "utf8")).toBe("tabulate\n")))))

  it.effect("keeps earlier packages in the locked set and reports the interpreter", () =>
    Effect.gen(function* () {
      commands.length = 0
      yield* call({ action: "install", packages: ["openpyxl==3.1.5"] })
      expect(commands.find((c) => c.args[1] === "compile")!.stdin).toBe("tabulate\nopenpyxl==3.1.5\n")
      const status = yield* call({ action: "status" })
      expect(JSON.stringify(status)).toContain(PythonEnvTool.interpreter(root).replaceAll("\\", "\\\\"))
      expect(JSON.stringify(status)).toContain("tabulate==0.10.0")
    }))
})
