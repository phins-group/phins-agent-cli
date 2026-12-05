/** Trusted post-exit text collector. It never imports files into the workspace. */
import { createHash } from "node:crypto"
import { JobArtifacts as Artifact } from "../contracts/jobs/artifacts"
import { validate } from "../jobs/artifacts"
import { consume, limits, type Settled } from "./job-build-tree"
import * as Files from "./job-build-tree-files"

export async function collect(token: Settled, now = Date.now()) {
  const tree = consume(token), { binding } = tree
  const names = await Files.files(tree.root, tree.outputs, limits.entries)
  const aliases = new Map<string, string>()
  for (const name of new Set([...names, ...tree.before.keys()])) {
    const key = name.toLowerCase().normalize("NFC"), existing = aliases.get(key)
    if (existing && existing !== name) throw new Error("Build outputs collide with a baseline path alias")
    aliases.set(key, name)
  }
  const selected = (name: string) => tree.outputs.some((output) => output.kind === "file" ? name === output.path :
    !output.path || name.startsWith(`${output.path}/`))
  const paths = new Set([...names, ...[...tree.before.keys()].filter(selected)])
  const changes: Artifact.Manifest["changes"][number][] = []
  const payloads = new Map<string, Uint8Array>()
  let total = 0
  const blob = (bytes: Uint8Array) => {
    total += bytes.length
    if (total > Artifact.limits.totalBytes) throw new Error("Collected content exceeds logical byte limit")
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`
    payloads.set(digest, bytes)
    return { digest, bytes: bytes.length }
  }
  for (const name of [...paths].sort()) {
    const prior = tree.before.get(name)
    const after = names.includes(name) ? await Files.read(tree.root, name) : undefined
    if (prior && after && prior.mode !== after.mode) throw new Error("Artifact mode changes are unsupported")
    if (!prior && after && (after.mode & 0o111)) throw new Error("Executable output creation is unsupported")
    if (prior && after && prior.bytes.equals(after.bytes)) continue
    if (changes.length >= Artifact.limits.changes) throw new Error("Collected change count exceeds limit")
    if (prior && after) changes.push({ operation: "update", path: name, before: blob(prior.bytes), after: blob(after.bytes) })
    else if (prior) changes.push({ operation: "delete", path: name, before: blob(prior.bytes), after: null })
    else if (after) changes.push({ operation: "create", path: name, before: null, after: blob(after.bytes) })
  }
  tree.ensureActive()
  if (!changes.length) return null
  const job = binding.job
  const manifest: Artifact.Manifest = { schemaVersion: 1, jobID: job.id, grantID: job.grant.id, grantDigest: job.grantDigest,
    attempt: binding.attempt, checkpointID: binding.checkpointID, baseWorkspaceDigest: binding.baseWorkspaceDigest,
    createdAt: now, expiresAt: Math.min(now + Artifact.limits.retentionMs, job.grant.expiresAt), command: tree.command,
    outputs: tree.outputs, changes }
  return validate(JSON.stringify(manifest), payloads, { ...binding, command: tree.command }, now)
}
