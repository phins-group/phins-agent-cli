/** Real isolated local-host contracts; no model requests or installed application state. */
import { expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../ui/fixture/fixture"

test("skill inspection and reload retain local authentication, generation and project boundaries", async () => {
  await using tmp = await tmpdir()
  const project = path.join(tmp.path, "project"), other = path.join(tmp.path, "other")
  const root = path.join(project, ".phins", "skills", "review")
  await mkdir(root, { recursive: true }); await mkdir(other)
  await writeFile(path.join(tmp.path, "models.json"), "{}")
  await writeFile(path.join(project, "phins.json"), JSON.stringify({ skills: [".phins/skills"], agents: {
    blocked: { mode: "primary", description: "Fixture denial", permissions: [{ action: "skill", resource: "review", effect: "deny" }] },
  } }))
  const skill = (description: string) => `---\nname: review\ndescription: ${description}\n---\nReview`
  await writeFile(path.join(root, "SKILL.md"), skill("Before"))
  const child = Bun.spawn([process.execPath, path.resolve(import.meta.dir, "../../src/index.ts"), "agent-host", "--directory", project, "--nonce", randomUUID()], {
    cwd: project, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { PATH: process.env.PATH, TERM: "dumb", PHINS_TEST_HOME: tmp.path,
      PHINS_TEST_MANAGED_CONFIG_DIR: path.join(tmp.path, "managed"), PHINS_CONFIG_DIR: path.join(tmp.path, "config"),
      PHINS_DB: path.join(tmp.path, "test.db"), PHINS_MODELS_PATH: path.join(tmp.path, "models.json"),
      PHINS_DISABLE_MODELS_FETCH: "true", PHINS_DISABLE_AUTOUPDATE: "true", PHINS_CHANNEL: "local" },
  })
  const stderr = new Response(child.stderr).text(), stdout = new Response(child.stdout).text()
  try {
    const registrationPath = path.join(tmp.path, ".phins", "state", "agents", `${createHash("sha256").update(project).digest("hex")}.json`)
    let registration: { id: string; password: string; url: string } | undefined
    for (let attempt = 0; attempt < 500; attempt++) {
      if (child.exitCode !== null) throw new Error(`Host exited: ${await stderr}`)
      registration = await readFile(registrationPath, "utf8").then(JSON.parse).catch(() => undefined)
      if (registration) break
      await Bun.sleep(20)
    }
    if (!registration) throw new Error("Isolated host timed out")
    const url = registration.url
    const auth = { authorization: `Basic ${Buffer.from(`phins:${registration.password}`).toString("base64")}`,
      "x-phins-service-generation": registration.id, "content-type": "application/json" }
    const inspect = `${url}/api/skill/inspection?location[directory]=${encodeURIComponent(project)}`
    expect((await fetch(inspect)).status).toBe(401)
    expect((await fetch(inspect, { headers: { ...auth, "x-phins-service-generation": "stale" } })).status).toBe(409)
    expect((await fetch(`${url}/api/skill/inspection?location[directory]=${encodeURIComponent(other)}`, { headers: auth })).status).toBe(403)
    const lease = await fetch(`${url}/api/agent/client/open`, { method: "POST", headers: auth, body: JSON.stringify({ kind: "headless" }) }).then((response) => response.json()) as { clientID: string }
    const headers = { ...auth, "x-phins-agent-client": lease.clientID }
    const read = async () => {
      const response = await fetch(inspect, { headers })
      expect(response.status).toBe(200)
      const result = await response.json() as { data: { name: string; content: string; description: string; inspection: { sourceID: string } }[] }
      const review = result.data.find((item) => item.name === "review")!
      expect(review.content).toBe("")
      return review
    }
    expect((await read()).description).toBe("Before")
    const denied = await fetch(`${inspect}&agent=blocked`, { headers }).then((response) => response.json()) as {
      data: { name: string; inspection: { permission: { agent: string; effect: string } } }[],
    }
    expect(denied.data.find((item) => item.name === "review")?.inspection.permission).toEqual({ agent: "blocked", effect: "deny" })
    await writeFile(path.join(root, "SKILL.md"), skill("After"))
    expect((await read()).description).toBe("Before")
    const reload = await fetch(`${url}/api/skill/reload?location[directory]=${encodeURIComponent(project)}`, { method: "POST", headers, body: "{}" })
    expect(reload.status, reload.ok ? "" : await reload.text()).toBe(204)
    expect((await read()).description).toBe("After")
    const rejected = await fetch(`${url}/api/skill/refresh?location[directory]=${encodeURIComponent(project)}`, {
      method: "POST", headers, body: JSON.stringify({ source: "unconfigured" }),
    })
    expect(rejected.status).toBe(400)
    await rejected.body?.cancel()
    const original = await fetch(`${url}/api/skill?location[directory]=${encodeURIComponent(project)}`, { headers }).then((response) => response.json()) as { data: { name: string; inspection?: unknown }[] }
    expect(original.data.find((item) => item.name === "review")).not.toHaveProperty("inspection")
  } finally {
    child.kill("SIGTERM")
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000)
    try { await child.exited; await Promise.all([stdout, stderr]) } finally { clearTimeout(timer) }
  }
}, 30_000)
