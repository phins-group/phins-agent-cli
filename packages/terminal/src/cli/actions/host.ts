/** Internal execution host of this same CLI, never a second agent implementation. */
import { Effect } from "effect"
import { Commands } from "../commands"
import { CommandDispatcher } from "../dispatcher"
import { runAgentHost } from "../../agent/host"

export default CommandDispatcher.defineHandler(Commands.commands["agent-host"], (input) =>
  Effect.suspend(() => {
    let serving: Promise<void> | undefined
    return Effect.tryPromise((signal) => serving = runAgentHost(input, signal)).pipe(
      // Runtime signals interrupt the effect before its Promise has finished
      // releasing the host's connections and registration.
      Effect.onInterrupt(() => Effect.promise(async () => { await serving?.catch(() => {}) })),
    )
  }),
)
