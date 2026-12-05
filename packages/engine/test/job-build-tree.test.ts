import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import net from "node:net"
import { Schema } from "effect"
import { Job } from "../src/contracts/jobs/job"
import { prepare } from "../src/execution/job-build-tree"
import { collect } from "../src/execution/job-output-collector"
import { withArguments } from "../src/execution/job-sandbox-linux-command"
import { identity } from "../src/security/grants/identity"
import { hash } from "../src/security/grants/codec"
import { definitionOf } from "../src/security/profiles/codec"
import { presets } from "../src/security/profiles/presets"
import { fingerprint } from "../src/jobs/workspace"
import { tmpdir } from "./fixture/tmpdir"

const linux = test.skipIf(process.platform !== "linux")
async function fixture(root: string) {
  await fs.mkdir(`${root}/src`)
  await fs.writeFile(`${root}/src/a.txt`, "old\n")
  const definition = definitionOf(presets[1]!), workspace = await identity(root)
  const grant: Job.Grant = { id: `grt_${"b".repeat(36)}`, jobID: `job_${"a".repeat(36)}`, projectID: "fixture", workspace, scratch: workspace,
    profileID: "builtin.code-local", profileName: "Code and test locally", revision: 1, definition, profileDigest: hash(definition),
    limits: definition.defaults.limits, enforcement: { adapter: "linux-bwrap-readonly-v1", hostPolicyDigest: hash({}), programs: [], checkedAt: Date.now() },
    issuedAt: Date.now() - 1000, expiresAt: Date.now() + 60_000 }
  const job: Job.Info = { id: grant.jobID, grant, grantDigest: hash(grant), status: "prepared", requestID: "fixture", name: "Fixture",
    task: "Fixture", revocation: null, createdAt: grant.issuedAt }
  Schema.decodeUnknownSync(Job.Info)(job)
  return { job, attempt: 1, checkpointID: hash("checkpoint"), baseWorkspaceDigest: await fingerprint(grant) }
}

/** Qualification harness only. No job/CLI command dispatch is added by these modules. */
async function launch(tree: Awaited<ReturnType<typeof prepare>>, script: string) {
  const Linux = await import("../src/execution/job-sandbox-linux")
  const shell = (s: string) => `'${s.replaceAll("'", "'\\''")}'`
  const wrapped = await Linux.wrap(`exec 1>&2; cd ${shell(tree.directory)}; exec /bin/sh -c ${shell(script)}`, await Linux.helper(),
    ["/"], ["/usr", "/bin", "/lib", "/lib64", "/dev", "/proc", await Linux.helper()])
  const command = withArguments(wrapped.command, tree.mountArguments)
  const child = Bun.spawn(["/bin/sh", "-c", `exec ${command}`], { cwd: "/tmp", env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8",
    HOME: tree.directory, TMPDIR: tree.directory }, stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: true })
  const stderr = new Response(child.stderr).text()
  let timer: ReturnType<typeof setTimeout>
  const kill = () => { try { process.kill(-child.pid, "SIGKILL") } catch {} }
  timer = setTimeout(kill, 5000)
  try {
    const reader = child.stdout.getReader()
    let data = ""
    while (!data.includes("\n}")) {
      const chunk = await reader.read()
      if (chunk.done) throw new Error(`Missing Bubblewrap metadata: ${await stderr}`)
      data += Buffer.from(chunk.value).toString("utf8")
      if (Buffer.byteLength(data) > 16 * 1024) throw new Error("Unbounded Bubblewrap metadata")
    }
    const pid = JSON.parse(data)["child-pid"]
    await tree.attach(pid, child)
    child.stdin.write("go"); child.stdin.end()
    const token = await tree.settle()
    return { token, stderr: await stderr, exitCode: child.exitCode }
  } catch (error) { kill(); await child.exited; throw error }
  finally { clearTimeout(timer); wrapped.cleanup() }
}

