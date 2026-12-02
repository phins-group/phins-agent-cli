import { expect, test } from "bun:test"
import { SessionCompaction } from "../src/sessions/context/compaction"

test("compaction describes tool media without embedding base64", () => {
  const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"
  const serialized = SessionCompaction.serializeToolContent([
    { type: "text", text: "Image read successfully" },
    {
      type: "file",
      uri: `data:image/png;base64,${base64}`,
      mime: "image/png",
      name: "pixel.png",
    },
  ])

  expect(serialized).toBe("Image read successfully\n[Attached image/png: pixel.png]")
  expect(serialized).not.toContain(base64)
})


test("the automatic input threshold reserves output and model headroom", () => {
  expect(SessionCompaction.inputLimit(16_384, 4_096)).toBe(11_468)
  expect(SessionCompaction.inputLimit(32_768, 4_096)).toBe(27_033)
  expect(SessionCompaction.inputLimit(65_536, 1_024)).toBe(58_982)
  expect(SessionCompaction.inputLimit(32_768, 4_096, 20_000)).toBe(12_768)
})
