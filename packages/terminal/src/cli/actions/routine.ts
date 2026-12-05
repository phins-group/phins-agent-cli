import { Effect, Option } from "effect"
import { routineClient } from "@phins/engine/transport/client/routines"
import { profileClient } from "@phins/engine/transport/client/profiles"
import { connectLocalService, type LocalServiceConnection } from "@phins/engine/transport/client/connection"
import { CatalogModel } from "@phins/engine/inference/catalog/model"
import { ensureAgent, openAgentClient } from "../../agent/process"
import { RoutineCommands } from "../routine-commands"
import { CommandDispatcher } from "../dispatcher"

const optional = <T>(value: Option.Option<T>) => Option.getOrUndefined(value)
const operation = <A>(work: () => Promise<A>) => Effect.tryPromise({ try: work,
  catch: (cause) => cause instanceof Error ? cause : new Error("Routine operation failed") })
function use(input: { project: Option.Option<string> },
  work: (client: ReturnType<typeof routineClient>, connection: LocalServiceConnection) => Promise<unknown>) {
  return Effect.gen(function* () {
    const owner = yield* Effect.acquireRelease(
      operation(() => ensureAgent(optional(input.project) ?? process.cwd()).then((registration) => openAgentClient(registration, "headless"))),
      (owner) => Effect.promise(() => owner.close()),
    )
    const result = yield* operation(async () => { await connectLocalService(owner.connection); return work(routineClient(owner.connection), owner.connection) })
    process.stdout.write(JSON.stringify(result, null, 2) + "\n")
  })
}
const budget = (input: { maxCost: Option.Option<number>; monthly: Option.Option<number> }) => ({
  ...(Option.isSome(input.maxCost) ? { maxCostUSD: input.maxCost.value } : {}),
  ...(Option.isSome(input.monthly) ? { monthlyUSD: input.monthly.value } : {}),
})
const commands = RoutineCommands.commands

export const create = CommandDispatcher.defineHandler(commands.create, (input) => use(input, async (client, connection) => {
  const cron = optional(input.cron)
  if (!cron && Option.isSome(input.timezone)) throw new Error("--timezone requires --cron")
  const maxCostUSD = optional(input.maxCost)
  if (maxCostUSD === undefined) throw new Error("--max-cost (USD per run) is required")
  const model = optional(input.model)
  if (model && (!model.includes("/") || model.endsWith("/"))) throw new Error("--model requires provider/model")
  const parsed = model ? CatalogModel.parseReference(model) : undefined
  const mcpTools = optional(input.mcpTools)?.split(",").map((name) => name.trim()).filter(Boolean)
  const profileID = optional(input.profile)
  // Pin the profile revision the user saw, exactly as `phins job` does.
  const profile = profileID ? await profileClient(connection).get(profileID) : undefined
  return client.create({ name: input.name, instructions: input.instructions, maxCostUSD,
    ...(Option.isSome(input.monthly) ? { monthlyUSD: input.monthly.value } : {}),
    ...(cron ? { schedule: { cron, timezone: optional(input.timezone) ?? Intl.DateTimeFormat().resolvedOptions().timeZone } } : {}),
    ...(parsed ? { model: { providerID: parsed.providerID, id: parsed.modelID } } : {}),
    ...(mcpTools?.length ? { mcpTools } : {}),
    ...(profileID && profile ? { profile: { profileID, revision: profile.revision.revision, expectedDigest: profile.revision.digest } } : {}) })
}))
export const list = CommandDispatcher.defineHandler(commands.list, (input) => use(input, (client) => client.list()))
export const show = CommandDispatcher.defineHandler(commands.show, (input) => use(input, (client) => client.get(input.id)))
export const history = CommandDispatcher.defineHandler(commands.history, (input) => use(input, (client) => client.history(input.id)))
export const approve = CommandDispatcher.defineHandler(commands.approve, (input) => use(input, (client) => client.approve(input.id, budget(input))))
export const pause = CommandDispatcher.defineHandler(commands.pause, (input) => use(input, (client) => client.pause(input.id, input.reason)))
export const resume = CommandDispatcher.defineHandler(commands.resume, (input) => use(input, (client) => client.resume(input.id)))
export const archive = CommandDispatcher.defineHandler(commands.archive, (input) => use(input, (client) => client.archive(input.id)))
export const notes = CommandDispatcher.defineHandler(commands.notes, (input) => use(input, (client) => client.setNotes(input.id, input.text)))
export const run = CommandDispatcher.defineHandler(commands.run, (input) => use(input, (client) => client.run(input.id)))
