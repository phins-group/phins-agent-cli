import { createSignal, onCleanup, onMount } from "solid-js"
import { randomUUID } from "node:crypto"
import type { Job } from "@phins/engine/contracts/jobs/job"
import type { JobExecution } from "@phins/engine/contracts/jobs/execution"
import type { PermissionProfile as Profile } from "@phins/engine/contracts/security/profile"
import { CatalogModel } from "@phins/engine/inference/catalog/model"
import { CatalogProvider } from "@phins/engine/inference/catalog/provider"
import { DialogSelect } from "../components/dialog-select"
import { DialogPrompt } from "../components/dialog-prompt"
import { useDialog } from "../components/dialog"
import { useToast } from "../components/toast"
import { useAgentClient } from "../state/agent-client"
import { usePreferences } from "../state/preferences"
import { useNavigation } from "../state/navigation"
import { useTheme } from "../theme/provider"
import { jobManagement } from "../transport/jobs"
import { JobArtifactsDialog } from "./job-artifacts"
import { JobRecoveryDialog } from "./job-recovery"

export function NewJobDialog(props: { draft?: string; verificationOnly?: boolean }) {
  const sdk = useAgentClient(), dialog = useDialog(), toast = useToast()
  const api = jobManagement(sdk.request)
  const [profiles, setProfiles] = createSignal<readonly Profile.Metadata[]>([])
  const [selected, setSelected] = createSignal<Profile.Default | null>(null)
  const [busy, setBusy] = createSignal(false)
  onMount(() => { void Promise.all([api.profiles(), api.profileDefault()]).then(([profiles, selected]) => {
    setProfiles(profiles); setSelected(selected)
  }).catch(toast.error) })
  return <DialogSelect title="Choose a permission profile" locked={busy()}
    placeholder="Search profiles"
    options={profiles().filter((profile) => profile.status === "active")
      .toSorted((a, b) => Number(b.id === selected()?.profileID) - Number(a.id === selected()?.profileID))
      .map((profile) => ({
        title: profile.name, description: profile.description,
        footer: profile.id === selected()?.profileID ? `workspace default · revision ${selected()!.revision}` : `revision ${profile.currentRevision}`,
        value: { id: profile.id, revision: profile.id === selected()?.profileID ? selected()!.revision : profile.currentRevision },
      }))}
    onSelect={(option) => {
      if (busy()) return
      setBusy(true)
      void api.profile(option.value.id, option.value.revision).then((profile) => {
        if (props.verificationOnly && profile.revision.definition.execution.processFilesystem === "build-tree")
          throw new Error("Choose a workspace profile for acceptance checks")
        dialog.replace(() => props.verificationOnly
          ? <JobChecksDialog profile={profile} task={props.draft ?? "Verify workspace"} verificationOnly />
          : <JobTaskDialog profile={profile} draft={props.draft} />)
      }).catch(toast.error).finally(() => setBusy(false))
    }} />
}

function JobTaskDialog(props: { profile: Profile.Detail; draft?: string }) {
  const dialog = useDialog()
  return <DialogPrompt title={`Task · ${props.profile.profile.name}`} value={props.draft}
    placeholder="Describe the work to complete in the background"
    onCancel={() => dialog.clear()}
    onConfirm={(task) => {
      if (!task.trim()) return
      dialog.replace(() => <JobChecksDialog profile={props.profile} task={task} />)
    }} />
}

function JobChecksDialog(props: { profile: Profile.Detail; task: string; verificationOnly?: boolean }) {
  const dialog = useDialog()
  const build = props.profile.revision.definition.execution.processFilesystem === "build-tree"
  const rules = props.profile.revision.definition.permissions.rules.filter(
    (rule): rule is Extract<Profile.Rule, { type: "process" }> => rule.type === "process" && rule.effect === "allow")
  if (props.verificationOnly && !rules.length) return <DialogSelect title="No allowed acceptance checks" skipFilter
    options={[{ title: "Choose another workspace profile", value: "back" }]}
    onSelect={() => dialog.replace(() => <NewJobDialog draft={props.task} verificationOnly />)} />
  return <DialogSelect<{ verification: string[]; verificationMode: "workspace" | "snapshot-read-only" }> title="Acceptance check" skipFilter
    options={[
      ...(build ? [] : rules.flatMap((rule) => [
        { title: rule.id, description: `Workspace · ${[rule.command.program, ...rule.command.args].join(" ")}`,
          value: { verification: [rule.id], verificationMode: "workspace" as const } },
        ...(rule.command.cwd === "workspace" ? [{
          title: `${rule.id} · independent`, description: "Read-only Git snapshot · no network or original workspace access",
          value: { verification: [rule.id], verificationMode: "snapshot-read-only" as const },
        }] : []),
      ])),
      ...(props.verificationOnly ? [] : [{ title: "No acceptance check", description: "Reports completed, without a verified success result",
        value: { verification: [] as string[], verificationMode: "workspace" as const } }]),
    ]}
    onSelect={(option) => dialog.replace(() => <JobReviewDialog {...props} {...option.value} />)} />
}

