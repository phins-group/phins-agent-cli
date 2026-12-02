/** Jobs accept a direct argv command only. Shell expansion and chaining are not interpreted. */
export function parse(command: string) {
  if (!command.trim() || /[\r\n\u0000]/.test(command))
    throw new Error("Jobs require one direct program and literal arguments; shell operators are unavailable")
  const tokens: string[] = []
  let token = "", quote = "", started = false, escaped = false
  for (const char of command) {
    if (escaped) { token += char; escaped = false; started = true; continue }
    if (char === "\\" && quote !== "'") { escaped = true; started = true; continue }
    if (quote) {
      if (char === quote) quote = ""
      else token += char
      continue
    }
    if (char === "'" || char === '"') { quote = char; started = true; continue }
    if (/[;$`&|<>*?()[\]{}]/.test(char)) throw new Error("Unquoted shell operators and expansions are unavailable in jobs")
    if (/\s/.test(char)) {
      if (started) { tokens.push(token); token = ""; started = false }
    } else { token += char; started = true }
  }
  if (quote || escaped) throw new Error("Unclosed command quote or escape")
  if (started) tokens.push(token)
  const [program, ...args] = tokens
  if (!program || !/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(program))
    throw new Error("Job commands must name a pinned program without a path")
  return { program, args }
}
export const format = (program: string, args: readonly string[]) =>
  [program, ...args].map((part) => /^[A-Za-z0-9_./:@%+=,-]+$/.test(part) ? part : `'${part.replaceAll("'", "'\\''")}'`).join(" ")
