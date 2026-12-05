import { createHash } from "node:crypto"
import { Schema } from "effect"
import { PermissionProfile as Profile } from "../../contracts/security/profile"

export const MAX_DOCUMENT_BYTES = 128 * 1024
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value !== null && typeof value === "object") return `{${Object.entries(value)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`
  return JSON.stringify(value)
}
export function digest(definition: Profile.Definition) {
  return "sha256:" + createHash("sha256").update(canonical(definition)).digest("hex")
}
export function validate<A, I>(schema: Schema.Codec<A, I>, value: unknown): A {
  try {
    const decoded = Schema.decodeUnknownSync(schema)(value)
    if (Buffer.byteLength(JSON.stringify(decoded)) > MAX_DOCUMENT_BYTES)
      throw new Error("Profile data exceeds 128 KiB")
    return decoded
  } catch {
    throw new Profile.Error({ code: "invalid", message: "Invalid profile data: check required fields, rule types, paths, unique rule IDs and positive limits" })
  }
}
export function parseDocument(text: string): Profile.Document {
  if (Buffer.byteLength(text) > MAX_DOCUMENT_BYTES)
    throw new Profile.Error({ code: "invalid", message: "Profile document exceeds 128 KiB" })
  try { return Schema.decodeUnknownSync(Schema.fromJsonString(Profile.Document))(text) } catch {
    throw new Profile.Error({ code: "invalid", message: "Invalid profile JSON or unsupported schema; runtime trust and source fields cannot be imported" })
  }
}
export function definitionOf(document: Profile.Document): Profile.Definition {
  return validate(Profile.Definition, { schemaVersion: document.schemaVersion,
    permissions: document.permissions, execution: document.execution, defaults: document.defaults })
}
export function preview(value: unknown): Profile.Preview {
  const document = validate(Profile.Document, value)
  const definition = definitionOf(document)
  if (definition.permissions.applicationTools !== undefined)
    return { document, digest: digest(definition), summary: [
      ...definition.permissions.applicationTools.map((tool) => `Application tool: ${tool}`),
      "Interactive host only; tools outside the application profile are denied",
    ] }
  const summary = definition.permissions.rules.map((rule) => rule.type === "filesystem"
    ? `${rule.effect}: ${rule.access.join("/")} ${rule.root}/${rule.paths.join(", ")}`
    : rule.type === "http" ? `${rule.effect}: GET ${rule.origin}${rule.pathPrefix} (${rule.addressSpace}${rule.addressSpace === "private" ? `: ${rule.cidrs.join(", ")}` : ""}${rule.addressFamily ? "; IPv6 only" : ""}; no redirects)`
      : `${rule.effect}: ${rule.command.program} ${rule.command.args.map((arg) => JSON.stringify(arg)).join(" ")} (cwd: ${rule.command.cwd})`)
  return { document, digest: digest(definition), summary: [...summary,
    `Unmatched actions: ${definition.permissions.unmatched}; sandbox required; subprocess network denied`,
    definition.execution.processFilesystem === "disabled"
      ? "File tools only; subprocesses, HTTP tools and process verification are disabled"
      : definition.execution.processFilesystem === "build-tree"
      ? `Subprocess filesystem: private 8 MiB build tree; ${definition.execution.buildTree!.inputs.length} explicit inputs; selected outputs become review candidates, never automatic workspace writes (Linux only)`
      : definition.execution.processFilesystem === "read-only"
      ? definition.execution.processTemporaryStorage
        ? "Subprocess filesystem: host files read-only, including persistent scratch; file tools retain their profile permissions"
        : "Subprocess filesystem: read-only, including scratch; file tools retain their profile permissions"
      : definition.execution.processFilesystem === "existing-files"
        ? "Subprocess filesystem: write existing regular files only; no create, delete or rename; hard-linked/protected files stay read-only (Linux only)"
        : "Subprocess filesystem: profile permissions, narrowed by host protections",
    ...(definition.execution.processTemporaryStorage ? [
      `Disposable process storage: ${definition.execution.processTemporaryStorage.maxBytes} bytes per command; HOME/TMPDIR are private; discarded on exit (Linux only)`,
    ] : []),
    definition.execution.processFilesystem === "build-tree"
      ? "Build-tree write rules select review candidates; workspace mutation tools are disabled for this job mode"
      : "File-tool write includes creation, modification, renaming and deletion within the granted scope",
    "Host protections remain authoritative; importing does not grant execution or inference spending"] }
}