function JobReviewDialog(props: { profile: Profile.Detail; task: string; verification: readonly string[];
  verificationMode: "workspace" | "snapshot-read-only"; verificationOnly?: boolean }) {
  const sdk = useAgentClient(), dialog = useDialog(), toast = useToast(), preferences = usePreferences()
  const { theme } = useTheme()
  const api = jobManagement(sdk.request), requestID = `request_${randomUUID()}`
  const [busy, setBusy] = createSignal(false)
  let admitted: Job.Info | undefined
  const start = async () => {
    if (busy()) return
    setBusy(true)
    try {
      const selected = preferences.model.current()
      if (!selected && !props.verificationOnly) throw new Error("Choose a model before starting a job")
      admitted ??= await api.prepare({
        requestID, name: props.task.trim().split("\n")[0]!.slice(0, 160), task: props.task,
        profile: { profileID: props.profile.profile.id, revision: props.profile.revision.revision,
          expectedDigest: props.profile.revision.digest },
      })
      await api.start(admitted.id, { verification: props.verification,
        ...(props.verificationOnly ? { verificationOnly: true } : {}),
        ...(props.profile.revision.definition.execution.processFilesystem === "build-tree" ? {} : { verificationMode: props.verificationMode }),
        ...(selected ? { model: { providerID: CatalogProvider.ID.make(selected.providerID), id: CatalogModel.ID.make(selected.modelID) } } : {}) })
      const job = admitted
      dialog.replace(() => <JobDetailDialog job={job} />)
      toast.show({ variant: "success", message: "Job queued. It can continue after this interface closes." })
    } catch (error) { toast.error(error) } finally { setBusy(false) }
  }
  return <DialogSelect title="Start background job" locked={busy()} skipFilter
    titleView={<box gap={1}>
      <text fg={theme.text}>Start background job</text>
      <text fg={theme.text}>{props.profile.profile.name} · revision {props.profile.revision.revision}</text>
      <text fg={theme.textMuted}>Workspace: {sdk.directory}</text>
      <text fg={theme.textMuted}>Check: {props.verification.join(", ") || "none"} · Process network: denied</text>
      {props.verificationOnly && <text fg={theme.textMuted}>Acceptance checks only · no model calls · separate verification job</text>}
      <text fg={theme.textMuted}>HTTP access: {props.profile.revision.definition.permissions.rules.filter((rule) => rule.type === "http").length} scoped rules</text>
      {props.verificationMode === "snapshot-read-only" && <text fg={theme.textMuted}>Independent check · read-only Git snapshot</text>}
      <scrollbox height={9}><text fg={theme.text}>{props.task}</text></scrollbox>
      <text fg={theme.textMuted}>Outside the granted scope, the job saves an approval request and releases its worker.</text>
    </box>}
    options={[{ title: busy() ? "Starting…" : "Start in background", value: "start" },
      { title: "Cancel", value: "cancel" }]}
    onSelect={(option) => option.value === "start" ? void start() : dialog.clear()} />
}

