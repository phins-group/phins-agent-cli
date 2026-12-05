/** Portable profile definitions and management contracts. Runtime trust is never imported. */
export * as PermissionProfile from "./profile"

import { Schema } from "effect"
import { isIP } from "node:net"
import * as PrivateIPv4 from "../../shared/private-ipv4"
import * as IPv6 from "../../shared/ipv6-address"
import { Config as BuildTree } from "./build-tree"

const strict = { parseOptions: { onExcessProperty: "error" as const } }
export const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))
const boundedText = (max: number) => Schema.String.check(Schema.isMaxLength(max),
  Schema.makeFilter<string>((value) => !value.includes("\0") || "NUL characters are not allowed"))
export const ID = boundedText(96).check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/))
export const Name = boundedText(160).check(Schema.makeFilter<string>((value) => value.trim().length > 0 || "Name must not be blank"))
export const Description = boundedText(2000)
export const Root = Schema.Literals(["workspace", "scratch"])
const Pattern = boundedText(512).check(Schema.makeFilter<string>((value) => {
  if (!value || value.startsWith("/") || value.includes("\\") || value.includes(":")) return "Use a relative portable path pattern"
  if (value.split("/").some((part) => part === ".." || part === "." || part === "")) return "Path pattern must stay within its root"
  if (/[\u0000-\u001f\u007f]/.test(value)) return "Control characters are not allowed"
  return true
}))
const RuleID = ID
const Effect = Schema.Literals(["allow", "deny"])
const Access = Schema.Array(Schema.Literals(["read", "write"])).check(Schema.isMinLength(1), Schema.isMaxLength(2),
  Schema.makeFilter<readonly string[]>((values) => new Set(values).size === values.length || "Duplicate access operation"))

