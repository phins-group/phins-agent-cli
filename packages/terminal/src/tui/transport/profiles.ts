import { Schema } from "effect"
import { PermissionProfile as Profile } from "@phins/engine/contracts/security/profile"
import { managementCall, type ManagementRequest } from "./management"

export function profileManagement(request: ManagementRequest) {
  const call = managementCall(request)
  const route = (id: string, suffix = "") => `/api/profile/${encodeURIComponent(id)}${suffix}`
  return {
    list: () => call(Schema.Array(Profile.Metadata), "/api/profile"),
    get: (id: string, revision?: number) => call(Profile.Detail, route(id, revision === undefined ? "" : `?revision=${revision}`)),
    history: (id: string) => call(Schema.Array(Profile.Revision), route(id, "/history")),
    getDefault: () => call(Schema.NullOr(Profile.Default), "/api/profile-default"),
    setDefault: (input: Profile.SelectDefault) => call(Profile.Default, "/api/profile-default", "PUT", input),
    clearDefault: () => call(Schema.Void, "/api/profile-default", "DELETE"),
    clone: (id: string, input: Profile.Clone) => call(Profile.Detail, route(id, "/clone"), "POST", input),
    rename: (id: string, input: Profile.Rename) => call(Profile.Detail, route(id, "/metadata"), "PATCH", input),
    archive: (id: string, input: Profile.Archive) => call(Profile.Detail, route(id, "/archive"), "POST", input),
  }
}
