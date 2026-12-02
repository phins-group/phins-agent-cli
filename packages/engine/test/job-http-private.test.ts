import { expect, test } from "bun:test"
import { Schema } from "effect"
import { PermissionProfile as Profile } from "../src/contracts/security/profile"
import { definitionOf, digest, parseDocument, preview } from "../src/security/profiles/codec"
import { presets } from "../src/security/profiles/presets"
import { profileDecision } from "../src/security/grants/policy"
import * as Scope from "../src/security/grants/http"
import * as Http from "../src/execution/job-http"
import * as IPv4 from "../src/shared/private-ipv4"

const rule = { id: "intranet", type: "http", effect: "allow", method: "GET",
  origin: "https://docs.internal.example", pathPrefix: "/guide", addressSpace: "private", cidrs: ["10.42.0.0/16"] } as const
const document: Profile.Document = { ...presets[0]!, schemaVersion: 6,
  execution: { ...presets[0]!.execution, processFilesystem: "read-only" },
  permissions: { unmatched: "deny", rules: [rule] } }

test("v6 private HTTP requires canonical bounded CIDRs and leaves v1-v5 definitions unchanged", () => {
  expect(parseDocument(JSON.stringify(document))).toEqual(document)
  expect(preview(document).summary.join("\n")).toContain("private: 10.42.0.0/16")
  for (const cidr of ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "10.42.1.9/32"])
    expect(Schema.decodeUnknownSync(Profile.HttpRule)({ ...rule, cidrs: [cidr] }).addressSpace).toBe("private")
  for (const cidrs of [undefined, [], ["10.0.0.0"], ["10.0.0.0/7"], ["172.16.0.0/11"], ["192.168.0.0/15"],
    ["0.0.0.0/0"], ["169.254.169.254/32"], ["100.100.100.200/32"], ["127.0.0.1/32"], ["8.8.8.8/32"],
    ["fc00::/7"], ["::ffff:10.42.0.1/128"], ["10.42.1.1/24"], ["10.042.0.0/16"], ["10.42.0.0/016"],
    ["10.42.0.0/33"], ["10.42.0.0/-1"], ["10.42.0.0/16", "10.42.0.0/16"],
    Array.from({ length: 33 }, (_, index) => `10.42.0.${index}/32`)])
    expect(() => Schema.decodeUnknownSync(Profile.HttpRule)({ ...rule, cidrs }), JSON.stringify(cidrs)).toThrow()
  for (const addressSpace of ["public", "loopback"])
    expect(() => Schema.decodeUnknownSync(Profile.HttpRule)({ ...rule, addressSpace })).toThrow()
  for (const origin of ["http://localhost", "http://api.localhost", "http://127.0.0.1", "http://[::1]",
    "http://169.254.169.254", "http://10.43.0.1", "http://[::ffff:a2a:1]"])
    expect(() => Schema.decodeUnknownSync(Profile.HttpRule)({ ...rule, origin })).toThrow()
  expect(Schema.decodeUnknownSync(Profile.HttpRule)({ ...rule, origin: "http://10.42.0.1" }).origin).toBe("http://10.42.0.1")
  for (const schemaVersion of [1, 2, 3, 4, 5] as const) {
    const execution = schemaVersion < 3 ? presets[0]!.execution : schemaVersion === 4
      ? { ...document.execution, processTemporaryStorage: { maxBytes: 1048576 } }
      : { ...document.execution, processFilesystem: schemaVersion === 5 ? "existing-files" as const : "read-only" as const }
    const old = { ...document, schemaVersion, execution, permissions: presets[0]!.permissions }
    expect(preview(parseDocument(JSON.stringify(old))).digest).toBe(digest(definitionOf(old)))
    expect(() => parseDocument(JSON.stringify({ ...old, permissions: document.permissions }))).toThrow()
  }
  // V6 composes qualified execution modes without broadening any OS adapter.
  for (const processFilesystem of ["profile", "read-only", "existing-files"] as const)
    expect(parseDocument(JSON.stringify({ ...document, execution: { ...document.execution, processFilesystem } }))
      .execution.processFilesystem).toBe(processFilesystem)
  expect(parseDocument(JSON.stringify({ ...document, execution: { ...document.execution,
    processTemporaryStorage: { maxBytes: 1048576 } } })).execution.processTemporaryStorage?.maxBytes).toBe(1048576)
  for (const processFilesystem of [undefined, "existing-files", "profile"])
    expect(() => parseDocument(JSON.stringify({ ...document, execution: { ...document.execution,
      processFilesystem, processTemporaryStorage: { maxBytes: 1048576 } } }))).toThrow()
})

