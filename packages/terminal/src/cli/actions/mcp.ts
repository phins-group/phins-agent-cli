import { Effect, Option } from "effect"
import { McpConfigFile } from "@phins/engine/extensions/mcp/config-file"
import { connectLocalService, createLocalServiceFetch } from "@phins/engine/transport/client/connection"
import { ensureAgent, openAgentClient } from "../../agent/process"
import { McpCommands } from "../mcp-commands"
import { CommandDispatcher } from "../dispatcher"

const commands = McpCommands.commands
const projectOf = (input: { project: Option.Option<string> }) => Option.getOrElse(input.project, () => process.cwd())
const operation = <A>(work: () => Promise<A>) => Effect.tryPromise({ try: work,
  catch: (cause) => cause instanceof Error ? cause : new Error("MCP operation failed") })
const print = (value: unknown) => Effect.sync(() => process.stdout.write(JSON.stringify(value, null, 2) + "\n"))
const applies = "Takes effect when the project host restarts; it stops after a short idle period."

export const list = CommandDispatcher.defineHandler(commands.list, (input) => Effect.gen(function* () {
  const owner = yield* Effect.acquireRelease(
    operation(() => ensureAgent(projectOf(input)).then((registration) => openAgentClient(registration, "headless"))),
    (owner) => Effect.promise(() => owner.close()))
  const status = yield* operation(async () => {
    await connectLocalService(owner.connection)
    const url = new URL("/api/tui", owner.connection.url)
    url.searchParams.set("location[directory]", owner.directory)
    const response = await createLocalServiceFetch(owner.connection)(new Request(url, {
      headers: owner.connection.headers, signal: AbortSignal.timeout(60_000) }))
    if (!response.ok) throw new Error(`Unable to read MCP status (${response.status})`)
    // Status carries names, states and errors only; configured environment and header values are never returned.
    return ((await response.json()) as { mcp: Record<string, unknown> }).mcp
  })
  yield* print(status)
}))

export const add = CommandDispatcher.defineHandler(commands.add, (input) => operation(() =>
  McpConfigFile.add(projectOf(input), input.name, input.command, input.env)).pipe(
  Effect.flatMap((result) => print({ ...result, note: applies }))))

export const remove = CommandDispatcher.defineHandler(commands.remove, (input) => operation(() =>
  McpConfigFile.remove(projectOf(input), input.name)).pipe(
  Effect.flatMap((result) => print({ ...result, note: applies }))))
