/** Profile presentation adapter; shares the local credential, origin and generation fences. */
import { Schema } from "effect"
import { PermissionProfile as Profile } from "../../contracts/security/profile"
import { createLocalServiceFetch, type LocalServiceConnection } from "./connection"

export function profileClient(connection: LocalServiceConnection) {
  const request = createLocalServiceFetch(connection)
  async function call<A, I>(schema: Schema.Codec<A, I>, route: string, method = "GET", body?: unknown): Promise<A> {
    const headers = new Headers(connection.headers)
    if (body !== undefined) headers.set("content-type", "application/json")
    else headers.delete("content-type")
    const response = await request(new Request(new URL(route, connection.url), {
      method, headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000),
    }))
    if (!response.ok) {
      const value = await response.json().catch(() => null) as { message?: string } | null
      throw new Error(value?.message ?? `Profile operation failed (${response.status}); the host may need restarting after an upgrade`)
    }
    if (schema === Schema.Void) return undefined as A
    return Schema.decodeUnknownSync(schema)(await response.json())
  }
  const route = (id: string, suffix = "", revision?: number) => `/api/profile/${encodeURIComponent(id)}${suffix}${revision === undefined ? "" : `?revision=${revision}`}`
  return {
    list: () => call(Schema.Array(Profile.Metadata), "/api/profile"),
    get: (id: string, revision?: number) => call(Profile.Detail, route(id, "", revision)),
    history: (id: string) => call(Schema.Array(Profile.Revision), route(id, "/history")),
    create: (input: Profile.Create) => call(Profile.Detail, "/api/profile", "POST", input),
    preview: (document: Profile.Document) => call(Profile.Preview, "/api/profile/import/preview", "POST", document),
    import: (input: Profile.Import) => call(Profile.Detail, "/api/profile/import", "POST", input),
    export: (id: string, revision?: number) => call(Profile.Document, route(id, "/export", revision)),
    rename: (id: string, input: Profile.Rename) => call(Profile.Detail, route(id, "/metadata"), "PATCH", input),
    revise: (id: string, input: Profile.Revise) => call(Profile.Detail, route(id, "/revision"), "POST", input),
    clone: (id: string, input: Profile.Clone) => call(Profile.Detail, route(id, "/clone"), "POST", input),
    archive: (id: string, input: Profile.Archive) => call(Profile.Detail, route(id, "/archive"), "POST", input),
    getDefault: () => call(Schema.NullOr(Profile.Default), "/api/profile-default"),
    setDefault: (input: Profile.SelectDefault) => call(Profile.Default, "/api/profile-default", "PUT", input),
    clearDefault: () => call(Schema.Void, "/api/profile-default", "DELETE"),
  }
}
