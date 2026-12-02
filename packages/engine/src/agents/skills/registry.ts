export * as SkillRegistry from "./registry"

import path from "node:path"
import { createHash } from "node:crypto"
import { Context, Effect, Layer, Schema, Semaphore, Types } from "effect"
import { Skill } from "../../contracts/agents/skill"
import { AgentRegistry } from "../registry"
import { ConfigMarkdown } from "../../settings/markdown"
import { FileAccess } from "../../workspace/files/access"
import { PermissionPolicy } from "../../security/permissions/service"
import { AbsolutePath } from "../../shared/schema"
import { SkillDiscovery } from "./discovery"
import { State } from "../../runtime/state"
import { validateSkill } from "./validation"

export const DirectorySource = Skill.DirectorySource
export type DirectorySource = Skill.DirectorySource
export const UrlSource = Skill.UrlSource
export type UrlSource = Skill.UrlSource
export const EmbeddedSource = Skill.EmbeddedSource
export type EmbeddedSource = Skill.EmbeddedSource
export const Source = Skill.Source
export type Source = typeof Source.Type
export const Info = Skill.Info
export type Info = Skill.Info

export const available = (skills: ReadonlyArray<Info>, agent: AgentRegistry.Info) =>
  skills.filter((skill) => PermissionPolicy.evaluate("skill", skill.name, agent.permissions).effect !== "deny")

const Frontmatter = Schema.Struct({
  name: Schema.optional(Schema.String), description: Schema.optional(Schema.String), slash: Schema.optional(Schema.Boolean),
})
const decodeFrontmatter = Schema.decodeUnknownOption(Frontmatter)
const digest = (text: string) => createHash("sha256").update(text).digest("hex")
export const sourceID = (source: Source) => digest(Source.key(source))
const label = (source: Source) => {
  if (source.type === "embedded") return "Built-in"
  if (source.type === "directory") return source.path
  try { const url = new URL(source.url); return `${url.origin}${url.pathname}` } catch { return "Configured remote source" }
}
export type Data = { sources: Types.DeepMutable<Source>[] }
export type Draft = { source: (source: Source) => void; list: () => readonly Source[] }
export interface Interface extends State.Transformable<Draft> {
  readonly sources: () => Effect.Effect<Source[]>
  readonly list: () => Effect.Effect<Info[]>
  readonly inspect?: () => Effect.Effect<Info[]>
  readonly refresh?: (source: string) => Effect.Effect<void, Error>
}
export class Service extends Context.Service<Service, Interface>()("@phins/v2/Skill") {}

