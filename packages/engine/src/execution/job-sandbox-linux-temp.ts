/** Extend the pinned Bubblewrap launcher without changing its filesystem or seccomp policy. */
import { randomUUID } from "node:crypto"
import { Schema } from "effect"
import { PermissionProfile as Profile } from "../contracts/security/profile"
import { inside } from "../security/launcher-policy"
import { withArguments } from "./job-sandbox-linux-command"

export interface TemporaryStorage { readonly directory: string; readonly maxBytes: number }
export function temporaryStorage(config: typeof Profile.ProcessTemporaryStorage.Type, roots: readonly string[]): TemporaryStorage {
  const { maxBytes } = Schema.decodeUnknownSync(Profile.ProcessTemporaryStorage)(config)
  // This path exists only in the child's mount namespace. Never create it on the host.
  const directory = `/tmp/phins-process-${randomUUID()}`
  if (roots.some((root) => inside(root, directory) || inside(directory, root)))
    throw new Error("Process temporary storage must not overlap a job filesystem root")
  return { directory, maxBytes }
}

export function withTemporaryStorage(wrapped: string, temporary: TemporaryStorage) {
  // The upstream API emits a shell-quoted argv, not an argv array. Locate its
  // unquoted command separator, preserving every original byte. Never replace
  // text inside an argument (including a model-controlled command or filename).
  if (!/^\/tmp\/phins-process-[a-f0-9-]{36}$/.test(temporary.directory))
    throw new Error("Invalid process temporary storage path")
  Schema.decodeUnknownSync(Profile.ProcessTemporaryStorage)({ maxBytes: temporary.maxBytes })
  return withArguments(wrapped, ["--size", String(temporary.maxBytes), "--perms", "0700", "--tmpfs", temporary.directory])
}
