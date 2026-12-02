import { Argument, Flag } from "effect/unstable/cli"
import { CommandTree } from "./command-tree"
const project = () => Flag.string("project").pipe(Flag.optional)
const revision = () => Flag.integer("revision").pipe(Flag.optional)
const id = () => Argument.string("profile-id")
export const ProfileCommands = CommandTree.defineCommand("profile", {
  description: "Manage named, versioned permission profiles in local SQLite; no inference",
  commands: [
    CommandTree.defineCommand("list", { params: { project: project() } }),
    CommandTree.defineCommand("show", { params: { id: id(), revision: revision(), project: project() } }),
    CommandTree.defineCommand("history", { params: { id: id(), project: project() } }),
    CommandTree.defineCommand("clone", { params: { id: id(), name: Flag.string("name"), revision: revision(), project: project() } }),
    CommandTree.defineCommand("rename", { params: { id: id(), name: Flag.string("name"),
      description: Flag.string("description").pipe(Flag.optional), project: project() } }),
    CommandTree.defineCommand("revise", { description: "Create an immutable policy revision from a portable profile JSON document",
      params: { id: id(), file: Flag.string("file"), expectedVersion: Flag.integer("expected-version"), project: project() } }),
    CommandTree.defineCommand("archive", { params: { id: id(), project: project() } }),
    CommandTree.defineCommand("restore", { params: { id: id(), project: project() } }),
    CommandTree.defineCommand("export", { params: { id: id(), revision: revision(), output: Flag.string("output").pipe(Flag.optional), project: project() } }),
    CommandTree.defineCommand("import", { description: "Preview JSON; --apply imports a new local copy without granting execution",
      params: { file: Argument.string("file"), apply: Flag.boolean("apply").pipe(Flag.withDefault(false)),
        digest: Flag.string("digest").pipe(Flag.optional), project: project() } }),
    CommandTree.defineCommand("default", { description: "Read or explicitly pin the default revision for this project",
      params: { id: Argument.string("profile-id").pipe(Argument.optional), revision: revision(), project: project() } }),
    CommandTree.defineCommand("clear-default", { params: { project: project() } }),
  ],
})