export const layer = Layer.effect(Service, Effect.gen(function* () {
  const discovery = yield* SkillDiscovery.Service
  const fs = yield* FileAccess.Service
  const lock = Semaphore.makeUnsafe(1)
  const remoteDirectories = new Map<string, AbsolutePath[]>()
  const cache = new Map<string, Info[]>()
  const state = State.create<Data, Draft>({
    initial: () => ({ sources: [] }),
    draft: (draft) => ({
      source: (source) => { if (!draft.sources.some((item) => Source.equals(item, source))) draft.sources.push(source as Types.DeepMutable<Source>) },
      list: () => draft.sources as Source[],
    }),
  })
  const baseInspection = (source: Source): Skill.Inspection => ({
    status: "valid", source: label(source), sourceID: sourceID(source),
    scope: source.type === "embedded" ? "embedded" : source.provenance?.scope ?? "configured",
    configuredBy: source.type === "embedded" ? undefined : source.provenance?.configuredBy,
    priority: 0,
    kind: source.type === "url" ? "remote" : source.type === "embedded" ? "embedded" : "local",
    format: source.type === "embedded" ? "embedded" : "standard", active: true, executable: true,
    fingerprint: "", shadowed: 0, metadata: {}, diagnostics: [], files: [], triggerCases: { shouldLoad: [], shouldStayOff: [] },
  })
  const placeholder = (source: Source, code: string, message: string): Info => ({
    name: "Configured source", location: AbsolutePath.make(source.type === "directory" ? source.path : `/remote/${sourceID(source)}`), content: "",
    inspection: { ...baseInspection(source), status: "warning", executable: false, diagnostics: [{ code, message, severity: "warning" }] },
  })
  const load = Effect.fn("Skill.load")(function* (source: Source, inspectOnly = false) {
    if (source.type === "embedded") return [{ ...source.skill, inspection: {
      ...baseInspection(source), fingerprint: digest(source.skill.content),
    } }]
    if (source.type === "url" && inspectOnly && !remoteDirectories.has(source.url))
      return [placeholder(source, "remote.not-loaded", "Refresh this configured source to inspect its skills")]
    const directories = source.type === "directory" ? [source.path] : remoteDirectories.get(source.url) ?? (yield* discovery.pull(source.url))
    const skills: Info[] = []
    for (const directory of directories) {
      const files = yield* fs.glob("{*.md,**/SKILL.md}", { cwd: directory, absolute: true, include: "file", symlink: false, dot: true })
        .pipe(Effect.orElseSucceed(() => [] as string[]))
      for (const filepath of files.toSorted()) {
        const real = yield* fs.realPath(filepath).pipe(Effect.orElseSucceed(() => ""))
        const realRoot = yield* fs.realPath(directory).pipe(Effect.orElseSucceed(() => ""))
        if (!realRoot || !real || !FileAccess.contains(realRoot, real)) continue
        const sourceText = yield* fs.readFileStringSafe(filepath).pipe(Effect.orElseSucceed(() => undefined))
        const content = sourceText ?? ""
        const standard = path.basename(filepath) === "SKILL.md"
        const markdown = ConfigMarkdown.parseOption(content)
        const frontmatter = markdown ? decodeFrontmatter(markdown.data).valueOrUndefined : undefined
        const runtimeName = frontmatter?.name ?? (path.dirname(filepath) === directory ? path.basename(filepath, ".md") : undefined)
        const root = path.dirname(filepath)
        const validation = validateSkill(content, standard ? path.basename(root) : undefined)
        const inspection = { ...baseInspection(source), ...validation,
          format: standard ? "standard" : "legacy", executable: Boolean(sourceText && markdown && frontmatter && runtimeName),
          fingerprint: digest(content),
        } as Types.DeepMutable<Skill.Inspection>
        if (standard) {
          const inventory = yield* fs.glob("**/*", { cwd: root, absolute: true, include: "file", symlink: false, dot: true })
            .pipe(Effect.orElseSucceed(() => [] as string[]))
          const safe: string[] = []
          for (const item of inventory.toSorted().slice(0, 1000)) {
            const resolved = yield* fs.realPath(item).pipe(Effect.orElseSucceed(() => ""))
            if (resolved && FileAccess.contains(path.dirname(real), resolved)) safe.push(path.relative(root, item).split(path.sep).join("/"))
          }
          inspection.files = safe
          if (inventory.length > 1000) inspection.diagnostics.push({ code: "inventory.truncated", severity: "warning", message: "Inventory limited to 1,000 files" })
          if (safe.includes("trigger-cases.json")) {
            const cases = yield* fs.readJson(path.join(root, "trigger-cases.json")).pipe(Effect.orElseSucceed(() => undefined))
            const decoded = Schema.decodeUnknownOption(Schema.Struct({ shouldLoad: Schema.Array(Schema.String), shouldStayOff: Schema.Array(Schema.String) }))(cases).valueOrUndefined
            if (decoded) inspection.triggerCases = { shouldLoad: [...decoded.shouldLoad], shouldStayOff: [...decoded.shouldStayOff] }
            else inspection.diagnostics.push({ code: "triggers.invalid", severity: "warning", message: "Invalid trigger-cases.json" })
          } else inspection.diagnostics.push({ code: "triggers.missing", severity: "warning", message: "No trigger cases; routing has not been evaluated" })
        }
        if (source.type === "url") inspection.diagnostics.push({ code: "remote.review", severity: "warning", message: "Remote source: review bundled scripts before use; digests do not establish trust" })
        if (inspection.status === "valid" && inspection.diagnostics.length) inspection.status = "warning"
        skills.push({ name: runtimeName ?? path.basename(root), description: frontmatter?.description, slash: frontmatter?.slash,
          location: AbsolutePath.make(filepath), content: markdown?.content ?? "", inspection })
      }
    }
    return skills.length || source.type !== "url" ? skills : [placeholder(source, "remote.empty", "Remote source returned no skills")]
  })
  const collect = (inspectOnly: boolean) => lock.withPermit(Effect.gen(function* () {
    const entries: Types.DeepMutable<Info>[] = []
    for (const [priority, source] of state.get().sources.entries()) {
      const key = Source.key(source)
      const loaded = cache.get(key) ?? (yield* load(source, inspectOnly))
      if (!(inspectOnly && source.type === "url" && !remoteDirectories.has(source.url) && !cache.has(key))) cache.set(key, loaded)
      entries.push(...loaded.map((item) => ({ ...item, inspection: item.inspection ? { ...item.inspection, priority: priority + 1 } : undefined })) as Types.DeepMutable<Info>[])
    }
    const winners = new Map<string, Types.DeepMutable<Info>>()
    for (const entry of entries) {
      if (!entry.inspection?.executable) continue
      const previous = winners.get(entry.name)
      if (previous?.inspection) previous.inspection.active = false
      if (entry.inspection) entry.inspection.shadowed = previous ? (previous.inspection?.shadowed ?? 0) + 1 : 0
      winners.set(entry.name, entry)
    }
    return inspectOnly ? entries : Array.from(winners.values()).map(({ inspection: _, ...info }) => info)
  }))
  return Service.of({
    transform: state.transform,
    sources: () => Effect.succeed(state.get().sources),
    inspect: () => collect(true), list: () => collect(false),
    reload: () => lock.withPermit(Effect.gen(function* () {
      for (const key of cache.keys()) if (key.startsWith("directory:")) cache.delete(key)
      yield* state.reload()
    })),
    refresh: (id) => lock.withPermit(Effect.gen(function* () {
      const source = state.get().sources.find((item) => item.type === "url" && sourceID(item) === id)
      if (!source || source.type !== "url") return yield* Effect.fail(new Error("Skill source is not configured"))
      if (!discovery.refresh) return yield* Effect.fail(new Error("Skill refresh is unavailable"))
      const directories = yield* discovery.refresh(source.url)
      yield* Effect.sync(() => { remoteDirectories.set(source.url, directories); cache.delete(Source.key(source)) })
    })),
  })
}))
export const locationLayer = layer.pipe(Layer.provide(SkillDiscovery.defaultLayer))