type Row = { job: Job.Info; execution: JobExecution.Info | null }
export function JobsDialog() {
  const sdk = useAgentClient(), dialog = useDialog(), toast = useToast()
  const api = jobManagement(sdk.request)
  const [rows, setRows] = createSignal<readonly Row[]>([])
  let disposed = false, loading = false
  const refresh = async () => {
    if (loading || disposed) return
    loading = true
    try {
      const rows = await Promise.all((await api.list()).map(async (job) => ({ job, execution: await api.get(job.id) })))
      if (!disposed) setRows(rows)
    } catch (error) { if (!disposed) toast.error(error) } finally { loading = false }
  }
  onMount(() => { void refresh() })
  const timer = setInterval(() => { void refresh() }, 2000)
  onCleanup(() => { disposed = true; clearInterval(timer) })
  return <DialogSelect title="Background jobs"
    options={[{ title: "New background job", value: undefined as Row | "inbox" | undefined },
      ...rows().map((row) => ({ title: row.job.name, value: row as Row | undefined,
        description: row.execution?.reason ?? row.job.grant.profileName,
        footer: row.execution?.status ?? row.job.status })),
      { title: "Approval and outcome inbox", value: "inbox" as const }]}
    onSelect={(option) => dialog.replace(() => option.value === "inbox" ? <JobInboxDialog /> : option.value
      ? <JobDetailDialog job={option.value.job} /> : <NewJobDialog />)} />
}

export function JobDetailDialog(props: { job: Job.Info }) {
  const sdk = useAgentClient(), dialog = useDialog(), toast = useToast(), navigation = useNavigation()
  const api = jobManagement(sdk.request), { theme } = useTheme()
  const [execution, setExecution] = createSignal<JobExecution.Info | null>(null)
  const [busy, setBusy] = createSignal(false)
  let disposed = false
  const refresh = () => api.get(props.job.id).then((value) => { if (!disposed) setExecution(value) }).catch((error) => {
    if (!disposed) toast.error(error)
  })
  onMount(() => { void refresh() })
  const timer = setInterval(() => { void refresh() }, 2000)
  onCleanup(() => { disposed = true; clearInterval(timer) })
  const act = async (work: () => Promise<unknown>) => {
    if (busy()) return
    setBusy(true)
    try { await work(); await refresh() } catch (error) { toast.error(error) } finally { setBusy(false) }
  }
  return <DialogSelect title={props.job.name} locked={busy()} skipFilter
    titleView={<box gap={1}>
      <text fg={theme.text}>{props.job.name}</text>
      <text fg={theme.text}>{execution()?.status ?? props.job.status} · {props.job.grant.profileName}</text>
      {execution()?.notBefore && <text fg={theme.textMuted}>Scheduled: {new Date(execution()!.notBefore!).toISOString()}</text>}
      <text fg={theme.textMuted}>{execution()?.reason ?? props.job.task}</text>
      <text fg={theme.textMuted}>Model calls: {execution()?.usage.modelCalls ?? 0}/{props.job.grant.limits.maxModelCalls}</text>
      {execution()?.artifactImport && <text fg={theme.textMuted}>Imported files: {execution()!.artifactImport!.applied.length}/{execution()!.artifactImport!.paths.length}</text>}
      <text fg={theme.textMuted}>Acceptance checks passed: {execution()?.evidence.length ?? 0}</text>
      {execution()?.independentVerification && <text fg={theme.textMuted}>Independent snapshot verification passed</text>}
    </box>}
    options={[
      ...(execution()?.approvals.filter((item) => item.decision === "pending").map((request) => ({
        title: `Review permission: ${request.tool}`, description: request.resources.join(", "), value: request.id,
      })) ?? []),
      ...(execution()?.sessionID ? [{ title: "View transcript", value: "transcript" }] : []),
      { title: "Review output candidates", value: "artifacts" },
      ...(execution()?.status === "blocked" ? [{ title: "Review recovery checkpoints", value: "recovery" }] : []),
      ...(execution()?.status === "completed" && execution()?.artifactImport &&
        execution()!.artifactImport!.applied.length === execution()!.artifactImport!.paths.length
        ? [{ title: "Verify imported workspace", value: "verify" }] : []),
      ...(["queued", "running", "waiting_approval", "verifying", "blocked"].includes(execution()?.status ?? "")
        ? [{ title: "Cancel job", value: "cancel" }] : []),
      { title: "Back to jobs", value: "back" },
    ]}
    onSelect={(option) => {
      const request = execution()?.approvals.find((item) => item.id === option.value)
      if (request) return dialog.replace(() => <ApprovalDialog job={props.job} request={request} />)
      if (option.value === "back") return dialog.replace(() => <JobsDialog />)
      if (option.value === "recovery") return dialog.replace(() => <JobRecoveryDialog job={props.job}
        onBack={() => dialog.replace(() => <JobDetailDialog job={props.job} />)} />)
      if (option.value === "verify") return dialog.replace(() => <NewJobDialog verificationOnly
        draft={`Verify imported workspace from ${props.job.id}`} />)
      if (option.value === "artifacts") return dialog.replace(() => <JobArtifactsDialog job={props.job}
        onBack={() => dialog.replace(() => <JobDetailDialog job={props.job} />)} />)
      if (option.value === "transcript") {
        navigation.navigate({ type: "session", sessionID: execution()!.sessionID }); dialog.clear(); return
      }
      void act(() => option.value === "cancel" ? api.cancel(props.job.id) : api.resume(props.job.id))
    }} />
}

