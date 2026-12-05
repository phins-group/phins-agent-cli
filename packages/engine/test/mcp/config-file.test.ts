import { expect, test } from "bun:test"
import { readFile, writeFile, mkdir } from "node:fs/promises"
import path from "node:path"
import { McpConfigFile } from "../../src/extensions/mcp/config-file"
import { tmpdir } from "../fixture/tmpdir"

test("mcp config edits keep comments, store only env references and refuse values", async () => {
  await using dir = await tmpdir()
  await mkdir(path.join(dir.path, ".phins"))
  const file = path.join(dir.path, ".phins/phins.jsonc")
  await writeFile(file, '{\n  // keep me\n  "model": "nebius/x",\n}\n')
  expect(McpConfigFile.target(dir.path)).toBe(file)
  await McpConfigFile.add(dir.path, "files", ["npx", "-y", "server"], ["API_TOKEN", "OTHER=HOST_TOKEN"])
  const text = await readFile(file, "utf8")
  expect(text).toContain("// keep me")
  expect(text).toContain('"API_TOKEN": "{env:API_TOKEN}"')
  expect(text).toContain('"OTHER": "{env:HOST_TOKEN}"')
  await expect(McpConfigFile.add(dir.path, "bad", ["x"], ["TOKEN=ghp_abcDEF123"])).rejects.toThrow("never a value")
  await expect(McpConfigFile.add(dir.path, "bad name", ["x"], [])).rejects.toThrow("Server name")
  await McpConfigFile.remove(dir.path, "files")
  expect(await readFile(file, "utf8")).not.toContain("files")
  await expect(McpConfigFile.remove(dir.path, "files")).rejects.toThrow("No MCP server")
})
