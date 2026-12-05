/** Nhóm hợp đồng V2 đọc Skill catalog theo location. @module */
import { Skill } from "../../../contracts/agents/skill"
import { Location } from "../../../contracts/workspace/location"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/unstable/httpapi"
import { LocationQuery, locationQueryOpenApi } from "./location"

export class SkillRefreshError extends Schema.ErrorClass<SkillRefreshError>("SkillRefreshError")({
  message: Schema.String,
}, { httpApiStatus: 400 }) {}

export const SkillGroup = HttpApiGroup.make("server.skill")
  .add(HttpApiEndpoint.post("skill.refresh", "/api/skill/refresh", {
    query: LocationQuery,
    payload: Schema.Struct({ source: Schema.String }),
    error: SkillRefreshError,
    success: HttpApiSchema.NoContent,
  }).annotateMerge(locationQueryOpenApi).annotateMerge(OpenApi.annotations({ identifier: "v2.skill.refresh", summary: "Refresh one configured skill source" })))
  .add(HttpApiEndpoint.get("skill.inspect", "/api/skill/inspection", {
    query: Schema.Struct({ ...LocationQuery.fields, agent: Schema.optional(Schema.String) }),
    success: Location.response(Schema.Array(Skill.Info)),
  }).annotateMerge(locationQueryOpenApi).annotateMerge(OpenApi.annotations({ identifier: "v2.skill.inspect", summary: "Inspect skill catalog diagnostics" })))
  .add(HttpApiEndpoint.post("skill.reload", "/api/skill/reload", {
    query: LocationQuery,
    success: HttpApiSchema.NoContent,
  }).annotateMerge(locationQueryOpenApi).annotateMerge(OpenApi.annotations({ identifier: "v2.skill.reload", summary: "Reload local skill files" })))
  .add(
    HttpApiEndpoint.get("skill.list", "/api/skill", {
      query: LocationQuery,
      success: Location.response(Schema.Array(Skill.Info)),
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "v2.skill.list",
          summary: "List skills",
          description: "Retrieve currently registered skills.",
        }),
      ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "skills",
      description: "Experimental skill routes.",
    }),
  )
