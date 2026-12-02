/** RFC 1918 only. CIDRs must be canonical and wholly inside one private block. */
import { isIP } from "node:net"

export interface Block { readonly first: number; readonly last: number }
const number = (address: string) => isIP(address) === 4
  ? address.split(".").reduce((value, octet) => value * 256 + Number(octet), 0) : undefined
const privateBlocks = [
  { first: 0x0a000000, last: 0x0affffff },
  { first: 0xac100000, last: 0xac1fffff },
  { first: 0xc0a80000, last: 0xc0a8ffff },
]

export function parseCIDR(value: string): Block | undefined {
  const parts = value.split("/")
  if (parts.length !== 2 || !/^(?:[0-9]|[12][0-9]|3[0-2])$/.test(parts[1]!)) return
  const first = number(parts[0]!), size = 2 ** (32 - Number(parts[1]))
  if (first === undefined || first % size !== 0) return
  const last = first + size - 1
  if (!privateBlocks.some((block) => first >= block.first && last <= block.last)) return
  return { first, last }
}

export function contains(block: Block, address: string) {
  const value = number(address)
  return value !== undefined && value >= block.first && value <= block.last
}
