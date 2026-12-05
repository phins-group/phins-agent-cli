/** Scripted durable checkpoints only; never claims real command execution or inference. */
import { Effect, Layer } from "effect"
import { createHash } from "node:crypto"
import { JobAdmission } from "../../src/jobs/admission"
import { JobState } from "../../src/jobs/state"
import { Profiles } from "../../src/security/profiles/service"
import { JobSandbox } from "../../src/execution/job-sandbox"
import * as SqliteProfiles from "../../src/storage/profiles"
import * as SqliteJobs from "../../src/storage/jobs"
import * as SqliteStates from "../../src/storage/job-execution"
import * as SqliteArtifacts from "../../src/storage/job-artifacts"
import { Database } from "../../src/storage/database"
import { AbsolutePath } from "../../src/shared/schema"
import { Session } from "../../src/contracts/session/info"
import { SessionMessage } from "../../src/sessions/messages/service"
import { AgentRegistry } from "../../src/agents/registry"
import { LLMEvent } from "../../src/inference/api"
import { hash } from "../../src/security/grants/codec"
import { validate } from "../../src/jobs/artifacts"
import type { Job } from "../../src/contracts/jobs/job"

const sandbox = Layer.succeed(JobSandbox.Service, JobSandbox.Service.of({ check: (_, workspace) =>
  Effect.promise(async () => ({ supported: true, reasons: [], enforcement: { adapter: "macos-seatbelt-v1" as const,
    hostPolicyDigest: await JobSandbox.hostPolicyDigest(workspace), programs: [], checkedAt: Date.now() } })) }))
export const layer = (filename: string) => Layer.mergeAll(JobAdmission.layer, SqliteStates.layer, SqliteArtifacts.layer).pipe(
  Layer.provideMerge(Profiles.layer.pipe(Layer.provide(SqliteProfiles.layer))), Layer.provide(SqliteJobs.layer),
  Layer.provide(sandbox), Layer.provideMerge(Database.layerFromPath(filename)))
export const owner = "artifact-fixture-worker"
export const scope = (directory: string) => ({ projectID: "global", directory, projectDirectory: AbsolutePath.make(directory) })
export const admit = (directory: string, requestID = "artifact-job") => Effect.gen(function* () {
  const jobs = yield* JobAdmission.Service, profiles = yield* Profiles.Service, states = yield* JobState.Service
  const profile = yield* profiles.get("builtin.code-local")
  const job = yield* jobs.prepare(scope(directory), { requestID, name: "Artifact fixture", task: "Scripted artifact fixture",
    profile: { profileID: profile.profile.id, revision: profile.revision.revision, expectedDigest: profile.revision.digest } })
  yield* states.start(job, `ses_${job.id}`, { verification: [] })
  yield* states.change(job.id, (s) => ({ ...s, status: "running", attempt: 1, owner, ownerPID: process.pid,
    leaseUntil: Date.now() + 120_000, activeSince: Date.now() }))
  return job
})
export function candidate(job: Job.Info, suffix = "command", options: { after?: string; before?: string; exitCode?: number; expiresIn?: number;
  attempt?: number; large?: boolean } = {}) {
  const command = { exitCode: options.exitCode ?? 0, timedOut: false }
  const invocation = { sessionID: Session.ID.make(`ses_${job.id}`), assistantMessageID: SessionMessage.ID.make(`msg_${suffix}`),
    agent: AgentRegistry.ID.make("build"), call: LLMEvent.toolCall({ id: `call_${suffix}`, name: "bash", input: { command: "pnpm test" } }) }
  const checkpointID = hash([invocation.sessionID, invocation.assistantMessageID, invocation.call.id])
  const baseWorkspaceDigest = hash("scripted-input-baseline").slice(7), attempt = options.attempt ?? 1
  const payloads = new Map<string, Uint8Array>()
  const blob = (text: string) => {
    const bytes = Buffer.from(text), digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`
    payloads.set(digest, bytes); return { digest, bytes: bytes.length }
  }
  const before = blob(options.before ?? "old\n"), after = blob(options.after ?? "new\n"), now = Date.now()
  const manifest = { schemaVersion: 1, jobID: job.id, grantID: job.grant.id, grantDigest: job.grantDigest,
    attempt, checkpointID, baseWorkspaceDigest, command, createdAt: now, expiresAt: now + (options.expiresIn ?? 60_000),
    outputs: [{ kind: "directory", path: "src" }], changes: [
      { operation: "update", path: "src/a.txt", before, after },
      ...(options.large ? [{ operation: "update", path: "src/b.txt", before, after }] : []),
    ] }
  const value = validate(JSON.stringify(manifest), payloads, { job, attempt, checkpointID, baseWorkspaceDigest, command }, now)
  const action: JobState.Action = { id: checkpointID, jobID: job.id, attempt, invocation, status: "completed", published: false,
    workspaceDigest: baseWorkspaceDigest, settlement: { result: { type: "json", value: command }, output: {
      content: [], structured: { ...command, command: "pnpm test", cwd: job.grant.workspace.directory } } } }
  return { value, action }
}
export const checkpoint = (action: JobState.Action) => JobState.Service.use((states) => states.action(action.jobID, action.id, () => ({ action })))
