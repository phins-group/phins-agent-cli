/** Numeric IPv6 classification; never resolves names or infers IPv4 tunnel targets. */
import { isIP } from "node:net"

export interface Block { readonly first: bigint; readonly last: bigint }
function numeric(address: string): bigint | undefined {
  if (isIP(address) !== 6 || address.includes("%") || address.includes(".")) return
  const [left, right] = address.split("::")
  const head = left ? left.split(":") : [], tail = right ? right.split(":") : []
  const groups = right === undefined ? head : [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail]
  return groups.reduce((value, group) => (value << 16n) + BigInt(`0x${group}`), 0n)
}
function range(value: string): Block | undefined {
  const parts = value.split("/")
  if (parts.length !== 2 || !/^(?:0|[1-9][0-9]?|1[01][0-9]|12[0-8])$/.test(parts[1]!)) return
  const first = numeric(parts[0]!)
  if (first === undefined) return
  // The URL parser supplies canonical compressed, lowercase IPv6 spelling.
  if (new URL(`http://[${parts[0]}]`).hostname !== `[${parts[0]}]`) return
  const size = 1n << BigInt(128 - Number(parts[1]))
  return first % size === 0n ? { first, last: first + size - 1n } : undefined
}
export function contains(block: Block, address: string) {
  const value = numeric(address)
  return value !== undefined && value >= block.first && value <= block.last
}

const ula = range("fc00::/7")!
// Cloud service/metadata targets stay unavailable even under a broad ULA grant.
// AWS VPC reserved service prefix; Google Compute Engine metadata endpoint.
const services = [range("fd00:ec2::/32")!, range("fd20:ce::254/128")!]
export const isPrivateAddress = (address: string) => contains(ula, address) && !services.some((block) => contains(block, address))
export function parsePrivateCIDR(value: string) {
  const block = range(value)
  if (!block || block.first < ula.first || block.last > ula.last ||
    services.some((denied) => block.first >= denied.first && block.last <= denied.last)) return
  return block
}

// IANA RIR allocations, checked 2026-10-23 against the registry updated 2025-10-10:
// https://www.iana.org/assignments/ipv6-unicast-address-assignments/
// Reserved and IETF protocol space is deliberately excluded, including 6to4.
const publicBlocks = [
  "2001:200::/23", "2001:400::/23", "2001:600::/23", "2001:800::/22", "2001:c00::/23", "2001:e00::/23",
  "2001:1200::/23", "2001:1400::/22", "2001:1800::/23", "2001:1a00::/23", "2001:1c00::/22", "2001:2000::/19",
  "2001:4000::/23", "2001:4200::/23", "2001:4400::/23", "2001:4600::/23", "2001:4800::/23", "2001:4a00::/23",
  "2001:4c00::/23", "2001:5000::/20", "2001:8000::/19", "2001:a000::/20", "2001:b000::/20", "2003::/18",
  "2400::/12", "2410::/12", "2600::/12", "2610::/23", "2620::/23", "2630::/12", "2800::/12",
  "2a00::/12", "2a10::/12", "2c00::/12",
].map((value) => range(value)!)
const special = [range("2001:db8::/32")!, range("2620:4f:8000::/48")!]
export const isPublicAddress = (address: string) => publicBlocks.some((block) => contains(block, address)) &&
  !special.some((block) => contains(block, address))
