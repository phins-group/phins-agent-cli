import path from "node:path"
import * as LocalPolicy from "../../security/launcher-policy"
import { pathToFileURL } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import {
  ListRootsRequestSchema,
  ToolListChangedNotificationSchema,
  type Tool as McpDefinition,
} from "@modelcontextprotocol/sdk/types.js"
import {
  Context,
  Effect,
  Exit,
  Layer,
  Queue,
  Schema,
  Scope,
  Semaphore,
} from "effect"
import { Config } from "../../settings/config"
import { ConfigMCP } from "../../settings/mcp"
import { Location } from "../../workspace/location"
import { InstallationVersion } from "../../runtime/version"
import { PermissionPolicy } from "../../security/permissions/service"
import { interactiveProfile } from "../../security/profiles/interactive"
import { Tool } from "../../tools/definition"
import { Tools } from "../../tools/registration"
import { McpTool } from "./tool"
import { McpToolNames } from "./tool-names"
import { McpSchema } from "./schema"
import { createRemoteTransport } from "./remote"

const DEFAULT_TIMEOUT = 30_000
const MAX_LIST_PAGES = 1_000

export type Status = {
  status: "connected" | "disabled" | "unsupported" | "failed" | "disconnected"
  error?: string
  /** Registered tool names, as a job or routine grant names them. */
  tools?: string[]
}

/** Replace `{env:NAME}` references from the host environment; secrets stay out of config files. */
export function resolveReferences(values: Readonly<Record<string, string>> | undefined, env: NodeJS.ProcessEnv = process.env) {
  const missing = new Set<string>()
  const resolved = values && Object.fromEntries(Object.entries(values).map(([key, value]) =>
    [key, value.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
      const found = env[name]
      if (found === undefined) missing.add(name)
      return found ?? ""
    })]))
  return { resolved, missing: [...missing] }
}
export interface Interface {
  readonly status: () => Effect.Effect<Readonly<Record<string, Status>>>
  readonly refresh: () => Effect.Effect<void>
  readonly setEnabled: (name: string, enabled: boolean) => Effect.Effect<void, Failure>
}
export class Service extends Context.Service<Service, Interface>()(
  "@phins/McpLocal",
) {}

export class Failure extends Schema.TaggedErrorClass<Failure>()("McpLocal.Failure", {
  message: Schema.String,
}) {}

type Connection = {
  name: string
  client: Client
  scope: Scope.Closeable
  timeout: number
  live: boolean
  definitions: McpDefinition[]
  allowed?: ReadonlySet<string>
}

const list = (connection: Connection) =>
  Effect.tryPromise({
    try: async (signal) => {
      if (!connection.client.getServerCapabilities()?.tools) return []
      const catalogSignal = connection.allowed
        ? AbortSignal.any([signal, AbortSignal.timeout(connection.timeout)])
        : signal
      const tools: McpDefinition[] = []
      const names = new Set<string>()
      const cursors = new Set<string>()
      let cursor: string | undefined
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const result = await connection.client.listTools(
          cursor === undefined ? undefined : { cursor },
          { signal: catalogSignal, timeout: connection.timeout },
        )
        for (const tool of result.tools) {
          if (connection.allowed && !connection.allowed.has(tool.name)) continue
          if (names.has(tool.name)) throw new Error("Duplicate MCP tool")
          names.add(tool.name)
          tools.push(tool)
        }
        if (result.nextCursor === undefined) return tools
        if (connection.allowed && result.nextCursor.length > 4_096)
          throw new Error("Oversized remote MCP cursor")
        if (cursors.has(result.nextCursor))
          throw new Error("Repeated MCP cursor")
        cursors.add(result.nextCursor)
        cursor = result.nextCursor
      }
      throw new Error("MCP catalog exceeded the page limit")
    },
    catch: () => new Failure({ message: "Unable to load MCP tool catalog" }),
  })

