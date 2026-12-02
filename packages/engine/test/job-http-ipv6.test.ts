import { expect, test } from "bun:test"
import { Schema } from "effect"
import { PermissionProfile as Profile } from "../src/contracts/security/profile"
import { definitionOf, parseDocument, preview } from "../src/security/profiles/codec"
import { presets } from "../src/security/profiles/presets"
import * as Scope from "../src/security/grants/http"
import * as Http from "../src/execution/job-http"
import * as IPv6 from "../src/shared/ipv6-address"

const rule = { id: "docs-v6", type: "http", effect: "allow", method: "GET", origin: "https://docs.internal.example",
  pathPrefix: "/guide", addressSpace: "private", addressFamily: "ipv6", cidrs: ["fd42:1234:5678::/48"] } as const
const document: Profile.Document = { ...presets[0]!, schemaVersion: 7,
  execution: { ...presets[0]!.execution, processFilesystem: "read-only" }, permissions: { unmatched: "deny", rules: [rule] } }

test("v7 requires explicit IPv6 rules without changing earlier policy definitions", () => {
  expect(parseDocument(JSON.stringify(document))).toEqual(document)
  expect(preview(document).summary.join("\n")).toContain("IPv6 only")
  for (const addressFamily of [undefined, "ipv4", "any", 6, null])
    expect(() => parseDocument(JSON.stringify({ ...document, permissions: { unmatched: "deny", rules: [{ ...rule, addressFamily }] } }))).toThrow()
  for (const schemaVersion of [1, 2, 3, 4, 5, 6])
    expect(() => parseDocument(JSON.stringify({ ...document, schemaVersion }))).toThrow()
  expect(() => Schema.decodeUnknownSync(Profile.HttpRule)({ ...rule, headers: { authorization: "untrusted" } })).toThrow()
  for (const cidrs of [["10.42.0.0/16"], ["::/0"], ["fe80::/10"], ["ff00::/8"], ["2001:db8::/32"],
    ["::ffff:10.42.0.1/128"], ["fd42::1/64"], ["FD42::/16"], ["fd42:0::/16"], ["fd42::/016"],
    ["fd42::/129"], ["fd42::/64", "fd42::/64"], ["fd00:ec2::/32"], ["fd20:ce::254/128"]])
    expect(() => Schema.decodeUnknownSync(Profile.HttpRule)({ ...rule, cidrs }), JSON.stringify(cidrs)).toThrow()
  for (const cidrs of [["fc00::/7"], ["fd42::/16"], ["fd42:1234:5678::1/128"]])
    expect(Schema.decodeUnknownSync(Profile.HttpRule)({ ...rule, cidrs }).addressFamily).toBe("ipv6")
  for (const origin of ["http://127.0.0.1", "http://[::1]", "http://[fd00:ec2::254]", "http://[fd20:ce::254]"])
    expect(() => Schema.decodeUnknownSync(Profile.HttpRule)({ ...rule, origin, cidrs: ["fc00::/7"] })).toThrow()
  expect(() => Schema.decodeUnknownSync(Profile.HttpRule)({ ...rule, origin: "http://[fd43::1]" })).toThrow()
  expect(Schema.decodeUnknownSync(Profile.HttpRule)({ ...rule, origin: "http://[fd42:1234:5678::1]" }).origin)
    .toBe("http://[fd42:1234:5678::1]")
  const { cidrs: _, ...open } = rule
  expect(Schema.decodeUnknownSync(Profile.HttpRule)({ ...open, addressSpace: "loopback", origin: "http://[::1]" }).addressFamily).toBe("ipv6")
  expect(Schema.decodeUnknownSync(Profile.HttpRule)({ ...open, addressSpace: "public", origin: "https://[2606:4700:4700::1111]" }).addressFamily).toBe("ipv6")
  for (const origin of ["http://127.0.0.1", "http://[::1]", "http://[fd42::1]", "http://[2001:db8::1]"])
    expect(() => Schema.decodeUnknownSync(Profile.HttpRule)({ ...open, addressSpace: "public", origin })).toThrow()
})

