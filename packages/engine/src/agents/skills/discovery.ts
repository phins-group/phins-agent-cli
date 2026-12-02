export * as SkillDiscovery from "./discovery"

import path from "path"
import { Context, Effect, Layer, Schedule, Schema, Semaphore, FileSystem } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { FileAccess } from "../../workspace/files/access"
import { AppPaths } from "../../runtime/paths"
import { AbsolutePath } from "../../shared/schema"
import * as nativeFs from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import { validateSkill } from "./validation"
import { MaxBodySize } from "effect/unstable/http/HttpIncomingMessage"

const skillConcurrency = 4
const fileConcurrency = 8

function isSafeSegment(value: string) {
  return (
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !value.includes("\0")
  )
}

function isSafeRelativePath(value: string) {
  const segments = value.split("/")
  return (
    value.length > 0 &&
    !value.includes("\\") &&
    !value.includes("\0") &&
    !value.includes("?") &&
    !value.includes("#") &&
    !URL.canParse(value) &&
    !path.posix.isAbsolute(value) &&
    !path.win32.isAbsolute(value) &&
    segments.every((segment) => {
      try {
        const decoded = decodeURIComponent(segment)
        return (
          decoded.length > 0 &&
          decoded !== "." &&
          decoded !== ".." &&
          !decoded.includes("/") &&
          !decoded.includes("\\") &&
          !decoded.includes("\0")
        )
      } catch {
        return false
      }
    })
  )
}

class IndexSkill extends Schema.Class<IndexSkill>("SkillDiscovery.IndexSkill")({
  name: Schema.String,
  files: Schema.Array(Schema.Union([Schema.String, Schema.Struct({ path: Schema.String, sha256: Schema.String })])),
}) {}

class Index extends Schema.Class<Index>("SkillDiscovery.Index")({
  skills: Schema.Array(IndexSkill),
}) {}

export interface Interface {
  readonly pull: (url: string) => Effect.Effect<AbsolutePath[]>
  readonly refresh?: (url: string) => Effect.Effect<AbsolutePath[], Error>
}

