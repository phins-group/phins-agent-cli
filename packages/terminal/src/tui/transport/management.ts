import { Schema } from "effect"

export type ManagementRequest = (route: string, init?: RequestInit) => Promise<Response>
/** Native management endpoints share the TUI's existing authenticated client lease. */
export function managementCall(request: ManagementRequest) {
  return async <A, I>(schema: Schema.Codec<A, I>, route: string, method = "GET", body?: unknown): Promise<A> => {
    const response = await request(route, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    if (!response.ok) {
      const error = await response.json().catch(() => null) as { message?: string } | null
      throw new Error(error?.message ?? `Management operation failed (${response.status})`)
    }
    if (schema === Schema.Void) return undefined as A
    return Schema.decodeUnknownSync(schema)(await response.json())
  }
}
