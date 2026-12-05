import { expect, test } from "bun:test"
import type { Job } from "../src/contracts/jobs/job"
import { instruction } from "../src/jobs/instructions"
import { definitionOf } from "../src/security/profiles/codec"
import { presets } from "../src/security/profiles/presets"

const base = definitionOf(presets[1]!)
const grant = (adapter: Job.Enforcement["adapter"], definition = base) => ({
  definition, limits: { ...base.defaults.limits, maxModelCalls: 2, maxEstimatedTokens: 3000 },
  enforcement: { adapter, hostPolicyDigest: `sha256:${"a".repeat(64)}`, programs: [], checkedAt: 1 } as Job.Enforcement,
})

test("qualified Linux adapter explains a narrower filesystem than the profile's file tools", () => {
  const readonly = instruction(grant("linux-bwrap-readonly-v1"))
  expect(readonly).toContain("read-only, including persistent scratch")
  expect(readonly).toContain("File tools have separate profile permissions")
  expect(readonly).not.toContain("Subprocess host filesystem: profile permissions")
  const existing = instruction(grant("linux-bwrap-existing-files-v1"))
  expect(existing).toContain("No create, delete, rename or atomic replacement")
  expect(existing).toContain("hard-linked files stay read-only")
  expect(existing).not.toContain("Commands cannot create, modify")
})

test("read-only profiles and coding attenuation override a writable adapter explanation", () => {
  for (const adapter of ["macos-seatbelt-v1", "linux-bwrap-existing-files-v1"] as const) {
    expect(instruction(grant(adapter, { ...base, schemaVersion: 6,
      execution: { ...base.execution, processFilesystem: "read-only" } }))).toContain("Commands cannot create, modify")
    const coding = instruction(grant(adapter), true)
    expect(coding).toContain("Commands cannot create, modify")
    expect(coding).toContain("Coding job checks run read-only")
    expect(coding).not.toContain("eligible existing regular files only")
  }
})

test("private temporary storage never promises durable outputs or writable host directories", () => {
  const output = instruction(grant("linux-bwrap-temp-v1", { ...base, schemaVersion: 6,
    execution: { ...base.execution, processFilesystem: "read-only", processTemporaryStorage: { maxBytes: 8 * 1024 * 1024 } } }))
  expect(output).toContain("at most 8388608 bytes per command")
  expect(output).toContain("unavailable to later commands")
  expect(output).toContain("read-only, including persistent scratch")
  expect(instruction(grant("linux-bwrap-readonly-v1"))).not.toContain("Disposable process storage:")
})

test("approval suspension and total caps follow the pinned job rather than profile defaults", () => {
  const ask = instruction(grant("macos-seatbelt-v1", { ...base,
    permissions: { ...base.permissions, unmatched: "request-approval" } }))
  expect(ask).toContain("suspend this job for external approval and release its worker")
  expect(ask).toContain("that exact action, not a wider capability")
  expect(ask).toContain("Total job caps, not remaining allowance: 2 model calls, 3000 estimated tokens")
  const deny = instruction(grant("macos-seatbelt-v1", { ...base, permissions: { ...base.permissions, unmatched: "deny" } }))
  expect(deny).toContain("Unmatched actions are denied")
  expect(deny).not.toContain("suspend this job for external approval")
})

test("HTTP permission cannot be presented as subprocess network permission", () => {
  const output = instruction(grant("macos-seatbelt-v1"))
  expect(output).toContain("including loopback and Unix sockets")
  expect(output).toContain("only to the separate webfetch tool")
  expect(output).toContain("Do not retry the same denied filesystem operation")
  expect(output).toContain("Host and agent ceilings may narrow these capabilities further")
})