export class Service extends Context.Service<Service, Interface>()("@phins/v2/SkillDiscovery") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FileAccess.Service
    const global = yield* AppPaths.Service
    const http = (yield* HttpClient.HttpClient).pipe(
      HttpClient.retryTransient({
        retryOn: "errors-and-responses",
        times: 2,
        schedule: Schedule.exponential(200).pipe(Schedule.jittered),
      }),
      HttpClient.filterStatusOk,
    )

    const download = Effect.fn("SkillDiscovery.download")(function* (url: string, destination: string) {
      if (yield* fs.exists(destination).pipe(Effect.orDie)) return
      yield* HttpClientRequest.get(url).pipe(
        http.execute,
        Effect.flatMap((response) => response.arrayBuffer),
        Effect.flatMap((body) => fs.writeWithDirs(destination, new Uint8Array(body))),
        Effect.catch((error) => Effect.logError("failed to download skill file", { url, error })),
      )
    })

    const refreshLock = Semaphore.makeUnsafe(1)
    // Wait for filesystem writes before cancellation cleanup can remove their staging root.
    const io = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: () => new Error("Skill cache operation failed") }).pipe(Effect.uninterruptible)
    const refresh = (url: string) => refreshLock.withPermit(Effect.scoped(Effect.gen(function* () {
      const base = yield* Effect.try({ try: () => new URL(url), catch: () => new Error("Invalid skill source URL") })
      if (!base.pathname.endsWith("/")) base.pathname += "/"
      if (!["https:", "http:"].includes(base.protocol) || base.username || base.password)
        return yield* Effect.fail(new Error("Unsupported skill source"))
      const data = yield* HttpClientRequest.get(new URL("index.json", base).href).pipe(
        HttpClientRequest.acceptJson, http.execute, Effect.flatMap(HttpClientResponse.schemaBodyJson(Index)),
        Effect.mapError(() => new Error("Could not fetch skill index")),
      )
      const parent = path.resolve(global.cache, "skills", "snapshots")
      yield* io(() => nativeFs.mkdir(parent, { recursive: true }))
      const root = path.join(parent, randomUUID())
      let committed = false
      yield* Effect.acquireRelease(io(() => nativeFs.mkdir(root)), () => committed ? Effect.void
        : io(() => nativeFs.rm(root, { recursive: true, force: true })).pipe(Effect.orDie))
      const directories: AbsolutePath[] = []
      if (data.skills.length > 100) return yield* Effect.fail(new Error("Skill index exceeds 100 entries"))
      const names = new Set<string>()
      let totalBytes = 0
      for (const skill of data.skills) {
        if (!isSafeSegment(skill.name) || names.has(skill.name)) return yield* Effect.fail(new Error("Invalid or duplicate skill name"))
        names.add(skill.name)
        const seen = new Set<string>()
        if (skill.files.length > 1000) return yield* Effect.fail(new Error("Skill entry exceeds 1,000 files"))
        let hasSkill = false
        for (const entry of skill.files) {
          const file = typeof entry === "string" ? entry : entry.path
          if (!isSafeRelativePath(file) || seen.has(file)) return yield* Effect.fail(new Error("Invalid or duplicate skill file"))
          seen.add(file)
          const resource = new URL(`${encodeURIComponent(skill.name)}/${file}`, base)
          if (resource.origin !== base.origin) return yield* Effect.fail(new Error("Cross-origin skill resource"))
          const bytes = yield* HttpClientRequest.get(resource.href).pipe(http.execute,
            Effect.flatMap((response) => response.arrayBuffer), Effect.map((buffer) => new Uint8Array(buffer)),
            Effect.mapError(() => new Error("Could not download skill resource")))
          totalBytes += bytes.byteLength
          if (totalBytes > 64 * 1024 * 1024) return yield* Effect.fail(new Error("Skill source exceeds 64 MiB"))
          if (typeof entry !== "string" && (!/^[a-f0-9]{64}$/i.test(entry.sha256) ||
              createHash("sha256").update(bytes).digest("hex") !== entry.sha256.toLowerCase()))
            return yield* Effect.fail(new Error("Skill resource digest mismatch"))
          if (file === "SKILL.md" || file === `${skill.name}.md`) {
            hasSkill = true
            if (validateSkill(new TextDecoder().decode(bytes), file === "SKILL.md" ? skill.name : undefined).status === "invalid")
              return yield* Effect.fail(new Error("Downloaded skill metadata is invalid"))
          }
          const destination = path.resolve(root, skill.name, file)
          if (!FileAccess.contains(path.join(root, skill.name), destination)) return yield* Effect.fail(new Error("Skill resource escapes root"))
          yield* io(async () => { await nativeFs.mkdir(path.dirname(destination), { recursive: true }); await nativeFs.writeFile(destination, bytes) })
        }
        if (!hasSkill) return yield* Effect.fail(new Error("Skill entry has no instructions"))
        directories.push(AbsolutePath.make(path.join(root, skill.name)))
      }
      // Publish only complete immutable snapshots. Existing callers retain their old paths.
      committed = true
      return directories
    })).pipe(Effect.provideService(MaxBodySize, FileSystem.Size(5 * 1024 * 1024)),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error", credentials: "omit" }),
      Effect.timeout("60 seconds"), Effect.mapError((error) => error instanceof Error ? error : new Error("Skill refresh timed out"))))
    return Service.of({
      refresh,
      pull: Effect.fn("SkillDiscovery.pull")(function* (url) {
        const base = url.endsWith("/") ? url : `${url}/`
        const source = new URL(base)
        const index = new URL("index.json", source).href
        const data = yield* HttpClientRequest.get(index).pipe(
          HttpClientRequest.acceptJson,
          http.execute,
          Effect.flatMap(HttpClientResponse.schemaBodyJson(Index)),
          Effect.catch((error) =>
            Effect.logError("failed to fetch skill index", { url: index, error }).pipe(Effect.as(undefined)),
          ),
        )
        if (!data) return []
        if (data.skills.some((skill) => skill.files.some((file) => typeof file !== "string")))
          return yield* refresh(url).pipe(Effect.orElseSucceed(() => []))

        const sourceRoot = path.resolve(global.cache, "skills", Bun.hash(base).toString(16))
        return yield* Effect.forEach(
          data.skills.flatMap((skill) => {
            if (!isSafeSegment(skill.name)) {
              return []
            }
            if (!skill.files.some((file) => ["SKILL.md", `${skill.name}.md`].includes(typeof file === "string" ? file : file.path))) {
              return []
            }

            const root = path.resolve(sourceRoot, skill.name)
            if (!FileAccess.contains(sourceRoot, root) || root === sourceRoot) {
              return []
            }

            const skillUrl = new URL(`${encodeURIComponent(skill.name)}/`, source)
            const files = skill.files.map((entry) => {
              const file = typeof entry === "string" ? entry : entry.path
              if (!isSafeRelativePath(file)) return undefined
              let resource: URL
              try {
                resource = new URL(file, skillUrl)
              } catch {
                return undefined
              }
              if (resource.origin !== source.origin) return undefined

              const destination = path.resolve(root, file)
              if (!FileAccess.contains(root, destination) || destination === root) return undefined
              return {
                url: resource.href,
                destination,
              }
            })
            if (files.some((file) => file === undefined)) {
              return []
            }
            return [{ skill, root, files: files as { url: string; destination: string }[] }]
          }),
          ({ skill, root, files }) =>
            Effect.gen(function* () {
              yield* Effect.forEach(files, (file) => download(file.url, file.destination), {
                concurrency: fileConcurrency,
                discard: true,
              })
              return (yield* fs.exists(path.join(root, "SKILL.md")).pipe(Effect.orDie)) ||
                (yield* fs.exists(path.join(root, `${skill.name}.md`)).pipe(Effect.orDie))
                ? [AbsolutePath.make(root)]
                : []
            }),
          { concurrency: skillConcurrency },
        ).pipe(Effect.map((directories) => directories.flat()))
      }),
    })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(FileAccess.defaultLayer),
  Layer.provide(AppPaths.defaultLayer),
)
