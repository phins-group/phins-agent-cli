import type { Tool as ExternalTool } from "@modelcontextprotocol/sdk/types.js"
import { Effect, Layer, Schema } from "effect"
import { McpSchema } from "../extensions/mcp/schema"
import { codingToolProfile, interactiveProfile, toolName } from "../security/profiles/interactive"
import { Tool } from "./definition"
import { Tools } from "./registration"

const Output = Schema.Record(Schema.String, Schema.Unknown)

/** Each leaf binds an authorized capability. The model supplies only its arguments. */
export const profileToolLayer = Layer.effectDiscard(Effect.gen(function* () {
  const profile = interactiveProfile ?? codingToolProfile
  if (!profile) return
  const registry = yield* Tools.Service
  const tools = profile.tools.map((descriptor) => {
    const inputJsonSchema = descriptor.inputSchema as ExternalTool["inputSchema"]
    const validate = McpSchema.validator.getValidator<Record<string, unknown>>(inputJsonSchema)
    return [toolName(descriptor.id), Tool.make({
      description: descriptor.description,
      input: Schema.Record(Schema.String, Schema.Unknown).check(
        Schema.makeFilter((args) => validate(args).valid || "Invalid application tool arguments"),
      ),
      inputJsonSchema,
      output: Output,
      execute: (input, context) => Effect.tryPromise({
        try: async (signal) => {
          const response = await fetch(profile.endpoint!, {
            method: "POST",
            redirect: "error",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${profile.token}` },
            body: JSON.stringify({ capability: descriptor.id, input,
              profile: profile.binding, sessionID: context.sessionID, callID: context.toolCallID }),
            signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
          })
          if (!response.ok) {
            await response.body?.cancel()
            throw new Error("Application tool refused")
          }
          const reader = response.body?.getReader()
          if (!reader) throw new Error("Application tool result is empty")
          const decoder = new TextDecoder("utf-8", { fatal: true })
          let size = 0
          let data = ""
          try {
            while (true) {
              const part = await reader.read()
              if (part.done) break
              size += part.value.byteLength
              if (size > 8192) throw new Error("Application tool result exceeds its bound")
              data += decoder.decode(part.value, { stream: true })
            }
          } finally {
            await reader.cancel().catch(() => undefined)
          }
          return Schema.decodeUnknownSync(Output)(JSON.parse(data + decoder.decode()))
        },
        catch: () => new Tool.Failure({ message: "Application tool was denied or is unavailable" }),
      }),
      toModelOutput: ({ output }) => [{ type: "text", text: JSON.stringify(output) }],
    })] as const
  })
  yield* registry.register(Object.fromEntries(tools)).pipe(Effect.orDie)
}))
