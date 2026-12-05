import { createSignal, onCleanup, onMount } from "solid-js"
import type { PermissionProfile as Profile } from "@phins/engine/contracts/security/profile"
import { DialogSelect } from "../components/dialog-select"
import { DialogPrompt } from "../components/dialog-prompt"
import { useDialog } from "../components/dialog"
import { useToast } from "../components/toast"
import { useAgentClient } from "../state/agent-client"
import { useTheme } from "../theme/provider"
import { profileManagement } from "../transport/profiles"

export function ProfilesDialog() {
  const sdk = useAgentClient(), dialog = useDialog(), toast = useToast()
  const api = profileManagement(sdk.request)
  const [profiles, setProfiles] = createSignal<readonly Profile.Metadata[]>([])
  const [selected, setSelected] = createSignal<Profile.Default | null>(null)
  const [busy, setBusy] = createSignal(false)
  let disposed = false
  onCleanup(() => { disposed = true })
  onMount(() => { void Promise.all([api.list(), api.getDefault()]).then(([profiles, selected]) => {
    if (!disposed) { setProfiles(profiles); setSelected(selected) }
  }).catch(toast.error) })
  return <DialogSelect title="Permission profiles" locked={busy()} placeholder="Search by profile name"
    options={[
      ...profiles().map((profile) => ({ title: profile.name, description: profile.description, value: profile.id,
        footer: selected()?.profileID === profile.id ? `default · r${selected()!.revision} · ${profile.status}`
          : `${profile.source} · r${profile.currentRevision} · ${profile.status}` })),
      ...(selected() ? [{ title: "Clear workspace default", value: "clear-default" }] : []),
    ]}
    onSelect={(option) => {
      if (busy()) return
      setBusy(true)
      if (option.value === "clear-default") {
        void api.clearDefault().then(() => setSelected(null)).catch(toast.error).finally(() => setBusy(false))
        return
      }
      void api.get(option.value).then((detail) => dialog.replace(() => <ProfileDetailDialog detail={detail} />))
        .catch(toast.error).finally(() => setBusy(false))
    }} />
}

function ProfileDetailDialog(props: { detail: Profile.Detail }) {
  const sdk = useAgentClient(), dialog = useDialog(), toast = useToast(), { theme } = useTheme()
  const api = profileManagement(sdk.request), [busy, setBusy] = createSignal(false)
  const { profile, revision } = props.detail, limits = revision.definition.defaults.limits
  const actions = {
    default: async () => {
      await api.setDefault({ profileID: profile.id, revision: revision.revision, expectedDigest: revision.digest })
      toast.show({ variant: "success", message: `${profile.name} · revision ${revision.revision} is the workspace default` })
      dialog.replace(() => <ProfilesDialog />)
    },
    archive: async () => {
      const detail = await api.archive(profile.id, { expectedVersion: profile.version, archived: profile.status !== "archived" })
      dialog.replace(() => <ProfileDetailDialog detail={detail} />)
    },
    history: async () => {
      const revisions = await api.history(profile.id)
      dialog.replace(() => <ProfileHistoryDialog profile={profile} revisions={revisions} />)
    },
  }
  return <DialogSelect title={profile.name} locked={busy()} skipFilter
    titleView={<box gap={1}>
      <text fg={theme.text}>{profile.name}</text>
      <text fg={theme.textMuted}>{profile.source} · {profile.status} · revision {revision.revision}</text>
      <text fg={theme.textMuted}>{profile.description}</text>
      <text fg={theme.textMuted}>Calls {limits.maxModelCalls} · Estimated tokens {limits.maxEstimatedTokens}</text>
      <text fg={theme.textMuted}>Active {limits.maxActiveSeconds}s · Deadline {limits.maxElapsedSeconds}s · Process {limits.maxProcessSeconds}s</text>
      <text fg={theme.textMuted}>Sandbox required · Process network denied · Unmatched: {revision.definition.permissions.unmatched}</text>
      <text fg={theme.textMuted}>{revision.definition.execution.processFilesystem === "disabled"
        ? "File tools only. Commands and network tools are disabled."
        : revision.definition.execution.processFilesystem === "read-only"
        ? revision.definition.execution.processTemporaryStorage
          ? "Commands can only read host files, including persistent scratch. File tools keep the permissions below."
          : "Commands can only read files, including scratch. File tools keep the permissions below."
        : revision.definition.execution.processFilesystem === "existing-files"
          ? "Commands can modify existing regular files only. No create/delete/rename; hard-linked/protected files stay read-only. Linux only."
          : "Commands use the profile's file permissions, subject to host protections."}</text>
      {revision.definition.execution.processTemporaryStorage && <text fg={theme.textMuted}>
        Temporary storage: {revision.definition.execution.processTemporaryStorage.maxBytes} bytes per command · Private HOME/TMPDIR · Discarded on exit · Linux only
      </text>}
    </box>}
    options={[
      { title: "View permissions", value: "permissions" },
      ...(profile.status === "active" ? [{ title: "Use this revision as workspace default", value: "default" }] : []),
      { title: "Clone this revision", value: "clone" },
      ...(profile.source !== "builtin" ? [
        { title: "Rename profile", value: "rename" },
        { title: profile.status === "archived" ? "Restore profile" : "Archive profile", value: "archive" },
      ] : []),
      { title: "Policy revision history", value: "history" },
      { title: "Back to profiles", value: "back" },
    ]}
    onSelect={(option) => {
      if (busy()) return
      if (option.value === "back") return dialog.replace(() => <ProfilesDialog />)
      if (option.value === "permissions") return dialog.replace(() => <ProfilePermissionsDialog detail={props.detail} />)
      if (option.value === "clone" || option.value === "rename") {
        const mode = option.value
        return dialog.replace(() => <ProfileNameDialog detail={props.detail} mode={mode} />)
      }
      const action = actions[option.value as keyof typeof actions]
      if (!action) return
      setBusy(true)
      void action().catch(toast.error).finally(() => setBusy(false))
    }} />
}