export const FilesystemRule = Schema.Struct({
  id: RuleID, type: Schema.Literal("filesystem"), effect: Effect,
  root: Root, paths: Schema.Array(Pattern).check(Schema.isMinLength(1), Schema.isMaxLength(128)), access: Access,
}).annotate(strict)
export const Command = Schema.Struct({
  // A portable executable name, resolved by the trusted launcher, never a shell expression.
  program: boundedText(128).check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/)),
  args: Schema.Array(boundedText(4096)).check(Schema.isMaxLength(64)),
  cwd: Root,
}).annotate(strict)
export const ProcessRule = Schema.Struct({
  id: RuleID, type: Schema.Literal("process"), effect: Effect, command: Command,
}).annotate(strict)
const Origin = boundedText(2048).check(Schema.makeFilter<string>((value) => {
  try {
    const url = new URL(value)
    return ["http:", "https:"].includes(url.protocol) && url.origin === value &&
      !url.hostname.endsWith(".") || "Use an exact canonical HTTP(S) origin without a path or credentials"
  } catch { return "Invalid HTTP origin" }
}))
const PathPrefix = boundedText(2048).check(Schema.makeFilter<string>((value) =>
  value.startsWith("/") && !/[%?#\\\u0000-\u0020\u007f]/.test(value) && !value.includes("//") &&
  new URL(value, "https://profile.invalid").pathname === value || "Use a normalized, unescaped absolute path prefix"))
const httpFields = {
  id: RuleID, type: Schema.Literal("http"), effect: Effect,
  method: Schema.Literal("GET"), origin: Origin, pathPrefix: PathPrefix,
  addressFamily: Schema.Literal("ipv6").pipe(Schema.optional),
}
const legacyHttpRule = Schema.Struct({
  ...httpFields,
  addressSpace: Schema.Literals(["public", "loopback"]),
}).annotate(strict).check(Schema.makeFilter<{ addressSpace: string; origin: string; addressFamily?: string }>((value) => {
  const hostname = new URL(value.origin).hostname
  if (value.addressFamily === "ipv6") {
    if (value.addressSpace === "loopback") return hostname === "localhost" || hostname === "[::1]" || "IPv6 loopback rules require localhost or ::1"
    const address = hostname.replace(/^\[|\]$/g, "")
    return !isIP(address) || IPv6.isPublicAddress(address) || "IPv6 public IP origins must be qualified global unicast addresses"
  }
  if (value.addressSpace !== "loopback") return true
  return hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(hostname) ||
    "Loopback rules require localhost or a loopback IP origin"
}))
const PrivateCIDR = boundedText(43).check(Schema.makeFilter<string>((value) =>
  !!PrivateIPv4.parseCIDR(value) || !!IPv6.parsePrivateCIDR(value) || "Use a canonical RFC 1918 IPv4 or ULA IPv6 CIDR"))
const privateHttpRule = Schema.Struct({
  ...httpFields, addressSpace: Schema.Literal("private"),
  cidrs: Schema.Array(PrivateCIDR).check(Schema.isMinLength(1), Schema.isMaxLength(32),
    Schema.makeFilter<readonly string[]>((values) => new Set(values).size === values.length || "Duplicate private CIDR")),
}).annotate(strict).check(Schema.makeFilter<{ origin: string; cidrs: readonly string[]; addressFamily?: string }>((value) => {
  const ipv6 = value.addressFamily === "ipv6"
  if (value.cidrs.some((cidr) => !(ipv6 ? IPv6.parsePrivateCIDR(cidr) : PrivateIPv4.parseCIDR(cidr))))
    return "Private CIDRs must match the rule's explicit address family"
  const hostname = new URL(value.origin).hostname.replace(/^\[|\]$/g, "")
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return "Private rules cannot target localhost"
  return !isIP(hostname) || (ipv6
    ? IPv6.isPrivateAddress(hostname) && value.cidrs.some((cidr) => IPv6.contains(IPv6.parsePrivateCIDR(cidr)!, hostname))
    : value.cidrs.some((cidr) => PrivateIPv4.contains(PrivateIPv4.parseCIDR(cidr)!, hostname))) ||
    "Private IP origins must belong to an explicitly allowed CIDR"
}))
export const HttpRule = Schema.Union([legacyHttpRule, privateHttpRule]).annotate(strict)
export const Rule = Schema.Union([FilesystemRule, ProcessRule, HttpRule])
export type Rule = typeof Rule.Type
const versionedHTTP = Schema.makeFilter<{ schemaVersion: number; permissions: { rules: readonly { type: string }[] } }>(
  (value) => value.schemaVersion >= 2 || !value.permissions.rules.some((rule) => rule.type === "http") ||
    "HTTP rules require schemaVersion 2 or later")
const versionedPrivateHTTP = Schema.makeFilter<{ schemaVersion: number; permissions: { rules: readonly Rule[] } }>((value) => {
  const http = value.permissions.rules.filter((rule) => rule.type === "http")
  if (value.schemaVersion < 6 && http.some((rule) => rule.addressSpace === "private"))
    return "Private HTTP rules require schemaVersion 6 or later"
  if (value.schemaVersion < 7 && http.some((rule) => rule.addressFamily !== undefined))
    return "Explicit IPv6 HTTP rules require schemaVersion 7 or later"
  const allows = http.filter((rule) => rule.effect === "allow")
  const includes = (prefix: string, target: string) => prefix === target || target.startsWith(prefix.endsWith("/") ? prefix : prefix + "/")
  if (allows.some((rule) => allows.some((other) => rule.origin === other.origin && rule.addressFamily !== other.addressFamily &&
    (includes(rule.pathPrefix, other.pathPrefix) || includes(other.pathPrefix, rule.pathPrefix)))))
    return "Overlapping HTTP allow rules must use the same address family"
  return !allows.some((rule) => rule.addressSpace === "private" && allows.some((other) =>
    other.addressSpace !== "private" && rule.origin === other.origin &&
    (includes(rule.pathPrefix, other.pathPrefix) || includes(other.pathPrefix, rule.pathPrefix)))) ||
    "Overlapping HTTP allow rules cannot mix private and other address spaces"
})
const versionedProcessFilesystem = Schema.makeFilter<{
  schemaVersion: number; execution: { processFilesystem?: string }
}>((value) => (value.schemaVersion >= 3 ? value.execution.processFilesystem !== undefined
  : value.execution.processFilesystem === undefined) || "Schema v3 and later require an explicit processFilesystem mode; earlier versions cannot set it")
const versionedTemporaryStorage = Schema.makeFilter<{
  schemaVersion: number; execution: { processFilesystem?: string; processTemporaryStorage?: unknown }
}>((value) => (value.schemaVersion >= 6
  ? value.execution.processTemporaryStorage === undefined || value.execution.processFilesystem === "read-only"
  : value.schemaVersion === 4
  ? value.execution.processFilesystem === "read-only" && value.execution.processTemporaryStorage !== undefined
  : value.execution.processTemporaryStorage === undefined) ||
  "Temporary storage requires read-only host files and schema v4 or v6 and later; v4 requires explicit temporary storage")
const versionedExistingFiles = Schema.makeFilter<{
  schemaVersion: number; execution: { processFilesystem?: string }
}>((value) => (value.schemaVersion >= 6 || (value.schemaVersion === 5 ? value.execution.processFilesystem === "existing-files"
  : value.execution.processFilesystem !== "existing-files")) ||
  "Existing-files subprocess writes require schema v5 or later; v5 requires this mode")
const versionedBuildTree = Schema.makeFilter<{ schemaVersion: number; execution: { processFilesystem?: string; buildTree?: unknown; processTemporaryStorage?: unknown } }>(
  (value) => (value.execution.processFilesystem === "build-tree"
    ? value.schemaVersion >= 8 && value.execution.buildTree !== undefined && value.execution.processTemporaryStorage === undefined
    : value.execution.buildTree === undefined) || "Build-tree requires schema v8, explicit selections and no separate temporary storage")

/** Capacity of one disposable process mount, not a process-wide memory budget. */
export const ProcessTemporaryStorage = Schema.Struct({
  maxBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1024 * 1024), Schema.isLessThanOrEqualTo(256 * 1024 * 1024)),
}).annotate(strict)

