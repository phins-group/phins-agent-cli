/** Literal HTTP scope matching. No DNS or request can run during a policy decision. */
import type { PermissionProfile as Profile } from "../../contracts/security/profile"
export type Rule = Extract<Profile.Rule, { type: "http" }>
export type AddressPolicy = ({ readonly addressSpace: "public" | "loopback" }
  | { readonly addressSpace: "private"; readonly cidrs: readonly string[] }) & { readonly addressFamily?: "ipv6" }
export function target(value: string) {
  if (value.length > 8192) throw new Error("HTTP job URL exceeds 8 KiB")
  const url = new URL(value)
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.hash ||
    url.hostname.endsWith(".") || /[%\\\u0000-\u0020\u007f]/.test(url.pathname) || url.pathname.includes("//") ||
    /[\u0000-\u0020\u007f\\]/.test(value))
    throw new Error("HTTP jobs require an unambiguous HTTP(S) URL without credentials, fragment or encoded path")
  return url
}
export function matches(rule: Rule, url: URL) {
  return rule.origin === url.origin && (url.pathname === rule.pathPrefix ||
    url.pathname.startsWith(rule.pathPrefix.endsWith("/") ? rule.pathPrefix : rule.pathPrefix + "/"))
}
export function addressPolicy(definition: Profile.Definition, url: URL): AddressPolicy {
  const allows = definition.permissions.rules.filter((rule) => rule.type === "http" && rule.effect === "allow" && matches(rule, url)) as Rule[]
  const ipv6 = allows.some((rule) => rule.addressFamily === "ipv6")
  if (ipv6 && allows.some((rule) => rule.addressFamily !== "ipv6")) throw new Error("Conflicting HTTP address families")
  const family = ipv6 ? { addressFamily: "ipv6" as const } : {}
  const privateRules = allows.filter((rule) => rule.addressSpace === "private")
  if (privateRules.length) {
    if (allows.some((rule) => rule.addressSpace !== "private")) throw new Error("Conflicting HTTP address spaces")
    return { addressSpace: "private", cidrs: [...new Set(privateRules.flatMap((rule) => rule.cidrs))], ...family }
  }
  // An unmatched URL approved once still gets only the historical public policy.
  return { addressSpace: allows.some((rule) => rule.addressSpace === "loopback") ? "loopback" : "public", ...family }
}