/** Location-owned MCP clients contribute only canonical tools. */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const location = yield* Location.Service
    const tools = yield* Tools.Service
    const permission = yield* PermissionPolicy.Service
    const configured = new Map<string, typeof ConfigMCP.Server.Type>()
    const trustedRemote = new Set<string>()
    let timeout = DEFAULT_TIMEOUT
    for (const entry of yield* config.entries()) {
      if (entry.type !== "document" || !entry.info.mcp) continue
      timeout = entry.info.mcp.timeout ?? timeout
      for (const [name, value] of Object.entries(entry.info.mcp.servers ?? {})) {
        configured.set(name, value)
        if (value.type === "remote" && entry.source === "explicit" && entry.info.mcp.remote_enabled)
          trustedRemote.add(name)
        else trustedRemote.delete(name)
      }
    }
    if (LocalPolicy.enabled) configured.clear()
    if (configured.size === 0)
      return Service.of({
        status: () => Effect.succeed({}),
        refresh: () => Effect.void,
        setEnabled: () => Effect.fail(new Failure({ message: "MCP server is not configured" })),
      })
    const mutex = yield* Semaphore.make(1)
    // Coalesce notifications; a refresh reads every live connection.
    const notifications = yield* Queue.dropping<void>(1)
    yield* Effect.addFinalizer(() => Queue.shutdown(notifications))
    const statuses = new Map<string, Status>()
    const connections = new Map<string, Connection>()
    let registration: Scope.Closeable | undefined
    const removeTools = Effect.suspend(() => {
      const previous = registration
      registration = undefined
      return previous ? Scope.close(previous, Exit.void) : Effect.void
    })
    const fail = Effect.fnUntraced(function* (
      connection: Connection,
      error: string,
    ) {
      connection.live = false
      connection.definitions = []
      statuses.set(connection.name, { status: "failed", error })
      yield* Scope.close(connection.scope, Exit.void)
    })

    yield* Effect.addFinalizer(() => Effect.forEach(connections.values(),
      (connection) => Scope.close(connection.scope, Exit.void), { discard: true }))
    const connect = Effect.fnUntraced(function* (name: string) {
      const value = configured.get(name)
      if (!value) return yield* new Failure({ message: "MCP server is not configured" })
      const previous = connections.get(name)
      if (previous?.live) return
      if (previous) yield* Scope.close(previous.scope, Exit.void)
      const remote = value.type === "remote" ? value : undefined
      if (remote && (!trustedRemote.has(name) || interactiveProfile)) {
        statuses.set(name, {
          status: "unsupported",
          error: "Remote MCP is not enabled in this local service",
        })
        return
      }
      if (remote && remote.oauth !== undefined && remote.oauth !== false) {
        statuses.set(name, { status: "unsupported", error: "Remote MCP OAuth is unavailable" })
        return
      }
      const allowed = remote ? new Set(remote.allowed_tools) : undefined
      if (remote && !allowed?.size) {
        statuses.set(name, { status: "failed", error: "Remote MCP requires explicitly allowed tool names" })
        return
      }
      if (value.type === "local" && !value.command[0]) {
        statuses.set(name, { status: "failed", error: "MCP command is empty" })
        return
      }
      const references = resolveReferences(value.type === "local" ? value.environment : value.headers)
      if (references.missing.length) {
        statuses.set(name, { status: "failed", error: `Missing environment variable: ${references.missing.join(", ")}` })
        return
      }
      const connectionTimeout = value.timeout ?? timeout
      const scope = yield* Scope.make()
      const client = new Client(
        { name: "phins", version: InstallationVersion },
        {
          capabilities: remote ? {} : { roots: {} },
          jsonSchemaValidator: McpSchema.validator,
        },
      )
      const connection: Connection = {
        name,
        client,
        scope,
        timeout: connectionTimeout,
        live: true,
        definitions: [],
        allowed,
      }
      if (!remote) client.setRequestHandler(ListRootsRequestSchema, async () => ({
        roots: [{ uri: pathToFileURL(location.directory).href }],
      }))
      client.setNotificationHandler(
        ToolListChangedNotificationSchema,
        async () => {
          Queue.offerUnsafe(notifications, undefined)
        },
      )
      const disconnected = () => {
        if (!connection.live) return
        connection.live = false
        Queue.offerUnsafe(notifications, undefined)
      }
      client.onclose = disconnected
      let transport: StdioClientTransport | ReturnType<typeof createRemoteTransport>
      if (value.type === "local") {
        const [command, ...args] = value.command
        transport = new StdioClientTransport({
          command: command!, args, cwd: path.resolve(location.directory, value.cwd ?? "."),
          env: references.resolved, stderr: "pipe",
        })
        // Drain child stderr without forwarding secrets or untrusted log messages.
        transport.stderr?.on("data", () => {})
      } else {
        try {
          transport = createRemoteTransport({
            url: value.url, headers: references.resolved, timeout: connectionTimeout, expired: disconnected,
          })
        } catch {
          statuses.set(name, { status: "failed", error: "Invalid remote MCP endpoint or headers" })
          return
        }
      }
      connections.set(name, connection)
      yield* Effect.acquireRelease(Effect.succeed(client), (client) =>
        Effect.tryPromise(async () => {
          try { if (!(transport instanceof StdioClientTransport)) await transport.terminateSession() }
          finally { await client.close() }
        }).pipe(Effect.ignore),
      ).pipe(Scope.provide(scope))
      yield* Effect.tryPromise({
        try: (signal) =>
          client.connect(transport, { signal, timeout: connection.timeout }),
        catch: () =>
          new Failure({ message: remote ? "Unable to connect remote MCP server" : "Unable to connect local MCP server" }),
      }).pipe(
        Effect.andThen(list(connection)),
        Effect.tap((definitions) =>
          Effect.sync(() => {
            connection.definitions = definitions
            statuses.set(name, { status: "connected" })
          }),
        ),
        Effect.catchTag("McpLocal.Failure", (error) =>
          fail(connection, error.message),
        ),
      )
    })
    for (const [name, value] of configured) {
      if (value.disabled) statuses.set(name, { status: "disabled" })
      else yield* connect(name).pipe(Effect.orDie)
    }

    const register = Effect.fnUntraced(function* () {
      const entries = [...connections.values()]
        .filter((item) => item.live)
        .flatMap((connection) =>
          connection.definitions.map((definition) => ({
            connection,
            definition,
          })),
        )
      const names = McpToolNames.names(
        entries.map(({ connection, definition }) => ({
          server: connection.name,
          tool: definition.name,
        })),
      )
      const counts = new Map<string, number>()
      for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1)
      for (let index = 0; index < entries.length; index++)
        if (counts.get(names[index]!)! > 1)
          yield* fail(
            entries[index]!.connection,
            "Duplicate canonical MCP tool name",
          )
      const scope = yield* Scope.make()
      registration = scope
      let active = true
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          active = false
        }),
      ).pipe(Scope.provide(scope))
      const canonical: Record<string, Tool.AnyTool> = Object.create(null)
      for (let index = 0; index < entries.length; index++) {
        const { connection, definition } = entries[index]!
        const name = names[index]!
        if (!connection.live) continue
        yield* Tool.validateName(name).pipe(
          Effect.mapError(
            () => new Failure({ message: "Invalid canonical MCP tool name" }),
          ),
          Effect.andThen(
            Effect.try({
              try: () =>
                McpTool.make({
                  name,
                  server: connection.name,
                  definition,
                  client: connection.client,
                  permission,
                  timeout: connection.timeout,
                  active: () => active && connection.live,
                  ...(connection.allowed ? { localProcess: false } : {}),
                }),
              catch: () =>
                new Failure({ message: "Unsupported MCP tool definition" }),
            }),
          ),
          Effect.tap((tool) =>
            Effect.sync(() => {
              canonical[name] = tool
            }),
          ),
          Effect.catchTag("McpLocal.Failure", (error) =>
            fail(connection, error.message),
          ),
        )
      }
      // A failed server contributes no earlier tools from the same batch.
      for (let index = 0; index < entries.length; index++)
        if (!entries[index]!.connection.live) delete canonical[names[index]!]
      yield* tools.register(canonical).pipe(Scope.provide(scope), Effect.orDie)
      for (const connection of connections.values()) {
        const current = statuses.get(connection.name)
        if (current?.status !== "connected") continue
        statuses.set(connection.name, { status: "connected", tools: entries.flatMap((entry, index) =>
          entry.connection === connection && canonical[names[index]!] ? [names[index]!] : []) })
      }
    })
    const refresh = Effect.gen(function* () {
      yield* removeTools
      for (const connection of connections.values()) {
        if (!connection.live) {
          if (statuses.get(connection.name)?.status === "connected")
            statuses.set(connection.name, { status: "disconnected" })
          yield* Scope.close(connection.scope, Exit.void)
          continue
        }
        yield* list(connection).pipe(
          Effect.tap((definitions) =>
            Effect.sync(() => {
              connection.definitions = definitions
            }),
          ),
          Effect.catchTag("McpLocal.Failure", (error) =>
            fail(connection, error.message),
          ),
        )
      }
      yield* register()
    }).pipe(mutex.withPermit)
    yield* Effect.addFinalizer(() => removeTools)
    yield* register()
    yield* Effect.forever(
      Queue.take(notifications).pipe(Effect.andThen(refresh)),
    ).pipe(Effect.forkScoped)
    return Service.of({
      status: () =>
        Effect.sync(() =>
          Object.fromEntries(
            [...statuses].map(([name, status]) => [
              name,
              status.status === "connected" && !connections.get(name)?.live
                ? { status: "disconnected" as const }
                : { ...status },
            ]),
          ),
        ),
      refresh: () => refresh,
      setEnabled: (name, enabled) => Effect.gen(function* () {
        if (!configured.has(name)) return yield* new Failure({ message: "MCP server is not configured" })
        if (enabled && connections.get(name)?.live && statuses.get(name)?.status === "connected") return
        yield* removeTools
        if (enabled) yield* connect(name)
        else {
          const connection = connections.get(name)
          if (connection) {
            connection.live = false
            connection.definitions = []
            yield* Scope.close(connection.scope, Exit.void)
          }
          statuses.set(name, { status: "disabled" })
        }
        yield* register()
        const status = statuses.get(name)
        if (enabled && status?.status !== "connected")
          return yield* new Failure({ message: status?.error ?? "Unable to connect MCP server" })
      }).pipe(mutex.withPermit),
    })
  }),
)

export * as McpLocal from "./local"
