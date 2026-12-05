/** Edit local MCP servers in a project's `.phins` config, keeping comments and other settings. */
export * as McpConfigFile from "./config-file"

import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser"

const NAMES = ["config.json", "phins.json", "phins.jsonc"]
const SERVER_NAME = /^[a-zA-Z0-9_-]{1,64}$/
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
// Host variable names are upper case, so a pasted token (usually mixed case) is refused instead of written.
const HOST_NAME = /^[A-Z_][A-Z0-9_]*$/

/** The existing `.phins` config file of a project, or the one `add` creates. */
export function target(project: string) {
  const directory = path.join(project, ".phins")
  return NAMES.map((name) => path.join(directory, name)).find((file) => existsSync(file)) ?? path.join(directory, "phins.json")
}

async function edit(file: string, change: (text: string) => string) {
  const text = await readFile(file, "utf8").catch((error) => error.code === "ENOENT" ? "{}\n" : Promise.reject(error))
  const errors: ParseError[] = []
  parse(text, errors, { allowTrailingComma: true })
  if (errors.length) throw new Error(`Invalid JSON configuration: ${file}`)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, change(text))
}
const format = { formattingOptions: { insertSpaces: true, tabSize: 2 } }

/**
 * Add or replace a local (stdio) server. Environment entries name host variables only
 * (`KEY` or `KEY=HOST_VAR`), stored as `{env:HOST_VAR}`, so no secret value is written.
 */
export async function add(project: string, name: string, command: readonly string[], env: readonly string[]) {
  if (!SERVER_NAME.test(name)) throw new Error("Server name must use letters, digits, - or _")
  if (!command.length || !command[0]) throw new Error("Give the server command, e.g. phins mcp add files -- npx -y @scope/server")
  const environment: Record<string, string> = {}
  for (const entry of env) {
    const [key, source = key] = entry.split("=", 2) as [string, string?]
    if (!ENV_NAME.test(key) || !HOST_NAME.test(source))
      throw new Error(`--env takes variable names (KEY or KEY=HOST_VAR, HOST_VAR in upper case), never a value: ${key}`)
    environment[key] = `{env:${source}}`
  }
  const server = { type: "local", command: [...command], ...(env.length ? { environment } : {}) }
  const file = target(project)
  await edit(file, (text) => applyEdits(text, modify(text, ["mcp", "servers", name], server, format)))
  return { file, server }
}

export async function remove(project: string, name: string) {
  const file = target(project)
  if (!existsSync(file)) throw new Error(`No MCP server named ${name}: ${file} does not exist`)
  let found = false
  await edit(file, (text) => {
    const servers = (parse(text, [], { allowTrailingComma: true }) as { mcp?: { servers?: Record<string, unknown> } })?.mcp?.servers
    found = !!servers && Object.hasOwn(servers, name)
    return found ? applyEdits(text, modify(text, ["mcp", "servers", name], undefined, format)) : text
  })
  if (!found) throw new Error(`No MCP server named ${name} in ${file}`)
  return { file }
}
