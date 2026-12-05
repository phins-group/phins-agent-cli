import { createSignal, onCleanup, onMount } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import type { ScrollBoxRenderable } from "@opentui/core"
import type { Job } from "@phins/engine/contracts/jobs/job"
import type { JobExecution } from "@phins/engine/contracts/jobs/execution"
import { DialogSelect } from "../components/dialog-select"
import { useDialog } from "../components/dialog"
import { useAgentClient } from "../state/agent-client"
import { useTheme } from "../theme/provider"
import { jobManagement } from "../transport/jobs"

export function JobRecoveryDialog(props: { job: Job.Info; onBack: () => void }) {
  const api = jobManagement(useAgentClient().request), dialog = useDialog(), { theme } = useTheme(), dimensions = useTerminalDimensions()
  const compact = () => dimensions().height < 30
  const [report, setReport] = createSignal<JobExecution.Recovery>(), [error, setError] = createSignal("")
  const [busy, setBusy] = createSignal(false), [selected, setSelected] = createSignal("")
  const [confirmation, setConfirmation] = createSignal<"resume" | "cancel">()
  let disposed = false
  let checkpointScroll: ScrollBoxRenderable | undefined
  onCleanup(() => { disposed = true })
  const load = async () => {
    if (busy()) return
    setBusy(true); setError("")
    try { const value = await api.recovery(props.job.id); if (!disposed) setReport(value) }
    catch (error) { if (!disposed) setError(String(error)) }
    finally { if (!disposed) setBusy(false) }
  }
  onMount(() => { dialog.setSize("large"); void load() })
  const act = async (kind: "resume" | "cancel") => {
    if (busy()) return
    setBusy(true)
    try {
      if (kind === "resume") await api.resume(props.job.id)
      else await api.reconcile(props.job.id, { expectedDigest: report()!.digest,
        note: "User confirmed ending the reviewed blocked job and retaining existing effects without replay from the recovery wizard." })
      props.onBack()
    } catch (error) { setError(String(error)); setBusy(false) }
  }
  return <DialogSelect title="Recovery review" skipFilter locked={busy()}
    bindings={[{ key: "ctrl+u", desc: "Scroll checkpoint up", cmd: () => checkpointScroll?.scrollBy(-checkpointScroll.height) },
      { key: "ctrl+d", desc: "Scroll checkpoint down", cmd: () => checkpointScroll?.scrollBy(checkpointScroll.height) }]}
    titleView={<box gap={compact() ? 0 : 1}>
    <text fg={theme.text}>Recovery · {props.job.name}</text>
    <text fg={theme.textMuted}>{report()?.reason ?? report()?.status ?? "Inspecting durable checkpoints…"}</text>
    <text fg={theme.textMuted}>Executing checkpoints have uncertain effects. Inspect the workspace or external target before creating replacement work.</text>
    <text fg={theme.textMuted}>Recovery never resets checkpoints, replays commands or rolls back imported files.</text>
    {error() && <text fg={theme.text}>{error()}</text>}
    {confirmation() && <text fg={theme.text}>{confirmation() === "resume" ? "Continue from safe checkpoints?" : "Revoke this grant and retain evidence?"}</text>}
    {selected() && !(compact() && confirmation()) && <scrollbox ref={(value: ScrollBoxRenderable) => { checkpointScroll = value }} height={compact() ? 2 : Math.min(10, Math.floor(dimensions().height / 4))}>
      <text fg={theme.text}>{JSON.stringify(report()?.checkpoints.find((item) => item.id === selected()), null, 2)}</text>
    </scrollbox>}
  </box>} options={[
    ...(confirmation() ? [{ title: "Confirm", value: "confirm" }, { title: "Back to review", value: "review" }] : [
      ...(report()?.checkpoints.map((item) => ({ title: `${item.status} · ${item.tool}`, description: item.id, value: item.id })) ?? []),
      ...(report()?.canResume ? [{ title: "Confirm safe continuation", value: "resume" }] : []),
      ...(report()?.status === "blocked" ? [{ title: "Record reconciliation and end job", value: "cancel" }] : []),
      { title: "Refresh checkpoints", value: "refresh" }, { title: "Back to job", value: "back" },
    ]),
  ]} onSelect={(option) => {
    if (option.value === "confirm" && confirmation()) return void act(confirmation()!)
    if (option.value === "review") return setConfirmation(undefined)
    if (option.value === "back") return props.onBack()
    if (option.value === "refresh") return void load()
    if (option.value !== "resume" && option.value !== "cancel") return setSelected(option.value)
    setConfirmation(option.value)
  }} />
}
