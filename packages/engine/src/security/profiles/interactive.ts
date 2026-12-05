import { Schema } from "effect"
import { PermissionProfile as Profile } from "../../contracts/security/profile"
import { digest, MAX_DOCUMENT_BYTES, validate } from "./codec"

const configuration = Schema.Struct({
  profile: Schema.Struct({
    profileID: Profile.ID,
    revision: Profile.PositiveInt,
    digest: Profile.Revision.fields.digest,
    definition: Profile.Definition,
  }),
  tools: Schema.Array(Schema.Struct({
    id: Profile.ID,
    description: Schema.String.check(Schema.isMaxLength(1024)),
    inputSchema: Schema.Record(Schema.String, Schema.Unknown),
  })).check(Schema.isMaxLength(16)),
  endpoint: Schema.String.pipe(Schema.optional),
  input: Schema.Struct({
    images: Schema.Boolean,
    skills: Schema.Array(Schema.Struct({
      name: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/)),
      description: Schema.String.check(Schema.isMaxLength(512)),
      content: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(12_000)),
    })).check(Schema.isMaxLength(16)),
  }).pipe(Schema.optional),
}).annotate({ parseOptions: { onExcessProperty: "error" } })

export const toolName = (id: string) => id.replaceAll(".", "_")

function load(raw: string, token: string | undefined) {
  if (process.env.PHINS_SAFE_MODE !== "1" || Buffer.byteLength(raw) > MAX_DOCUMENT_BYTES)
    throw new Error("Interactive profile requires a bounded private launcher configuration")
  const config = validate(Schema.fromJsonString(configuration), raw)
  const { definition, ...binding } = config.profile
  const allowed = definition.permissions.applicationTools
  if (definition.schemaVersion !== 9 || !allowed || digest(definition) !== binding.digest)
    throw new Error("Interactive profile digest or version is invalid")
  if (config.input && new Set(config.input.skills.map(({ name }) => name)).size !== config.input.skills.length)
    throw new Error("Interactive skill names must be unique")
  const names = new Set<string>()
  for (const tool of config.tools) {
    const name = toolName(tool.id)
    if (!allowed.includes(tool.id) || names.has(name) || tool.inputSchema.type !== "object")
      throw new Error("Interactive tool catalog exceeds the pinned profile")
    names.add(name)
  }
  const endpoint = config.endpoint && URL.parse(config.endpoint)
  if (config.tools.length > 0 && (!endpoint || endpoint.protocol !== "http:" ||
      endpoint.hostname !== "127.0.0.1" || !endpoint.port || endpoint.pathname !== "/tool" ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      !token || !/^[a-f0-9]{64}$/.test(token)))
    throw new Error("Interactive tools require an authenticated loopback adapter")
  return { ...config, binding, token, limits: definition.defaults.limits }
}

const raw = process.env.PHINS_INTERACTIVE_PROFILE
export const interactiveProfile = raw === undefined ? undefined : load(raw, process.env.PHINS_INTERACTIVE_TOKEN)

const coding = process.env.PHINS_CODING_TOOL_PROFILE
export const codingToolProfile = coding === undefined ? undefined : load(coding, process.env.PHINS_CODING_TOOL_TOKEN)
if (codingToolProfile && (interactiveProfile || codingToolProfile.input || codingToolProfile.tools.length === 0 ||
    codingToolProfile.tools.some(tool => !tool.id.startsWith("app.")))) {
  throw new Error("A Coding launcher tool profile can only contribute application tools")
}
