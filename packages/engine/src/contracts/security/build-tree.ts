/** Literal selection shared by profile policy and artifact contracts; no job authority. */
import { Schema } from "effect"
import { protectedComponent, validRelative } from "../../security/grants/policy"
const strict = { parseOptions: { onExcessProperty: "error" as const } }
const relative = Schema.String.check(Schema.isMaxLength(512), Schema.makeFilter<string>((value) =>
  validRelative(value) && value.normalize("NFC") === value && Buffer.from(value).toString("utf8") === value && !/[*?\[\]{}]/.test(value) &&
  !value.split("/").some((part) => protectedComponent(part, true)) || "Unsafe build path"))
export const Path = relative.check(Schema.isMinLength(1))
export const Selector = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("file"), path: Path }).annotate(strict),
  Schema.Struct({ kind: Schema.Literal("directory"), path: relative }).annotate(strict),
])
export const Config = Schema.Struct({
  inputs: Schema.Array(Path).check(Schema.isMinLength(1), Schema.isMaxLength(128), Schema.makeFilter<readonly string[]>((paths) =>
    new Set(paths.map((p) => p.toLowerCase())).size === paths.length || "Duplicate build input")),
  outputs: Schema.Array(Selector).check(Schema.isMinLength(1), Schema.isMaxLength(16),
    Schema.makeFilter<readonly (typeof Selector.Type)[]>((items) => !items.some((a, i) => items.slice(i + 1).some((b) => {
      const ap = a.path.toLowerCase(), bp = b.path.toLowerCase()
      return ap === bp || (a.kind === "directory" && (!ap || bp.startsWith(`${ap}/`))) ||
        (b.kind === "directory" && (!bp || ap.startsWith(`${bp}/`)))
    })) || "Overlapping build output selectors")),
}).annotate(strict)
