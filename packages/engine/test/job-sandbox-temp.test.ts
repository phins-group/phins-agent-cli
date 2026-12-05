import { expect, test } from "bun:test"
import { temporaryStorage, withTemporaryStorage } from "../src/execution/job-sandbox-linux-temp"
import { format } from "../src/execution/job-command"
import { JobSandbox } from "../src/execution/job-sandbox"
import { definitionOf } from "../src/security/profiles/codec"
import { presets } from "../src/security/profiles/presets"

test("temporary storage extends only the outer Bubblewrap boundary, preserving quoted argv", () => {
  const temporary = temporaryStorage({ maxBytes: 1048576 }, ["/workspace", "/scratch"])
  const prefix = format("bwrap", ["--ro-bind", "/path ' -- /bin/sh -c dangerous", "/path\nwith spaces", "--unshare-pid"]) + " "
  const payload = format("/bin/sh", ["-c", "exec /bin/echo ' -- /bin/sh -c escaped' \"$PATH\" `id`\nsecond line"])
  const wrapped = `${prefix}-- ${payload}`
  expect(withTemporaryStorage(wrapped, temporary)).toBe(
    `${prefix}--size 1048576 --perms 0700 --tmpfs ${temporary.directory} -- ${payload}`,
  )
  expect(temporaryStorage({ maxBytes: 1048576 }, []).directory).not.toBe(temporary.directory)
  expect(() => temporaryStorage({ maxBytes: 1048576 }, ["/tmp"])).toThrow("overlap")
  expect(() => withTemporaryStorage("bwrap --unshare-pid", temporary)).toThrow("boundary")
  expect(() => withTemporaryStorage("bwrap -- /bin/bash -c true", temporary)).toThrow("boundary")
  expect(() => withTemporaryStorage("other -- /bin/sh -c true", temporary)).toThrow("shape")
  expect(() => withTemporaryStorage(wrapped, { ...temporary, directory: "/tmp/a; echo injected" })).toThrow("path")
  expect(() => withTemporaryStorage(wrapped, { ...temporary, maxBytes: Infinity })).toThrow()
})

test("temporary storage is an explicit Linux capability, without widening legacy subprocesses", () => {
  const base = definitionOf(presets[1]!)
  const definition = { ...base, schemaVersion: 4 as const, execution: { ...base.execution,
    processFilesystem: "read-only" as const, processTemporaryStorage: { maxBytes: 1048576 } } }
  expect(JobSandbox.unsupported(definition, "linux")).toEqual([])
  for (const platform of ["darwin", "win32"] as const)
    expect(JobSandbox.unsupported(definition, platform)).toContain("Disposable process temporary storage is only qualified on Linux")
  expect(JobSandbox.unsupported(base, "linux").join(" ")).toContain("read-only")
})
