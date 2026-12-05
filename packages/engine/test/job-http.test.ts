import { expect, test } from "bun:test"
import { createServer } from "node:http"
import type { Socket } from "node:net"
import { Schema } from "effect"
import { PermissionProfile as Profile } from "../src/contracts/security/profile"
import { definitionOf } from "../src/security/profiles/codec"
import { presets } from "../src/security/profiles/presets"
import { profileDecision } from "../src/security/grants/policy"
import * as Scope from "../src/security/grants/http"
import * as Http from "../src/execution/job-http"

test("HTTP v2 profiles keep v1 strict and bind canonical origin/path/method/address space", () => {
  const definition = definitionOf(presets[0]!)
  const rule = { id: "docs", type: "http", effect: "allow", method: "GET",
    origin: "https://docs.example.com", pathPrefix: "/reference", addressSpace: "public" } as const
  const value = { ...definition, schemaVersion: 2, permissions: { unmatched: "deny", rules: [rule] } }
  const parsed = Schema.decodeUnknownSync(Profile.Definition)(value)
  expect(() => Schema.decodeUnknownSync(Profile.Definition)({ ...value, schemaVersion: 1 })).toThrow()
  const decide = (url: string) => profileDecision(parsed, { type: "http", method: "GET", url })
  expect(decide("https://docs.example.com/reference?q=test")).toBe("allow")
  expect(decide("https://docs.example.com/reference/api")).toBe("allow")
  for (const url of ["https://docs.example.com/reference-other", "http://docs.example.com/reference",
    "https://docs.example.com.attacker.invalid/reference", "https://docs.example.com:8443/reference",
    "https://user:password@docs.example.com/reference", "https://docs.example.com/reference/%252e%252e",
    "https://docs.example.com/reference/../secret", "file:///reference"])
    expect(decide(url), url).toBe("deny")
  const denied: Profile.Definition = { ...parsed, permissions: { ...parsed.permissions, rules: [...parsed.permissions.rules,
    { ...rule, id: "private", effect: "deny", pathPrefix: "/reference/private" }] } }
  expect(profileDecision(denied, { type: "http", method: "GET", url: "https://docs.example.com/reference/private/a" })).toBe("deny")
  for (const origin of ["https://docs.example.com/", "https://user@docs.example.com", "https://DOCS.example.com",
    "https://docs.example.com.", "http://127.1"]) expect(() =>
      Schema.decodeUnknownSync(Profile.HttpRule)({ ...rule, origin })).toThrow()
  expect(() => Schema.decodeUnknownSync(Profile.HttpRule)({ ...rule, addressSpace: "loopback" })).toThrow()
  expect(Scope.target("https://docs.example.com/reference").href).toBe("https://docs.example.com/reference")
})

test("public requests reject private, special, mixed DNS and IPv6 transition targets", async () => {
  for (const address of ["0.0.0.0", "10.1.2.3", "127.0.0.1", "169.254.169.254", "172.16.0.1", "192.168.1.1",
    "100.100.100.200", "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "255.255.255.255",
    "::1", "::ffff:127.0.0.1", "2002:7f00:1::"]) expect(Http.isPublicAddress(address), address).toBe(false)
  expect(Http.isPublicAddress("8.8.8.8")).toBe(true)
  const resolver = async () => [{ address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 }]
  await expect(Http.resolve(new URL("https://fixture.invalid"), { addressSpace: "public" }, resolver)).rejects.toThrow("address space")
  await expect(Http.resolve(new URL("http://127.0.0.1"), { addressSpace: "public" })).rejects.toThrow("address space")
  expect(await Http.resolve(new URL("http://127.0.0.1"), { addressSpace: "loopback" })).toMatchObject({ address: "127.0.0.1" })
})

for (const stop of ["timeout", "abort"] as const) for (const late of ["resolve", "reject"] as const)
test(`job HTTP ${stop} releases a stalled DNS lookup and ignores its late ${late}`, async () => {
  const dns = Promise.withResolvers<{ address: string; family: number }[]>()
  const started = Promise.withResolvers<void>()
  const resolver = () => { started.resolve(); return dns.promise }
  const controller = new AbortController()
  let requests = 0
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    requests++; return new Response("must not be reached")
  } })
  const url = new URL(server.url); url.hostname = "localhost"
  const result = Http.get({ url, addressSpace: "loopback", timeoutMs: stop === "timeout" ? 30 : 10_000,
    maximumBytes: 100, signal: controller.signal }, resolver).then(() => "unexpected success", (error) => String(error))
  try {
    await started.promise
    if (stop === "abort") controller.abort()
    const outcome = await Promise.race([result, Bun.sleep(500).then(() => "still waiting for DNS")])
    expect(outcome).toContain(stop === "timeout" ? "timed out" : "aborted")
    if (late === "resolve") dns.resolve([{ address: "127.0.0.1", family: 4 }])
    else dns.reject(new Error("late resolver failure"))
    await Bun.sleep(30)
    expect(requests).toBe(0)
  } finally {
    controller.abort()
    dns.resolve([{ address: "127.0.0.1", family: 4 }])
    await result
    server.stop(true)
  }
})