test("private HTTP scope combines only matching grants, keeps URL denials and rejects ambiguous spaces", () => {
  const rules: Profile.Rule[] = [rule, { ...rule, id: "second", pathPrefix: "/guide/api", cidrs: ["192.168.8.0/24"] },
    { ...rule, id: "elsewhere", pathPrefix: "/elsewhere", cidrs: ["172.16.0.0/12"] },
    { ...rule, id: "deny", effect: "deny", pathPrefix: "/guide/secret" }]
  const definition = definitionOf({ ...document, permissions: { unmatched: "request-approval", rules } })
  const url = new URL("https://docs.internal.example/guide/api")
  expect(profileDecision(definition, { type: "http", url: url.href, method: "GET" })).toBe("allow")
  expect(Scope.addressPolicy(definition, url)).toEqual({ addressSpace: "private", cidrs: ["10.42.0.0/16", "192.168.8.0/24"] })
  expect(profileDecision(definition, { type: "http", url: new URL("/guide/secret", url).href, method: "GET" })).toBe("deny")
  expect(Scope.addressPolicy(definition, new URL("/unmatched", url))).toEqual({ addressSpace: "public" })
  for (const pathPrefix of ["/", "/guide", "/guide/api"]) {
    const { cidrs: _, ...publicRule } = rule
    expect(() => definitionOf({ ...document, permissions: { unmatched: "deny", rules: [rule,
      { ...publicRule, id: "public", addressSpace: "public", pathPrefix }] } })).toThrow()
  }
  expect(() => definitionOf({ ...document, permissions: { unmatched: "deny", rules: [rule,
    { id: "public", type: "http", method: "GET", effect: "allow", origin: rule.origin,
      pathPrefix: "/guide-other", addressSpace: "public" }] } })).not.toThrow()
})

test("private DNS validates every answer, canonical ranges, IP families and a snapshot of the allowlist", async () => {
  const policy = { addressSpace: "private" as const, cidrs: ["10.42.0.0/16", "192.168.8.0/24"] }
  const url = new URL(rule.origin)
  const lookup = (addresses: string[]) => async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }))
  expect(await Http.resolve(url, policy, lookup(["10.42.0.1", "192.168.8.254"]))).toEqual({ address: "10.42.0.1", family: 4 })
  for (const address of ["10.41.255.255", "10.43.0.0", "192.168.7.255", "192.168.9.0", "172.16.0.1",
    "127.0.0.1", "169.254.169.254", "100.100.100.200", "8.8.8.8", "::1", "fc00::1", "::ffff:10.42.0.1"])
    await expect(Http.resolve(url, policy, lookup(["10.42.0.1", address])), address).rejects.toThrow("address space")
  await expect(Http.resolve(url, policy, lookup([]))).rejects.toThrow("address space")
  await expect(Http.resolve(url, policy, async () => [{ address: "10.42.0.1", family: 6 }])).rejects.toThrow("address space")
  for (const cidrs of [[], ["0.0.0.0/0"], ["10.42.0.1/16"]])
    await expect(Http.resolve(url, { addressSpace: "private", cidrs }, lookup(["10.42.0.1"]))).rejects.toThrow()
  const dns = Promise.withResolvers<{ address: string; family: number }[]>()
  const pending = Http.resolve(url, policy, () => dns.promise)
  policy.cidrs.push("10.99.0.0/16")
  dns.resolve([{ address: "10.99.0.1", family: 4 }])
  await expect(pending).rejects.toThrow("address space")
})

test("private HTTP rejects loopback DNS before opening a socket, even with a granted origin", async () => {
  let count = 0
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { count++; return new Response("must not connect") } })
  try {
    const url = new URL(server.url); url.hostname = "docs.internal.example"
    await expect(Http.get({ url, addressSpace: "private", cidrs: ["10.42.0.0/16"], maximumBytes: 100,
      timeoutMs: 1000, signal: new AbortController().signal }, async () => [{ address: "127.0.0.1", family: 4 }]))
      .rejects.toThrow("address space")
    expect(count).toBe(0)
  } finally { server.stop(true) }
})

// Explicit opt-in: this address must belong to a disposable, externally isolated
// fixture network. Ordinary local tests never discover or contact a LAN service.
const fixtureAddress = process.env.PHINS_TEST_PRIVATE_HTTP_ADDRESS
test.skipIf(!fixtureAddress)("private HTTP pins DNS to the allowed fixture IP and never follows a redirect", async () => {
  const cidr = `${fixtureAddress}/32`
  expect(IPv4.parseCIDR(cidr)).toBeDefined()
  const seen: { host: string | null; path: string; auth: string | null; cookie: string | null }[] = []
  const server = Bun.serve({ hostname: fixtureAddress!, port: 0, fetch(request) {
    const pathname = new URL(request.url).pathname
    seen.push({ host: request.headers.get("host"), path: pathname, auth: request.headers.get("authorization"), cookie: request.headers.get("cookie") })
    return pathname === "/redirect" ? new Response(null, { status: 302, headers: { location: "/unexpected" } }) : new Response("fixture")
  } })
  let lookups = 0
  const url = new URL(server.url); url.hostname = "docs.internal.example"
  const resolver = async () => { lookups++; return [{ address: fixtureAddress!, family: 4 }] }
  const request = (url: URL) => Http.get({ url, addressSpace: "private", cidrs: [cidr], timeoutMs: 1000,
    maximumBytes: 100, signal: new AbortController().signal }, resolver)
  try {
    expect((await request(url)).body.toString()).toBe("fixture")
    expect(lookups).toBe(1)
    expect(seen[0]).toEqual({ host: url.host, path: "/", auth: null, cookie: null })
    await expect(request(new URL("/redirect", url))).rejects.toThrow("redirects")
    expect(lookups).toBe(2)
    expect(seen.map((item) => item.path)).toEqual(["/", "/redirect"])
  } finally { server.stop(true) }
})
