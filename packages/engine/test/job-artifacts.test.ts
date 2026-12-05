import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import type { Job } from "../src/contracts/jobs/job"
import { limits } from "../src/contracts/jobs/artifacts"
import { validate, type Binding } from "../src/jobs/artifacts"
import { hash } from "../src/security/grants/codec"
import { definitionOf } from "../src/security/profiles/codec"
import { presets } from "../src/security/profiles/presets"

function fixture() {
  const definition = definitionOf(presets[1]!)
  const identity = { directory: "/fixture", device: "1", inode: "2" }
  const jobID = `job_${"a".repeat(36)}`, grantID = `grt_${"b".repeat(36)}`
  const grant: Job.Grant = { id: grantID, jobID, projectID: "fixture", workspace: identity, scratch: identity,
    profileID: "builtin.code-local", profileName: "Code and test locally", revision: 1,
    profileDigest: hash(definition), definition, limits: definition.defaults.limits,
    enforcement: { adapter: "linux-bwrap-readonly-v1", hostPolicyDigest: hash({}), programs: [], checkedAt: 1 },
    issuedAt: 1000, expiresAt: 1000 + limits.retentionMs * 2 }
  const job: Job.Info = { id: jobID, requestID: "fixture", name: "Fixture", task: "Fixture", status: "prepared",
    grant, grantDigest: hash(grant), revocation: null, createdAt: 1000 }
  const binding: Binding = { job, attempt: 1, checkpointID: hash("checkpoint"), baseWorkspaceDigest: "c".repeat(64),
    command: { exitCode: 0, timedOut: false } }
  const payloads = new Map<string, Uint8Array>()
  function blob(value: string | Uint8Array) {
    const bytes = typeof value === "string" ? Buffer.from(value) : Buffer.from(value)
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`
    payloads.set(digest, bytes)
    return { digest, bytes: bytes.length }
  }
  const manifest = { schemaVersion: 1, jobID, grantID, grantDigest: job.grantDigest, attempt: 1,
    checkpointID: binding.checkpointID, baseWorkspaceDigest: binding.baseWorkspaceDigest,
    createdAt: 1500, expiresAt: 2000, command: { ...binding.command }, outputs: [{ kind: "directory", path: "src" }],
    changes: [{ operation: "update", path: "src/a.ts", before: blob("old\n"), after: blob("new\n") }] }
  const run = () => validate(JSON.stringify(manifest), payloads, binding, 1600)
  return { manifest, payloads, binding, blob, run }
}

test("binds text content to immutable candidate and preserves BOM, CRLF and Unicode", () => {
  const f = fixture()
  f.payloads.delete(f.manifest.changes[0]!.after.digest)
  f.manifest.changes[0]!.after = f.blob("\ufeffTiếng Việt\r\n")
  const result = f.run()
  expect(result.commandSucceeded).toBe(true)
  expect(result.texts[f.manifest.changes[0]!.after.digest]).toBe("\ufeffTiếng Việt\r\n")
  expect(Object.isFrozen(result.manifest.changes[0]!.after)).toBe(true)
  expect(Object.isFrozen(result.texts)).toBe(true)
  expect(result.digest).toBe(hash(result.manifest))
  f.payloads.get(f.manifest.changes[0]!.after.digest)!.fill(0)
  expect(result.texts[result.manifest.changes[0]!.after!.digest]).toBe("\ufeffTiếng Việt\r\n")
})

test("rejects unknown authority fields at every manifest level", () => {
  for (const target of ["root", "command", "output", "change", "blob"]) {
    const f = fixture()
    const value = target === "root" ? f.manifest : target === "command" ? f.manifest.command :
      target === "output" ? f.manifest.outputs[0] : target === "change" ? f.manifest.changes[0] : f.manifest.changes[0]!.after
    Object.assign(value!, { trusted: true })
    expect(f.run).toThrow()
  }
})

test("rejects unsafe, protected, glob and noncanonical paths in selectors and changes", () => {
  for (const path of ["../a", "/a", "C:/a", "src\\a", "src//a", "src/./a", "src/a\0", "src/a?", "src/[a]",
    "src/{a}", "src/.git/config", "src/.ENV.local", "src/.ssh/key", "src/a.pem", "src/e\u0301", "src/\ud800"]) {
    const f = fixture()
    f.manifest.outputs[0]!.path = path
    expect(f.run).toThrow()
    const g = fixture()
    g.manifest.changes[0]!.path = path
    expect(g.run).toThrow()
  }
})

test("literal selectors cannot widen scope or overlap by case or ancestry", () => {
  for (const output of [{ kind: "directory", path: "src/a" }, { kind: "file", path: "SRC/A.TS" },
    { kind: "directory", path: "" }, { kind: "directory", path: "SRC" }]) {
    const f = fixture()
    f.manifest.outputs.push(output)
    expect(f.run).toThrow()
  }
  for (const path of ["src", "src2/a.ts", "SRC/a.ts"]) {
    const f = fixture(); f.manifest.changes[0]!.path = path; expect(f.run).toThrow()
  }
  const f = fixture(); f.manifest.outputs = [{ kind: "file", path: "src/a.ts" }]; expect(f.run).not.toThrow()
})

test("rejects duplicate, case-alias, ancestor targets and unchanged updates", () => {
  for (const path of ["src/a.ts", "src/A.ts", "src/a.ts/child"]) {
    const f = fixture(); f.manifest.changes.push({ ...f.manifest.changes[0]!, path }); expect(f.run).toThrow()
  }
  const f = fixture(); f.manifest.changes[0]!.after = f.manifest.changes[0]!.before; expect(f.run).toThrow()
})

test("checks all immutable worker bindings and full grant digest", () => {
  for (const field of ["jobID", "grantID", "grantDigest", "attempt", "checkpointID", "baseWorkspaceDigest"]) {
    const f = fixture()
    Object.assign(f.manifest, { [field]: field === "attempt" ? 2 : field === "jobID" ? `job_${"d".repeat(36)}` :
      field === "grantID" ? `grt_${"d".repeat(36)}` : field === "baseWorkspaceDigest" ? "d".repeat(64) : hash("wrong") })
    expect(f.run).toThrow()
  }
  const f = fixture(); Object.assign(f.binding.job.grant.definition.permissions, { rules: [] }); expect(f.run).toThrow()
})

test("rejects expired, revoked, future or over-retained candidates", () => {
  for (const change of [{ createdAt: 1700 }, { createdAt: 999 }, { expiresAt: 1600 },
    { expiresAt: 1501 + limits.retentionMs }, { expiresAt: 1001 + limits.retentionMs * 2 }]) {
    const f = fixture(); Object.assign(f.manifest, change); expect(f.run).toThrow()
  }
  const revoked = fixture(); Object.assign(revoked.binding.job, { revocation: { reason: "stop", revokedAt: 1550 } }); expect(revoked.run).toThrow()
  const expired = fixture(); Object.assign(expired.binding.job, { status: "expired" }); expect(expired.run).toThrow()
})

test("ask and deny profiles cannot authorize candidates; before content needs read permission", () => {
  for (const rules of [[], [{ id: "write", type: "filesystem", effect: "allow", root: "workspace", paths: ["**"], access: ["write"] }],
    [...definitionOf(presets[1]!).permissions.rules, { id: "deny", type: "filesystem", effect: "deny", root: "workspace", paths: ["src/**"], access: ["write"] }]]) {
    const f = fixture()
    Object.assign(f.binding.job.grant.definition.permissions, { rules })
    Object.assign(f.binding.job, { grantDigest: hash(f.binding.job.grant) }); f.manifest.grantDigest = f.binding.job.grantDigest
    expect(f.run).toThrow()
  }
})

test("failed and timed-out commands remain evidence; cannot forge success", () => {
  for (const command of [{ exitCode: 1, timedOut: false }, { exitCode: null, timedOut: true }, { exitCode: 0, timedOut: true }]) {
    const f = fixture(); Object.assign(f.binding.command, command)
    expect(f.run).toThrow(); Object.assign(f.manifest.command, command); expect(f.run().commandSucceeded).toBe(false)
  }
})

test("payloads require exact size, digest, set membership and text encoding", () => {
  const missing = fixture(); missing.payloads.delete(missing.manifest.changes[0]!.after.digest); expect(missing.run).toThrow()
  const extra = fixture(); extra.blob("extra"); expect(extra.run).toThrow()
  const corrupt = fixture(); corrupt.payloads.get(corrupt.manifest.changes[0]!.after.digest)!.fill(120); expect(corrupt.run).toThrow()
  const size = fixture(); size.manifest.changes[0]!.after.bytes++; expect(size.run).toThrow()
  for (const data of [Buffer.from([0xc3, 0x28]), Buffer.from("binary\0"), Buffer.from([0x1b, 0x5b])]) {
    const f = fixture(); f.payloads.delete(f.manifest.changes[0]!.after.digest); f.manifest.changes[0]!.after = f.blob(data); expect(f.run).toThrow()
  }
})

test("bounds parsing, counts, individual and repeated logical bytes", () => {
  const f = fixture()
  expect(() => validate(" ".repeat(limits.manifestBytes + 1), f.payloads, f.binding, 1600)).toThrow("manifest byte limit")
  const huge = fixture(); huge.manifest.changes[0]!.after = huge.blob("a".repeat(limits.blobBytes + 1)); expect(huge.run).toThrow()
  const total = fixture(); total.payloads.clear()
  const before = total.blob("a".repeat(limits.blobBytes)), after = total.blob("b".repeat(limits.blobBytes))
  total.manifest.changes = [0, 1, 2].map((i) => ({ operation: "update", path: `src/${i}`, before, after }))
  expect(total.run).toThrow("logical content byte limit")
  const count = fixture(); count.manifest.changes = Array.from({ length: 129 }, (_, i) => ({ ...count.manifest.changes[0]!, path: `src/${i}` })); expect(count.run).toThrow()
  const empty = fixture(); empty.manifest.changes = []; expect(empty.run).toThrow()
  const selectors = fixture(); selectors.manifest.outputs = Array.from({ length: 17 }, (_, i) => ({ kind: "file", path: `src/${i}` })); expect(selectors.run).toThrow()
})

test("create and delete carry exact null sides; rename is explicit delete/create", () => {
  const f = fixture(), before = f.manifest.changes[0]!.before, after = f.manifest.changes[0]!.after
  const manifest = { ...f.manifest, changes: [
    { operation: "delete", path: "src/old.ts", before, after: null },
    { operation: "create", path: "src/new.ts", before: null, after },
  ] }
  expect(() => validate(JSON.stringify(manifest), f.payloads, f.binding, 1600)).not.toThrow()
  expect(() => validate(JSON.stringify({ ...manifest, changes: [{ operation: "rename", path: "src/old.ts", to: "src/new.ts", before, after }] }), f.payloads, f.binding, 1600)).toThrow()
})

test("safe numeric fields and actual grant expiry are mandatory", () => {
  for (const [field, value] of [["attempt", 0], ["attempt", 1.5], ["createdAt", -1], ["expiresAt", Number.MAX_SAFE_INTEGER + 1]] as const) {
    const f = fixture(); Object.assign(f.manifest, { [field]: value }); expect(f.run).toThrow()
  }
  const f = fixture()
  Object.assign(f.binding.job.grant, { expiresAt: 1800 })
  Object.assign(f.binding.job, { grantDigest: hash(f.binding.job.grant) })
  f.manifest.grantDigest = f.binding.job.grantDigest
  expect(f.run).toThrow("retention window")
  f.manifest.expiresAt = 1750; expect(f.run).not.toThrow()
  expect(() => validate(JSON.stringify(f.manifest), f.payloads, f.binding, 1800)).toThrow("inactive grant")
})
