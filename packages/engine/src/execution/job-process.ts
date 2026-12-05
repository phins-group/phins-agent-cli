/**
 * Couple a detached job process group to the host's open stdin pipe.
 * EOF after host death kills the group without persisting/reusing a PID.
 * The target receives /dev/null; only the trusted guardian reads the pipe.
 */
export const GUARDIAN_FD = 3

export function owned(command: string, args: readonly string[], timeoutMs: number) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("Job process deadline reached")
  // Windows: the runner's timeout ends the srt-win broker, which ends its sandboxed process
  // (checked by job-sandbox-windows.test.ts).
  if (process.platform === "win32") return { command, args: [...args] }
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
  const lifetime = Math.max(1, Math.ceil(timeoutMs / 1000))
  const script = [
    "phins_group=$$",
    // dash disconnects background stdin before applying a no-op <&0. Save
    // the host pipe on a separate reserved FD before starting the guardian.
    `exec ${GUARDIAN_FD}<&0`,
    // dash's kill builtin rejects `--` after the signal. An explicit signal
    // followed by the negative group ID works in both dash and macOS /bin/sh.
    `( /bin/cat >/dev/null; kill -KILL "-$phins_group" ) <&${GUARDIAN_FD} ${GUARDIAN_FD}<&- >/dev/null 2>&1 &`,
    `exec ${GUARDIAN_FD}<&-`,
    `( /bin/sleep ${lifetime}; kill -KILL "-$phins_group" ) </dev/null >/dev/null 2>&1 &`,
    `exec ${[command, ...args].map(quote).join(" ")} </dev/null`,
  ].join("\n")
  return { command: "/bin/sh", args: ["-c", script] }
}
