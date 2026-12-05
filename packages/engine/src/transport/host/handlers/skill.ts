/** Hiện thực skill.list từ registry SkillRegistry của location. @module */
import { SkillRegistry } from "../../../agents/skills/registry"
import { HttpApiBuilder, HttpApiSchema } from "effect/unstable/httpapi"
import { Effect } from "effect"
import { Api } from "../api"
import { response } from "../location"
import { SkillRefreshError } from "../../api/resources/skill"
import { AgentRegistry } from "../../../agents/registry"
import { PermissionPolicy } from "../../../security/permissions/service"

export const SkillHandler = HttpApiBuilder.group(Api, "server.skill", (handlers) =>
  handlers
    .handle("skill.refresh", (ctx) => SkillRegistry.Service.use((skill) =>
      (skill.refresh ? skill.refresh(ctx.payload.source) : Effect.fail(new Error("Skill refresh unavailable"))).pipe(
        Effect.mapError((error) => new SkillRefreshError({ message: error.message })), Effect.as(HttpApiSchema.NoContent.make()))))
    .handle("skill.list", () => response(SkillRegistry.Service.use((skill) => skill.list())))
    .handle("skill.inspect", (ctx) => response(Effect.gen(function* () {
      const skill = yield* SkillRegistry.Service
      const agent = yield* (yield* AgentRegistry.Service).select(ctx.query.agent)
      const items = yield* (skill.inspect ? skill.inspect() : skill.list())
      return items.map((item) => ({ ...item, content: "", inspection: item.inspection ? {
        ...item.inspection, permission: { agent: agent.id, effect: agent.info
          ? PermissionPolicy.evaluate("skill", item.name, agent.info.permissions).effect : "deny" as const },
      } : undefined }))
    })))
    .handle("skill.reload", () => SkillRegistry.Service.use((skill) => skill.reload()).pipe(
      Effect.as(HttpApiSchema.NoContent.make()))),
)
