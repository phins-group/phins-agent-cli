import path from "node:path"
import { Schema } from "effect"
import * as LocalPolicy from "../../security/launcher-policy"

export const Diagnostic = Schema.Struct({
  file: Schema.String,
  line: Schema.Int,
  column: Schema.Int,
  message: Schema.String,
})

export function parseDiagnostics(output: string, root: string, cwd: string): readonly typeof Diagnostic.Type[] {
  const diagnostics: (typeof Diagnostic.Type)[] = []
  const seen = new Set<string>()
  for (const raw of output.split(/\r?\n/)) {
    const text = raw.replace(/\x1b\[[0-9;]*m/g, "").trim()
    const match = /^(.*?)\((\d+),(\d+)\):\s*(.+)$/.exec(text) ?? /^(.*?):(\d+):(\d+):\s*(.+)$/.exec(text)
    if (!match) continue
    const [, location, line, column, diagnostic] = match
    const absolute = path.resolve(cwd, location!)
    if (!LocalPolicy.permitted(root, absolute) || absolute === root) continue
    const file = path.relative(root, absolute).split(path.sep).join("/")
    const message = diagnostic!.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 500)
    const row = { file, line: Number(line), column: Number(column), message }
    if (!Number.isSafeInteger(row.line) || row.line < 1 || !Number.isSafeInteger(row.column) || row.column < 1) continue
    const key = JSON.stringify(row)
    if (seen.has(key)) continue
    seen.add(key)
    diagnostics.push(row)
    if (diagnostics.length === 60) break
  }
  return diagnostics
}
