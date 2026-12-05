import { Argument, Flag } from "effect/unstable/cli"
import { CommandTree } from "./command-tree"

const project = () => Flag.string("project").pipe(Flag.optional)
const id = () => Argument.string("routine-id")
const budget = () => ({ maxCost: Flag.float("max-cost").pipe(Flag.optional), monthly: Flag.float("monthly").pipe(Flag.optional) })
export const RoutineCommands = CommandTree.defineCommand("routine", {
  description: "Recurring agent work that runs as background jobs inside an approved budget",
  commands: [
    CommandTree.defineCommand("create", { description: "Save a draft routine; it does not run or spend until approved",
      params: { instructions: Argument.string("instructions"), name: Flag.string("name"),
        cron: Flag.string("cron").pipe(Flag.optional), timezone: Flag.string("timezone").pipe(Flag.optional),
        model: Flag.string("model").pipe(Flag.optional), profile: Flag.string("profile").pipe(Flag.optional),
        mcpTools: Flag.string("mcp-tools").pipe(Flag.optional, Flag.withDescription("Comma-separated MCP tool names each run may call (see phins mcp list)")),
        ...budget(), project: project() } }),
    CommandTree.defineCommand("list", { params: { project: project() } }),
    CommandTree.defineCommand("show", { params: { id: id(), project: project() } }),
    CommandTree.defineCommand("history", { description: "List runs with their job, cost and outcome", params: { id: id(), project: project() } }),
    CommandTree.defineCommand("approve", { description: "Activate a routine with its per-run and monthly budget; spending counts toward routines.spending_limit_usd",
      params: { id: id(), ...budget(), project: project() } }),
    CommandTree.defineCommand("pause", { params: { id: id(), reason: Flag.string("reason"), project: project() } }),
    CommandTree.defineCommand("resume", { params: { id: id(), project: project() } }),
    CommandTree.defineCommand("archive", { params: { id: id(), project: project() } }),
    CommandTree.defineCommand("notes", { description: "Replace the notes every run receives", params: { id: id(), text: Argument.string("text"), project: project() } }),
    CommandTree.defineCommand("run", { description: "Run an approved routine once now, inside its budget", params: { id: id(), project: project() } }),
  ],
})