linux("isolated tmpfs creates, updates, deletes and renames without touching the host workspace", async () => {
  await using dir = await tmpdir(); const binding = await fixture(dir.path)
  const tree = await prepare(binding, ["src/a.txt"], [{ kind: "directory", path: "src" }])
  try {
    const run = await launch(tree, "mv src/a.txt src/renamed.txt; printf 'created\\n' >src/new.txt")
    expect(run.exitCode).toBe(0)
    const candidate = await collect(run.token)
    expect(candidate!.manifest.changes.map((c) => [c.operation, c.path])).toEqual([
      ["delete", "src/a.txt"], ["create", "src/new.txt"], ["create", "src/renamed.txt"],
    ])
    expect(candidate!.commandSucceeded).toBe(true)
    expect(await fs.readFile(`${dir.path}/src/a.txt`, "utf8")).toBe("old\n")
    expect(await fs.readdir(`${dir.path}/src`)).toEqual(["a.txt"])
    expect(await fs.stat(tree.directory).catch(() => null)).toBeNull()
    await expect(collect(run.token)).rejects.toThrow("unused settled")
  } finally { await tree.cleanup() }
})

linux("collector rejects new protected names, aliases, special files, binary and oversized output", async () => {
  for (const script of ["echo secret >src/.env", "ln -s a.txt src/link", "ln src/a.txt src/link", "mkfifo src/pipe",
    "printf '\\000' >src/a.txt", "head -c 65537 /dev/zero >src/a.txt", "chmod +x src/a.txt", "echo alias >src/A.txt"]) {
    await using dir = await tmpdir(); const binding = await fixture(dir.path)
    const tree = await prepare(binding, ["src/a.txt"], [{ kind: "directory", path: "src" }])
    try { const run = await launch(tree, script); expect(run.exitCode, `${script}: ${run.stderr}`).toBe(0); await expect(collect(run.token), script).rejects.toThrow() }
    finally { await tree.cleanup() }
    expect(await fs.readFile(`${dir.path}/src/a.txt`, "utf8")).toBe("old\n")
  }
}, 60_000)

linux("failed commands retain only failed evidence and unselected files stay disposable", async () => {
  await using dir = await tmpdir(); const binding = await fixture(dir.path)
  const tree = await prepare(binding, ["src/a.txt"], [{ kind: "directory", path: "src" }])
  try {
    const run = await launch(tree, "echo changed >src/a.txt; echo cache >unselected; exit 7")
    const candidate = await collect(run.token)
    expect(candidate!.commandSucceeded).toBe(false)
    expect(candidate!.manifest.command.exitCode).toBe(7)
    expect(candidate!.manifest.changes).toHaveLength(1)
    expect(candidate!.manifest.changes[0]!.operation).toBe("update")
  } finally { await tree.cleanup() }
})

linux("private tree cannot read the original root, write runtime paths or use host network", async () => {
  await using dir = await tmpdir(); const binding = await fixture(dir.path)
  const tree = await prepare(binding, ["src/a.txt"], [{ kind: "directory", path: "src" }])
  const server = net.createServer((socket) => socket.end())
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  try {
    const port = (server.address() as net.AddressInfo).port
    const node = Bun.which("node")!
    const connect = `const s=require("net").connect(${port},"127.0.0.1");s.on("connect",()=>process.exit(0));s.on("error",()=>process.exit(1));setTimeout(()=>process.exit(1),500)`
    const run = await launch(tree, `test ! -r '${dir.path}/src/a.txt' && ! touch /usr/escape && ! ${node} -e '${connect}' && echo isolated >src/a.txt`)
    expect(run.exitCode).toBe(0)
    expect((await collect(run.token))!.commandSucceeded).toBe(true)
  } finally { await tree.cleanup(); await new Promise<void>((resolve) => server.close(() => resolve())) }
})

