import { randomUUID } from "node:crypto"
import { Effect, Option } from "effect"
import { jobClient } from "@phins/engine/transport/client/jobs"
import { profileClient } from "@phins/engine/transport/client/profiles"
import { connectLocalService, type LocalServiceConnection } from "@phins/engine/transport/client/connection"
import { ensureAgent, openAgentClient } from "../../agent/process"
import { JobCommands } from "../job-commands"
import { CommandDispatcher } from "../dispatcher"
import { CatalogModel } from "@phins/engine/inference/catalog/model"

const optional = <T>(value: Option.Option<T>) => Option.getOrUndefined(value)
const operation = <A>(work: () => Promise<A>) => Effect.tryPromise({ try: work,
  catch: (cause) => cause instanceof Error ? cause : new Error("Job operation failed") })
function use(input: { project: Option.Option<string> }, work: (connection: LocalServiceConnection) => Promise<unknown>) {
  return Effect.gen(function* () {
    const owner = yield* Effect.acquireRelease(
      operation(() => ensureAgent(optional(input.project) ?? process.cwd()).then((registration) => openAgentClient(registration, "headless"))),
      (owner) => Effect.promise(() => owner.close()),
    )
    const result = yield* operation(async () => { await connectLocalService(owner.connection); return work(owner.connection) })
    process.stdout.write(JSON.stringify(result, null, 2) + "\n")
  })
}
async function selection(connection: LocalServiceConnection, input: {
  profile: Option.Option<string>; revision: Option.Option<number>; digest: Option.Option<string>
}) {
  const id = optional(input.profile)
  if (!id) {
    if (Option.isSome(input.revision) || Option.isSome(input.digest)) throw new Error("--revision and --digest require --profile")
    return {}
  }
  const profile = await profileClient(connection).get(id, optional(input.revision))
  return { profile: { profileID: id, revision: profile.revision.revision, expectedDigest: optional(input.digest) ?? profile.revision.digest } }
}
const commands = JobCommands.commands
function execution(input: { model: Option.Option<string>; verify: Option.Option<string>;
  at: Option.Option<string>; verificationOnly: boolean;
  verificationMode: Option.Option<"workspace" | "snapshot-read-only"> }) {
  const value = optional(input.model)
  if (value && (!value.includes("/") || value.endsWith("/"))) throw new Error("--model requires provider/model")
  const parsed = value ? CatalogModel.parseReference(value) : undefined
  const at = optional(input.at)
  if (at && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(at) || !Number.isSafeInteger(Date.parse(at))))
    throw new Error("--at requires an ISO timestamp with an explicit timezone")
  return { ...(parsed ? { model: { providerID: parsed.providerID, id: parsed.modelID } } : {}),
    ...(at ? { notBefore: Date.parse(at) } : {}), ...(input.verificationOnly ? { verificationOnly: true } : {}),
    ...(Option.isSome(input.verificationMode) ? { verificationMode: input.verificationMode.value } : {}),
    verification: optional(input.verify)?.split(",").map((id) => id.trim()).filter(Boolean) ?? [] }
}
export const preflight = CommandDispatcher.defineHandler(commands.preflight, (input) => use(input, async (connection) =>
  jobClient(connection).preflight(await selection(connection, input))))
export const prepare = CommandDispatcher.defineHandler(commands.prepare, (input) => use(input, async (connection) =>
  jobClient(connection).prepare({ ...await selection(connection, input), name: input.name, task: input.task,
    requestID: optional(input.requestID) ?? `request_${randomUUID()}` })))
export const list = CommandDispatcher.defineHandler(commands.list, (input) => use(input, async (connection) => {
  const jobs = jobClient(connection)
  return Promise.all((await jobs.list()).map(async (job) => {
    const execution = await jobs.execution(job.id)
    return execution ? { ...job, execution } : job
  }))
}))
export const show = CommandDispatcher.defineHandler(commands.show, (input) => use(input, async (connection) => {
  const jobs = jobClient(connection), admission = await jobs.get(input.id), execution = await jobs.execution(input.id)
  return execution ? { ...admission, execution } : admission
}))
export const artifacts = CommandDispatcher.defineHandler(commands.artifacts, (input) => use(input, (connection) =>
  jobClient(connection).artifacts(input.id)))
