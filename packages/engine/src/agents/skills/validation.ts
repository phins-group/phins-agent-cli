import matter from "gray-matter"

export type Diagnostic = { code: string; severity: "error" | "warning"; message: string }

function section(content: string, heading: string) {
  const lines = content.split(/\r?\n/)
  const start = lines.findIndex((line) => line.trim() === `## ${heading}`)
  if (start < 0) return ""
  const end = lines.findIndex((line, index) => index > start && /^## /.test(line))
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n")
}

/** Static inspection only. Metadata never grants tool permissions. */
export function validateSkill(source: string, directoryName?: string) {
  const diagnostics: Diagnostic[] = []
  const add = (code: string, message: string, severity: Diagnostic["severity"] = "error") =>
    diagnostics.push({ code, severity, message })
  let data: Record<string, unknown> = {}
  let content = source
  try {
    if (!/^---\r?\n/.test(source)) add("frontmatter.missing", "Missing YAML frontmatter")
    const parsed = matter(source)
    data = parsed.data
    content = parsed.content
  } catch {
    add("frontmatter.invalid", "Invalid YAML frontmatter")
  }
  const name = data.name
  if (typeof name !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64)
    add("name.invalid", "Name must contain 1–64 lowercase letters, digits and single hyphens")
  else if (directoryName && name !== directoryName) add("name.directory", "Name does not match parent directory")
  if (typeof data.description !== "string" || !data.description.trim() || data.description.length > 1024)
    add("description.invalid", "Description must contain 1–1,024 characters")
  for (const field of ["license", "compatibility", "allowed-tools"]) {
    if (data[field] !== undefined && (typeof data[field] !== "string" || !(data[field] as string).trim()))
      add(`metadata.${field}`, `${field} must be a non-empty string`)
  }
  if (typeof data.compatibility === "string" && data.compatibility.length > 500)
    add("compatibility.length", "Compatibility exceeds 500 characters")
  if (data.metadata !== undefined && (!data.metadata || typeof data.metadata !== "object" ||
      Array.isArray(data.metadata) || Object.values(data.metadata).some((value) => typeof value !== "string")))
    add("metadata.invalid", "Metadata must map string keys to string values")
  for (const heading of ["Procedure", "Done means", "Guard"]) {
    if (!section(content, heading)) add(`convention.${heading.toLowerCase().replaceAll(" ", "-")}`, `Missing ${heading} section`, "warning")
  }
  const procedure = section(content, "Procedure")
  if (!/\bLook\b/i.test(procedure)) add("convention.look", "Missing explicit Look step", "warning")
  if (!/\bCheck\b/i.test(procedure)) add("convention.check", "Missing explicit Check step", "warning")
  const checks = section(content, "Done means").match(/^\s*- \[[ x]\]/gim) ?? []
  if (checks.length < 1 || checks.length > 5) add("convention.checklist", "Done means must contain 1–5 checkboxes", "warning")
  for (const tier of ["alone", "asks first", "never"]) {
    if (!new RegExp(`^\\s*- ${tier}:`, "im").test(section(content, "Guard"))) add(`convention.guard.${tier.replaceAll(" ", "-")}`, `Guard must define ${tier}`, "warning")
  }
  if (content.split(/\r?\n/).length > 500) add("body.length", "Move long material into references", "warning")
  const metadata = Object.fromEntries(Object.entries(data).filter(([key, value]) =>
    ["license", "compatibility", "allowed-tools"].includes(key) && typeof value === "string")) as Record<string, string>
  if (data.metadata && typeof data.metadata === "object" && !Array.isArray(data.metadata)) {
    for (const [key, value] of Object.entries(data.metadata)) if (typeof value === "string" && !(key in metadata)) metadata[key] = value
  }
  return { diagnostics, metadata, status: diagnostics.some((d) => d.severity === "error") ? "invalid" as const
    : diagnostics.length ? "warning" as const : "valid" as const }
}
