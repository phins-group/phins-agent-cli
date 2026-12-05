import { expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { ProcessSessions } from "../src/execution/process/sessions"

// POSIX only: process sessions require macOS or Linux.
const posixOnly = process.platform === "win32"

const command = (text: string) => ({
  command: "/bin/sh",
  args: ["-c", text],
  cwd: process.cwd(),
  root: process.cwd(),
})

test.skipIf(posixOnly)("owned process survives output waits and accepts stdin without relaunch", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sessions = yield* ProcessSessions.make
        const id = yield* sessions.start("owner", command("printf ready; read line; printf '%s' \"$line\""))
        const first = yield* sessions.followup("owner", {
          processID: id,
          action: "wait",
          waitMs: 1000,
        })
        expect(first.output).toBe("ready")
        const quiet = yield* sessions.followup("owner", {
          processID: id,
          action: "wait",
          cursor: first.cursor,
          waitMs: 1,
        })
        expect(quiet.status).toBe("running")
        expect(quiet.output).toBe("")
        const forbidden = yield* sessions
          .followup("other", { processID: id, action: "write", data: "bad\n" })
          .pipe(Effect.exit)
        expect(Exit.isFailure(forbidden)).toBe(true)
        let next = yield* sessions.followup("owner", {
          processID: id,
          action: "write",
          cursor: first.cursor,
          data: "answer\n",
        })
        let text = next.output
        while (next.status === "running") {
          next = yield* sessions.followup("owner", {
            processID: id,
            action: "wait",
            cursor: next.cursor,
          })
          text += next.output
        }
        expect(text).toBe("answer")
        expect(next.exitCode).toBe(0)
      }),
    ),
  ))

test.skipIf(posixOnly)("cancellation, output retention and restart handles are explicit", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sessions = yield* ProcessSessions.make
        const id = yield* sessions.start("owner", command("printf ready; read line"))
        yield* sessions.followup("owner", { processID: id, action: "wait" })
        expect(
          (yield* sessions.followup("owner", {
            processID: id,
            action: "cancel",
          })).status,
        ).toBe("cancelled")
        yield* sessions.disposeOwner("owner")
        const fresh = yield* ProcessSessions.make
        expect(
          Exit.isFailure(yield* fresh.followup("owner", { processID: id, action: "wait" }).pipe(Effect.exit)),
        ).toBe(true)
        const large = yield* sessions.start("owner", command("/usr/bin/head -c 400000 /dev/zero | /usr/bin/tr '\\0' x"))
        let next = yield* sessions.followup("owner", {
          processID: large,
          action: "wait",
        })
        while (next.status === "running")
          next = yield* sessions.followup("owner", {
            processID: large,
            action: "wait",
            cursor: next.cursor,
          })
        const retained = yield* sessions.followup("owner", {
          processID: large,
          action: "wait",
          cursor: 0,
        })
        expect(retained.cursor).toBe(400000)
        expect(retained.output.length).toBe(256 * 1024)
        expect(retained.omitted).toBe(400000 - 256 * 1024)
      }),
    ),
  ))

test.skipIf(posixOnly)("timeout ends process lifetime instead of output observation", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sessions = yield* ProcessSessions.make
        const id = yield* sessions.start("owner", {
          ...command("read line"),
          timeout: 20,
        })
        const result = yield* sessions.followup("owner", {
          processID: id,
          action: "wait",
          waitMs: 1000,
        })
        expect(result.status).toBe("timed-out")
      }),
    ),
  ))

test.skipIf(process.platform !== "darwin" || process.env.PHINS_TEST_OS_SANDBOX !== "1")(
  "PTY opt-in provides a real terminal and keeps session ownership and disposal",
  async () => {
    const source = new URL("../src/execution/process/sessions.ts", import.meta.url).href
    const root = import.meta.dir
    const child = Bun.spawn([process.execPath, "-e", `
import assert from 'node:assert/strict';
import { Effect, Exit } from 'effect';
import { ProcessSessions } from ${JSON.stringify(source)};
const root = ${JSON.stringify(root)};
await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const sessions = yield* ProcessSessions.make;
  const input = { command: '/bin/sh', args: ['-c', 'test -t 0 && test -t 1 && printf ready && read line && printf "got:%s" "$line"'], cwd: root, root, tty: true };
  if (!ProcessSessions.ptyEnabled) {
    assert.ok(Exit.isFailure(yield* Effect.exit(sessions.start('owner', input))));
    return;
  }
  const processID = yield* sessions.start('owner', input);
  let state = yield* sessions.followup('owner', { processID, action: 'wait' });
  assert.match(state.output, /ready/);
  assert.ok(Exit.isFailure(yield* Effect.exit(sessions.followup('other', { processID, action: 'cancel' }))));
  state = yield* sessions.followup('owner', { processID, action: 'write', cursor: state.cursor, data: 'answer\\n' });
  let output = state.output;
  while (state.status === 'running') {
    state = yield* sessions.followup('owner', { processID, action: 'wait', cursor: state.cursor });
    output += state.output;
  }
  assert.match(output, /got:answer/);
  assert.equal(state.exitCode, 0);
  const active = yield* sessions.start('owner', { ...input, timeout: 100 });
  const timed = yield* sessions.followup('owner', { processID: active, action: 'wait', waitMs: 1000 });
  if (timed.status === 'running') {
    const end = yield* sessions.followup('owner', { processID: active, action: 'wait', cursor: timed.cursor });
    assert.equal(end.status, 'timed-out');
  } else assert.equal(timed.status, 'timed-out');
  yield* sessions.disposeOwner('owner');
  assert.ok(Exit.isFailure(yield* Effect.exit(sessions.followup('owner', { processID: active, action: 'wait' }))));
})));
`], {
      env: {
        PATH: process.env.PATH, PHINS_PROCESS_SESSION_PTY: "1",
        PHINS_SANDBOX_POLICY: '{"mode":"read-only","network":"deny"}',
      },
      stdout: "pipe", stderr: "pipe", timeout: 12_000,
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ])
    expect(code, stdout + stderr).toBe(0)
  }, 15_000,
)
