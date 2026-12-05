/** Authenticated local routine adapter for the CLI and TUI. */
import { Schema } from "effect"
import { Routine } from "../../contracts/jobs/routine"
import { createLocalServiceFetch, type LocalServiceConnection } from "./connection"

export function routineClient(connection: LocalServiceConnection) {
  const request = createLocalServiceFetch(connection)
  async function call<A, I>(schema: Schema.Codec<A, I>, route: string, method = "GET", body?: unknown): Promise<A> {
    const headers = new Headers(connection.headers)
    if (body !== undefined) headers.set("content-type", "application/json")
    else headers.delete("content-type")
    const response = await request(new Request(new URL(route, connection.url), { method, headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000) }))
    if (!response.ok) {
      const value = await response.json().catch(() => null) as { message?: string } | null
      throw new Error(value?.message ?? `Routine operation failed (${response.status})`)
    }
    return Schema.decodeUnknownSync(schema)(await response.json())
  }
  const route = (id: string, suffix = "") => `/api/routine/${encodeURIComponent(id)}${suffix}`
  return {
    create: (input: Routine.Draft) => call(Routine.Info, "/api/routine", "POST", input),
    list: () => call(Schema.Array(Routine.Info), "/api/routine"),
    get: (id: string) => call(Routine.Info, route(id)),
    history: (id: string) => call(Schema.Array(Routine.Run), route(id, "/history")),
    approve: (id: string, input: Routine.Approve) => call(Routine.Info, route(id, "/approve"), "POST", input),
    pause: (id: string, reason: string) => call(Routine.Info, route(id, "/pause"), "POST", { reason }),
    resume: (id: string) => call(Routine.Info, route(id, "/resume"), "POST"),
    archive: (id: string) => call(Routine.Info, route(id, "/archive"), "POST"),
    setNotes: (id: string, notes: string) => call(Routine.Info, route(id, "/notes"), "POST", { notes }),
    run: (id: string) => call(Routine.Run, route(id, "/run"), "POST"),
  }
}