test("IPv6 grants match one URL family and cannot be obtained through unmatched approval", () => {
  const definition = definitionOf(document), url = new URL(rule.origin + rule.pathPrefix)
  expect(Scope.addressPolicy(definition, url)).toEqual({ addressSpace: "private", addressFamily: "ipv6", cidrs: rule.cidrs })
  expect(Scope.addressPolicy(definition, new URL("/other", url))).toEqual({ addressSpace: "public" })
  const ipv4 = { ...rule, id: "v4", addressFamily: undefined, cidrs: ["10.42.0.0/16"] }
  expect(() => definitionOf({ ...document, permissions: { unmatched: "deny", rules: [rule, ipv4] } })).toThrow()
  expect(() => definitionOf({ ...document, permissions: { unmatched: "deny", rules: [rule, { ...ipv4, pathPrefix: "/other" }] } })).not.toThrow()
})

test("IPv6 classification rejects special, reserved, mapped, scoped and cloud-service destinations", () => {
  for (const address of ["2606:4700:4700::1111", "2001:4860:4860::8888", "2a00:1450::1", "2410::1", "2c00::1"])
    expect(IPv6.isPublicAddress(address), address).toBe(true)
  for (const address of ["::", "::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::808:808", "2002:7f00:1::",
    "2001::1", "2001:2::1", "2001:20::1", "2001:db8::1", "2620:4f:8000::1", "3fff::1", "3ffe::1",
    "3000::1", "2001:1000::1", "2420::1", "fe80::1", "ff02::1", "fd42::1", "fd00:ec2::254", "fd20:ce::254",
    "2606:4700::1%lo0", "8.8.8.8", "invalid"])
    expect(IPv6.isPublicAddress(address), address).toBe(false)
  const block = IPv6.parsePrivateCIDR("fd42:1234:5678::/48")!
  expect(IPv6.contains(block, "fd42:1234:5678:ffff:ffff:ffff:ffff:ffff")).toBe(true)
  expect(IPv6.contains(block, "fd42:1234:5679::")).toBe(false)
  expect(IPv6.contains(block, "fd42:1234:5677:ffff:ffff:ffff:ffff:ffff")).toBe(false)
  expect(IPv6.contains(block, "FD42:1234:5678::1")).toBe(true)
  for (const address of ["fd00:ec2::254", "fd00:ec2::253", "fd20:ce::254", "::ffff:10.42.0.1", "fe80::1", "fd42::1%lo0"])
    expect(IPv6.isPrivateAddress(address), address).toBe(false)
  expect(IPv6.isPrivateAddress("fd42::1")).toBe(true)
})

test("IPv6 DNS requests AAAA only and rejects every mixed/out-of-range answer set", async () => {
  const url = new URL(rule.origin), policy = Scope.addressPolicy(definitionOf(document), url)
  // Use a URL inside the rule when selecting its ranges.
  const selected = Scope.addressPolicy(definitionOf(document), new URL(rule.pathPrefix, url))
  expect(policy).toEqual({ addressSpace: "public" })
  const resolve = (addresses: string[]) => Http.resolve(url, selected, async (_host, options) => {
    expect(options).toEqual({ all: true, family: 6 })
    return addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }))
  })
  expect(await resolve(["fd42:1234:5678::1", "fd42:1234:5678::2"])).toMatchObject({ address: "fd42:1234:5678::1", family: 6 })
  for (const address of ["10.42.0.1", "::1", "fe80::1", "::ffff:10.42.0.1", "fd42:1234:5679::1", "2606:4700::1"])
    await expect(resolve(["fd42:1234:5678::1", address])).rejects.toThrow("address space")
  await expect(resolve([])).rejects.toThrow("address space")
  await expect(Http.resolve(url, selected, async () => [{ address: "fd42:1234:5678::1", family: 4 }])).rejects.toThrow("address space")
  for (const address of ["fd00:ec2::254", "fd20:ce::254"])
    await expect(Http.resolve(url, { addressSpace: "private", addressFamily: "ipv6", cidrs: ["fc00::/7"] },
      async () => [{ address, family: 6 }])).rejects.toThrow("address space")
  expect(await Http.resolve(new URL("https://fixture.invalid"), { addressSpace: "public", addressFamily: "ipv6" },
    async () => [{ address: "2001:4860:4860::8888", family: 6 }])).toMatchObject({ family: 6 })
  for (const address of ["::1", "fd42::1", "::ffff:8.8.8.8", "8.8.8.8", "2001:db8::1"])
    await expect(Http.resolve(url, { addressSpace: "public", addressFamily: "ipv6" }, async () => [
      { address: "2001:4860:4860::8888", family: 6 }, { address, family: address.includes(":") ? 6 : 4 },
    ])).rejects.toThrow("address space")
  await expect(Http.resolve(new URL("http://[2001:4860:4860::8888]"), { addressSpace: "public" })).rejects.toThrow("address space")
  await expect(Http.resolve(new URL("http://127.0.0.1"), { addressSpace: "loopback", addressFamily: "ipv6" })).rejects.toThrow("address space")
  // Legacy explicit ::1 origins retain their pre-v7 behavior.
  expect(await Http.resolve(new URL("http://[::1]"), { addressSpace: "loopback" })).toMatchObject({ family: 6 })
})

