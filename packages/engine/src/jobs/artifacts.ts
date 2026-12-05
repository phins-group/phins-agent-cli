/** Pure integrity/pinned-profile validation. No collector, store or mutation executor. */
import { createHash } from "node:crypto"
import { Schema } from "effect"
import { JobArtifacts as Artifact } from "../contracts/jobs/artifacts"
import type { Job } from "../contracts/jobs/job"
import { hash } from "../security/grants/codec"
import { profileDecision } from "../security/grants/policy"

export interface Binding {
  readonly job: Job.Info
  readonly attempt: number
  readonly checkpointID: string
  readonly baseWorkspaceDigest: string
  readonly command: Artifact.Command
}

const alias = (value: string) => value.toLowerCase().normalize("NFC")
const ancestor = (a: string, b: string) => a === "" || b.startsWith(`${a}/`)
function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child)
    Object.freeze(value)
  }
  return value
}
function reject(message: string): never { throw new Error(`Invalid job artifact: ${message}`) }

/** Trusted worker bindings must come from current durable state, never subprocess JSON.
 * This checks cached grant state only. Future collection/import must independently check
 * live revocation, attempt ownership, cancellation, host ceilings and canonical paths.
 */
export function validate(json: string, payloads: ReadonlyMap<string, Uint8Array>, binding: Binding, now = Date.now()) {
  if (Buffer.byteLength(json, "utf8") > Artifact.limits.manifestBytes) reject("manifest byte limit")
  const manifest = Schema.decodeUnknownSync(Schema.fromJsonString(Artifact.Manifest))(json)
  const { job } = binding
  if (!Number.isSafeInteger(now) || job.status !== "prepared" || job.revocation || now >= job.grant.expiresAt)
    reject("inactive grant")
  if (job.id !== job.grant.jobID || hash(job.grant) !== job.grantDigest ||
    manifest.jobID !== job.id || manifest.grantID !== job.grant.id || manifest.grantDigest !== job.grantDigest ||
    manifest.attempt !== binding.attempt || manifest.checkpointID !== binding.checkpointID ||
    manifest.baseWorkspaceDigest !== binding.baseWorkspaceDigest) reject("binding mismatch")
  if (manifest.command.exitCode !== binding.command.exitCode || manifest.command.timedOut !== binding.command.timedOut)
    reject("command outcome mismatch")
  if (manifest.createdAt < job.grant.issuedAt || manifest.createdAt > now || manifest.expiresAt <= now ||
    manifest.expiresAt > Math.min(job.grant.expiresAt, manifest.createdAt + Artifact.limits.retentionMs)) reject("retention window")

  for (let i = 0; i < manifest.outputs.length; i++) {
    const a = manifest.outputs[i]!
    for (const b of manifest.outputs.slice(i + 1)) {
      const ap = alias(a.path), bp = alias(b.path)
      if (ap === bp || (a.kind === "directory" && ancestor(ap, bp)) ||
        (b.kind === "directory" && ancestor(bp, ap))) reject("overlapping output selectors")
    }
  }
  const references = new Map<string, number>()
  let total = 0
  for (let i = 0; i < manifest.changes.length; i++) {
    const change = manifest.changes[i]!
    if (!manifest.outputs.some((output) => output.kind === "file" ? output.path === change.path : ancestor(output.path, change.path)))
      reject("path outside output selectors")
    for (const other of manifest.changes.slice(i + 1)) {
      const a = alias(change.path), b = alias(other.path)
      if (a === b || ancestor(a, b) || ancestor(b, a)) reject("colliding change paths")
    }
    for (const access of change.before ? ["read", "write"] as const : ["write"] as const) {
      if (profileDecision(job.grant.definition, { type: "filesystem", root: "workspace", path: change.path, access }) !== "allow")
        reject("pinned profile requires denial or approval")
    }
    if (change.before && change.after && change.before.digest === change.after.digest) reject("unchanged content")
    for (const blob of [change.before, change.after]) {
      if (!blob) continue
      total += blob.bytes
      if (total > Artifact.limits.totalBytes) reject("logical content byte limit")
      if (references.has(blob.digest) && references.get(blob.digest) !== blob.bytes) reject("inconsistent blob size")
      references.set(blob.digest, blob.bytes)
    }
  }
  if (payloads.size !== references.size) reject("unexpected or missing payloads")
  const texts: Record<string, string> = Object.create(null)
  for (const [digest, size] of references) {
    const input = payloads.get(digest)
    if (!input || input.byteLength !== size) reject("missing payload or size mismatch")
    // Own a bounded copy before hashing/decoding; callers cannot mutate the result.
    const bytes = Buffer.from(input)
    if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== digest) reject("payload digest mismatch")
    let text: string
    try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) }
    catch { reject("invalid UTF-8 payload") }
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) reject("binary/control payload")
    texts[digest] = text
  }
  return Object.freeze({ manifest: freeze(manifest), digest: hash(manifest), texts: Object.freeze(texts),
    commandSucceeded: manifest.command.exitCode === 0 && !manifest.command.timedOut })
}