export function ApprovalDialog(props: { job: Job.Info; request: JobExecution.Approval }) {
  const sdk = useAgentClient(), dialog = useDialog(), toast = useToast(), { theme } = useTheme()
  const api = jobManagement(sdk.request), [busy, setBusy] = createSignal(false)
  return <DialogSelect title="Review one action" locked={busy()} skipFilter
    titleView={<box gap={1}>
      <text fg={theme.text}>Review one action</text>
      <text fg={theme.text}>{props.job.name} · {props.request.tool}</text>
      <scrollbox height={14}><text fg={theme.text}>{JSON.stringify(props.request.input, null, 2)}</text></scrollbox>
      <text fg={theme.textMuted}>Applies once to this checkpoint. Workspace changes invalidate the approval.</text>
    </box>}
    options={[{ title: "Approve once and continue", value: "allow" as const },
      { title: "Reject", value: "deny" as const }]}
    onSelect={(option) => {
      if (busy()) return
      setBusy(true)
      void api.decide(props.job.id, props.request, option.value)
        .then(() => dialog.replace(() => <JobDetailDialog job={props.job} />))
        .catch(toast.error).finally(() => setBusy(false))
    }} />
}

export function JobInboxDialog() {
  const sdk = useAgentClient(), dialog = useDialog(), toast = useToast(), api = jobManagement(sdk.request)
  const [rows, setRows] = createSignal<readonly { job: Job.Info; notice: JobExecution.Notice }[]>([])
  const [error, setError] = createSignal(""), [loaded, setLoaded] = createSignal(false)
  let disposed = false, loading = false
  const refresh = async () => {
    if (disposed || loading) return
    loading = true
    try {
      const [notices, jobs] = await Promise.all([api.inbox(), api.list()])
      if (!disposed) { setRows(notices.flatMap((notice) => { const job = jobs.find((item) => item.id === notice.jobID); return job ? [{ job, notice }] : [] })); setError(""); setLoaded(true) }
    } catch (error) { if (!disposed) setError(error instanceof Error ? error.message : String(error)) }
    finally { loading = false }
  }
  onMount(() => { void refresh() })
  const timer = setInterval(() => { void refresh() }, 2000)
  onCleanup(() => { disposed = true; clearInterval(timer) })
  return <DialogSelect title="Approval and outcome inbox" placeholder="Search jobs"
    options={[
      ...rows().map((row) => ({ title: row.job.name, description: `${row.notice.status} · ${row.notice.pendingApprovals} pending approvals`, value: row.job.id })),
      ...(error() ? [{ title: `Retry: ${error()}`, value: "refresh" }] : []),
      ...(!loaded() && !error() ? [{ title: "Loading inbox…", value: "refresh" }] : []),
      ...(loaded() && !rows().length ? [{ title: "No unread job updates", value: "refresh" }] : []),
      { title: "Back to jobs", value: "back" },
    ]}
    onSelect={(option) => {
      if (option.value === "refresh") return void refresh()
      if (option.value === "back") return dialog.replace(() => <JobsDialog />)
      const row = rows().find((row) => row.job.id === option.value)
      if (!row) return
      dialog.replace(() => <DialogSelect title={row.job.name} skipFilter options={[
        { title: "Review job and approvals", value: "review" },
        { title: "Mark this update as read", description: "Does not approve or execute any action", value: "ack" },
        { title: "Back to inbox", value: "back" },
      ]} onSelect={(option) => {
        if (option.value === "review") return dialog.replace(() => <JobDetailDialog job={row.job} />)
        if (option.value === "back") return dialog.replace(() => <JobInboxDialog />)
        void api.acknowledge(row.job.id, row.notice.digest).then(() => dialog.replace(() => <JobInboxDialog />)).catch(toast.error)
      }} />)
    }} />
}