test("IPv6 GET pins one address, preserves Host and handles cancellation/deadline", async () => {
  const seen: { host: string | null; path: string; auth: string | null }[] = []
  const server = Bun.serve({ hostname: "::1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname
    seen.push({ host: request.headers.get("host"), path, auth: request.headers.get("authorization") })
    if (path === "/redirect") return new Response(null, { status: 302, headers: { location: "/unexpected" } })
    if (path === "/hang") return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("wait")) } }))
    return new Response("ipv6 fixture")
  } })
  let lookups = 0
  const dns = new URL(server.url); dns.hostname = "ipv6.fixture.invalid"
  const get = (url: URL, extra: { signal?: AbortSignal; timeoutMs?: number } = {}) => Http.get({
    url, addressSpace: "loopback", addressFamily: "ipv6", maximumBytes: 100, timeoutMs: 1000,
    signal: new AbortController().signal, ...extra,
  }, async (_host, options) => { expect(options.family).toBe(6); lookups++; return [{ address: "::1", family: 6 }] })
  try {
    expect((await get(dns)).body.toString()).toBe("ipv6 fixture")
    expect(lookups).toBe(1)
    expect(seen[0]).toEqual({ host: dns.host, path: "/", auth: null })
    expect((await get(server.url)).body.toString()).toBe("ipv6 fixture")
    expect(lookups).toBe(1)
    await expect(get(new URL("/redirect", dns))).rejects.toThrow("redirects")
    expect(seen.some((item) => item.path === "/unexpected")).toBe(false)
    await expect(get(new URL("/hang", dns), { timeoutMs: 30 })).rejects.toThrow("timed out")
    const controller = new AbortController(), pending = get(new URL("/hang", dns), { signal: controller.signal })
    setTimeout(() => controller.abort(), 30)
    await expect(pending).rejects.toThrow("aborted")
  } finally { server.stop(true) }
}, 10_000)

test("IPv6 timeout ignores a late AAAA result before it can open a connection", async () => {
  const dns = Promise.withResolvers<{ address: string; family: number }[]>(), started = Promise.withResolvers<void>()
  let requests = 0
  const server = Bun.serve({ hostname: "::1", port: 0, fetch() { requests++; return new Response("unexpected") } })
  const url = new URL(server.url); url.hostname = "ipv6.fixture.invalid"
  const result = Http.get({ url, addressSpace: "loopback", addressFamily: "ipv6", maximumBytes: 100,
    timeoutMs: 30, signal: new AbortController().signal }, () => { started.resolve(); return dns.promise })
    .then(() => "unexpected success", (error) => String(error))
  try {
    await started.promise
    expect(await Promise.race([result, Bun.sleep(500).then(() => "still waiting")])).toContain("timed out")
    dns.resolve([{ address: "::1", family: 6 }]); await Bun.sleep(30)
    expect(requests).toBe(0)
  } finally { dns.resolve([{ address: "::1", family: 6 }]); await result; server.stop(true) }
})

test("IPv6 HTTPS validates the certificate before sending HTTP headers", async () => {
  const { generateCa } = await import("@anthropic-ai/sandbox-runtime")
  const certificate = generateCa({ cn: "localhost", validityDays: 1 })
  let requests = 0
  const server = Bun.serve({ hostname: "::1", port: 0, tls: { cert: certificate.certPem, key: certificate.keyPem },
    fetch() { requests++; return new Response("untrusted") },
  })
  try {
    await expect(Http.get({ url: server.url, addressSpace: "loopback", addressFamily: "ipv6", maximumBytes: 100,
      timeoutMs: 2000, signal: new AbortController().signal })).rejects.toThrow(/certificate|self.signed|TLS/i)
    expect(requests).toBe(0)
  } finally { server.stop(true) }
}, 10_000)