export const Limits = Schema.Struct({
  maxModelCalls: PositiveInt,
  maxEstimatedTokens: PositiveInt,
  maxActiveSeconds: PositiveInt,
  maxElapsedSeconds: PositiveInt,
  maxProcessSeconds: PositiveInt,
}).annotate(strict).check(Schema.makeFilter<{
  maxActiveSeconds: number; maxElapsedSeconds: number; maxProcessSeconds: number
}>((value) => value.maxProcessSeconds <= value.maxActiveSeconds && value.maxActiveSeconds <= value.maxElapsedSeconds
  || "Process duration must not exceed active duration, which must not exceed elapsed duration"))
export type Limits = typeof Limits.Type

const applicationProfile = Schema.makeFilter<{
  schemaVersion: number
  permissions: { unmatched: string; rules: readonly Rule[]; applicationTools?: readonly string[] }
  execution: { processFilesystem?: string; processTemporaryStorage?: unknown }
}>(({ schemaVersion, permissions, execution }) => {
  if (schemaVersion !== 9)
    return permissions.applicationTools === undefined || "Application tools require profile schema v9"
  return (permissions.applicationTools !== undefined && permissions.unmatched === "deny" &&
    permissions.rules.length === 0 && execution.processFilesystem === "read-only" &&
    execution.processTemporaryStorage === undefined) || "Interactive application profiles require a closed tool list and read-only process policy"
})

const fileToolsProfile = Schema.makeFilter<{
  schemaVersion: number
  permissions: { unmatched: string; rules: readonly Rule[] }
  execution: { processFilesystem?: string; processTemporaryStorage?: unknown }
}>(({ schemaVersion, permissions, execution }) =>
  (schemaVersion === 10 ? execution.processFilesystem === "disabled" && execution.processTemporaryStorage === undefined &&
    permissions.unmatched === "deny" && permissions.rules.every((rule) => rule.type === "filesystem")
    : execution.processFilesystem !== "disabled") || "Profile schema v10 requires explicit file rules, deny by default, and disabled subprocesses")