test("bounded job HTTP performs literal GET, rejects redirects/oversize/encoding, and aborts sockets", async () => {
  const seen: { path: string; authorization: string | null; cookie: string | null; method: string }[] = []
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const pathname = new URL(request.url).pathname
    seen.push({ path: pathname, authorization: request.headers.get("authorization"), cookie: request.headers.get("cookie"), method: request.method })
    if (pathname === "/redirect") return new Response(null, { status: 302, headers: { location: "/unexpected" } })
    if (pathname === "/large") return new Response("x".repeat(1000))
    if (pathname === "/stream-large") return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(250)); controller.close() },
    }))
    if (pathname === "/encoded") return new Response("compressed", { headers: { "content-encoding": "gzip" } })
    if (pathname === "/hang") return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("waiting")) } }))
    return new Response("fixture", { headers: { "content-type": "text/plain" } })
  } })
  const get = (pathname: string, extra: Partial<Exclude<Parameters<typeof Http.get>[0], { addressSpace: "private" }>> = {}) => Http.get({
    url: new URL(pathname, server.url), addressSpace: "loopback", timeoutMs: 1000, maximumBytes: 100,
    signal: new AbortController().signal, ...extra,
  })
  try {
    expect((await get("/ok")).body.toString()).toBe("fixture")
    expect(seen[0]).toEqual({ path: "/ok", authorization: null, cookie: null, method: "GET" })
    for (const path of ["/redirect", "/large", "/stream-large", "/encoded"]) await expect(get(path), path).rejects.toThrow()
    expect(seen.some((item) => item.path === "/unexpected")).toBe(false)
    const count = seen.length
    await expect(get("/private", { addressSpace: "public" })).rejects.toThrow("address space")
    expect(seen).toHaveLength(count)
    await expect(get("/ok", { maximumBytes: 3 })).rejects.toThrow("too large")
    await expect(get("/hang", { timeoutMs: 30 })).rejects.toThrow("timed out")
    const controller = new AbortController()
    const pending = get("/hang", { signal: controller.signal })
    setTimeout(() => controller.abort(), 30)
    await expect(pending).rejects.toThrow()
  } finally { server.stop(true) }
}, 15_000)

test("job HTTP uses one deadline for DNS and the body, then closes the response socket", async () => {
  const sockets = new Set<Socket>()
  const closed = Promise.withResolvers<void>()
  let received = false
  const server = createServer((_request, response) => {
    received = true
    response.writeHead(200, { "content-type": "text/plain" })
    response.write("waiting")
  }).on("connection", (socket) => {
    sockets.add(socket); socket.on("close", () => { sockets.delete(socket); closed.resolve() })
  })
  await new Promise<void>((accept) => server.listen(0, "127.0.0.1", accept))
  const address = server.address() as { port: number }
  const controller = new AbortController()
  const resolver = async () => {
    await Bun.sleep(600)
    return [{ address: "127.0.0.1", family: 4 }]
  }
  const result = Http.get({ url: new URL(`http://localhost:${address.port}`), addressSpace: "loopback",
    maximumBytes: 100, timeoutMs: 1000, signal: controller.signal }, resolver)
    .then(() => "unexpected success", (error) => String(error))
  try {
    expect(await Promise.race([result, Bun.sleep(1300).then(() => "deadline was restarted after DNS")]))
      .toContain("timed out")
    expect(received).toBe(true)
    expect(await Promise.race([closed.promise.then(() => true), Bun.sleep(1000).then(() => false)]))
      .toBe(true)
  } finally {
    controller.abort()
    await result
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((accept) => server.close(() => accept()))
  }
}, 10_000)

test("job HTTPS rejects an untrusted certificate before sending the request", async () => {
  const { generateCa } = await import("@anthropic-ai/sandbox-runtime")
  const fixture = generateCa({ cn: "localhost", validityDays: 1 })
  let received = 0
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
    tls: { cert: fixture.certPem, key: fixture.keyPem },
    fetch() { received++; return new Response("untrusted") },
  })
  try {
    await expect(Http.get({ url: server.url, addressSpace: "loopback", timeoutMs: 2000,
      maximumBytes: 100, signal: new AbortController().signal })).rejects.toThrow(/certificate|self.signed|TLS/i)
    expect(received).toBe(0)
  } finally { server.stop(true) }
}, 10_000)
