/** Stop a test project's Agent Host and remove its isolated home. */
import { createHash } from "node:crypto"
import { readFile, rm } from "node:fs/promises"
import path from "node:path"

const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }

export async function removeHostHome(home: string, project: string) {
  const file = path.join(home, ".phins/state/agents", `${createHash("sha256").update(project).digest("hex")}.json`)
  const pid = await readFile(file, "utf8").then((raw) => (JSON.parse(raw) as { pid: number }).pid).catch(() => undefined)
  if (pid && alive(pid)) {
    // Windows does not end a process's children with it, and they keep files in the home open.
    if (process.platform === "win32") Bun.spawnSync(["taskkill.exe", "/PID", String(pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore" })
    else process.kill(pid, "SIGTERM")
    for (let wait = 0; wait < 100 && alive(pid); wait++) await Bun.sleep(100)
  }
  await removeTree(home)
}

/** Windows keeps a file busy briefly after the process holding it exits. */
export async function removeTree(directory: string) {
  for (let attempt = 0; ; attempt++) {
    try { return await rm(directory, { recursive: true, force: true }) }
    catch (error) { if (attempt >= 40 || !["EBUSY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; await Bun.sleep(250) }
  }
}
