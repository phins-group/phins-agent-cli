/** Insert trusted argv into the pinned launcher's outer boundary, never into quoted command text. */
import { format } from "./job-command"

export function withArguments(wrapped: string, args: readonly string[]) {
  if (!wrapped.startsWith("bwrap ")) throw new Error("Unsupported Bubblewrap launcher shape")
  let quote = "", escaped = false, start = 0
  for (let index = 0; index < wrapped.length; index++) {
    const char = wrapped[index]!
    if (escaped) { escaped = false; continue }
    if (char === "\\" && quote !== "'") { escaped = true; continue }
    if (quote) { if (char === quote) quote = ""; continue }
    if (char === "'" || char === '"') { quote = char; continue }
    if (!/\s/.test(char)) continue
    if (wrapped.slice(start, index) === "--") {
      if (!wrapped.slice(index).startsWith(" /bin/sh -c ")) throw new Error("Unsupported Bubblewrap command boundary")
      const result = `${wrapped.slice(0, start)}${format(args[0]!, args.slice(1))} ${wrapped.slice(start)}`
      if (Buffer.byteLength(result) > 64 * 1024) throw new Error("Job sandbox launcher exceeds 64 KiB")
      return result
    }
    start = index + 1
  }
  throw new Error("Bubblewrap command boundary is missing")
}
