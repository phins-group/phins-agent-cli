import { JobImport } from "../src/contracts/jobs/import"
import { expect, test } from "bun:test"
import { Schema } from "effect"
import { PermissionProfile as Profile } from "../src/contracts/security/profile"
import { definitionOf, preview } from "../src/security/profiles/codec"
import { presets } from "../src/security/profiles/presets"
import { unsupported } from "../src/execution/job-sandbox"
import { instruction } from "../src/jobs/instructions"

const base = definitionOf(presets[1]!)
const definition = { ...base, schemaVersion: 8 as const, execution: { ...base.execution, processFilesystem: "build-tree" as const,
  buildTree: { inputs: ["build.mjs", "src/a.txt"], outputs: [{ kind: "directory" as const, path: "src" }] } } }
test("v8 pins literal build selections without changing old profile definitions", async () => {
  expect(Schema.decodeUnknownSync(Profile.Document)(await Bun.file(new URL("../../../examples/job-build-tree/profile.json", import.meta.url)).json()).schemaVersion).toBe(8)
  expect(Schema.decodeUnknownSync(Profile.Definition)(definition)).toEqual(definition)
  for (const schemaVersion of [1, 2, 3, 4, 5, 6, 7])
    expect(() => Schema.decodeUnknownSync(Profile.Definition)({ ...definition, schemaVersion })).toThrow()
  for (const execution of [
    { ...definition.execution, buildTree: undefined },
    { ...definition.execution, processFilesystem: "read-only" },
    { ...definition.execution, processTemporaryStorage: { maxBytes: 8388608 } },
    { ...definition.execution, buildTree: { inputs: ["../secret"], outputs: definition.execution.buildTree.outputs } },
    { ...definition.execution, buildTree: { inputs: [".env"], outputs: definition.execution.buildTree.outputs } },
    { ...definition.execution, buildTree: { inputs: ["x", "X"], outputs: definition.execution.buildTree.outputs } },
    { ...definition.execution, buildTree: { inputs: ["x"], outputs: [{ kind: "directory", path: "src" }, { kind: "file", path: "src/a" }] } },
  ]) expect(() => Schema.decodeUnknownSync(Profile.Definition)({ ...definition, execution })).toThrow()
  expect(definitionOf(presets[1]!)).toEqual(base)
  expect(preview({ ...definition, id: "fixture.build", name: "Build", description: "", revision: 1 }).summary.join("\n")).toContain("review candidates")
})

test("build-tree capability is Linux-only and describes candidate rather than verification semantics", () => {
  expect(unsupported(definition, "linux")).toEqual([])
  for (const platform of ["darwin", "win32"] as const) expect(unsupported(definition, platform).join(" ")).toContain("only qualified on Linux")
  const scopedWrite = { ...definition, permissions: { ...definition.permissions, rules: definition.permissions.rules.map((r) =>
    r.type === "filesystem" && r.root === "scratch" ? { ...r, paths: ["src/**"], access: ["write" as const] } : r) } }
  expect(unsupported(scopedWrite, "linux")).toEqual([])
  const text = instruction({ definition, enforcement: { adapter: "linux-bwrap-build-tree-v1", programs: [], hostPolicyDigest: "", checkedAt: 1 }, limits: base.defaults.limits })
  expect(text).toContain("fresh isolated build tree")
  expect(text).toContain("persisted atomically")
  expect(text).toContain("previous private outputs are not inputs")
})

test("import requests accept only explicit unique bounded paths and cannot carry trusted content", () => {
  const decode = Schema.decodeUnknownSync(JobImport.Request)
  expect(decode({ paths: ["src/a.txt"] })).toEqual({ paths: ["src/a.txt"] })
  for (const input of [{ paths: [] }, { paths: [".env"] }, { paths: ["../outside"] },
    { paths: ["src/a", "src/A"] }, { paths: ["src/a"], trusted: true }, { paths: ["src/a"], content: "override" }])
    expect(() => decode(input)).toThrow()
})
