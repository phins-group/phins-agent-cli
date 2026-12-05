export * as MemoryContext from "./memory"

import { Effect, Layer, Schema } from "effect"
import { join } from "path"
import * as LocalPolicy from "../../security/launcher-policy"
import { FileAccess } from "../../workspace/files/access"
import { Location } from "../../workspace/location"
import { SystemContext } from "./system"
import { SystemContextRegistry } from "./registry"

/** Project memory lives in `.phins/memory/`; only its index enters the prompt, detail files are read on demand. */
export const directory = join(".phins", "memory")
export const index = join(directory, "MEMORY.md")
// The index is part of every request's stable prefix, so it stays small.
export const MAX_INDEX_BYTES = 4096
const key = SystemContext.Key.make("core/memory")

export const render = (content: string) => {
  const bytes = Buffer.from(content)
  const text = bytes.byteLength <= MAX_INDEX_BYTES
    ? content
    : `${bytes.subarray(0, MAX_INDEX_BYTES).toString("utf8").replace(/�$/, "")}\n[Index truncated at ${MAX_INDEX_BYTES} bytes; shorten ${index}.]`
  return `Project memory index (${index}). Each line points to a detail file under ${directory}/; read one when it is relevant.\n${text.trim()}`
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    // Launcher-managed runs (Orbit) keep their existing prompt.
    if (LocalPolicy.enabled) return
    const fs = yield* FileAccess.Service
    const location = yield* Location.Service
    const registry = yield* SystemContextRegistry.Service
    const file = FileAccess.resolve(join(location.project.directory, index))

    yield* registry.register({
      key,
      load: fs.readFileStringSafe(file).pipe(
        Effect.map((content) => content === undefined || !content.trim()
          ? SystemContext.empty
          : SystemContext.make({
            key,
            codec: Schema.toCodecJson(Schema.String),
            load: Effect.succeed(content),
            baseline: render,
            update: (_previous, current) => `The project memory index changed:\n${render(current)}`,
            removed: () => "The project memory index was removed.",
          })),
        Effect.catch(() => Effect.succeed(SystemContext.empty)),
      ),
    })
  }),
)
