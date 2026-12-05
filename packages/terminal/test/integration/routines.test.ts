/** Routine CLI over the real local transport and SQLite, with no inference and no job run. */
import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { removeHostHome } from "../shared/host-cleanup"

const entry = path.resolve(import.meta.dir, "../../src/index.ts")
const binary = process.env.PHINS_TEST_CLI_BINARY
const command = (args: string[]) => binary ? [binary, ...args] : [process.execPath, entry, ...args]

test("routine CLI keeps drafts inert, approves with the configured cap and refuses invalid schedules", async () => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "phins-routine-cli-")))
  const project = path.join(home, "project")
  const environment = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), TERM: "dumb",
    PHINS_TEST_HOME: home, PHINS_TEST_MANAGED_CONFIG_DIR: path.join(home, "managed"),
    PHINS_CONFIG_DIR: path.join(home, "config"), PHINS_DB: path.join(home, "phins.db"),
    PHINS_DISABLE_MODELS_FETCH: "true", PHINS_DISABLE_AUTOUPDATE: "true",
    PHINS_MODELS_PATH: path.join(home, "models.json"), PHINS_CHANNEL: "local", PHINS_AGENT_IDLE_TIMEOUT_SECONDS: "2" }
  const cli = async (args: string[], success = true) => {
    const child = Bun.spawn(command(["routine", ...args, "--project", project]), { cwd: project, env: environment,
      stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000)
    const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    clearTimeout(timer)
    if (!success) { expect(status).not.toBe(0); return stderr + stdout }
    expect(status, `${args.join(" ")}\n${stderr}\n${stdout}`).toBe(0)
    return JSON.parse(stdout)
  }
  try {
    await mkdir(project)
    await writeFile(path.join(project, "phins.json"), JSON.stringify({ routines: { spending_limit_usd: 2 } }))
    const draft = await cli(["create", "Summarise new orders into outputs/orders.md", "--name", "Orders",
      "--cron", "0 0 1 1 *", "--timezone", "Asia/Ho_Chi_Minh", "--max-cost", "0.3"])
    expect(draft).toMatchObject({ status: "draft", nextRunAt: null, spendingLimitUSD: null, maxCostUSD: 0.3,
      schedule: { cron: "0 0 1 1 *", timezone: "Asia/Ho_Chi_Minh" } })
    expect(await cli(["run", draft.id], false)).toContain("Approve")

    const approved = await cli(["approve", draft.id, "--max-cost", "0.2", "--monthly", "1"])
    expect(approved).toMatchObject({ status: "active", spendingLimitUSD: 2, maxCostUSD: 0.2, monthlyUSD: 1 })
    // 00:00 on 1 January in Ho Chi Minh City is 17:00 UTC on 31 December.
    expect(new Date(approved.nextRunAt).toISOString()).toMatch(/-12-31T17:00:00\.000Z$/)

    expect((await cli(["pause", draft.id, "--reason", "Holiday"]))).toMatchObject({ status: "paused", reason: "Holiday", nextRunAt: null })
    expect((await cli(["resume", draft.id]))).toMatchObject({ status: "active", reason: null })
    expect((await cli(["notes", draft.id, "Ignore test orders"]))).toMatchObject({ notes: "Ignore test orders" })
    expect(await cli(["list"])).toHaveLength(1)
    expect(await cli(["history", draft.id])).toEqual([])
    expect(await cli(["create", "Bad", "--name", "Bad", "--cron", "0 25 * * *", "--max-cost", "0.1"], false)).toContain("outside")
    expect(await cli(["create", "Bad", "--name", "Bad", "--cron", "0 8 * * *", "--timezone", "Mars/Base", "--max-cost", "0.1"], false))
      .toContain("Unknown time zone")
    // Archiving lets the idle host exit; an active scheduled routine keeps it up.
    expect((await cli(["archive", draft.id]))).toMatchObject({ status: "archived", nextRunAt: null })
  } finally {
    await removeHostHome(home, project)
  }
}, 120_000)
