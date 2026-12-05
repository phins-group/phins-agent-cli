/** Deterministic smoke eval. Fixture providers only; stdout is JSONL. */
import path from "node:path"

const terminal = path.resolve(import.meta.dir, "../../packages/terminal")
const expectedTasks = ["folder-empty", "folder-existing"] as const
const prefix = "PHINS_FIXTURE_RESULT "
const candidates = Bun.argv.slice(2)
const contract = candidates[0] === "--contract"
if (contract) candidates.shift()
if (candidates.length === 0) candidates.push("source")

for (const candidate of candidates) {
  const binary = candidate === "source" ? undefined : path.resolve(candidate)
  const environment: NodeJS.ProcessEnv = { ...process.env, PHINS_FIXTURE_EVAL: "1" }
  if (binary) environment.PHINS_CONTRACT_BINARY = binary
  else delete environment.PHINS_CONTRACT_BINARY
  const pattern = contract
    ? "selected project edits|pinned interactive profile|activity snapshots|project scope validates"
    : "selected project edits"
  const child = Bun.spawn([
    process.execPath, "test", "test/agent/host.test.ts", "--test-name-pattern", pattern,
  ], { cwd: terminal, env: environment, stdout: "pipe", stderr: "inherit" })
  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
  const results = new Map<string, Record<string, unknown>>()
  for (const line of output.split("\n")) {
    if (!line.startsWith(prefix)) continue
    const result = JSON.parse(line.slice(prefix.length))
    if (typeof result.task !== "string" || results.has(result.task))
      throw new Error("Invalid or repeated fixture result")
    results.set(result.task, result)
  }
  for (const task of expectedTasks) {
    const result = results.get(task)
    console.log(JSON.stringify({
      candidate, provider: "scripted-loopback",
      ...(result ?? { task, pass: false, failure: "contract-or-oracle" }),
    }))
  }
  if (code !== 0 || results.size !== expectedTasks.length ||
      expectedTasks.some((task) => results.get(task)?.pass !== true)) process.exitCode = 1
}
