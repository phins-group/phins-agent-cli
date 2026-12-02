/** All management operations use the authenticated engine API, never direct database writes. */
import { Effect, Option } from "effect"
import { readFile, stat, writeFile } from "node:fs/promises"
import { profileClient } from "@phins/engine/transport/client/profiles"
import { connectLocalService } from "@phins/engine/transport/client/connection"
import { definitionOf, MAX_DOCUMENT_BYTES, parseDocument } from "@phins/engine/security/profiles/codec"
import { ensureAgent, openAgentClient } from "../../agent/process"
import { ProfileCommands } from "../profile-commands"
import { CommandDispatcher } from "../dispatcher"

const optional = <T>(value: Option.Option<T>) => Option.getOrUndefined(value)
const output = (value: unknown) => process.stdout.write(JSON.stringify(value, null, 2) + "\n")
const operation = <A>(work: () => Promise<A>) => Effect.tryPromise({ try: work,
  catch: (cause) => cause instanceof Error ? cause : new Error("Profile operation failed") })
async function document(file: string) {
  if ((await stat(file)).size > MAX_DOCUMENT_BYTES) throw new Error("Profile document exceeds 128 KiB")
  return parseDocument(await readFile(file, "utf8"))
}
function use(input: { project: Option.Option<string> }, work: (client: ReturnType<typeof profileClient>) => Promise<unknown>) {
  return Effect.gen(function* () {
    const owner = yield* Effect.acquireRelease(
      operation(() => ensureAgent(optional(input.project) ?? process.cwd()).then((registration) => openAgentClient(registration, "headless"))),
      (owner) => Effect.promise(() => owner.close()),
    )
    const result = yield* operation(async () => {
      await connectLocalService(owner.connection)
      return work(profileClient(owner.connection))
    })
    if (result !== undefined) output(result)
  })
}
const c = ProfileCommands.commands
export const list = CommandDispatcher.defineHandler(c.list, (input) => use(input, (client) => client.list()))
export const show = CommandDispatcher.defineHandler(c.show, (input) => use(input, (client) => client.get(input.id, optional(input.revision))))
export const history = CommandDispatcher.defineHandler(c.history, (input) => use(input, (client) => client.history(input.id)))
export const clone = CommandDispatcher.defineHandler(c.clone, (input) => use(input, async (client) => {
  const original = await client.get(input.id, optional(input.revision))
  return client.clone(input.id, { revision: original.revision.revision, name: input.name })
}))
export const rename = CommandDispatcher.defineHandler(c.rename, (input) => use(input, async (client) => {
  const current = await client.get(input.id)
  return client.rename(input.id, { expectedVersion: current.profile.version, name: input.name,
    description: optional(input.description) ?? current.profile.description })
}))
export const revise = CommandDispatcher.defineHandler(c.revise, (input) => use(input, async (client) =>
  client.revise(input.id, { expectedVersion: input.expectedVersion, definition: definitionOf(await document(input.file)) })))
export const archive = CommandDispatcher.defineHandler(c.archive, (input) => use(input, async (client) => {
  const current = await client.get(input.id)
  return client.archive(input.id, { expectedVersion: current.profile.version, archived: true })
}))
export const restore = CommandDispatcher.defineHandler(c.restore, (input) => use(input, async (client) => {
  const current = await client.get(input.id)
  return client.archive(input.id, { expectedVersion: current.profile.version, archived: false })
}))
export const exportProfile = CommandDispatcher.defineHandler(c.export, (input) => use(input, async (client) => {
  const value = await client.export(input.id, optional(input.revision))
  const target = optional(input.output)
  if (!target) return value
  await writeFile(target, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 })
  return { exported: target }
}))
export const importProfile = CommandDispatcher.defineHandler(c.import, (input) => use(input, async (client) => {
  const value = await document(input.file)
  const preview = await client.preview(value)
  if (!input.apply) return { ...preview, imported: false }
  return client.import({ document: value, expectedDigest: optional(input.digest) ?? preview.digest })
}))
export const selectDefault = CommandDispatcher.defineHandler(c.default, (input) => use(input, async (client) => {
  const id = optional(input.id)
  if (!id) return client.getDefault()
  const selected = await client.get(id, optional(input.revision))
  return client.setDefault({ profileID: id, revision: selected.revision.revision, expectedDigest: selected.revision.digest })
}))
export const clearDefault = CommandDispatcher.defineHandler(c["clear-default"], (input) => use(input, async (client) => {
  await client.clearDefault()
  return { cleared: true }
}))
