import { Effect } from "effect"
import { SandboxCommands } from "../sandbox-commands"
import { CommandDispatcher } from "../dispatcher"

const commands = SandboxCommands.commands
const windows = () => Effect.tryPromise({
  try: async () => {
    if (process.platform !== "win32") throw new Error("The srt-win sandbox is for Windows; macOS and Linux jobs use the OS sandbox directly")
    return import("@phins/engine/execution/job-sandbox-windows")
  },
  catch: (cause) => cause instanceof Error ? cause : new Error("Windows sandbox unavailable"),
})
const run = <A>(work: (sandbox: typeof import("@phins/engine/execution/job-sandbox-windows")) => Promise<A>) =>
  windows().pipe(
    Effect.flatMap((sandbox) => Effect.tryPromise({ try: () => work(sandbox),
      catch: (cause) => cause instanceof Error ? cause : new Error("Windows sandbox operation failed") })),
    Effect.flatMap((value) => Effect.sync(() => process.stdout.write(JSON.stringify(value, null, 2) + "\n"))))

export const status = CommandDispatcher.defineHandler(commands.status, () => run((sandbox) => sandbox.status()))
export const install = CommandDispatcher.defineHandler(commands.install, () => run((sandbox) => sandbox.install()))
export const uninstall = CommandDispatcher.defineHandler(commands.uninstall, () => run((sandbox) => sandbox.uninstall()))
