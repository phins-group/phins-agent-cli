/** SQLite access for routines and their runs. Shared by the routine service and the agent's draft tool. */
export * as RoutineStore from "./routines"
import { randomUUID } from "node:crypto"
import { and, asc, desc, eq, gte, isNull, sql } from "drizzle-orm"
import { Effect, Schema } from "effect"
import { Routine } from "../contracts/jobs/routine"
import type { DefaultScope } from "../security/profiles/repository"
import { Database } from "./database"
import { RoutineRunTable as Runs, RoutineTable as Routines } from "./tables/routines"

type Row = typeof Routines.$inferSelect
type Mutable = Omit<Routine.Info, "id" | "status" | "createdAt" | "updatedAt">
export interface Stored {
  readonly info: Routine.Info
  readonly scope: DefaultScope
}

const fail = (code: Routine.Error["code"], message: string) => new Routine.Error({ code, message })
const decodeData = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))
const decodeInfo = Schema.decodeUnknownSync(Routine.Info)
const decodeRun = Schema.decodeUnknownSync(Routine.Run)

function read(row: Row): Stored {
  const data = decodeData(row.data_json) as Mutable
  return {
    info: decodeInfo({ ...data, id: row.id, status: row.status, createdAt: row.time_created, updatedAt: row.time_updated }),
    scope: { projectID: row.project_id, directory: row.directory, projectDirectory: row.project_directory as DefaultScope["projectDirectory"],
      ...(row.project_vcs === "git" ? { projectVcs: "git" as const } : {}) },
  }
}
const data = (info: Routine.Info) => {
  const { id, status, createdAt, updatedAt, ...rest } = info
  return JSON.stringify(rest)
}

export const create = (scope: DefaultScope, draft: Routine.Draft) => Effect.gen(function* () {
  const { db } = yield* Database.Service
  const now = Date.now()
  const info = decodeInfo({ ...draft, id: `rtn_${randomUUID()}`, status: "draft", notes: "", lastReport: "", failures: 0,
    reason: null, spendingLimitUSD: null, nextRunAt: null, lastRunAt: null, approvedAt: null, createdAt: now, updatedAt: now })
  yield* db.insert(Routines).values({ id: info.id, project_id: scope.projectID, directory: scope.directory,
    project_directory: scope.projectDirectory, project_vcs: scope.projectVcs ?? null, status: info.status, data_json: data(info),
    time_created: now, time_updated: now }).run().pipe(Effect.orDie)
  return info
})

export const list = (scope: DefaultScope) => Effect.gen(function* () {
  const { db } = yield* Database.Service
  const rows = yield* db.select().from(Routines).where(and(eq(Routines.project_id, scope.projectID), eq(Routines.directory, scope.directory)))
    .orderBy(desc(Routines.time_created)).all().pipe(Effect.orDie)
  return rows.map((row) => read(row).info)
})

/** Active routines in a directory, with their stored scope, for the host's scheduler tick. */
export const active = (directory: string) => Effect.gen(function* () {
  const { db } = yield* Database.Service
  const rows = yield* db.select().from(Routines).where(and(eq(Routines.directory, directory), eq(Routines.status, "active")))
    .all().pipe(Effect.orDie)
  return rows.map(read)
})

export const get = (scope: DefaultScope | undefined, id: string) => Effect.gen(function* () {
  const { db } = yield* Database.Service
  const row = yield* db.select().from(Routines).where(eq(Routines.id, id)).get().pipe(Effect.orDie)
  if (!row || (scope && (row.project_id !== scope.projectID || row.directory !== scope.directory)))
    return yield* fail("not-found", "Routine not found in this workspace")
  return read(row)
})

/** Read-modify-write in one transaction; `change` may throw a Routine.Error to refuse. */
export const update = (scope: DefaultScope | undefined, id: string, change: (info: Routine.Info) => Routine.Info) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    return yield* db.transaction((tx) => Effect.gen(function* () {
      const row = yield* tx.select().from(Routines).where(eq(Routines.id, id)).get()
      if (!row || (scope && (row.project_id !== scope.projectID || row.directory !== scope.directory)))
        return yield* fail("not-found", "Routine not found in this workspace")
      const current = read(row).info
      const next = yield* Effect.try({ try: () => decodeInfo({ ...change(current), id, createdAt: current.createdAt, updatedAt: Date.now() }),
        catch: (cause) => cause instanceof Routine.Error ? cause : fail("invalid", cause instanceof Error ? cause.message : "Invalid routine") })
      yield* tx.update(Routines).set({ status: next.status, data_json: data(next), time_updated: next.updatedAt })
        .where(eq(Routines.id, id)).run()
      return next
    })).pipe(Effect.catch((error) => error instanceof Routine.Error ? Effect.fail(error) : Effect.die(error)))
  })

export const addRun = (run: Routine.Run) => Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db.insert(Runs).values({ job_id: run.jobID, routine_id: run.routineID, trigger: run.trigger, time_started: run.startedAt,
    reserved_usd: run.reservedUSD, cost_usd: run.costUSD, outcome: run.outcome }).run().pipe(Effect.orDie)
})

const toRun = (row: typeof Runs.$inferSelect) => decodeRun({ jobID: row.job_id, routineID: row.routine_id, trigger: row.trigger,
  startedAt: row.time_started, reservedUSD: row.reserved_usd, costUSD: row.cost_usd, outcome: row.outcome })

export const runs = (routineID: string, limit = 50) => Effect.gen(function* () {
  const { db } = yield* Database.Service
  const rows = yield* db.select().from(Runs).where(eq(Runs.routine_id, routineID)).orderBy(desc(Runs.time_started)).limit(limit)
    .all().pipe(Effect.orDie)
  return rows.map(toRun)
})

export const unsettled = (routineID: string) => Effect.gen(function* () {
  const { db } = yield* Database.Service
  const rows = yield* db.select().from(Runs).where(and(eq(Runs.routine_id, routineID), isNull(Runs.cost_usd)))
    .orderBy(asc(Runs.time_started)).all().pipe(Effect.orDie)
  return rows.map(toRun)
})

export const settle = (jobID: string, costUSD: number, outcome: string) => Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db.update(Runs).set({ cost_usd: costUSD, outcome }).where(and(eq(Runs.job_id, jobID), isNull(Runs.cost_usd))).run().pipe(Effect.orDie)
})

/** Automatic spending so far: settled cost, or the reservation while a run is still open. */
export const spent = (routineID?: string, since = 0) => Effect.gen(function* () {
  const { db } = yield* Database.Service
  const row = yield* db.select({ total: sql<number>`coalesce(sum(coalesce(${Runs.cost_usd}, ${Runs.reserved_usd})), 0)` }).from(Runs)
    .where(and(routineID ? eq(Runs.routine_id, routineID) : undefined, gte(Runs.time_started, since))).get().pipe(Effect.orDie)
  return row?.total ?? 0
})
