/// <reference path="../runtime/markdown.d.ts" />

export * as SkillPlugin from "./skills"

import matter from "gray-matter"
import { define } from "./definition"
import { Effect } from "effect"
import { AbsolutePath } from "../shared/schema"
import { SkillRegistry } from "../agents/skills/registry"
import * as LocalPolicy from "../security/launcher-policy"
import customizePHINsContent from "./skills/customize-phins.md" with { type: "text" }
import automationDesign from "./skills/general/automation-design/SKILL.md" with { type: "text" }
import businessFlowAnalysis from "./skills/general/business-flow-analysis/SKILL.md" with { type: "text" }
import connectService from "./skills/general/connect-service/SKILL.md" with { type: "text" }
import dataAnalysis from "./skills/general/data-analysis/SKILL.md" with { type: "text" }
import reportWriting from "./skills/general/report-writing/SKILL.md" with { type: "text" }
import skillAuthoring from "./skills/general/skill-authoring/SKILL.md" with { type: "text" }

export const CustomizePHINsContent = customizePHINsContent

/** Task knowledge for the general agent. Validated by `pnpm skills:check`. */
const generalSkills = [
  automationDesign, businessFlowAnalysis, connectService, dataAnalysis, reportWriting, skillAuthoring,
].map((source) => {
  const { data, content } = matter(source)
  return SkillRegistry.Info.make({
    name: data.name,
    description: data.description,
    location: AbsolutePath.make(`/builtin/${data.name}/SKILL.md`),
    content,
  })
})

export const Plugin = define({
  id: "skill",
  effect: Effect.fn(function* (ctx) {
    yield* ctx.skill.transform((draft) => {
      draft.source(
        SkillRegistry.EmbeddedSource.make({
          type: "embedded",
          skill: SkillRegistry.Info.make({
            name: "customize-phins",
            description:
              "Use ONLY when the user is editing or creating phins's own configuration: phins.json, phins.jsonc, files under .phins/, or files under ~/.phins/config/. Also use when creating or fixing phins agents, subagents, commands, skills, plugins, MCP servers, or permission rules. Do not use for the user's own application code, or for any project that is not configuring phins itself.",
            location: AbsolutePath.make("/builtin/customize-phins.md"),
            content: CustomizePHINsContent,
          }),
        }),
      )
      // Launcher-managed runs (Orbit, reviewed demos) keep their exact skill catalog.
      if (LocalPolicy.enabled) return
      for (const skill of generalSkills) draft.source(SkillRegistry.EmbeddedSource.make({ type: "embedded", skill }))
    })
  }),
})
