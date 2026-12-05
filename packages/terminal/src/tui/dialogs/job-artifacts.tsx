/** Review first; imports require a separately confirmed immutable path selection. */
import { createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { createTwoFilesPatch } from "diff"
import type { ScrollBoxRenderable } from "@opentui/core"
import type { Job } from "@phins/engine/contracts/jobs/job"
import type { JobArtifacts } from "@phins/engine/contracts/jobs/artifacts"
import { DialogSelect } from "../components/dialog-select"
import { useDialog } from "../components/dialog"
import { useAgentClient } from "../state/agent-client"
import { useTheme } from "../theme/provider"
import { useToast } from "../components/toast"
import { jobManagement } from "../transport/jobs"

type Props = { job: Job.Info; onBack: () => void }
const outcome = (command: JobArtifacts.Command) => command.timedOut ? "Timed out" : `Exit ${command.exitCode ?? "unknown"}`
const date = (time: number) => new Date(time).toISOString()
// Keep carriage returns and BOM visible without sending them through terminal diff rendering.
const diffText = (text: string | null) => (text ?? "").replace(/\r/g, "\\r").replace(/\uFEFF/g, "\\uFEFF")

export function JobArtifactsDialog(props: Props) {
  const sdk = useAgentClient(), dialog = useDialog(), { theme } = useTheme()
  const api = jobManagement(sdk.request)
  const [rows, setRows] = createSignal<readonly JobArtifacts.Summary[]>([])
  const [busy, setBusy] = createSignal(false), [loaded, setLoaded] = createSignal(false)
  const [error, setError] = createSignal("")
  let disposed = false
  onCleanup(() => { disposed = true })
  const refresh = async () => {
    if (busy() || disposed) return
    setBusy(true); setError("")
    try { const value = await api.artifacts(props.job.id); if (!disposed) { setRows(value); setLoaded(true) } }
    catch (error) { if (!disposed) setError(error instanceof Error ? error.message : String(error)) }
    finally { if (!disposed) setBusy(false) }
  }
  onMount(() => { dialog.setSize("large"); void refresh() })
  return <DialogSelect<string> title="Output candidates" locked={busy()} skipFilter
    titleView={<box gap={1}>
      <text fg={theme.text}>Output candidates · {props.job.name}</text>
      <text fg={theme.textMuted}>Stored evidence for review. Workspace files remain unchanged.</text>
      {busy() && <text fg={theme.textMuted}>Loading candidates…</text>}
      {error() && <text fg={theme.text}>{error()}</text>}
      {loaded() && !rows().length && <text fg={theme.textMuted}>No retained output candidates.</text>}
    </box>}
    options={[
      ...rows().map((row, i) => ({ title: `Candidate ${i + 1} · ${outcome(row.command)}`, value: row.id,
        details: [`${row.paths.length} files · attempt ${row.attempt} · ${row.availability}`] })),
      { title: "Refresh candidates", value: "refresh" }, { title: "Back to job", value: "back" },
    ]}
    onSelect={(option) => {
      if (option.value === "back") return props.onBack()
      if (option.value === "refresh") return void refresh()
      dialog.replace(() => <CandidateDialog {...props} id={option.value} />)
    }} />
}

function CandidateDialog(props: Props & { id: string }) {
  const sdk = useAgentClient(), dialog = useDialog(), { theme } = useTheme()
  const api = jobManagement(sdk.request)
  const [review, setReview] = createSignal<JobArtifacts.Review>()
  const [busy, setBusy] = createSignal(false), [error, setError] = createSignal("")
  const importable = () => {
    const value = review()?.summary
    return value?.availability === "available" && value.jobStatus === "prepared" && value.executionStatus === "completed" &&
      value.currentAttempt === value.attempt && value.command.exitCode === 0 && !value.command.timedOut
  }
  let disposed = false
  onCleanup(() => { disposed = true })
  const load = async () => {
    if (busy() || disposed) return
    setBusy(true); setReview(undefined); setError("")
    try { const value = await api.artifact(props.job.id, props.id); if (!disposed) setReview(value) }
    catch (error) { if (!disposed) setError(error instanceof Error ? error.message : String(error)) }
    finally { if (!disposed) setBusy(false) }
  }
  onMount(() => { dialog.setSize("large"); void load() })
  return <DialogSelect<string> title="Candidate details" locked={busy()} skipFilter
    titleView={<box gap={1}>
      <text fg={theme.text}>Candidate details</text>
      <text fg={theme.textMuted}>{props.id}</text>
      {busy() && <text fg={theme.textMuted}>Loading candidate…</text>}
      {error() && <text fg={theme.text}>{error()}</text>}
      {review() && <>
        <text fg={theme.text}>{outcome(review()!.summary.command)} · attempt {review()!.summary.attempt} · {review()!.summary.availability}</text>
        <text fg={theme.textMuted}>Current: {review()!.summary.executionStatus ?? review()!.summary.jobStatus} · grant {review()!.summary.jobStatus} · attempt {review()!.summary.currentAttempt}</text>
        <text fg={theme.textMuted}>Created: {date(review()!.summary.createdAt)}</text>
        <text fg={theme.textMuted}>Expires: {date(review()!.summary.expiresAt)}</text>
      </>}
      <text fg={theme.textMuted}>Review does not authorize import. Exact selection and a live grant are required.</text>
      {review() && !importable() && <text fg={theme.textMuted}>Import unavailable for this candidate's current outcome, attempt or grant state.</text>}
    </box>}
    options={[
      ...(review()?.files.map((file) => ({ title: `${file.operation} · ${file.path}`, value: `file:${file.path}` })) ?? []),
      { title: "Reload candidate", value: "reload" }, { title: "Back to candidates", value: "back" },
      ...(importable() ? [{ title: "Select files for import", value: "import" }] : []),
    ]}
    onSelect={(option) => {
      if (option.value === "back") return dialog.replace(() => <JobArtifactsDialog {...props} />)
      if (option.value === "reload") return void load()
      if (option.value === "import" && review()) return dialog.replace(() => <CandidateImportDialog {...props} review={review()!} />)
      const file = review()?.files.find((file) => `file:${file.path}` === option.value)
      if (file) dialog.replace(() => <CandidateFileDialog file={file}
        onBack={() => dialog.replace(() => <CandidateDialog {...props} />)} />)
    }} />
}

export function CandidateImportDialog(props: Props & { review: JobArtifacts.Review; selected?: readonly string[] }) {
  const sdk = useAgentClient(), dialog = useDialog(), toast = useToast(), { theme } = useTheme()
  const dimensions = useTerminalDimensions(), compact = () => dimensions().height < 30
  const api = jobManagement(sdk.request)
  const [selected, setSelected] = createSignal<readonly string[]>(props.selected ?? [])
  const [confirm, setConfirm] = createSignal(false), [busy, setBusy] = createSignal(false), [error, setError] = createSignal("")
  let selectionScroll: ScrollBoxRenderable | undefined
  onMount(() => dialog.setSize("large"))
  const importFiles = async () => {
    if (busy() || !selected().length) return
    setBusy(true); setError("")
    try {
      await api.importCandidate(props.job.id, props.review.summary.id, { paths: [...selected()].sort() })
      toast.show({ variant: "info", message: "Import queued. Track per-file progress in the job; acceptance checks are a separate step." })
      props.onBack()
    } catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { setBusy(false) }
  }
  return <DialogSelect title={confirm() ? "Confirm selected import" : "Select candidate files"} skipFilter locked={busy()}
    bindings={[{ key: "ctrl+u", desc: "Scroll selected paths up", cmd: () => selectionScroll?.scrollBy(-selectionScroll.height) },
      { key: "ctrl+d", desc: "Scroll selected paths down", cmd: () => selectionScroll?.scrollBy(selectionScroll.height) }]}
    titleView={<box gap={compact() ? 0 : 1}>
      <text fg={theme.text}>{confirm() ? "Confirm selected import" : "Select candidate files"}</text>
      <text fg={theme.text}>{selected().length} selected · {compact() ? `${props.review.summary.id.slice(0, 23)}…` : props.review.summary.id}</text>
      <text fg={theme.textMuted}>Import changes selected paths. Completed files remain after a partial failure.</text>
      <text fg={theme.textMuted}>Grant, expiry and workspace baseline are rechecked. Import is unverified.</text>
      {confirm() && <scrollbox ref={(value: ScrollBoxRenderable) => { selectionScroll = value }} height={compact() ? 2 : 6}>
        <text fg={theme.text}>{[...selected()].sort().join("\n")}</text></scrollbox>}
      {error() && <text fg={theme.text}>{error()}</text>}
    </box>} options={confirm() ? [
      { title: busy() ? "Queuing import…" : "Import exactly these files", value: "confirm" },
      { title: "Back to selection", value: "selection" },
    ] : [
      ...props.review.files.map((file) => ({ title: `[${selected().includes(file.path) ? "x" : " "}] ${file.operation} · ${file.path}`, value: `toggle:${file.path}` })),
      ...props.review.files.map((file) => ({ title: `Review diff · ${file.path}`, value: `review:${file.path}` })),
      ...(selected().length ? [{ title: `Review ${selected().length} selected paths`, value: "continue" }] : []),
      { title: "Back to candidate", value: "back" },
    ]} onSelect={(option) => {
      if (option.value === "confirm") return void importFiles()
      if (option.value === "selection") return setConfirm(false)
      if (option.value === "continue") return setConfirm(true)
      if (option.value === "back") return dialog.replace(() => <CandidateDialog {...props} id={props.review.summary.id} />)
      const file = props.review.files.find((file) => `toggle:${file.path}` === option.value || `review:${file.path}` === option.value)
      if (!file) return
      if (option.value.startsWith("toggle:")) return setSelected((paths) => paths.includes(file.path) ? paths.filter((path) => path !== file.path) : [...paths, file.path])
      const paths = selected()
      dialog.replace(() => <CandidateFileDialog file={file} onBack={() => dialog.replace(() => <CandidateImportDialog {...props} selected={paths} />)} />)
    }} />
}

function CandidateFileDialog(props: { file: JobArtifacts.Review["files"][number]; onBack: () => void }) {
  const dialog = useDialog()
  onMount(() => { dialog.setSize("large") })
  const { theme, syntax } = useTheme(), dimensions = useTerminalDimensions()
  const [view, setView] = createSignal("diff")
  let scroll: ScrollBoxRenderable | undefined
  const patch = createMemo(() => createTwoFilesPatch(props.file.before === null ? "/dev/null" : props.file.path,
    props.file.after === null ? "/dev/null" : props.file.path, diffText(props.file.before), diffText(props.file.after),
    undefined, undefined, { context: 3, timeout: 150, maxEditLength: 4096, stripTrailingCr: false }))
  const text = () => {
    const value = view() === "before" ? props.file.before : props.file.after
    return value === null ? "File absent" : JSON.stringify(value).replace(/\uFEFF/g, "\\uFEFF")
  }
  return <DialogSelect title="Candidate file" skipFilter
    bindings={[{ key: "ctrl+u", desc: "Scroll review up", cmd: () => scroll?.scrollBy(-scroll.height) },
      { key: "ctrl+d", desc: "Scroll review down", cmd: () => scroll?.scrollBy(scroll.height) }]}
    titleView={<box gap={1}>
      <text fg={theme.text}>{props.file.operation} · {props.file.path}</text>
      <text fg={theme.textMuted}>Review only · {view() === "diff" ? "Unified diff" : `${view()} text (JSON escaped)`}</text>
      <text fg={theme.textMuted}>Ctrl+U / Ctrl+D to scroll</text>
      <scrollbox ref={(value: ScrollBoxRenderable) => { scroll = value }} height={Math.max(4, Math.min(16, Math.floor(dimensions().height / 3)))}>
        {view() === "diff" ? patch() ? <diff diff={patch()!} view="unified" syntaxStyle={syntax()} showLineNumbers
          width="100%" wrapMode="word" fg={theme.text} addedBg={theme.diffAddedBg} removedBg={theme.diffRemovedBg}
          contextBg={theme.diffContextBg} addedSignColor={theme.diffHighlightAdded} removedSignColor={theme.diffHighlightRemoved}
          lineNumberFg={theme.diffLineNumber} lineNumberBg={theme.diffContextBg}
          addedLineNumberBg={theme.diffAddedLineNumberBg} removedLineNumberBg={theme.diffRemovedLineNumberBg} />
          : <text fg={theme.text}>Diff limit reached. Choose Before or After to review the complete text.</text>
          : <text fg={theme.text}>{text()}</text>}
      </scrollbox>
    </box>}
    options={[{ title: "Unified diff", value: "diff" }, { title: "Before (escaped text)", value: "before" },
      { title: "After (escaped text)", value: "after" }, { title: "Back to candidate", value: "back" }]}
    onSelect={(option) => option.value === "back" ? props.onBack() : setView(option.value)} />
}
