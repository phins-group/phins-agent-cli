export * as PythonEnvTool from "./python-env"

import path from "node:path"
import { Effect, Layer, Schema } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { ToolFailure } from "../inference/api"
import { ProcessRunner } from "../execution/process/runner"
import { PermissionPolicy } from "../security/permissions/service"
import * as LocalPolicy from "../security/launcher-policy"
import { Location } from "../workspace/location"
import { Tool } from "./definition"
import { Tools } from "./registration"

export const name = "python_env"
/** Project-local environment; uv writes a `.gitignore` into it. */
export const directory = path.join(".phins", "python")
// Package name, optional extras and an optional exact version. No URLs, paths or options.
const SPEC = /^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9._,-]+\])?(==[A-Za-z0-9.*+!_-]+)?$/
const TIMEOUT = "10 minutes"

const Input = Schema.Struct({
  action: Schema.Literals(["status", "install"]),
  packages: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: "For install: 1-20 PyPI package names, optionally pinned as name==version.",
  }),
})

export const interpreter = (root: string) =>
  path.join(root, directory, process.platform === "win32" ? "Scripts/python.exe" : "bin/python")

// The child gets only what uv needs: never provider keys or other secrets from this process.
const environment = () => Object.fromEntries(
  ["PATH", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "SystemRoot", "TMPDIR", "TEMP", "TMP", "UV_CACHE_DIR"]
    .flatMap((key) => process.env[key] === undefined ? [] : [[key, process.env[key]!]]),
)

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    // Launcher-managed runs (Orbit) prepare runtimes on the launcher side.
    if (LocalPolicy.enabled) return
    const tools = yield* Tools.Service
    const location = yield* Location.Service
    const permission = yield* PermissionPolicy.Service
    const processes = yield* ProcessRunner.Service
    const root = location.directory
    const env = path.join(root, directory)

    const run = (args: string[], stdin?: string) =>
      processes.run(ChildProcess.make("uv", args, { cwd: root, env: environment(), extendEnv: false }), {
        timeout: TIMEOUT, stdin, maxOutputBytes: 256 * 1024, maxErrorBytes: 64 * 1024,
      }).pipe(
        Effect.mapError(() => new ToolFailure({
          message: "uv is not available. Ask the user to install uv (https://docs.astral.sh/uv/) and try again.",
        })),
        Effect.flatMap((result) => result.exitCode === 0
          ? Effect.succeed(result.stdout.toString())
          : Effect.fail(new ToolFailure({ message: `uv ${args[0]} ${args[1] ?? ""} failed:\n${result.stderr.toString().slice(-4000)}` }))),
      )
    const exists = (file: string) => Effect.promise(() => Bun.file(file).exists())
    const installed = Effect.gen(function* () {
      if (!(yield* exists(interpreter(root)))) return []
      const listed = JSON.parse(yield* run(["pip", "list", "--python", interpreter(root), "--format", "json"])) as { name: string; version: string }[]
      return listed.map((item) => `${item.name}==${item.version}`)
    })

    yield* tools.register({
      [name]: Tool.make({
        description:
          `Prepare a project-local Python environment in ${directory} for analysis scripts. ` +
          "status reports the interpreter path and installed packages. install adds PyPI packages after user approval: " +
          "versions are locked with PyPI-published sha256 hashes, downloads are hash-verified, and only prebuilt wheels are accepted " +
          "(no package build scripts run). Run scripts afterwards with the reported interpreter. Prefer the standard library when it suffices.",
        input: Input,
        output: Schema.Struct({
          interpreter: Schema.String,
          ready: Schema.Boolean,
          packages: Schema.Array(Schema.String),
        }),
        execute: (input, context) => Effect.gen(function* () {
          if (input.action === "install") {
            const packages = [...new Set(input.packages ?? [])]
            if (packages.length < 1 || packages.length > 20 || !packages.every((item) => SPEC.test(item)))
              return yield* new ToolFailure({ message: "install takes 1-20 package names, optionally pinned as name==version" })
            yield* permission.assert({
              action: name,
              resources: packages,
              save: packages,
              metadata: { packages },
              sessionID: context.sessionID,
              agent: context.agent,
              source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
            })
            if (!(yield* exists(interpreter(root)))) yield* run(["venv", env, "--quiet"])
            // Requested packages accumulate so a later install keeps earlier ones in the locked set.
            const requested = path.join(env, "requirements.in")
            const previous = (yield* exists(requested)) ? (yield* Effect.promise(() => Bun.file(requested).text())).split("\n").filter(Boolean) : []
            const all = [...new Set([...previous, ...packages])]
            const lock = path.join(env, "requirements.lock")
            yield* run(["pip", "compile", "-", "--generate-hashes", "--only-binary", ":all:", "--python", interpreter(root), "--quiet", "-o", lock], all.join("\n") + "\n")
            yield* run(["pip", "install", "--require-hashes", "--only-binary", ":all:", "--python", interpreter(root), "--quiet", "-r", lock])
            yield* Effect.promise(() => Bun.write(requested, all.join("\n") + "\n"))
          }
          return { interpreter: interpreter(root), ready: yield* exists(interpreter(root)), packages: yield* installed }
        }).pipe(Effect.mapError((error) =>
          error instanceof ToolFailure ? error : new ToolFailure({
            message: `Package installation was not permitted${error.message ? `: ${error.message}` : ""}. Continue without these packages or ask the user.`,
          }))),
        toModelOutput: ({ output }) => [{
          type: "text",
          text: output.ready
            ? `Python environment ready. Run scripts with: ${output.interpreter}\nInstalled: ${output.packages.join(", ") || "(none)"}`
            : `No project Python environment yet. Use action "install" with the packages the analysis needs.`,
        }],
      }),
    }).pipe(Effect.orDie)
  }),
)
