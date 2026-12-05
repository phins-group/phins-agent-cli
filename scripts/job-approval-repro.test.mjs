import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const source = fileURLToPath(new URL("qualification/job-approval-repro.ts", import.meta.url))
const marker = "synthetic-private-payload-do-not-log"
function fixture(work) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "phins-approval-observer-test-"))
  try { work(directory) } finally { fs.rmSync(directory, { recursive: true, force: true }) }
}
function environment(directory) {
  const env = { ...process.env, TMPDIR: directory, HOME: directory, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }
  delete env.PHINS_TEST_CLI_BINARY
  delete env.PHINS_REPRO_SELFTEST_FAIL
  return env
}

test("approval observer rejects unsupported platform or invalid runs before creating fixture state", () => fixture((directory) => {
  const child = spawnSync("bun", [source, "--runs", "0"], { cwd: directory, env: environment(directory), encoding: "utf8" })
  assert.notEqual(child.status, 0)
  assert.match(child.stderr, /Usage on Linux/)
  assert.deepEqual(fs.readdirSync(directory), [])
}))

for (const fail of [false, true]) test(`Linux approval observer ${fail ? "retains failure and stops repeats" : "cleans success and filters private fields"}`,
  { skip: process.platform !== "linux" }, () => fixture((directory) => {
    const helper = path.join(directory, "scripts/qualification/job-approval-repro.ts")
    fs.mkdirSync(path.dirname(helper), { recursive: true }); fs.copyFileSync(source, helper)
    const tests = path.join(directory, "packages/terminal/test/integration")
    fs.mkdirSync(tests, { recursive: true })
    for (const name of ["job-verification", "job-file-tools"])
      fs.writeFileSync(path.join(tests, `${name}.test.ts`), 'import { test } from "bun:test"; test("observer fixture", () => {});')
    fs.writeFileSync(path.join(tests, "job-coding.test.ts"), `
      import { test } from "bun:test";
      import { Database } from "bun:sqlite";
      import fs from "node:fs";
      import path from "node:path";
      test("synthetic diagnostic state", async () => {
        for (let i = 0; i < 40; i++) fs.mkdirSync(path.join(process.env.TMPDIR!, "irrelevant-" + i));
        const root = fs.mkdtempSync(path.join(process.env.TMPDIR!, "phins-job-coding-synthetic-"));
        using db = new Database(path.join(root, "jobs.db"));
        db.exec("CREATE TABLE job_execution (state_json TEXT); CREATE TABLE job_action (job_id TEXT, action_json TEXT)");
        db.query("INSERT INTO job_execution VALUES (?)").run(JSON.stringify({jobID:"fixture-job",status:"waiting_approval",
          phase:"agent",attempt:1,owner:"fixture-owner",ownerPID:process.pid,leaseUntil:Date.now()+15000,updatedAt:Date.now(),
          usage:{modelCalls:1,estimatedTokens:100,activeMs:20,privateField:${JSON.stringify(marker)}},
          approvals:[{tool:"edit",decision:"pending",input:${JSON.stringify(marker)}}],rawPayload:${JSON.stringify(marker)}}));
        db.query("INSERT INTO job_action VALUES (?, ?)").run("fixture-job",JSON.stringify({id:"fixture-action",status:"pending",published:false,
          invocation:{call:{name:"edit",input:${JSON.stringify(marker)}}}}));
        await Bun.sleep(5500);
        if(process.env.PHINS_REPRO_SELFTEST_FAIL === "1") process.exit(7);
      }, 10000);
    `)
    // A lookalike DB outside the observer's fresh parent must never be opened or removed.
    const outside = path.join(directory, "phins-job-coding-outside")
    fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, "jobs.db"), marker)
    const child = spawnSync("bun", [helper, "--runs", fail ? "2" : "1"], { cwd: directory,
      env: { ...environment(directory), PHINS_REPRO_SELFTEST_FAIL: fail ? "1" : "0" }, encoding: "utf8", timeout: 30000 })
    assert.equal(child.error, undefined)
    assert.equal(child.status, fail ? 7 : 0, child.stdout + child.stderr)
    const records = child.stderr.split("\n").filter((line) => line.startsWith('{"diagnostic":')).map((line) => JSON.parse(line))
    assert.equal(records.filter((record) => record.phase === "start").length, 1)
    assert.ok(records.some((record) => record.jobs?.some((job) => job.status === "waiting_approval" &&
      job.recentActions[0]?.id === "fixture-action" && job.approvals[0]?.decision === "pending")))
    assert.ok(!JSON.stringify(records).includes(marker))
    assert.ok(!JSON.stringify(records).includes("phins-job-coding-outside"))
    const end = records.find((record) => record.phase === "finish")
    assert.equal(end.retained, fail)
    assert.equal(fs.existsSync(end.root), fail)
    assert.equal(path.dirname(end.root), directory)
    assert.equal(fs.readFileSync(path.join(outside, "jobs.db"), "utf8"), marker)
  }))