/** Versioned policy only. Mutable presentation metadata is stored separately. */
export const Definition = Schema.Struct({
  schemaVersion: Schema.Literals([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
  permissions: Schema.Struct({
    unmatched: Schema.Literals(["request-approval", "deny"]),
    rules: Schema.Array(Rule).check(Schema.isMaxLength(128),
      Schema.makeFilter<readonly Rule[]>((rules) => new Set(rules.map((rule) => rule.id)).size === rules.length || "Duplicate rule ID")),
    applicationTools: Schema.Array(ID).check(Schema.isMaxLength(16),
      Schema.makeFilter<readonly string[]>((ids) => new Set(ids).size === ids.length || "Duplicate application tool")).pipe(Schema.optional),
  }).annotate(strict),
  execution: Schema.Struct({
    sandbox: Schema.Literal("required"),
    processNetwork: Schema.Literal("deny"),
    environment: Schema.Literal("minimal"),
    processFilesystem: Schema.Literals(["profile", "read-only", "existing-files", "build-tree", "disabled"]).pipe(Schema.optional),
    processTemporaryStorage: ProcessTemporaryStorage.pipe(Schema.optional),
    buildTree: BuildTree.pipe(Schema.optional),
  }).annotate(strict),
  defaults: Schema.Struct({
    limits: Limits,
    approval: Schema.Struct({
      onRequired: Schema.Literal("suspend-job"),
      requestTimeoutSeconds: PositiveInt,
    }).annotate(strict),
  }).annotate(strict),
}).check(versionedHTTP, versionedPrivateHTTP, versionedProcessFilesystem, versionedTemporaryStorage, versionedExistingFiles, versionedBuildTree, applicationProfile, fileToolsProfile).annotate({ ...strict, identifier: "PermissionProfile.Definition" })
export type Definition = typeof Definition.Type

export const Document = Schema.Struct({
  id: ID, name: Name, description: Description, revision: PositiveInt,
  ...Definition.fields,
}).check(versionedHTTP, versionedPrivateHTTP, versionedProcessFilesystem, versionedTemporaryStorage, versionedExistingFiles, versionedBuildTree, applicationProfile, fileToolsProfile).annotate({ ...strict, identifier: "PermissionProfile.Document" })
export type Document = typeof Document.Type
export const Metadata = Schema.Struct({
  id: ID, name: Name, description: Description,
  source: Schema.Literals(["builtin", "user", "imported"]),
  status: Schema.Literals(["active", "archived"]),
  currentRevision: PositiveInt, version: PositiveInt,
  createdAt: Schema.Number, updatedAt: Schema.Number,
}).annotate(strict)
export type Metadata = typeof Metadata.Type
export const Revision = Schema.Struct({
  profileID: ID, revision: PositiveInt, definition: Definition,
  digest: Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/)), createdAt: Schema.Number,
}).annotate(strict)
export type Revision = typeof Revision.Type
export const Detail = Schema.Struct({ profile: Metadata, revision: Revision }).annotate(strict)
export type Detail = typeof Detail.Type
export const Scope = Schema.Struct({ projectID: Schema.String, directory: Schema.String }).annotate(strict)
export type Scope = typeof Scope.Type
export const Default = Schema.Struct({ ...Scope.fields, profileID: ID, revision: PositiveInt }).annotate(strict)
export type Default = typeof Default.Type
export const Preview = Schema.Struct({
  document: Document, digest: Revision.fields.digest,
  summary: Schema.Array(Schema.String),
}).annotate(strict)
export type Preview = typeof Preview.Type

export const Create = Schema.Struct({ name: Name, description: Description, definition: Definition }).annotate(strict)
export type Create = typeof Create.Type
export const Rename = Schema.Struct({ expectedVersion: PositiveInt, name: Name, description: Description }).annotate(strict)
export type Rename = typeof Rename.Type
export const Revise = Schema.Struct({ expectedVersion: PositiveInt, definition: Definition }).annotate(strict)
export type Revise = typeof Revise.Type
export const Archive = Schema.Struct({ expectedVersion: PositiveInt, archived: Schema.Boolean }).annotate(strict)
export type Archive = typeof Archive.Type
export const Clone = Schema.Struct({ revision: PositiveInt, name: Name }).annotate(strict)
export type Clone = typeof Clone.Type
export const Import = Schema.Struct({ document: Document, expectedDigest: Revision.fields.digest }).annotate(strict)
export type Import = typeof Import.Type
export const SelectDefault = Schema.Struct({ profileID: ID, revision: PositiveInt, expectedDigest: Revision.fields.digest }).annotate(strict)
export type SelectDefault = typeof SelectDefault.Type

export class Error extends Schema.TaggedErrorClass<Error>()("PermissionProfile.Error", {
  code: Schema.Literals(["invalid", "not-found", "conflict", "archived", "builtin"]),
  message: Schema.String,
}) {}
