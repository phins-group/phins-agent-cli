import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup } from "effect/unstable/httpapi"
import { PermissionProfile as Profile } from "../../../contracts/security/profile"

const error = Profile.Error.annotate({ httpApiStatus: 400 })
const params = { id: Profile.ID }
const query = Schema.Struct({ revision: Schema.NumberFromString.pipe(Schema.decodeTo(Profile.PositiveInt), Schema.optional) })
export const ProfileGroup = HttpApiGroup.make("server.profile")
  .add(HttpApiEndpoint.get("profile.list", "/api/profile", { success: Schema.Array(Profile.Metadata), error }))
  .add(HttpApiEndpoint.post("profile.create", "/api/profile", { payload: Profile.Create, success: Profile.Detail, error }))
  .add(HttpApiEndpoint.post("profile.preview", "/api/profile/import/preview", { payload: Profile.Document, success: Profile.Preview, error }))
  .add(HttpApiEndpoint.post("profile.import", "/api/profile/import", { payload: Profile.Import, success: Profile.Detail, error }))
  .add(HttpApiEndpoint.get("profile.default.get", "/api/profile-default", { success: Schema.NullOr(Profile.Default), error }))
  .add(HttpApiEndpoint.put("profile.default.set", "/api/profile-default", { payload: Profile.SelectDefault, success: Profile.Default, error }))
  .add(HttpApiEndpoint.delete("profile.default.clear", "/api/profile-default", { success: Schema.Void, error }))
  .add(HttpApiEndpoint.get("profile.get", "/api/profile/:id", { params, query, success: Profile.Detail, error }))
  .add(HttpApiEndpoint.get("profile.history", "/api/profile/:id/history", { params, success: Schema.Array(Profile.Revision), error }))
  .add(HttpApiEndpoint.get("profile.export", "/api/profile/:id/export", { params, query, success: Profile.Document, error }))
  .add(HttpApiEndpoint.patch("profile.rename", "/api/profile/:id/metadata", { params, payload: Profile.Rename, success: Profile.Detail, error }))
  .add(HttpApiEndpoint.post("profile.revise", "/api/profile/:id/revision", { params, payload: Profile.Revise, success: Profile.Detail, error }))
  .add(HttpApiEndpoint.post("profile.clone", "/api/profile/:id/clone", { params, payload: Profile.Clone, success: Profile.Detail, error }))
  .add(HttpApiEndpoint.post("profile.archive", "/api/profile/:id/archive", { params, payload: Profile.Archive, success: Profile.Detail, error }))
