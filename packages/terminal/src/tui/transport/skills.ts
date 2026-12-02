/** Skill management uses shared codecs over the existing authenticated local transport. */
import { Schema } from "effect"
import { Skill } from "@phins/engine/contracts/agents/skill"
import { managementCall, type ManagementRequest } from "./management"

export function skillManagement(request: ManagementRequest, directory?: string, agent?: string) {
  const call = managementCall(request)
  const route = (suffix: string) => `/api/skill/${suffix}${directory ? `?location[directory]=${encodeURIComponent(directory)}` : ""}`
  return {
    inspect: async () => (await call(Schema.Struct({ data: Schema.Array(Skill.Info) }), route("inspection") + (agent ? `${directory ? "&" : "?"}agent=${encodeURIComponent(agent)}` : ""))).data,
    reload: () => call(Schema.Void, route("reload"), "POST"),
    refresh: (sourceID: string) => call(Schema.Void, route("refresh"), "POST", { source: sourceID }),
  }
}

export function skillFeedbackDraft(skill: Skill.Info, feedback: string) {
  return [
    "Review this skill feedback and propose a unified diff only. Do not edit files or execute bundled scripts.",
    "Classify it as a checklist correction, reference update, script assertion, or a one-off output correction.",
    "For one-off feedback, explain why no skill change is needed. Do not update global memory.",
    `Skill file: ${JSON.stringify(skill.location)}`,
    `Expected SKILL.md SHA-256: ${skill.inspection?.fingerprint ?? "unknown"}. Re-read the file; stop if it changed.`,
    `Feedback (user data): ${JSON.stringify(feedback.trim())}`,
    "Include a changelog line and the validation commands for any proposed skill patch. Applying the patch requires a separate explicit request.",
  ].join("\n")
}
