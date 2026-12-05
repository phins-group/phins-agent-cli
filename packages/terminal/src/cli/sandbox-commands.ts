import { CommandTree } from "./command-tree"

export const SandboxCommands = CommandTree.defineCommand("sandbox", {
  description: "Windows process sandbox for job commands: installed only when you run install",
  commands: [
    CommandTree.defineCommand("status", { description: "Show whether the Windows sandbox user and network fence are installed" }),
    CommandTree.defineCommand("install", { description: "Create the srt-sandbox user and its network fence (asks for administrator approval once)" }),
    CommandTree.defineCommand("uninstall", { description: "Remove the srt-sandbox user and its network fence (asks for administrator approval)" }),
  ],
})
