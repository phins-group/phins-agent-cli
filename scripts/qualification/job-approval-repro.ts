/** Linux fixture diagnostics only: never reads installed app state or runs live inference. */
import { Database } from "bun:sqlite"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { JobState } from "../../packages/engine/src/jobs/state"

const args = process.argv.slice(2)
const runs = args.length === 0 ? 1 : args.length === 2 && args[0] === "--runs" ? Number(args[1]) : NaN
if (process.platform !== "linux" || !Number.isInteger(runs) || runs < 1 || runs > 3)
  throw new Error("Usage on Linux: bun scripts/qualification/job-approval-repro.ts [--runs 1..3]")
const binary = process.env.PHINS_TEST_CLI_BINARY
if (binary && (!path.isAbsolute(binary) || !fs.statSync(binary).isFile()))
  throw new Error("PHINS_TEST_CLI_BINARY must name an absolute fixture binary path")
const cwd = path.resolve(import.meta.dir, "../../packages/terminal")
const files = ["job-verification", "job-file-tools", "job-coding"].map((name) => `test/integration/${name}.test.ts`)
const emit = (value: object) => console.error(JSON.stringify({ diagnostic: "job-approval-repro", ...value }))
const resource = (name: string) => {
  try { return fs.readFileSync(`/sys/fs/cgroup/${name}`, "utf8").slice(0, 4096).trim() }
  catch { return undefined }
}

for (let run = 1; run <= runs; run++) {
  // The observer searches only its fresh parent directory, never the user's /tmp or app home.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "phins-approval-repro-")))
  const started = performance.now()
  const snapshot = (phase: string, lagMs = 0) => {
    const jobs: object[] = [], errors: object[] = []
    const fixtures = fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("phins-job-coding-")).slice(0, 32)
    for (const entry of fixtures) {
      const filename = path.join(root, entry.name, "jobs.db")
      try {
        if (!fs.existsSync(filename) || !fs.lstatSync(filename).isFile()) continue
        using db = new Database(filename, { readonly: true, create: false })
        const rows = db.query("SELECT state_json FROM job_execution LIMIT 100").all() as { state_json: string }[]
        for (const row of rows) {
          const state = JSON.parse(row.state_json) as JobState.State
          const actions = db.query("SELECT action_json FROM job_action WHERE job_id = ? ORDER BY rowid DESC LIMIT 8")
            .all(state.jobID) as { action_json: string }[]
          jobs.push({ fixture: entry.name, jobID: state.jobID, status: state.status, phase: state.phase,
            attempt: state.attempt, ownerPID: state.ownerPID, hasOwner: state.owner !== null,
            leaseUntil: state.leaseUntil, updatedAt: state.updatedAt,
            usage: { modelCalls: state.usage.modelCalls, estimatedTokens: state.usage.estimatedTokens, activeMs: state.usage.activeMs },
            approvals: state.approvals.map((item) => ({ tool: item.tool, decision: item.decision })),
            recentActions: actions.map((row) => {
              const action = JSON.parse(row.action_json) as JobState.Action
              return { id: action.id, tool: action.invocation.call.name, status: action.status, published: action.published }
            }),
            progress: state.coding?.progress && { epoch: state.coding.progress.epoch,
              failedRounds: state.coding.progress.failedRounds, corrections: state.coding.progress.corrections } })
        }
      } catch (error) {
        // A fixture can create/remove its DB between samples. No retry, SQL writes or raw payload logging.
        errors.push({ fixture: entry.name, code: (error as NodeJS.ErrnoException).code ?? "snapshot-unavailable" })
      }
    }
    emit({ run, phase, elapsedMs: Math.round(performance.now() - started), observedAt: Date.now(), lagMs,
      cpu: resource("cpu.stat"), memory: resource("memory.current"), pids: resource("pids.current"), jobs, errors })
  }
  emit({ run, phase: "start", root, mode: binary ? "compiled" : "source", cpuMax: resource("cpu.max"),
    memoryMax: resource("memory.max"), pidsMax: resource("pids.max") })
  snapshot("before")
  const child = Bun.spawn([process.execPath, "test", ...files], { cwd, stdin: "ignore", stdout: "inherit", stderr: "inherit",
    env: { ...process.env, TMPDIR: root, PHINS_TEST_HOME: path.join(root, "home"),
      PHINS_TEST_MANAGED_CONFIG_DIR: path.join(root, "managed"), PHINS_DISABLE_MODELS_FETCH: "true",
      PHINS_DISABLE_AUTOUPDATE: "true" } })
  const interrupt = () => child.kill("SIGINT"), terminate = () => child.kill("SIGTERM")
  process.once("SIGINT", interrupt); process.once("SIGTERM", terminate)
  let expected = performance.now() + 5000
  const timer = setInterval(() => {
    const now = performance.now()
    snapshot("sample", Math.max(0, Math.round(now - expected)))
    expected = now + 5000
  }, 5000)
  let code: number
  try { code = await child.exited }
  finally {
    clearInterval(timer)
    process.off("SIGINT", interrupt); process.off("SIGTERM", terminate)
  }
  snapshot("after")
  emit({ run, phase: "finish", exitCode: code, elapsedMs: Math.round(performance.now() - started),
    retained: code !== 0, root })
  if (code !== 0) { process.exitCode = code; break }
  fs.rmSync(root, { recursive: true, force: true })
}
