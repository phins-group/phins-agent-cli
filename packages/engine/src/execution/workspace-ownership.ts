/** Foreground sessions share a host lease; jobs require exclusive workspace ownership. */
import path from "node:path"
import { Effect, Semaphore } from "effect"
import { AppPaths } from "../runtime/paths"
import { Flock } from "../shared/flock"
import { hash } from "../security/grants/codec"

export class WorkspaceBusy extends Error {
  constructor(readonly directory: string) { super("Workspace is owned by another executor") }
}

export const exclusive = (directory: string, signal?: AbortSignal) =>
  Flock.acquire(`workspace-run-${hash(directory)}`, {
    dir: path.join(AppPaths.directories.state, "locks"), timeoutMs: 0, recoverDeadOwner: true, signal,
  })

/** Acquisition and finalizer registration are indivisible, even when the job is cancelled mid-acquire. */
export const holdExclusive = (directory: string, acquire: typeof exclusive = exclusive) => Effect.acquireRelease(
  Effect.tryPromise({ try: (signal) => acquire(directory, signal), catch: () => new WorkspaceBusy(directory) }),
  (lock) => Effect.promise(() => lock.release()),
)

/** One reference per scoped session drain; only the last exit releases the OS lease. */
export function shared(acquire: typeof exclusive = exclusive) {
  const leases = new Map<string, { lock: Flock.Lease; users: number }>()
  const mutex = Semaphore.makeUnsafe(1)
  return (directory: string) => Effect.acquireRelease(
    mutex.withPermit(Effect.gen(function* () {
      const existing = leases.get(directory)
      if (existing) { existing.users++; return existing }
      const lock = yield* Effect.tryPromise({ try: (signal) => acquire(directory, signal),
        catch: () => new WorkspaceBusy(directory) })
      const lease = { lock, users: 1 }
      leases.set(directory, lease)
      return lease
    })),
    (lease) => mutex.withPermit(Effect.promise(async () => {
      if (--lease.users > 0) return
      try { await lease.lock.release() } finally { leases.delete(directory) }
    })),
  )
}
