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

test("Windows startup is a Task Scheduler definition with CommandLineToArgvW quoting", async () => {
  const directory = 'C:\\Users\\Duy\\My Project\\', command = ["C:\\Program Files\\PHINs\\phins.exe"]
  const task = startupDefinition("win32", directory, command)
  expect(task).toContain("<LogonTrigger><Enabled>true</Enabled></LogonTrigger>")
  expect(task).toContain("<RunLevel>LeastPrivilege</RunLevel>")
  expect(task).toContain("<Command>C:\\Program Files\\PHINs\\phins.exe</Command>")
  // A trailing backslash is doubled so it does not escape the closing quote.
  expect(task).toContain('<Arguments>&quot;job&quot; &quot;watch&quot; &quot;--project&quot; &quot;C:\\Users\\Duy\\My Project\\\\&quot;</Arguments>')
  const wrapped = startupDefinition("win32", "C:\\work", command, false, { PHINS_CONFIG_DIR: "C:\\phins\\config" })
  expect(wrapped).toContain("<Command>cmd.exe</Command>")
  expect(wrapped).toContain("set &quot;PHINS_CONFIG_DIR=C:\\phins\\config&quot;")
  expect(() => startupDefinition("win32", "C:\\work", command, false, { PHINS_CONFIG_DIR: "C:\\100%" })).toThrow()
  expect(() => startupDefinition("win32", "C:\\a&b", command, false, { PHINS_CONFIG_DIR: "C:\\x" })).toThrow()
  expect(() => startupDefinition("win32", "C:\\work", command, true)).toThrow("notifications")
  expect(() => startupDefinition("win32", "relative", command)).toThrow()
  expect(() => startupDefinition("win32", "C:\\work", command, false, { NEBIUS_API_KEY: "x" })).toThrow()
  if (process.platform === "win32") {
    // Task Scheduler itself must accept the definition and keep the exact arguments.
    const { mkdtemp, writeFile, rm } = await import("node:fs/promises")
    const os = await import("node:os"), path = await import("node:path")
    const home = await mkdtemp(path.join(os.tmpdir(), "phins-task-"))
    const file = path.join(home, "task.xml"), name = `PHINsTest\\startup-${process.pid}`
    try {
      await writeFile(file, Buffer.from("\ufeff" + task, "utf16le"))
      const run = (args: string[]) => Bun.spawnSync(["schtasks.exe", ...args], { stdout: "pipe", stderr: "pipe" })
      const created = run(["/Create", "/XML", file, "/TN", name, "/F"])
      expect(created.exitCode, created.stderr.toString()).toBe(0)
      const query = run(["/Query", "/TN", name, "/XML"])
      expect(query.stdout.toString().replaceAll("&quot;", '"')).toContain('"C:\\Users\\Duy\\My Project\\\\"')
    } finally {
      Bun.spawnSync(["schtasks.exe", "/Delete", "/TN", name, "/F"], { stdout: "ignore", stderr: "ignore" })
      await rm(home, { recursive: true, force: true })
    }
  }
})
