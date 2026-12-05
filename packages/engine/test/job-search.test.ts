import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { JobContext } from "../src/jobs/context"
import * as Search from "../src/jobs/search"
import type { Job } from "../src/contracts/jobs/job"
import { identity } from "../src/security/grants/identity"
import { definitionOf } from "../src/security/profiles/codec"
import { presets } from "../src/security/profiles/presets"
import { Ripgrep } from "../src/workspace/search/ripgrep"
import { tmpdir } from "./fixture/tmpdir"

test("job search passes only explicitly readable bytes to ripgrep and never follows links", async () => {
  await using dir = await tmpdir()
  const project = path.join(dir.path, "project"), scratch = path.join(dir.path, "scratch")
  await fs.mkdir(path.join(project, "src"), { recursive: true }); await fs.mkdir(scratch)
  for (const [name, text] of Object.entries({ "src/open.txt": "needle public\nneedle again\n", "src/private.txt": "needle denied",
    "src/.ENV.local": "needle secret", "ungranted.txt": "needle unmatched", ".git/config": "needle git" })) {
    await fs.mkdir(path.dirname(path.join(project, name)), { recursive: true })
    await fs.writeFile(path.join(project, name), text)
  }
  await fs.writeFile(path.join(dir.path, "outside.txt"), "needle outside")
  await fs.symlink(path.join(dir.path, "outside.txt"), path.join(project, "src/link.txt"))
  await fs.symlink(dir.path, path.join(project, "src/linked-directory"))
  const grant = { workspace: await identity(project), scratch: await identity(scratch),
    definition: { ...definitionOf(presets[0]!), permissions: { unmatched: "request-approval", rules: [
      { id: "read", type: "filesystem", effect: "allow", root: "workspace", paths: ["src/**"], access: ["read"] },
      { id: "deny", type: "filesystem", effect: "deny", root: "workspace", paths: ["src/private.txt"], access: ["read"] },
    ] } } } as unknown as Job.Grant
  const job = { grant, check: Effect.void } as JobContext.Active
  const run = <A, E>(work: Effect.Effect<A, E>) => Effect.runPromise(work.pipe(Effect.provideService(JobContext.Current, job)))
  expect((await run(Search.glob({ pattern: "**/*.txt" }))).map((entry) => String(entry.path))).toEqual(["src/open.txt"])
  const received: string[] = []
  const searched = Effect.gen(function* () {
    const adapter = yield* Ripgrep.Service
    return yield* Search.grep({ pattern: "needle", include: "*.txt", limit: 1 }, {
      ...adapter, grep: (input) => {
        expect(input.file).toBeUndefined()
        expect(input.program).toBeString()
        expect(input.cwd).toBe("/")
        received.push(Buffer.from(input.content!).toString())
        return adapter.grep(input)
      },
    })
  }).pipe(Effect.provide(Ripgrep.defaultLayer))
  const rows = await run(searched)
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ entry: { path: "src/open.txt" }, line: 1, text: "needle public\n" })
  expect(received).toEqual(["needle public\nneedle again\n"])
  for (const target of ["src/link.txt", "src/linked-directory", "src/.ENV.local", "../outside.txt", scratch])
    await expect(Search.target(grant, target)).rejects.toThrow()
  expect(await run(Search.glob({ path: "src", pattern: "*.{txt,md}" }))).toHaveLength(1)
  await expect(run(Search.glob({ pattern: "a".repeat(513) }))).rejects.toThrow("too long")
  await fs.truncate(path.join(project, "src/open.txt"), 9 * 1024 * 1024)
  await expect(run(searched)).rejects.toThrow("8 MiB")
}, 20_000)

test("job search does not start the matcher after ownership is lost", async () => {
  const job = { check: Effect.die("cancelled ownership") } as unknown as JobContext.Active
  await expect(Effect.runPromise(Search.grep({ pattern: "secret" }, {
    grep: () => { throw new Error("matcher must not run") },
  } as unknown as Ripgrep.Interface).pipe(Effect.provideService(JobContext.Current, job))))
    .rejects.toThrow("cancelled ownership")
})
