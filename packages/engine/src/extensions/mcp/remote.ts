import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024

export function createRemoteTransport(input: {
  url: string
  headers?: Readonly<Record<string, string>>
  timeout: number
  expired: () => void
}) {
  const endpoint = new URL(input.url)
  const loopback = endpoint.hostname === "127.0.0.1" || endpoint.hostname === "[::1]"
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
    (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && loopback)))
    throw new Error("Remote MCP requires an HTTPS endpoint or a loopback HTTP endpoint")

  return new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: new Headers(input.headers) },
    async fetch(url, init) {
      if (String(url) !== endpoint.href) throw new Error("Remote MCP endpoint changed")
      const method = init?.method ?? "GET"
      const timeout = method === "DELETE" ? Math.min(input.timeout, 1_000) : input.timeout
      const deadline = method === "GET" ? undefined : AbortSignal.timeout(timeout)
      const signal = init?.signal && deadline ? AbortSignal.any([init.signal, deadline]) : init?.signal ?? deadline
      const response = await fetch(endpoint, { ...init, signal, redirect: "error", credentials: "omit" })
      if (response.status === 404 && method !== "DELETE" && new Headers(init?.headers).has("mcp-session-id"))
        input.expired()
      if (!response.body) return response
      let bytes = 0
      return new Response(response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          bytes += chunk.byteLength
          if (bytes > MAX_RESPONSE_BYTES) return controller.error(new Error("Remote MCP response exceeded its byte limit"))
          controller.enqueue(chunk)
        },
      })), { status: response.status, statusText: response.statusText, headers: response.headers })
    },
    reconnectionOptions: { initialReconnectionDelay: 1_000, maxReconnectionDelay: 1_000,
      reconnectionDelayGrowFactor: 1, maxRetries: 0 },
  })
}
