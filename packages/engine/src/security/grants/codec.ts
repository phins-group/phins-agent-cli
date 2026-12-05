import { createHash } from "node:crypto"
import { canonical } from "../profiles/codec"

export const hash = (value: unknown) => `sha256:${createHash("sha256").update(canonical(value)).digest("hex")}`
