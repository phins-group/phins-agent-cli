import { Argument, Flag } from "effect/unstable/cli"
import { CommandTree } from "./command-tree"

const project = () => Flag.string("project").pipe(Flag.optional)
export const McpCommands = CommandTree.defineCommand("mcp", {
  description: "Connect MCP servers (connectors) to this project",
  commands: [
    CommandTree.defineCommand("list", { description: "Connect the project's MCP servers and show their status and tool names",
      params: { project: project() } }),
    CommandTree.defineCommand("add", { description: "Add a local MCP server to .phins config; secrets come from host environment variables",
      params: { name: Argument.string("name"), command: Argument.string("command").pipe(Argument.variadic({ min: 1 })),
        env: Flag.string("env").pipe(Flag.atLeast(0), Flag.withDescription("Pass a host variable: KEY or KEY=HOST_VAR (names only, never values)")),
        project: project() } }),
    CommandTree.defineCommand("remove", { params: { name: Argument.string("name"), project: project() } }),
  ],
})