function ProfilePermissionsDialog(props: { detail: Profile.Detail }) {
  const dialog = useDialog(), { theme } = useTheme()
  return <DialogSelect title="Profile permissions" skipFilter renderFilter={false}
    titleView={<box gap={1}>
      <text fg={theme.text}>Profile permissions · {props.detail.profile.name}</text>
      <scrollbox height={15}>
        <text fg={theme.text}>{props.detail.revision.definition.permissions.rules.map((rule) => rule.type === "filesystem"
          ? `${rule.id}: ${rule.effect} ${rule.access.join(", ")}\n  ${rule.root}: ${rule.paths.join(", ")}`
          : rule.type === "http" ? `${rule.id}: ${rule.effect} GET\n  ${rule.origin}${rule.pathPrefix} (${rule.addressSpace}${rule.addressSpace === "private" ? `: ${rule.cidrs.join(", ")}` : ""}${rule.addressFamily ? "; IPv6 only" : ""}; no redirects)`
            : `${rule.id}: ${rule.effect} process in ${rule.command.cwd}\n  ${JSON.stringify([rule.command.program, ...rule.command.args])}`
        ).join("\n\n") || "No explicit rules"}</text>
      </scrollbox>
      <text fg={theme.textMuted}>Approval timeout: {props.detail.revision.definition.defaults.approval.requestTimeoutSeconds}s</text>
      <text fg={theme.textMuted}>Profile edits do not change existing jobs. Revise policy through the profile CLI.</text>
    </box>}
    options={[{ title: "Back to profile", value: "back" }]}
    onSelect={() => dialog.replace(() => <ProfileDetailDialog detail={props.detail} />)} />
}

function ProfileNameDialog(props: { detail: Profile.Detail; mode: "clone" | "rename" }) {
  const sdk = useAgentClient(), dialog = useDialog(), toast = useToast()
  const api = profileManagement(sdk.request), [busy, setBusy] = createSignal(false)
  return <DialogPrompt title={props.mode === "clone" ? "Name the profile copy" : "Rename profile"} busy={busy()}
    value={props.mode === "clone" ? `${props.detail.profile.name} copy` : props.detail.profile.name}
    onCancel={() => dialog.replace(() => <ProfileDetailDialog detail={props.detail} />)}
    onConfirm={(name) => {
      if (busy() || !name.trim()) return
      setBusy(true)
      const work = props.mode === "clone"
        ? api.clone(props.detail.profile.id, { name, revision: props.detail.revision.revision })
        : api.rename(props.detail.profile.id, { name, description: props.detail.profile.description,
          expectedVersion: props.detail.profile.version })
      void work.then((detail) => dialog.replace(() => <ProfileDetailDialog detail={detail} />))
        .catch(toast.error).finally(() => setBusy(false))
    }} />
}

function ProfileHistoryDialog(props: { profile: Profile.Metadata; revisions: readonly Profile.Revision[] }) {
  const dialog = useDialog()
  return <DialogSelect title="Policy revision history"
    options={props.revisions.map((revision) => ({ title: `Revision ${revision.revision}`,
      description: new Date(revision.createdAt).toLocaleString(), value: revision }))}
    onSelect={(option) => dialog.replace(() => <ProfileDetailDialog detail={{ profile: props.profile, revision: option.value }} />)} />
}
