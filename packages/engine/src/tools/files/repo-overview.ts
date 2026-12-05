export * as RepoOverviewTool from "./repo-overview"

import path from "node:path"
import { constants } from "node:fs"
import { open, realpath } from "node:fs/promises"
import { Effect, Layer, Schema } from "effect"
import { ToolFailure } from "../../inference/api"
import * as LocalPolicy from "../../security/launcher-policy"
import { PermissionPolicy } from "../../security/permissions/service"
import { FileAccess } from "../../workspace/files/access"
import { Location } from "../../workspace/location"
import { Ripgrep } from "../../workspace/search/ripgrep"
import { Tool } from "../definition"
import { Tools } from "../registration"

export const name = "repo_overview"
const manifest = /^(?:package\.json|pnpm-workspace\.yaml|deno\.jsonc?|pyproject\.toml|Cargo\.toml|go\.mod|Gemfile|composer\.json|pom\.xml|build\.gradle(?:\.kts)?|[^/]+\.(?:csproj|sln))$/
const entrypoint = /^(?:main|index|app|server|cli|lib|mod|__main__)\.(?:[cm]?[jt]sx?|py|rs|go|rb|java|cs|kt)$/
const sourceFile = /\.(?:[cm]?[jt]sx?|py|rs|go|rb|java|cs|kt)$/
const declaration = /^(?:export\s+(?:default\s+)?)?(?:pub(?:\([^)]*\))?\s+|public\s+)?(?:async\s+)?(?:function\*?|class|interface|type|struct|enum|trait|def|fn|func)\s+([A-Za-z_$][\w$]*)\b/
const maxFiles = 96
const maxSymbolFiles = 12
const prefixBytes = 8 * 1024

const Input = Schema.Struct({
  path: Schema.String.pipe(Schema.optional),
  symbols: Schema.Boolean.pipe(Schema.optional),
})
const SymbolEntry = Schema.Struct({ path: Schema.String, names: Schema.Array(Schema.String) })
const Output = Schema.Struct({
  directories: Schema.Array(Schema.String),
  manifests: Schema.Array(Schema.String),
  entrypoints: Schema.Array(Schema.String),
  files: Schema.Array(Schema.String),
  symbols: Schema.Array(SymbolEntry),
  truncated: Schema.Boolean,
})

export function topSymbols(source: string): readonly string[] {
  return [...new Set(source.split(/\r?\n/).flatMap(line => declaration.exec(line)?.[1] ?? []))].slice(0, 8)
}

export const layer = Layer.effectDiscard(Effect.gen(function* () {
  if (!LocalPolicy.localProjectEditing) return
  const tools = yield* Tools.Service
  const policy = yield* PermissionPolicy.Service
  const location = yield* Location.Service
  const fs = yield* FileAccess.Service
  const search = yield* Ripgrep.Service
  const cached = new Map<string, { stamp: string; names: readonly string[] }>()

  yield* tools.register({
    [name]: Tool.withOriginPermission(Tool.make({
      parallel: true,
      description: "Map a project-relative directory into a bounded list of files, manifests and likely entry points. With symbols=true, read a bounded prefix of explicitly allowed source files for top-level declarations.",
      input: Input,
      output: Output,
      execute: (input, context) => Effect.gen(function* () {
        const root = yield* fs.realPath(location.directory)
        const directory = yield* fs.realPath(path.resolve(root, input.path ?? "."))
        yield* LocalPolicy.assertPath(root, directory)
        const request = {
          sessionID: context.sessionID, agent: context.agent,
          source: { type: "tool" as const, messageID: context.assistantMessageID, callID: context.toolCallID },
        }
        const resource = path.relative(root, directory) || "."
        yield* policy.assert({ ...request, action: name, resources: [resource], save: [resource] })
        const entries = yield* search.glob({ cwd: directory, pattern: "**/*", limit: maxFiles + 1 })
        const files = entries.slice(0, maxFiles).map(entry => path.resolve(directory, entry.path))
          .filter(file => LocalPolicy.permitted(root, file))
          .map(file => path.relative(root, file).split(path.sep).join("/")).sort()
        const directories = [...new Set(files.map(file => path.posix.dirname(file)).filter(dir => dir !== "."))].slice(0, 32)
        const manifests = files.filter(file => manifest.test(path.basename(file)))
        const entrypoints = files.filter(file => entrypoint.test(path.basename(file)))
        const candidates = input.symbols ? [...new Set([...entrypoints, ...files.filter(file => sourceFile.test(file))])]
          .slice(0, maxSymbolFiles) : []
        if (candidates.length)
          yield* policy.assert({ ...request, action: "read", resources: candidates, save: candidates })
        const symbols = yield* Effect.forEach(candidates, relative => Effect.tryPromise({
          try: async () => {
            const target = path.resolve(root, relative)
            if (!LocalPolicy.permitted(root, target) || await realpath(target) !== target)
              return { path: relative, names: [] }
            const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
            try {
              const info = await handle.stat()
              if (!info.isFile() || info.nlink !== 1) return { path: relative, names: [] }
              const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`
              const previous = cached.get(relative)
              if (previous?.stamp === stamp) return { path: relative, names: previous.names }
              const bytes = Buffer.alloc(prefixBytes)
              const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
              const names = topSymbols(bytes.toString("utf8", 0, bytesRead))
              if (cached.size >= 64) cached.clear()
              cached.set(relative, { stamp, names })
              return { path: relative, names }
            } finally {
              await handle.close()
            }
          },
          catch: () => new ToolFailure({ message: "Unable to inspect source symbols" }),
        }).pipe(Effect.orElseSucceed(() => ({ path: relative, names: [] }))))
        return { directories, manifests, entrypoints, files, symbols, truncated: entries.length > maxFiles }
      }).pipe(Effect.mapError(() => new ToolFailure({ message: "Unable to map the selected project directory" }))),
    })),
  }).pipe(Effect.orDie)
}))

