import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import { createRequire } from "node:module"
import { Effect } from "effect"
import { ProcessSandbox } from "../src/execution/sandbox"

test.skipIf(process.platform !== "darwin" || process.env.PHINS_TEST_OS_SANDBOX !== "1")(
  "Folder sandbox requires a current manifest grant and contains the reviewed command",
  async () => {
    const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "phins-folder-shell-")))
    try {
      const root = path.join(base, "workspace")
      await fs.mkdir(path.join(root, "node_modules/.bin"), { recursive: true })
      await fs.mkdir(path.join(root, ".git"))
      await fs.writeFile(path.join(root, ".git/config"), "private fixture")
      await fs.writeFile(path.join(base, "outside.txt"), "outside fixture")
      const source = JSON.stringify({ scripts: { test: "node probe.cjs" } })
      await fs.writeFile(path.join(root, "package.json"), source)
      const typescript = createRequire(import.meta.url).resolve("typescript/package.json")
      await fs.cp(path.dirname(typescript), path.join(root, "node_modules/typescript"), { recursive: true })
      await fs.symlink("../typescript/bin/tsc", path.join(root, "node_modules/.bin/tsc"))
      await fs.writeFile(path.join(root, "tsconfig.json"), JSON.stringify({ files: ["value.ts"] }))
      await fs.writeFile(path.join(root, "value.ts"), "const value: number = 1")
      await fs.writeFile(path.join(root, "probe.cjs"), `const fs = require('node:fs');
const assert = require('node:assert/strict');
if (process.env.PHINS_SANDBOX_FIXTURE_SECRET) process.exit(1);
assert.throws(() => fs.readFileSync('../outside.txt'));
assert.throws(() => fs.readFileSync('.git/config'));
assert.throws(() => fs.writeFileSync('../outside.txt', 'outside'));
assert.throws(() => fs.writeFileSync('package.json', '{}'));
assert.throws(() => fs.writeFileSync('node_modules/unapproved', 'dependency'));
fs.writeFileSync('result.txt', 'inside');`)
      const launcher = new URL("../src/security/launcher-policy.ts", import.meta.url).href
      const sandbox = new URL("../src/execution/sandbox.ts", import.meta.url).href
      const grant = JSON.stringify({ commands: ["npm test", "npx tsc --noEmit"], packageSha256: createHash("sha256").update(source).digest("hex") })
      const child = Bun.spawn([process.execPath, "-e", `
import { Effect } from 'effect';
import * as LocalPolicy from ${JSON.stringify(launcher)};
import * as Sandbox from ${JSON.stringify(sandbox)};
import { appendFile } from 'node:fs/promises';
const root = process.env.PHINS_LOCAL_PROJECT_ROOT;
const probe = async (command, background = false) =>
  (await Effect.runPromiseExit(LocalPolicy.assertCommand(command, background)))._tag;
if (await probe('npm test -- extra') !== 'Failure' || await probe('npm test', true) !== 'Failure') process.exit(2);
for (const name of ['npm test', 'npx tsc --noEmit']) {
  await Effect.runPromise(LocalPolicy.assertCommand(name));
  const command = await Effect.runPromise(Sandbox.prepare({ ...LocalPolicy.folderCommand(name), cwd: root, root }));
  const code = await Bun.spawn([command.command, ...command.args], { cwd: root, env: LocalPolicy.childEnvironment(), stdout: 'inherit', stderr: 'inherit' }).exited;
  if (code !== 0) process.exit(code);
}
await appendFile(root + '/package.json', ' ');
if (await probe('npm test') !== 'Failure') process.exit(3);
`], {
        env: { PATH: process.env.PATH, PHINS_SAFE_MODE: "1", PHINS_LOCAL_PROJECT_ROOT: root,
          PHINS_FOLDER_SHELL_GRANT: grant, PHINS_SANDBOX_FIXTURE_SECRET: "fixture-only" },
        stdout: "pipe", stderr: "pipe", timeout: 20_000,
      })
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ])
      expect(code, stdout + stderr).toBe(0)
      expect(await fs.readFile(path.join(root, "result.txt"), "utf8")).toBe("inside")
    } finally { await fs.rm(base, { recursive: true, force: true }) }
  }, 30_000,
)

test("sandbox policy is explicit and rejects unknown modes", () => {
  expect(ProcessSandbox.parse(undefined)).toEqual({ mode: "disabled" })
  expect(() => ProcessSandbox.parse('{"mode":"auto"}')).toThrow()
  expect(() => ProcessSandbox.parse("broken")).toThrow()
})

test("disabled sandbox preserves the original command", async () => {
  const command = {
    command: "cmd.exe",
    args: ["/c", "echo test"],
    cwd: "/missing",
    root: "/missing",
  }
  expect(await Effect.runPromise(ProcessSandbox.prepareWith({ mode: "disabled" }, command))).toBe(command)
})

// Opt in on a host that can start native sandboxes. A skipped host check is
// never evidence of filesystem/network enforcement.
test.skipIf(process.env.PHINS_TEST_OS_SANDBOX !== "1")(
  "native sandbox enforces child, symlink, metadata and network boundaries",
  async () => {
    const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "phins-sandbox-")))
    const root = path.join(base, "workspace")
    const outside = path.join(base, "outside")
    await fs.mkdir(root)
    await fs.mkdir(outside)
    await fs.mkdir(path.join(root, ".git"))
    await fs.symlink(outside, path.join(root, "escape"))
    const execute = async (
      command: string,
      mode: "workspace-write" | "read-only" = "workspace-write",
      network: "deny" | "allow" = "deny",
    ) => {
      const prepared = await Effect.runPromise(
        ProcessSandbox.prepareWith(
          { mode, network },
          {
            command: "/bin/sh",
            args: ["-c", command],
            root,
            cwd: root,
          },
        ),
      )
      const child = Bun.spawn([prepared.command, ...prepared.args], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
      })
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      return { code, stdout, stderr }
    }
    try {
      expect(await execute("printf allowed > ok; cat ok")).toMatchObject({
        code: 0,
        stdout: "allowed",
      })
      // macOS mktemp without a template prefers _CS_DARWIN_USER_TEMP_DIR
      // over TMPDIR. Use an explicit template to exercise the granted root.
      expect(await execute('printf "%s" "$TMPDIR"')).toMatchObject({
        code: 0,
        stdout: root,
      })
      expect(await execute('scratch=$(mktemp "$TMPDIR/phins.XXXXXX") && rm "$scratch"')).toMatchObject({ code: 0 })
      expect((await execute("/bin/sh -c 'printf escaped > escape/denied'")).code).not.toBe(0)
      expect((await execute("printf denied > .git/denied")).code).not.toBe(0)
      expect((await execute("printf denied > readonly", "read-only")).code).not.toBe(0)
      let hits = 0
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
          hits++
          return new Response("reachable")
        },
      })
      try {
        const command = `/usr/bin/curl --noproxy '*' --silent --show-error --connect-timeout 1 http://127.0.0.1:${server.port}`
        expect(await execute(command, "read-only", "allow")).toMatchObject({
          code: 0,
          stdout: "reachable",
        })
        expect((await execute(command)).code).not.toBe(0)
        expect(hits).toBe(1)
      } finally {
        await server.stop(true)
      }
      expect(await fs.readdir(outside)).toEqual([])
      expect(await fs.readdir(path.join(root, ".git"))).toEqual([])
    } finally {
      await fs.rm(base, { recursive: true, force: true })
    }
  },
  30000,
)
