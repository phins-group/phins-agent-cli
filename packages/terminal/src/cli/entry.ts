/**
 * Process entrypoint của CLI.
 *
 * Khai báo lazy handler map, cung cấp các service rồi giao parse,
 * dispatch và process lifecycle cho Effect CLI runtime.
 * @module
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { InstallationVersion } from "@phins/engine/runtime/version"
import * as Effect from "effect/Effect"
import { AppPaths } from "@phins/engine/runtime/paths"
import { Flag } from "@phins/engine/runtime/flags"
import { ensureProviderConfig } from "../shared/provider-setup"
import { Commands } from "./commands"
import { CommandDispatcher } from "./dispatcher"
import { TuiHost, type TuiHostLoader } from "../tui/host-config"

// Mapping này là registry implementation: command có spec nhưng thiếu loader
// sẽ chỉ là parent/help node, không thể thực thi side effect.
const Handlers = CommandDispatcher.bindHandlers(Commands, {
  $: () => import("./actions/interactive"),
  "agent-host": () => import("./actions/host"),
  ask: () => import("./actions/ask"),
  setup: () => import("./actions/setup"),
  uninstall: () => import("./actions/uninstall"),
  resume: () => import("./actions/resume"),
  job: {
    inbox: () => import("./actions/job").then((m) => ({ default: m.inbox })),
    acknowledge: () => import("./actions/job").then((m) => ({ default: m.acknowledge })),
    recovery: () => import("./actions/job").then((m) => ({ default: m.recovery })),
    reconcile: () => import("./actions/job").then((m) => ({ default: m.reconcile })),
    watch: () => import("./actions/job").then((m) => ({ default: m.watch })),
    startup: () => import("./actions/job").then((m) => ({ default: m.startup })),
    preflight: () => import("./actions/job").then((m) => ({ default: m.preflight })),
    prepare: () => import("./actions/job").then((m) => ({ default: m.prepare })),
    list: () => import("./actions/job").then((m) => ({ default: m.list })),
    show: () => import("./actions/job").then((m) => ({ default: m.show })),
    artifacts: () => import("./actions/job").then((m) => ({ default: m.artifacts })),
    artifact: () => import("./actions/job").then((m) => ({ default: m.artifact })),
    import: () => import("./actions/job").then((m) => ({ default: m.importCandidate })),
    revoke: () => import("./actions/job").then((m) => ({ default: m.revoke })),
    run: () => import("./actions/job").then((m) => ({ default: m.run })),
    start: () => import("./actions/job").then((m) => ({ default: m.start })),
    status: () => import("./actions/job").then((m) => ({ default: m.status })),
    approvals: () => import("./actions/job").then((m) => ({ default: m.approvals })),
    approve: () => import("./actions/job").then((m) => ({ default: m.approve })),
    deny: () => import("./actions/job").then((m) => ({ default: m.deny })),
    resume: () => import("./actions/job").then((m) => ({ default: m.resume })),
    cancel: () => import("./actions/job").then((m) => ({ default: m.cancel })),
  },
  mcp: {
    list: () => import("./actions/mcp").then((m) => ({ default: m.list })),
    add: () => import("./actions/mcp").then((m) => ({ default: m.add })),
    remove: () => import("./actions/mcp").then((m) => ({ default: m.remove })),
  },
  sandbox: {
    status: () => import("./actions/sandbox").then((m) => ({ default: m.status })),
    install: () => import("./actions/sandbox").then((m) => ({ default: m.install })),
    uninstall: () => import("./actions/sandbox").then((m) => ({ default: m.uninstall })),
  },
  routine: {
    create: () => import("./actions/routine").then((m) => ({ default: m.create })),
    list: () => import("./actions/routine").then((m) => ({ default: m.list })),
    show: () => import("./actions/routine").then((m) => ({ default: m.show })),
    history: () => import("./actions/routine").then((m) => ({ default: m.history })),
    approve: () => import("./actions/routine").then((m) => ({ default: m.approve })),
    pause: () => import("./actions/routine").then((m) => ({ default: m.pause })),
    resume: () => import("./actions/routine").then((m) => ({ default: m.resume })),
    archive: () => import("./actions/routine").then((m) => ({ default: m.archive })),
    notes: () => import("./actions/routine").then((m) => ({ default: m.notes })),
    run: () => import("./actions/routine").then((m) => ({ default: m.run })),
  },
  profile: {
    list: () => import("./actions/profile").then((m) => ({ default: m.list })),
    show: () => import("./actions/profile").then((m) => ({ default: m.show })),
    history: () => import("./actions/profile").then((m) => ({ default: m.history })),
    clone: () => import("./actions/profile").then((m) => ({ default: m.clone })),
    rename: () => import("./actions/profile").then((m) => ({ default: m.rename })),
    revise: () => import("./actions/profile").then((m) => ({ default: m.revise })),
    archive: () => import("./actions/profile").then((m) => ({ default: m.archive })),
    restore: () => import("./actions/profile").then((m) => ({ default: m.restore })),
    export: () => import("./actions/profile").then((m) => ({ default: m.exportProfile })),
    import: () => import("./actions/profile").then((m) => ({ default: m.importProfile })),
    default: () => import("./actions/profile").then((m) => ({ default: m.selectDefault })),
    "clear-default": () => import("./actions/profile").then((m) => ({ default: m.clearDefault })),
  },
})

export function runCli(argv?: ReadonlyArray<string>, options?: { tuiHost?: TuiHostLoader }) {
  const args = argv ?? process.argv.slice(2)
  const profile = args[0] === "uninstall" || args[0] === "profile" || args[0] === "job" || args[0] === "routine" || args[0] === "mcp" || args[0] === "sandbox" || args.includes("--help") || args.includes("--version")
    ? Effect.void
    : Effect.tryPromise(() => ensureProviderConfig(AppPaths.resolvePaths().config, Flag.PHINS_CONFIG))
  return profile.pipe(Effect.andThen(CommandDispatcher.runCommands(Commands, Handlers, {
    version: InstallationVersion,
    arguments: argv,
  })),
    Effect.provideService(TuiHost, options?.tuiHost),
    Effect.provide(NodeServices.layer), Effect.scoped,
  )
}
