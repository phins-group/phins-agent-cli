/** Pure intersection of a pinned profile and host/agent/delegation ceilings. */
import path from "node:path"
import { minimatch } from "minimatch"
import type { Job } from "../../contracts/jobs/job"
import type { PermissionProfile as Profile } from "../../contracts/security/profile"
import * as Http from "./http"

export type Decision = "allow" | "ask" | "deny"
export type Action =
  | { readonly type: "filesystem"; readonly root: "workspace" | "scratch"; readonly path: string; readonly access: "read" | "write" }
  | { readonly type: "process"; readonly command: typeof Profile.Command.Type }
  | { readonly type: "http"; readonly url: string; readonly method: "GET" }

const sensitive = /^(?:\.env(?:\..*)?|\.ssh|\.aws|\.phins|\.codex|\.agents|credentials?(?:\..*)?|.*\.(?:pem|key|p12|pfx))$/i
export const protectedComponent = (value: string, write: boolean) => sensitive.test(value) || (write && value.toLowerCase() === ".git")
export function validRelative(value: string) {
  return value === "" || (!path.isAbsolute(value) && !/[\\:\u0000-\u001f\u007f]/.test(value) &&
    value.split("/").every((part) => part !== ".." && part !== "." && part !== ""))
}
export function profileDecision(definition: Profile.Definition, action: Action): Decision {
  if (action.type === "http") { try { Http.target(action.url) } catch { return "deny" } }
  if (action.type === "filesystem" && (!validRelative(action.path) ||
    action.path.split("/").some((part) => protectedComponent(part, action.access === "write")))) return "deny"
  const matches = definition.permissions.rules.filter((rule) => {
    if (rule.type === "http" && action.type === "http") {
      try { return action.method === rule.method && Http.matches(rule, Http.target(action.url)) }
      catch { return false }
    }
    if (rule.type === "process" && action.type === "process") return rule.command.program === action.command.program &&
      rule.command.cwd === action.command.cwd && JSON.stringify(rule.command.args) === JSON.stringify(action.command.args)
    return rule.type === "filesystem" && action.type === "filesystem" && rule.root === action.root &&
      rule.access.includes(action.access) && rule.paths.some((pattern) => pattern === "**" || minimatch(action.path, pattern, {
        dot: true, nocase: process.platform === "darwin", nonegate: true, nocomment: true, noext: true, nobrace: true,
      }))
  })
  // Denials are order independent; an appended broad allow cannot undo a deny.
  if (matches.some((rule) => rule.effect === "deny")) return "deny"
  if (matches.some((rule) => rule.effect === "allow")) return "allow"
  return definition.permissions.unmatched === "deny" ? "deny" : "ask"
}

/** Every ceiling remains authoritative, including a ceiling that requires approval. */
export function decide(grant: Job.Grant, action: Action, ceilings: readonly Decision[], now = Date.now()): Decision {
  if (grant.expiresAt <= now) return "deny"
  const decisions = [profileDecision(grant.definition, action), ...ceilings]
  return decisions.includes("deny") ? "deny" : decisions.includes("ask") ? "ask" : "allow"
}

// Operational maxima bound timers and persisted arithmetic even for an imported huge limit.
export const hostLimits: Profile.Limits = {
  maxModelCalls: 100, maxEstimatedTokens: 1_000_000, maxActiveSeconds: 1800,
  maxElapsedSeconds: 86_400, maxProcessSeconds: 300,
}
export function limits(definition: Profile.Definition, requested?: Profile.Limits): Profile.Limits {
  const source = definition.defaults.limits
  for (const key of Object.keys(source) as (keyof Profile.Limits)[]) {
    if (requested && requested[key] > source[key]) throw new Error(`Job limit ${key} exceeds its profile`)
  }
  const result = Object.fromEntries(Object.keys(source).map((key) => {
    const name = key as keyof Profile.Limits
    return [key, Math.min(requested?.[name] ?? source[name], hostLimits[name])]
  })) as unknown as Profile.Limits
  return { ...result, maxActiveSeconds: Math.min(result.maxActiveSeconds, result.maxElapsedSeconds),
    maxProcessSeconds: Math.min(result.maxProcessSeconds, result.maxActiveSeconds, result.maxElapsedSeconds) }
}
