export * as RoutineTool from "./routine"

import { Effect, Layer, Schema } from "effect"
import { Routine } from "../contracts/jobs/routine"
import { ToolFailure } from "../inference/api"
import { JobContext } from "../jobs/context"
import { validateSchedule } from "../jobs/cron"
import * as LocalPolicy from "../security/launcher-policy"
import { Database } from "../storage/database"
import { RoutineStore } from "../storage/routines"
import { Location } from "../workspace/location"
import { Tool } from "./definition"
import { Tools } from "./registration"

export const name = "routine"

const Input = Schema.Struct({
  action: Schema.Literals(["draft", "list", "show", "notes"]),
  id: Schema.optional(Schema.String).annotate({ description: "Routine id, for show and notes." }),
  name: Schema.optional(Schema.String),
  instructions: Schema.optional(Schema.String).annotate({
    description: "For draft: what each run must do, self-contained, in the user's words and language.",
  }),
  cron: Schema.optional(Schema.String).annotate({ description: "For draft: five-field cron, e.g. \"0 8 * * 1-5\". Omit for manual runs only." }),
  timezone: Schema.optional(Schema.String).annotate({ description: "IANA time zone for cron, e.g. Asia/Ho_Chi_Minh." }),
  maxCostUSD: Schema.optional(Schema.Number).annotate({ description: "For draft: proposed USD cap for each run." }),
  monthlyUSD: Schema.optional(Schema.Number),
  mcpTools: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: "For draft: exact MCP tool names each run needs (as listed by `phins mcp list`); omit when none.",
  }),
  notes: Schema.optional(Schema.String).annotate({ description: "For notes: full replacement of the notes every run receives." }),
})

const summary = (info: Routine.Info) =>
  `${info.id} · ${info.name} · ${info.status}` +
  (info.schedule ? ` · ${info.schedule.cron} (${info.schedule.timezone})` : " · manual") +
  ` · $${info.maxCostUSD}/run${info.monthlyUSD ? `, $${info.monthlyUSD}/month` : ""}` +
  (info.mcpTools?.length ? ` · MCP tools: ${info.mcpTools.join(", ")}` : "") +
  (info.nextRunAt ? ` · next ${new Date(info.nextRunAt).toISOString()}` : "") +
  (info.reason ? ` · ${info.reason}` : "")

export const layer = Layer.effectDiscard(Effect.gen(function* () {
  // Launcher-managed runs (Orbit) do not create local routines.
  if (LocalPolicy.enabled) return
  const tools = yield* Tools.Service
  const location = yield* Location.Service
  const database = yield* Database.Service
  const scope = { projectID: location.project.id, directory: location.directory, projectDirectory: location.project.directory,
    ...(location.vcs?.type === "git" ? { projectVcs: "git" as const } : {}) }
  const store = <A, E>(work: Effect.Effect<A, E, Database.Service>) => work.pipe(Effect.provideService(Database.Service, database))

  yield* tools.register({
    [name]: Tool.make({
      description:
        "Manage routines: recurring work that runs as background jobs. draft saves a proposal (name, instructions, optional cron " +
        "and time zone, per-run USD cap); it never runs or spends anything. Only the user can approve it, with " +
        "`phins routine approve <id>`. list and show report routines and their status; notes replaces the notes every run receives.",
      input: Input,
      output: Schema.Struct({ text: Schema.String }),
      execute: (input) => Effect.gen(function* () {
        if (yield* JobContext.Current) return yield* new ToolFailure({ message: "Routines cannot be managed from inside a background job." })
        if (input.action === "list") {
          const items = yield* store(RoutineStore.list(scope))
          return { text: items.length ? items.map(summary).join("\n") : "No routines in this workspace." }
        }
        if (input.action === "draft") {
          const draft = yield* Schema.decodeUnknownEffect(Routine.Draft)({ name: input.name, instructions: input.instructions,
            maxCostUSD: input.maxCostUSD, ...(input.monthlyUSD === undefined ? {} : { monthlyUSD: input.monthlyUSD }),
            ...(input.mcpTools?.length ? { mcpTools: input.mcpTools } : {}),
            ...(input.cron ? { schedule: { cron: input.cron, timezone: input.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone } } : {}) })
            .pipe(Effect.mapError(() => new ToolFailure({ message: "draft needs name, instructions, a positive maxCostUSD and valid, unique mcpTools names." })))
          yield* Effect.try({ try: () => validateSchedule(draft.schedule),
            catch: (cause) => new ToolFailure({ message: cause instanceof Error ? cause.message : "Invalid schedule" }) })
          const info = yield* store(RoutineStore.create(scope, draft))
          return { text: `Draft saved: ${summary(info)}\nAsk the user to review and approve it with: phins routine approve ${info.id}` }
        }
        if (!input.id) return yield* new ToolFailure({ message: `${input.action} needs the routine id.` })
        if (input.action === "show") {
          const { info } = yield* store(RoutineStore.get(scope, input.id))
          const runs = yield* store(RoutineStore.runs(info.id, 5))
          return { text: [summary(info), "", "Instructions:", info.instructions,
            ...(info.notes ? ["", "Notes:", info.notes] : []),
            ...(info.lastReport ? ["", "Last report:", info.lastReport] : []),
            ...(runs.length ? ["", "Recent runs:", ...runs.map((run) =>
              `${new Date(run.startedAt).toISOString()} ${run.trigger} ${run.outcome ?? "running"} $${(run.costUSD ?? run.reservedUSD).toFixed(4)}`)] : []),
          ].join("\n") }
        }
        const info = yield* store(RoutineStore.update(scope, input.id, (current) => ({ ...current, notes: input.notes ?? "" })))
        return { text: `Notes updated for ${summary(info)}` }
      }).pipe(Effect.mapError((error) => error instanceof ToolFailure ? error : new ToolFailure({ message: error.message }))),
      toModelOutput: ({ output }) => [{ type: "text", text: output.text }],
    }),
  }).pipe(Effect.orDie)
}))
