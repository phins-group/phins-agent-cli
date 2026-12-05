import { createMemo, createSignal, createEffect, For, Show, onCleanup, onMount } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { DialogSelect, type DialogSelectOption } from "../components/dialog-select"
import { DialogPrompt } from "../components/dialog-prompt"
import { useDialog } from "../components/dialog"
import { useAgentClient } from "../state/agent-client"
import { useTheme } from "../theme/provider"
import { errorMessage } from "../../shared/errors"
import type { Skill } from "@phins/engine/contracts/agents/skill"
import { skillFeedbackDraft, skillManagement } from "../transport/skills"

export type SkillPickerProps = {
  onSelect: (skill: string) => void
  onDraft?: (draft: string) => void
  initialFilter?: string
  current?: string
  status?: string
  source?: string
  snapshot?: readonly Skill.Info[]
  agent?: string
}

export function SkillPickerDialog(props: SkillPickerProps) {
  const dialog = useDialog(), sdk = useAgentClient(), { theme } = useTheme()
  const api = skillManagement(sdk.request, sdk.directory, props.agent)
  const [skills, setSkills] = createSignal<readonly Skill.Info[]>(props.snapshot ?? [])
  const [busy, setBusy] = createSignal(!props.snapshot)
  const [error, setError] = createSignal<string>()
  const [query, setQuery] = createSignal(props.initialFilter ?? "")
  const [status, setStatus] = createSignal(props.status ?? "all")
  const [source, setSource] = createSignal(props.source ?? "all")
  const [preview, setPreview] = createSignal<Skill.Info>()
  const dimensions = useTerminalDimensions()
  const wide = () => dimensions().width >= 110
  let disposed = false
  onCleanup(() => { disposed = true })
  createEffect(() => dialog.setSize(wide() ? "xlarge" : "large"))

  async function load() {
    const items = await api.inspect()
    if (!disposed) { setSkills(items); setError(undefined) }
  }
  async function run(work: () => Promise<unknown>) {
    if (busy()) return
    setBusy(true)
    try { await work(); await load() }
    catch (cause) { if (!disposed) setError(errorMessage(cause)) }
    finally { if (!disposed) setBusy(false) }
  }
  onMount(() => {
    if (props.snapshot) return
    void load().catch(async (cause) => {
      // Older hosts expose only the original picker; retain that interaction.
      try {
        const result = await sdk.client.app.skills({}, { throwOnError: true })
        if (!disposed) {
          setSkills((result.data ?? []) as Skill.Info[])
          setError(`Inspection unavailable. ${errorMessage(cause)}`)
        }
      } catch { if (!disposed) setError(errorMessage(cause)) }
    }).finally(() => { if (!disposed) setBusy(false) })
  })

  const key = (skill: Skill.Info) => `${skill.inspection?.sourceID ?? "legacy"}:${skill.location}`
  const reopen = (current?: string) => <SkillPickerDialog {...props} snapshot={skills()} initialFilter={query()} current={current}
    status={status()} source={source()} />

  function detail(skill: Skill.Info) {
    const inspection = skill.inspection
    if (!inspection) { props.onSelect(skill.name); dialog.clear(); return }
    dialog.replace(() => <SkillDetail skill={skill} onBack={() => dialog.replace(() => reopen(key(skill)))}
      onUse={() => { props.onSelect(skill.name); dialog.clear() }} onDraft={props.onDraft}
      onRefresh={() => api.refresh(inspection.sourceID)}
      onReload={() => api.reload()} onUpdated={async () => { const items = await api.inspect(); setSkills(items) }} />)
  }
  const options = createMemo<DialogSelectOption<string>[]>(() => skills()
    .filter((skill) => status() === "all" || (status() === "shadowed" ? skill.inspection?.active === false : skill.inspection?.status === status()))
    .filter((skill) => source() === "all" || skill.inspection?.kind === source())
    .map((skill) => ({
      title: `${skill.inspection ? `[${skill.inspection.active ? skill.inspection.status : "shadowed"}] ` : ""}${skill.name}`,
      description: skill.description ?? skill.inspection?.diagnostics[0]?.message,
      category: skill.inspection ? `${skill.inspection.scope} · ${skill.inspection.source}` : "Skills",
      value: key(skill), onSelect: () => detail(skill),
    })))
  const cycle = (values: string[], current: string) => values[(values.indexOf(current) + 1) % values.length]
  const selectedPreview = () => preview() ?? skills().find((skill) => key(skill) === props.current) ?? skills()[0]
  return <DialogSelect title={busy() ? "Skill Library · loading" : "Skill Library"}
    onMove={(option) => { const skill = skills().find((item) => key(item) === option.value); if (skill) setPreview(skill) }}
    sidePanel={wide() ? <SkillPreview skill={selectedPreview()} /> : undefined}
    initialFilter={query()} onFilter={setQuery} current={props.current} placeholder="Search name or source..." locked={busy()}
    footer={<box flexDirection="column">
      <text fg={theme.textMuted}>Enter: inspect · Source text and scripts never grant permissions</text>
      {!busy() && !options().length && <text fg={theme.textMuted}>{skills().length ? "No skills match these filters." : "No skills are available."}</text>}
      {error() && <text fg={theme.error}>{skills().length ? "Showing saved results. " : ""}{error()}</text>}
    </box>}
    emptyView={<text fg={theme.textMuted}>No skills match these filters.</text>}
    options={[...options(),
      { title: `Status: ${status()}`, category: "Library actions", value: "filter-status", onSelect: () => setStatus(cycle(["all", "valid", "warning", "invalid", "shadowed"], status())) },
      { title: `Source: ${source()}`, category: "Library actions", value: "filter-source", onSelect: () => setSource(cycle(["all", "local", "remote", "embedded"], source())) },
      { title: "Reload local skills", category: "Library actions", value: "reload", onSelect: () => { void run(api.reload) } },
    ]} />
}

