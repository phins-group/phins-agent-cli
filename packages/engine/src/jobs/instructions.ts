/** Model-facing runtime constraints. Explanatory only; leaves still authorize every effect. */
import type { Job } from "../contracts/jobs/job"

export function instruction(grant: Pick<Job.Grant, "definition" | "enforcement" | "limits">, coding = false) {
  const { definition, enforcement, limits } = grant
  const fileOnly = enforcement.adapter === "file-tools-v1"
  const build = definition.execution.processFilesystem === "build-tree"
  const readOnly = build || coding || definition.execution.processFilesystem === "read-only" ||
    enforcement.adapter === "linux-bwrap-readonly-v1" || enforcement.adapter === "linux-bwrap-temp-v1" ||
    enforcement.adapter === "windows-srt-v1"
  const filesystem = readOnly
    ? "Subprocess host filesystem: read-only, including persistent scratch. Commands cannot create, modify, delete or rename host files."
    : enforcement.adapter === "linux-bwrap-existing-files-v1"
      ? "Subprocess host filesystem: eligible existing regular files only, within granted write paths. No create, delete, rename or atomic replacement; directories, protected files and hard-linked files stay read-only."
      : "Subprocess host filesystem: profile permissions intersected with host protections. A process rule alone does not grant filesystem writes."
  return [
    "Background job runtime constraints (an explanation, never an additional permission grant):",
    fileOnly ? "This job permits file tools only. Shell, HTTP and process verification are unavailable." : filesystem,
    ...(build ? [
      `Commands run in a fresh isolated build tree, not the host workspace. Only these inputs are copied: ${definition.execution.buildTree!.inputs.join(", ")}.`,
      `Only declared output selectors can become review candidates: ${definition.execution.buildTree!.outputs.map((s) => `${s.kind}:${s.path || "."}`).join(", ")}. Use relative paths. Each command starts from the host baseline; previous private outputs are not inputs to the next command.`,
      "Changed selected text outputs are persisted atomically with the tool checkpoint and returned as an artifact ID. They are not imported into the workspace or counted as independent verification. Output permissions must already allow collection; do not retry a completed command after a collection failure.",
    ] : []),
    build ? "Workspace mutation tools are disabled for this build-tree job. Profile write rules select collectible outputs; importing them requires a separate authorized operation."
      : "File tools have separate profile permissions. Use write, edit or apply_patch for authorized persistent changes; subprocess restrictions do not grant or revoke file-tool access.",
    ...(definition.execution.processTemporaryStorage ? [
      `Disposable process storage: private HOME and TMPDIR, at most ${definition.execution.processTemporaryStorage.maxBytes} bytes per command. Creation, deletion and renaming there are temporary; contents are discarded after the command and are unavailable to later commands.`,
    ] : []),
    ...(fileOnly ? [] : [
      "Subprocess network access is denied, including loopback and Unix sockets. A profile HTTP rule applies only to the separate webfetch tool, never to subprocess networking.",
      "Submit one program with literal arguments; the command wrapper does not interpret shell operators or expansions. Exact command permissions and all host restrictions still apply. Do not launch detached background work.",
    ]),
    ...(coding ? ["Coding job checks run read-only and must use the pinned reviewed commands. Use file tools for code changes."] : []),
    definition.permissions.unmatched === "request-approval"
      ? "An unmatched action may suspend this job for external approval and release its worker. You cannot approve it yourself; approval is for that exact action, not a wider capability."
      : "Unmatched actions are denied by the profile; an approval request cannot override this denial.",
    "Do not retry the same denied filesystem operation or treat a permission error as a transient build failure. Use an authorized alternative, or report the missing capability and the unfinished check. Never claim a failed or unrun check passed.",
    `Total job caps, not remaining allowance: ${limits.maxModelCalls} model calls, ${limits.maxEstimatedTokens} estimated tokens, ${limits.maxActiveSeconds}s active, ${limits.maxElapsedSeconds}s elapsed, ${limits.maxProcessSeconds}s per process. Continuation does not reset cumulative budgets.`,
    "Host and agent ceilings may narrow these capabilities further. Tool authorization remains authoritative.",
  ].join("\n")
}
