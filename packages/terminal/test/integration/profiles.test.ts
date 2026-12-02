/** Real CLI/local-HTTP/SQLite path, with no model credentials or installed app state. */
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
const hash = (value: string) => createHash("sha256").update(value).digest("hex")
test("named profile workflow uses authenticated local storage and isolated directory defaults", async () => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "phins-profiles-")))
  const projects = [path.join(home, "project-a"), path.join(home, "project-b")]
  const environment = {
    PATH: process.env.PATH, TMPDIR: os.tmpdir(), TERM: "dumb",
    PHINS_TEST_HOME: home, PHINS_TEST_MANAGED_CONFIG_DIR: path.join(home, "managed"),
    PHINS_CONFIG_DIR: path.join(home, "config"), PHINS_DB: path.join(home, "profiles.db"),
    PHINS_DISABLE_MODELS_FETCH: "true", PHINS_DISABLE_AUTOUPDATE: "true",
    PHINS_MODELS_PATH: path.join(home, "models.json"), PHINS_CHANNEL: "local",
  }
  const children: Bun.Subprocess[] = []
  const spawn = (args: string[], directory = projects[0]!) => {
    const child = Bun.spawn(command(args), {
      cwd: directory, env: environment, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    })
    children.push(child)
    return { child, stdout: new Response(child.stdout).text(), stderr: new Response(child.stderr).text() }
  }
  const finished = async (child: Bun.Subprocess, timeout = 20_000) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout)
    try { return await child.exited } finally { clearTimeout(timer) }
  }
  const cli = async (args: string[], directory = projects[0]!, success = true) => {
    const process = spawn(["profile", ...args, "--project", directory], directory)
    const status = await finished(process.child)
    const stdout = await process.stdout, stderr = await process.stderr
    if (success) {
      expect(status, `${args.join(" ")}\n${stderr}\n${stdout}`).toBe(0)
      return JSON.parse(stdout)
    }
    expect(status).not.toBe(0)
    return { stdout, stderr }
  }
  const startHost = async (directory: string) => {
    const host = spawn(["agent-host", "--directory", directory, "--nonce", randomUUID()], directory)
    const file = path.join(home, ".phins/state/agents", `${hash(directory)}.json`)
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      if (host.child.exitCode !== null) throw new Error(`Isolated host exited: ${await host.stderr}`)
      const registration = await readFile(file, "utf8").then((raw) => JSON.parse(raw) as Registration).catch((error) => {
        if (error.code !== "ENOENT") throw error
        return undefined
      })
      if (registration?.pid === host.child.pid) return { ...host, registration }
      await Bun.sleep(25)
    }
    throw new Error("Isolated profile host timed out")
  }
  try {
    for (const directory of projects) await mkdir(directory)
    await writeFile(path.join(home, "models.json"), "{}")
    const host = await startHost(projects[0]!)
    const initial = await cli(["list"])
    expect(initial).toHaveLength(2)
    expect(initial.map((item: { source: string }) => item.source)).toEqual(["builtin", "builtin"])
    const copy = await cli(["clone", "builtin.inspect", "--name", "Kiểm tra dự án"])
    const id = copy.profile.id
    const renamed = await cli(["rename", id, "--name", "Đọc mã dự án A"])
    expect(renamed.profile).toMatchObject({ id, name: "Đọc mã dự án A", version: 2 })
    expect(renamed.revision.digest).toBe(copy.revision.digest)
    const exported = path.join(home, "profile.json")
    await cli(["export", id, "--output", exported])
    await cli(["export", id, "--output", exported], projects[0]!, false)
    const document = JSON.parse(await readFile(exported, "utf8"))
    expect(document).not.toHaveProperty("source")
    const preview = await cli(["import", exported])
    expect(preview.imported).toBe(false)
    expect(await cli(["list"])).toHaveLength(3)
    const imported = await cli(["import", exported, "--apply", "--digest", preview.digest])
    expect(imported.profile.id).not.toBe(id)
    expect(imported.profile.source).toBe("imported")
    expect(await cli(["default"])).toBeNull()
    expect(await cli(["default", id])).toMatchObject({ profileID: id, revision: 1, directory: projects[0] })
    await writeFile(exported, JSON.stringify({ ...document, permissions: { ...document.permissions, unmatched: "deny" } }))
    await cli(["revise", id, "--file", exported, "--expected-version", "2"])
    await cli(["revise", id, "--file", exported, "--expected-version", "2"], projects[0]!, false)
    expect(await cli(["default"])).toMatchObject({ profileID: id, revision: 1 })
    expect((await cli(["history", id])).map((item: { revision: number }) => item.revision)).toEqual([2, 1])
    await cli(["archive", id])
    await cli(["default", id], projects[0]!, false)
    await cli(["restore", id])

    const auth = { authorization: `Basic ${Buffer.from(`phins:${host.registration.password}`).toString("base64")}`,
      "x-phins-service-generation": host.registration.id }
    expect((await fetch(`${host.registration.url}/api/profile`)).status).toBe(401)
    expect((await fetch(`${host.registration.url}/api/profile`, {
      headers: { ...auth, "x-phins-service-generation": randomUUID() },
    })).status).toBe(409)
    expect((await fetch(`${host.registration.url}/api/profile-default?directory=${encodeURIComponent(projects[1]!)}`, {
      headers: auth,
    })).status).toBe(403)
    expect((await fetch(`${host.registration.url}/api/profile`, {
      method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}",
    })).ok).toBe(false)
    const lease = await fetch(`${host.registration.url}/api/agent/client/open`, {
      method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ kind: "headless" }),
    }).then((response) => response.json()) as { clientID: string }
    const mutationHeaders = { ...auth, "x-phins-agent-client": lease.clientID, "content-type": "application/json" }
    const rejected = await fetch(`${host.registration.url}/api/profile`, {
      method: "POST", headers: mutationHeaders,
      body: JSON.stringify({ name: "Injected builtin", description: "", definition: copy.revision.definition, source: "builtin" }),
    })
    expect(rejected.status).toBe(400)
    await rejected.body?.cancel()
    await fetch(`${host.registration.url}/api/agent/client/close`, {
      method: "POST", headers: mutationHeaders, body: JSON.stringify({ background: false }),
    }).then((response) => response.body?.cancel())
    expect(await cli(["list"])).toHaveLength(4)

    // Non-Git directories share the legacy global project ID; defaults must still be separate.
    await startHost(projects[1]!)
    expect(await cli(["default"], projects[1]!)).toBeNull()
    await cli(["default", imported.profile.id], projects[1]!)
    expect(await cli(["default"])).toMatchObject({ profileID: id, revision: 1 })
    host.child.kill("SIGTERM")
    await finished(host.child)
    await startHost(projects[0]!)
    expect((await cli(["show", id])).profile).toMatchObject({ name: "Đọc mã dự án A", currentRevision: 2 })
    expect(await cli(["default"])).toMatchObject({ profileID: id, revision: 1 })
    await cli(["clear-default"])
    expect(await cli(["default"])).toBeNull()
    using db = new Database(environment.PHINS_DB, { readonly: true })
    expect(db.query("SELECT count(*) AS count FROM session").get()).toEqual({ count: 0 })
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill("SIGTERM")
    await Promise.all(children.map((child) => finished(child, 3000)))
    await rm(home, { recursive: true, force: true })
  }
}, 120_000)
