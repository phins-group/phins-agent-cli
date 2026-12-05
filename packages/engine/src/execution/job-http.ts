/** Bounded GET transport for job tools. Provider/model HTTP transport stays separate. */
import { lookup } from "node:dns/promises"
import type { LookupAddress } from "node:dns"
import { isIP } from "node:net"
import * as http from "node:http"
import * as https from "node:https"
import { target, type AddressPolicy } from "../security/grants/http"
import * as PrivateIPv4 from "../shared/private-ipv4"
import * as IPv6 from "../shared/ipv6-address"

// Legacy public IPv4 classification. Explicit IPv6 uses its reviewed classifier;
// it never falls back to these IPv4 permissions.
export function isPublicAddress(address: string) {
  if (isIP(address) !== 4) return false
  const [a, b, c] = address.split(".").map(Number) as [number, number, number, number]
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 ||
      (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113))
}
export const isLoopbackAddress = (address: string) =>
  address === "::1" || (isIP(address) === 4 && address.split(".")[0] === "127")

type Resolver = (hostname: string, options: { all: true; family: 4 | 6 }) => Promise<readonly LookupAddress[]>

export async function resolve(url: URL, policy: AddressPolicy,
  resolver: Resolver = lookup) {
  // Compile the granted ranges before DNS starts; an asynchronous caller cannot
  // change the allowlist while lookup is in flight.
  const space = policy.addressSpace
  const ipv6 = policy.addressFamily === "ipv6"
  let permitted: (address: string) => boolean
  if (policy.addressSpace === "private") {
    if (!policy.cidrs.length) throw new Error("Private HTTP requires explicit CIDRs")
    if (ipv6) {
      const blocks = policy.cidrs.map((cidr) => {
        const block = IPv6.parsePrivateCIDR(cidr)
        if (!block) throw new Error("Invalid private IPv6 HTTP CIDR")
        return block
      })
      permitted = (address) => IPv6.isPrivateAddress(address) && blocks.some((block) => IPv6.contains(block, address))
    } else {
      const blocks = policy.cidrs.map((cidr) => {
        const block = PrivateIPv4.parseCIDR(cidr)
        if (!block) throw new Error("Invalid private HTTP CIDR")
        return block
      })
      permitted = (address) => blocks.some((block) => PrivateIPv4.contains(block, address))
    }
  } else permitted = policy.addressSpace === "public" ? ipv6 ? IPv6.isPublicAddress : isPublicAddress
    : ipv6 ? (address) => address === "::1" : isLoopbackAddress
  const hostname = url.hostname.replace(/^\[|\]$/g, "")
  const addresses = isIP(hostname) ? [{ address: hostname, family: isIP(hostname) }]
    : await resolver(hostname, { all: true, family: ipv6 ? 6 : 4 })
  if (!addresses.length || addresses.some((item) => item.family !== isIP(item.address) || (ipv6 && item.family !== 6) || !permitted(item.address)))
    throw new Error(`DNS target is outside the ${space} address space`)
  return addresses[0]!
}

export async function get(input: AddressPolicy & {
  url: URL; timeoutMs: number; maximumBytes: number; signal: AbortSignal;
}, resolver: Resolver = lookup) {
  input = { ...input, url: target(input.url.href) }
  if (!Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0 ||
    !Number.isSafeInteger(input.maximumBytes) || input.maximumBytes <= 0)
    throw new Error("Invalid HTTP job limits")
  input.signal.throwIfAborted()
  return new Promise<{ body: Buffer; contentType: string }>((accept, reject) => {
    let agent: http.Agent | undefined
    let request: http.ClientRequest | undefined, response: http.IncomingMessage | undefined
    let timer: ReturnType<typeof setTimeout> | undefined, settled = false
    const finish = (error?: Error, value?: { body: Buffer; contentType: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      input.signal.removeEventListener("abort", aborted)
      response?.destroy()
      request?.destroy()
      agent?.destroy()
      if (error) reject(error); else accept(value!)
    }
    const aborted = () => finish(new Error("HTTP job request aborted"))
    // One deadline includes DNS, connection/TLS setup and body consumption.
    // OS lookup cannot be cancelled; its late result must never open a socket.
    timer = setTimeout(() => finish(new Error("HTTP job request timed out")), input.timeoutMs)
    input.signal.addEventListener("abort", aborted, { once: true })
    if (input.signal.aborted) { aborted(); return }
    void resolve(input.url, input, resolver).then((pinned) => {
      if (settled) return
      const secure = input.url.protocol === "https:"
      const hostname = input.url.hostname.replace(/^\[|\]$/g, "")
      // Connect to the validated IP directly; there is no second hostname lookup,
      // redirect, inherited proxy, cookie jar, credentials or reusable connection.
      agent = secure ? new https.Agent({ keepAlive: false, maxCachedSessions: 0 }) : new http.Agent({ keepAlive: false })
      request = (secure ? https.request : http.request)({
        hostname: pinned.address, port: input.url.port || (secure ? 443 : 80), family: pinned.family,
        path: input.url.pathname + input.url.search, method: "GET", agent, signal: input.signal,
        ...(secure ? { servername: isIP(hostname) ? undefined : hostname, rejectUnauthorized: true } : {}),
        headers: { Host: input.url.host, Accept: "text/plain, text/html, application/json",
          "Accept-Encoding": "identity", "User-Agent": "PHINs-Agent", Connection: "close" },
      }, (incoming) => {
        if (settled) { incoming.destroy(); return }
        response = incoming
        const fail = (message: string) => finish(new Error(message))
        if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300)
          return fail("HTTP job request did not return a successful response; redirects are not followed")
        if (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity")
          return fail("Compressed HTTP job responses are not supported")
        if (Number(response.headers["content-length"] ?? 0) > input.maximumBytes) return fail("HTTP response is too large")
        const chunks: Buffer[] = []
        let size = 0
        response.on("data", (chunk: Buffer) => {
          size += chunk.length
          if (size > input.maximumBytes) return fail("HTTP response is too large")
          chunks.push(chunk)
        })
        response.on("error", (error) => finish(error))
        response.on("aborted", () => fail("HTTP response was interrupted"))
        response.on("end", () => finish(undefined, { body: Buffer.concat(chunks, size),
          contentType: incoming.headers["content-type"] ?? "" }))
      })
      request.on("error", (error) => finish(error))
      request.end()
    }).catch((error) => finish(error instanceof Error ? error : new Error(String(error))))
  })
}
