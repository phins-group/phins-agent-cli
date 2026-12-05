/** Hiện thực V2 `agent.list` bằng service AgentRegistry. @module */
import { AgentRegistry } from "../../../agents/registry"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { Api } from "../api"
import { response } from "../location"

export const AgentHandler = HttpApiBuilder.group(Api, "server.agent", (handlers) =>
  handlers.handle("agent.list", () =>
    Effect.gen(function* () {
      // The default agent comes first so clients that open on the first entry match the engine.
      return yield* response(AgentRegistry.Service.use((agent) => Effect.gen(function* () {
        const all = yield* agent.all()
        const selected = yield* agent.default()
        return selected ? [selected, ...all.filter((item) => item.id !== selected.id)] : all
      })))
    }),
  ),
)
