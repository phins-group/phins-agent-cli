import { expect, test } from "bun:test"
import { startupDefinition } from "../src/agent/job-watch"

test("startup export quotes literal arguments, has no credentials and does not install a service", async () => {
  const directory = '/tmp/project & "quotes" $HOME %n', command = ["/opt/bun", "/tmp/source code/index.ts"]
  const environment = { PATH: "/opt/homebrew/bin:/usr/bin", PHINS_TEST_HOME: "/tmp/isolated $profile" }
  const plist = startupDefinition("darwin", directory, command, true, environment)
  expect(plist).toContain("&amp; &quot;quotes&quot;")
  expect(plist).toContain("<string>--notify</string>")
  expect(plist).not.toContain("agent-host")
  expect(plist).not.toContain("<key>WorkingDirectory</key>")
  expect(plist).toContain("<string>--project</string><string>/tmp/project &amp; &quot;quotes&quot; $HOME %n</string>")
  expect(plist).toContain("<key>PHINS_TEST_HOME</key><string>/tmp/isolated $profile</string>")
  expect(plist).toContain("<key>SoftResourceLimits</key><dict><key>NumberOfFiles</key><integer>8192</integer></dict>")
  expect(plist).toContain("<key>HardResourceLimits</key><dict><key>NumberOfFiles</key><integer>65536</integer></dict>")
  if (process.platform === "darwin") {
    const child = Bun.spawn(["/usr/bin/plutil", "-lint", "-"], { stdin: new Blob([plist]), stdout: "pipe", stderr: "pipe" })
    expect(await child.exited, await new Response(child.stderr).text()).toBe(0)
  }
  const unit = startupDefinition("linux", directory, command, false, environment)
  expect(unit).toContain('"/tmp/source code/index.ts" "job" "watch"')
  expect(unit).toContain('ExecStart=:"/opt/bun"')
  expect(unit).toContain("$HOME %%n")
  expect(unit).not.toContain("WorkingDirectory=")
  expect(unit).not.toContain("After=default.target")
  expect(unit).not.toContain("--notify")
  expect(unit).not.toContain("sudo")
  expect(unit).toContain('Environment="PHINS_TEST_HOME=/tmp/isolated $profile"')
  expect(() => startupDefinition("linux", "relative", command)).toThrow()
  expect(() => startupDefinition("darwin", "/tmp/project\nmalicious", command)).toThrow()
  expect(() => startupDefinition("linux", "/tmp/project", [])).toThrow()
  expect(() => startupDefinition("linux", "/tmp/project", command, false, { NEBIUS_API_KEY: "never export" })).toThrow()
})