export const artifact = CommandDispatcher.defineHandler(commands.artifact, (input) => use(input, (connection) =>
  jobClient(connection).artifact(input.id, input.digest)))
export const importCandidate = CommandDispatcher.defineHandler(commands.import, (input) => use(input, (connection) =>
  jobClient(connection).importCandidate(input.id, input.digest, { paths: JSON.parse(input.pathsJson) })))
export const revoke = CommandDispatcher.defineHandler(commands.revoke, (input) => use(input, (connection) =>
  jobClient(connection).revoke(input.id, { reason: input.reason })))
export const start = CommandDispatcher.defineHandler(commands.start, (input) => use(input, (connection) =>
  jobClient(connection).start(input.id, execution(input))))
export const run = CommandDispatcher.defineHandler(commands.run, (input) => use(input, async (connection) => {
  const jobs = jobClient(connection)
  const options = execution(input)
  const job = await jobs.prepare({ ...await selection(connection, input), name: input.name, task: input.task,
    requestID: optional(input.requestID) ?? `request_${randomUUID()}` })
  return { jobID: job.id, execution: await jobs.start(job.id, options) }
}))
export const status = CommandDispatcher.defineHandler(commands.status, (input) => use(input, (connection) =>
  jobClient(connection).execution(input.id)))
export const approvals = CommandDispatcher.defineHandler(commands.approvals, (input) => use(input, async (connection) =>
  (await jobClient(connection).execution(input.id))?.approvals.filter((item) => item.decision === "pending") ?? []))
async function decide(connection: LocalServiceConnection, input: { id: string; requestID: string; digest: Option.Option<string> },
  decision: "allow" | "deny") {
  const jobs = jobClient(connection)
  const request = (await jobs.execution(input.id))?.approvals.find((item) => item.id === input.requestID)
  if (!request) throw new Error("Approval request not found")
  return jobs.decide(input.id, input.requestID, { decision, expectedDigest: optional(input.digest) ?? request.digest })
}
export const approve = CommandDispatcher.defineHandler(commands.approve, (input) => use(input, (connection) => decide(connection, input, "allow")))
export const deny = CommandDispatcher.defineHandler(commands.deny, (input) => use(input, (connection) => decide(connection, input, "deny")))
export const resume = CommandDispatcher.defineHandler(commands.resume, (input) => use(input, (connection) => jobClient(connection).resume(input.id)))
export const cancel = CommandDispatcher.defineHandler(commands.cancel, (input) => use(input, (connection) =>
  jobClient(connection).cancel(input.id, input.reason)))
export const inbox = CommandDispatcher.defineHandler(commands.inbox, (input) => use(input, (connection) => jobClient(connection).inbox()))
export const acknowledge = CommandDispatcher.defineHandler(commands.acknowledge, (input) => use(input, (connection) =>
  jobClient(connection).acknowledge(input.id, input.digest)))
export const recovery = CommandDispatcher.defineHandler(commands.recovery, (input) => use(input, (connection) => jobClient(connection).recovery(input.id)))
export const reconcile = CommandDispatcher.defineHandler(commands.reconcile, (input) => use(input, (connection) =>
  jobClient(connection).reconcile(input.id, { expectedDigest: input.digest, note: input.note })))
export const startup = CommandDispatcher.defineHandler(commands.startup, (input) => operation(async () => {
  const { startupDefinition, startupEnvironment } = await import("../../agent/job-watch")
  const { projectDirectory } = await import("../../agent/registry")
  const project = await projectDirectory(optional(input.project) ?? process.cwd())
  const entry = /^(?:bun)(?:\.exe)?$/.test((await import("node:path")).basename(process.execPath)) ? [process.argv[1]!] : []
  const environment = Object.fromEntries(startupEnvironment.flatMap((key) => process.env[key] === undefined ? [] : [[key, process.env[key]!]]))
  process.stdout.write(startupDefinition(input.platform, project, [process.execPath, ...entry], input.notify, environment))
}))
export const watch = CommandDispatcher.defineHandler(commands.watch, (input) => operation(async () => {
  const { watchJobs } = await import("../../agent/job-watch")
  const abort = new AbortController(), stop = () => abort.abort()
  process.once("SIGINT", stop); process.once("SIGTERM", stop)
  try { await watchJobs(optional(input.project) ?? process.cwd(), input.notify, abort.signal) }
  finally { process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop) }
}))
