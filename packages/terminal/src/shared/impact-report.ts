import type { ImpactAssessment } from "@phins/engine/sessions/impact-assessment"

export function impactPrompt(request: string) {
  return `${request}

Run a dependency impact assessment in this turn. Use the assess-change-impact skill if available.
Read the lockfile and the affected caller or adapter, then look for a versioned target API contract.
Use glob or grep to locate files and use read to get the lines you cite. Stay within the project and its tool permissions.
Report in the session without editing files or running commands.

Return only a JSON object with these fields:
- "current": an array of citations for the resolved version and behavior of the current callers.
- "target": an array of citations for the new API contract. Use [] if the target evidence is unavailable.
- "proposal": an optional brief migration proposal with a regression check. Omit it if target evidence is missing.
- "timeout": for a millisecond-to-second timeout change, include {"callerMs": number, "targetSeconds": number}.
  Use the actual caller input and the value the proposed adapter would send to the target API.

Each citation must be {"path": string, "line": number, "text": string}. Copy the entire cited line from a successful read in this turn.
Count lines starting at 1, or from the offset of the read page. Do not invent citations or report proposed checks as executed.`
}

const reasons = {
  "invalid-report": "The turn did not yield a structured impact report.",
  "unread-citation": "One or more citations did not match a file and line returned by read in this turn.",
  "missing-current-source": "Read the current caller or adapter before assessing the change.",
  "missing-target-source": "Read the target version's API contract before proposing changes.",
  "timeout-mismatch": "The proposed timeout sends the wrong value to the target API.",
} satisfies Record<Extract<ImpactAssessment, { status: "unverified" }>["reason"], string>

export function formatImpactAssessment(result: ImpactAssessment) {
  const lines = [result.status === "sources-matched" ? "Impact assessment — source lines matched" : "Impact assessment — unverified"]
  for (const source of result.current)
    lines.push(`Current ${source.path}:${source.line}  ${JSON.stringify(source.text)}`)
  for (const source of result.target)
    lines.push(`Target ${source.path}:${source.line}  ${JSON.stringify(source.text)}`)
  if (result.status === "unverified") lines.push(reasons[result.reason])
  if ("timeout" in result && result.timeout) {
    const { callerMs, targetSeconds, expectedSeconds } = result.timeout
    lines.push(`Caller uses ${callerMs} ms. Expected target timeout is ${expectedSeconds} s.`)
    if (result.status === "unverified") lines.push(`Rejected proposed timeout of ${targetSeconds} s.`)
    else lines.push("Proposed regression check — assert the target API receives the expected timeout from the adapter.")
  }
  if ("proposal" in result && result.proposal?.trim()) {
    const proposal = result.proposal.replace(/\p{Cc}/gu, (character) =>
      character === "\n" || character === "\t" ? character : "")
    lines.push("Proposed migration and check", proposal)
  }
  return lines.join("\n")
}
