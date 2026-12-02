import { mkdir, readFile, writeFile } from "node:fs/promises"

const input = await readFile("input.txt", "utf8")
await mkdir("out", { recursive: true })
await writeFile("out/report.txt", `Build-tree example\n${input}`)
console.log("Generated out/report.txt in the private tree; review the retained candidate.")