function SkillDetail(props: { skill: Skill.Info; onBack: () => void; onUse: () => void; onDraft?: (draft: string) => void;
  onRefresh: () => Promise<unknown>; onReload: () => Promise<unknown>; onUpdated: () => Promise<void> }) {
  const dialog = useDialog(), { theme } = useTheme()
  const inspection = props.skill.inspection!
  const [busy, setBusy] = createSignal(false), [error, setError] = createSignal<string>()
  async function update() {
    if (busy()) return
    setBusy(true)
    try { await (inspection.kind === "remote" ? props.onRefresh() : props.onReload()); await props.onUpdated(); props.onBack() }
    catch (cause) { setError(errorMessage(cause)); setBusy(false) }
  }
  return <DialogSelect title={props.skill.name} locked={busy()} placeholder="Inspect skill..."
    footer={<box flexDirection="column">
      <text fg={theme.textMuted}>Permissions are checked by the engine when a skill or tool is invoked.</text>
      <text fg={theme.textMuted}>Trigger cases are fixtures, not measured routing accuracy.</text>
      {error() && <text fg={theme.error}>Saved skill retained. {error()}</text>}
    </box>}
    options={[
      ...(inspection.active && inspection.executable && inspection.permission?.effect !== "deny" ? [{ title: "Use skill", value: "use", onSelect: props.onUse }] : []),
      { title: "Back to library", value: "back", onSelect: props.onBack },
      ...(inspection.kind !== "embedded" ? [{ title: busy() ? "Refreshing..." : inspection.kind === "remote" ? "Refresh configured remote source" : "Validate and reload local skills", value: "refresh", onSelect: () => { void update() } }] : []),
      ...(props.onDraft && inspection.kind === "local" && inspection.executable ? [{ title: "Propose improvement from feedback", value: "feedback", onSelect: () => {
        dialog.replace(() => <DialogPrompt title="Skill feedback" placeholder="Describe the repeated correction..."
          onConfirm={(feedback) => { if (!feedback.trim()) return; props.onDraft!(skillFeedbackDraft(props.skill, feedback)); dialog.clear() }}
          onCancel={props.onBack} />)
      } }] : []),
      { title: `Status: ${inspection.status} · ${inspection.active ? "active" : "shadowed"}`, value: "status", description: inspection.source },
      { title: `Format: ${inspection.format}`, value: "format", description: `${inspection.shadowed} earlier candidate(s) overridden` },
      { title: `Scope: ${inspection.scope} · priority ${inspection.priority}`, value: "provenance", description: inspection.configuredBy ?? "Later source / file wins" },
      { title: `Skill permission: ${inspection.permission?.effect ?? "checked on invocation"}`, value: "permission", description: inspection.permission?.agent },
      { title: "SKILL.md SHA-256", value: "hash", description: inspection.fingerprint },
      ...Object.entries(inspection.metadata).map(([name, value]) => ({ title: name, value: `metadata:${name}`, description: value })),
      ...inspection.diagnostics.map((item, index) => ({ title: `${item.severity}: ${item.code}`, value: `diagnostic:${index}`, description: item.message })),
      ...inspection.files.map((file) => ({ title: file, value: `file:${file}`, category: "Bundled files (not executed)" })),
      ...inspection.triggerCases.shouldLoad.map((text, index) => ({ title: text, value: `trigger:${index}`, category: "Should load (fixture)" })),
      ...inspection.triggerCases.shouldStayOff.map((text, index) => ({ title: text, value: `near-miss:${index}`, category: "Should stay off (fixture)" })),
    ]} />
}

function SkillPreview(props: { skill?: Skill.Info }) {
  const { theme } = useTheme()
  const dimensions = useTerminalDimensions()
  return <Show when={props.skill}>{(skill) => <scrollbox maxHeight={Math.max(5, Math.floor(dimensions().height / 2))}>
    <box flexDirection="column" gap={1}>
      <text fg={theme.primary}>Skill details · {skill().name}</text>
      <text fg={theme.text}>{skill().description ?? "No description"}</text>
      <Show when={skill().inspection}>{(inspection) => <>
        <text fg={theme.textMuted}>{inspection().status} · {inspection().active ? "active" : "shadowed"}</text>
        <text fg={theme.textMuted}>{inspection().scope} · priority {inspection().priority}</text>
        <text fg={theme.textMuted}>{inspection().source}</text>
        <Show when={inspection().configuredBy}><text fg={theme.textMuted}>Configured by: {inspection().configuredBy}</text></Show>
        <text fg={theme.textMuted}>SKILL.md SHA-256: {inspection().fingerprint}</text>
        <text fg={theme.textMuted}>Skill permission: {inspection().permission?.effect ?? "checked on invocation"}</text>
        <For each={inspection().diagnostics}>{(item) => <text fg={item.severity === "error" ? theme.error : theme.textMuted}>{item.code}: {item.message}</text>}</For>
        <text fg={theme.textMuted}>{inspection().files.length} bundled files · Enter for actions and full inventory</text>
      </>}</Show>
    </box>
  </scrollbox>}</Show>
}
