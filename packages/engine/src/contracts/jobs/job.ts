/** Admission contracts. A prepared job is not queued or executing. */
export * as Job from "./job"
import { Schema } from "effect"
import { PermissionProfile as Profile } from "../security/profile"

const strict = { parseOptions: { onExcessProperty: "error" as const } }
export const ID = Schema.String.check(Schema.isPattern(/^job_[a-f0-9-]{36}$/))
export const GrantID = Schema.String.check(Schema.isPattern(/^grt_[a-f0-9-]{36}$/))
const text = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max),
  Schema.makeFilter<string>((value) => !!value.trim() && !value.includes("\0") || "Text must be nonblank and contain no NUL"))
export const Selection = Profile.SelectDefault
export const PreflightInput = Schema.Struct({
  profile: Selection.pipe(Schema.optional),
  limits: Profile.Limits.pipe(Schema.optional),
}).annotate(strict)
export type PreflightInput = typeof PreflightInput.Type
export const Prepare = Schema.Struct({
  ...PreflightInput.fields,
  requestID: Profile.ID,
  name: Profile.Name,
  task: text(64 * 1024),
}).annotate(strict)
export type Prepare = typeof Prepare.Type
export const Identity = Schema.Struct({ directory: text(4096), device: text(40), inode: text(40) }).annotate(strict)
export type Identity = typeof Identity.Type
export const Program = Schema.Struct({
  name: text(128), path: text(4096), digest: Profile.Revision.fields.digest,
}).annotate(strict)
export type Program = typeof Program.Type
export const Enforcement = Schema.Struct({
  adapter: Schema.Literals(["macos-seatbelt-v1", "linux-bwrap-readonly-v1", "linux-bwrap-temp-v1", "linux-bwrap-existing-files-v1", "linux-bwrap-build-tree-v1", "file-tools-v1", "windows-srt-v1"]),
  hostPolicyDigest: Profile.Revision.fields.digest,
  programs: Schema.Array(Program),
  checkedAt: Schema.Number,
}).annotate(strict)
export type Enforcement = typeof Enforcement.Type
export const Preflight = Schema.Struct({
  profileID: Profile.ID, profileName: Profile.Name, revision: Profile.PositiveInt,
  digest: Profile.Revision.fields.digest, workspace: Identity, limits: Profile.Limits,
  supported: Schema.Boolean, reasons: Schema.Array(Schema.String),
  enforcement: Enforcement.pipe(Schema.optional),
}).annotate(strict)
export type Preflight = typeof Preflight.Type

/** Immutable grant contents; revocation is a separate append-only record. */
export const Grant = Schema.Struct({
  id: GrantID, jobID: ID, projectID: Schema.String,
  workspace: Identity, scratch: Identity,
  profileID: Profile.ID, profileName: Profile.Name, revision: Profile.PositiveInt,
  profileDigest: Profile.Revision.fields.digest, definition: Profile.Definition,
  limits: Profile.Limits, enforcement: Enforcement,
  issuedAt: Schema.Number, expiresAt: Schema.Number,
}).annotate(strict)
export type Grant = typeof Grant.Type
export const Revocation = Schema.Struct({ reason: text(2000), revokedAt: Schema.Number }).annotate(strict)
export type Revocation = typeof Revocation.Type
export const Info = Schema.Struct({
  id: ID, requestID: Profile.ID, name: Profile.Name, task: text(64 * 1024),
  status: Schema.Literals(["prepared", "revoked", "expired"]),
  grant: Grant, grantDigest: Profile.Revision.fields.digest,
  revocation: Schema.NullOr(Revocation), createdAt: Schema.Number,
}).annotate(strict)
export type Info = typeof Info.Type
export const Revoke = Schema.Struct({ reason: text(2000) }).annotate(strict)
export type Revoke = typeof Revoke.Type
export class Error extends Schema.TaggedErrorClass<Error>()("Job.Error", {
  code: Schema.Literals(["invalid", "not-found", "conflict", "archived", "unsupported", "revoked", "expired", "workspace-changed"]),
  message: Schema.String,
}) {}
