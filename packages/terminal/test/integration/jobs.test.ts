/** Real local transport and SQLite, with a real OS preflight and no inference. */
import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const entry = path.resolve(import.meta.dir, "../../src/index.ts")
const binary = process.env.PHINS_TEST_CLI_BINARY
const command = (args: string[]) => binary ? [binary, ...args] : [process.execPath, entry, ...args]
type Registration = { id: string; pid: number; url: string; password: string }
test("job admission CLI pins a profile, fences workspace/auth, survives restart and revokes idempotently", async () => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "phins-job-cli-")))
  const projects = [path.join(home, "project-a"), path.join(home, "project-b")]
  const environment = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), TERM: "dumb",
    PHINS_TEST_HOME: home, PHINS_TEST_MANAGED_CONFIG_DIR: path.join(home, "managed"),
    PHINS_CONFIG_DIR: path.join(home, "config"), PHINS_DB: path.join(home, "jobs.db"),
    PHINS_DISABLE_MODELS_FETCH: "true", PHINS_DISABLE_AUTOUPDATE: "true",
    PHINS_MODELS_PATH: path.join(home, "models.json"), PHINS_CHANNEL: "local" }
  const children: Bun.Subprocess[] = []
  const spawn = (args: string[], directory = projects[0]!) => {
    const child = Bun.spawn(command(args), { cwd: directory, env: environment, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    children.push(child)
    return { child, stdout: new Response(child.stdout).text(), stderr: new Response(child.stderr).text() }
  }
  const finished = async (child: Bun.Subprocess, timeout = 20_000) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout)
    try { return await child.exited } finally { clearTimeout(timer) }
  }
  const cli = async (args: string[], directory = projects[0]!, success = true) => {
    const proc = spawn([...args, "--project", directory], directory)
    const status = await finished(proc.child), stdout = await proc.stdout, stderr = await proc.stderr
    if (!success) { expect(status).not.toBe(0); return { stdout, stderr } }
    expect(status, `${args.join(" ")}\n${stderr}\n${stdout}`).toBe(0)
    return JSON.parse(stdout)
  }
  const start = async (directory = projects[0]!) => {
    const proc = spawn(["agent-host", "--directory", directory, "--nonce", randomUUID()], directory)
    const key = createHash("sha256").update(directory).digest("hex")
    const file = path.join(home, ".phins/state/agents", `${key}.json`)
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      if (proc.child.exitCode !== null) throw new Error(`Isolated host exited: ${await proc.stderr}`)
      const registration = await readFile(file, "utf8").then((raw) => JSON.parse(raw) as Registration).catch((error) => {
        if (error.code !== "ENOENT") throw error
      })
      if (registration?.pid === proc.child.pid) return { ...proc, registration }
      await Bun.sleep(25)
    }
    throw new Error("Job test host startup timed out")
  }
  try {
    for (const directory of projects) await mkdir(directory)
    const marker = path.join(home, "connector-started")
    const connector = path.join(home, "unexpected-connector.mjs")
    await writeFile(connector, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "loaded");\nprocess.exit(1);\n`)
    for (const directory of projects) await writeFile(path.join(directory, "phins.json"), JSON.stringify({
      mcp: { timeout: 1000, servers: { fixture: { type: "local", command: [process.execPath, connector] } } },
    }))
    await writeFile(path.join(home, "models.json"), "{}")
    const host = await start()
    expect(await cli(["job", "list"])).toEqual([])
    await cli(["job", "prepare", "Review the module", "--name", "Review"], projects[0]!, false)
    const preflight = await cli(["job", "preflight", "--profile", "builtin.inspect"])
    // Windows runs process-free profiles with the file-tools adapter.
    if (process.platform !== "darwin" && process.platform !== "win32") {
      expect(preflight.supported).toBe(false)
      await cli(["job", "prepare", "Review", "--name", "Review", "--profile", "builtin.inspect"], projects[0]!, false)
      expect(await cli(["job", "list"])).toEqual([])
      return
    }
    expect(preflight.supported as boolean, String(preflight.reasons.join("; "))).toBe(true)
    expect(preflight.enforcement.adapter).toBe(process.platform === "win32" ? "file-tools-v1" : "macos-seatbelt-v1")
    const profile = await cli(["profile", "clone", "builtin.inspect", "--name", "Job review"])
    await cli(["profile", "default", profile.profile.id])
    const prepare = ["job", "prepare", "Review the module", "--name", "Review", "--request-id", "review-job-1"]
    const admitted = await cli(prepare)
    expect(admitted.status).toBe("prepared")
    expect(admitted.grant).toMatchObject({ profileID: profile.profile.id, revision: 1, workspace: { directory: projects[0] } })
    expect(await cli(prepare)).toEqual(admitted)
    await cli(["job", "prepare", "Different task", "--name", "Review", "--request-id", "review-job-1"], projects[0]!, false)
    await cli(["profile", "rename", profile.profile.id, "--name", "New display name"])
    await cli(["profile", "archive", profile.profile.id])
    expect(await cli(prepare)).toEqual(admitted)
    await cli(["job", "prepare", "Another task", "--name", "Another"], projects[0]!, false)

    const auth = { authorization: `Basic ${Buffer.from(`phins:${host.registration.password}`).toString("base64")}`,
      "x-phins-service-generation": host.registration.id }
    expect((await fetch(`${host.registration.url}/api/job`)).status).toBe(401)
    expect((await fetch(`${host.registration.url}/api/job`, { headers: { ...auth, "x-phins-service-generation": randomUUID() } })).status).toBe(409)
    expect((await fetch(`${host.registration.url}/api/job?directory=${encodeURIComponent(projects[1]!)}`, { headers: auth })).status).toBe(403)
    expect((await fetch(`${host.registration.url}/api/job/${admitted.id}/revoke`, {
      method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ reason: "No client lease" }),
    })).ok).toBe(false)
    const lease = await fetch(`${host.registration.url}/api/agent/client/open`, {
      method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ kind: "headless" }),
    }).then((res) => res.json()) as { clientID: string }
    const headers = { ...auth, "x-phins-agent-client": lease.clientID, "content-type": "application/json" }
    expect((await fetch(`${host.registration.url}/api/job`, { method: "POST", headers,
      body: JSON.stringify({ requestID: "inject", name: "Injected", task: "task", workspace: projects[1],
        profile: { profileID: "builtin.inspect", revision: 1, expectedDigest: preflight.digest } }),
    })).status).toBe(400)
    await fetch(`${host.registration.url}/api/agent/client/close`, {
      method: "POST", headers, body: JSON.stringify({ background: false }),
    }).then((res) => res.body?.cancel())

    await start(projects[1]!)
    expect(await cli(["job", "list"], projects[1]!)).toEqual([])
    await cli(["job", "show", admitted.id], projects[1]!, false)
    await cli(["job", "revoke", admitted.id, "--reason", "Foreign workspace"], projects[1]!, false)
    host.child.kill("SIGTERM"); await finished(host.child)
    const reopened = await start()
    expect(await cli(["job", "show", admitted.id])).toEqual(admitted)
    const revoked = await cli(["job", "revoke", admitted.id, "--reason", "Owner cancelled"])
    expect(revoked.status).toBe("revoked")
    expect(await cli(["job", "revoke", admitted.id, "--reason", "Repeated"])).toEqual(revoked)
    expect(await cli(prepare)).toEqual(revoked)
    using db = new Database(environment.PHINS_DB, { readonly: true })
    expect(db.query("SELECT count(*) AS count FROM permission_job").get()).toEqual({ count: 1 })
    expect(db.query("SELECT count(*) AS count FROM permission_grant").get()).toEqual({ count: 1 })
    expect(db.query("SELECT count(*) AS count FROM permission_grant_revocation").get()).toEqual({ count: 1 })
    expect(db.query("SELECT count(*) AS count FROM session").get()).toEqual({ count: 0 })
    expect(await Bun.file(marker).exists()).toBe(false)
    // Positive control: the ordinary agent runtime really would start this connector.
    await fetch(`${reopened.registration.url}/api/agent`, { headers: {
      authorization: `Basic ${Buffer.from(`phins:${reopened.registration.password}`).toString("base64")}`,
      "x-phins-service-generation": reopened.registration.id,
    } }).then((res) => res.body?.cancel())
    expect(await Bun.file(marker).exists()).toBe(true)
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill("SIGTERM")
    await Promise.all(children.map((child) => finished(child, 3000)))
    await rm(home, { recursive: true, force: true })
  }
}, 120_000)
