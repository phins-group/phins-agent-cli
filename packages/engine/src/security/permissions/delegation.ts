/** A local parent's policy ceiling; unlike a remote origin, asks remain asks. */
import { Context, Effect } from "effect"
import path from "node:path"
import { realpathSync, statSync } from "node:fs"
import type { Permission } from "../../contracts/security/permission"
import type { Session as SessionSchema } from "../../contracts/session/info"
import { inside, permitted } from "../launcher-policy"

export interface Ceiling {
  readonly sessionID: SessionSchema.ID
  readonly rules: ReadonlyArray<Permission.Rule>
  readonly valid: Effect.Effect<boolean>
  readonly explore?: true
}
export const Current = Context.Reference<Ceiling | undefined>(
  "@phins/DelegationPermissionCeiling",
  { defaultValue: () => undefined },
)

const exploreTools = new Set(["read", "glob", "grep"])
export const isExploreTool = (name: string) => exploreTools.has(name)
export const isExploreSession = (id: SessionSchema.ID) => id.startsWith("ses_explore_")

export function explorePath(root: string, target: string) {
  try {
    const canonicalRoot = realpathSync(root)
    const canonical = realpathSync(target)
    const info = statSync(canonical)
    return inside(root, target) && inside(canonicalRoot, canonical) &&
      (info.isDirectory() || info.isFile() && info.nlink === 1) &&
      !path.relative(canonicalRoot, canonical).split(path.sep).includes(".git") &&
      permitted(canonicalRoot, canonical)
  } catch {
    return false
  }
}

export function restrict<A, E, R>(
  ceiling: Ceiling,
  work: Effect.Effect<A, E, R>,
) {
  const snapshot = Object.freeze({
    ...ceiling,
    rules: Object.freeze(
      ceiling.rules.map((rule) => Object.freeze({ ...rule })),
    ),
  })
  return Effect.gen(function* () {
    // Foreground subtasks deliberately cannot nest or replace an inherited
    // ceiling. This service never represents platform authorization.
    if (yield* Current) return yield* Effect.interrupt
    return yield* work.pipe(Effect.provideService(Current, snapshot))
  })
}
