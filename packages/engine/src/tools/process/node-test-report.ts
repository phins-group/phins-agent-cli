import { sep } from "node:path"
import { pathToFileURL } from "node:url"

const maxDetails = 1_600
const count = /^# (tests|suites|pass|fail|cancelled|skipped|todo) \d+$/
const diagnostic = /^\s+(location|error|expected|actual):\s+(.+)$/

export function compactNodeTestReport(raw: string, cwd: string): string | undefined {
  const lines = raw.split(/\r?\n/)
  if (lines[0] !== "TAP version 13" || lines.includes("stderr:")) return
  // File-level failures put the actual loader error before the TAP diagnostics.
  if (lines.some((line) => line.trim() === "code: 'ERR_TEST_FAILURE'")) return
  const counts = lines.filter((line) => count.test(line))
  if (!["tests", "pass", "fail"].every((key) => counts.some((line) => line.startsWith(`# ${key} `))))
    return

  const details: string[] = []
  const directory = cwd.endsWith(sep) ? cwd : cwd + sep
  const fileURL = pathToFileURL(directory).href
  let inFailure = false
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim()
    if (/^not ok \d+\b/.test(trimmed)) {
      details.push(trimmed)
      inFailure = true
      continue
    }
    if (trimmed === "..." || /^# Subtest:/.test(trimmed)) inFailure = false
    if (/^# \w*Error: /.test(trimmed)) details.push(trimmed.slice(2))
    if (!inFailure) continue
    const match = diagnostic.exec(line)
    if (!match) continue
    const [, key, value] = match
    const message = /^[|>][-+]?$/.test(value) ? lines[index + 1]?.trim() : value
    if (message) details.push(`  ${key}: ${message.replaceAll(fileURL, "").replaceAll(directory, "")}`)
  }

  const failures = counts.find((line) => line.startsWith("# fail "))
  if (failures !== "# fail 0" && details.length === 0) return
  const failureDetails = details.join("\n")
  const summary = ["TAP version 13", ...counts, failureDetails.length > maxDetails
    ? failureDetails.slice(0, maxDetails) + "\n[Further details in the test log]"
    : failureDetails].filter(Boolean).join("\n")
  return summary.length < raw.length ? summary : undefined
}