linux("input selection fails closed for missing, unreadable, linked, stale or undeclared output files", async () => {
  for (const mode of ["missing", "protected", "symlink", "hardlink", "unreadable", "stale", "undeclared", "denied"]) {
    await using dir = await tmpdir(); const binding = await fixture(dir.path)
    if (mode === "symlink") { await fs.rename(`${dir.path}/src/a.txt`, `${dir.path}/actual`); await fs.symlink("../actual", `${dir.path}/src/a.txt`) }
    if (mode === "hardlink") await fs.link(`${dir.path}/src/a.txt`, `${dir.path}/other`)
    if (mode === "unreadable") await fs.chmod(`${dir.path}/src/a.txt`, 0)
    if (mode === "stale") await fs.writeFile(`${dir.path}/src/a.txt`, "changed")
    if (mode === "undeclared") await fs.writeFile(`${dir.path}/src/other.txt`, "other")
    if (mode === "denied") {
      Object.assign(binding.job.grant.definition.permissions, { rules: [] })
      Object.assign(binding.job, { grantDigest: hash(binding.job.grant) })
    }
    // Refresh baseline except for the deliberately stale case; structural rejection
    // must not be hidden behind a baseline mismatch.
    if (mode !== "stale" && mode !== "unreadable") binding.baseWorkspaceDigest = await fingerprint(binding.job.grant)
    const paths = mode === "missing" ? ["missing.txt"] : mode === "protected" ? [".env"] : ["src/a.txt"]
    try { await expect(prepare(binding, paths, [{ kind: "directory", path: "src" }])).rejects.toThrow() }
    finally { if (mode === "unreadable") await fs.chmod(`${dir.path}/src/a.txt`, 0o644) }
  }
})

linux("settle waits for process exit; cleanup invalidates the collector token", async () => {
  await expect(collect({ kind: "settled-build-tree" })).rejects.toThrow("unused settled")
  await using dir = await tmpdir(); const binding = await fixture(dir.path)
  const tree = await prepare(binding, ["src/a.txt"], [{ kind: "directory", path: "src" }])
  const run = await launch(tree, "echo changed >src/a.txt")
  await tree.cleanup()
  await expect(collect(run.token)).rejects.toThrow()
  await expect(tree.settle()).rejects.toThrow("not attached")
})

linux("tmpfs data quota fails the command without host writes or output promotion", async () => {
  await using dir = await tmpdir(); const binding = await fixture(dir.path)
  const tree = await prepare(binding, ["src/a.txt"], [{ kind: "directory", path: "src" }])
  try {
    const run = await launch(tree, "head -c 16777216 /dev/zero >cache; status=$?; echo changed >src/a.txt; exit $status")
    expect(run.exitCode).not.toBe(0)
    expect(run.stderr).toContain("No space left")
    expect((await collect(run.token))!.commandSucceeded).toBe(false)
    expect(await fs.readFile(`${dir.path}/src/a.txt`, "utf8")).toBe("old\n")
  } finally { await tree.cleanup() }
})

linux("namespace teardown stops background descendants before collection", async () => {
  await using dir = await tmpdir(); const binding = await fixture(dir.path)
  const tree = await prepare(binding, ["src/a.txt"], [{ kind: "directory", path: "src" }])
  try {
    const run = await launch(tree, "(sleep 0.3; echo late >src/late.txt) & echo changed >src/a.txt")
    await Bun.sleep(400)
    const result = await collect(run.token)
    expect(result!.manifest.changes.map((c) => c.path)).toEqual(["src/a.txt"])
  } finally { await tree.cleanup() }
})

linux("input byte and output entry/content budgets fail closed", async () => {
  await using large = await tmpdir(); const binding = await fixture(large.path)
  const names = ["src/a.txt"]
  for (let i = 0; i < 64; i++) {
    const name = `src/${i}.txt`; names.push(name)
    await fs.writeFile(`${large.path}/${name}`, "a".repeat(65536))
  }
  binding.baseWorkspaceDigest = await fingerprint(binding.job.grant)
  await expect(prepare(binding, names, [{ kind: "directory", path: "src" }])).rejects.toThrow("input byte limit")
  for (const script of [
    "i=0; while [ $i -lt 513 ]; do : >src/f$i; i=$((i+1)); done",
    "echo changed >src/a.txt; for i in 1 2 3 4; do head -c 65536 /dev/zero | tr '\\000' x >src/new$i; done",
  ]) {
    await using dir = await tmpdir(); const context = await fixture(dir.path)
    const tree = await prepare(context, ["src/a.txt"], [{ kind: "directory", path: "src" }])
    try { const run = await launch(tree, script); expect(run.exitCode).toBe(0); await expect(collect(run.token)).rejects.toThrow("limit") }
    finally { await tree.cleanup() }
  }
}, 30_000)
