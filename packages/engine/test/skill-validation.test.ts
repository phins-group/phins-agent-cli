import { describe, expect, test } from "bun:test"
import { validateSkill } from "../src/agents/skills/validation"

describe("static skill inspection", () => {
  test("reports malformed YAML and missing required metadata without throwing", () => {
    expect(validateSkill("---\nname: [\n---\n").status).toBe("invalid")
    expect(validateSkill("# No metadata").diagnostics.map((d) => d.code)).toContain("frontmatter.missing")
  })
  test("preserves optional metadata as data and checks directory identity", () => {
    const source = "---\nname: review-code\ndescription: Review changes\nallowed-tools: Bash\nmetadata:\n  author: team\n---\n## Procedure\nLook then Check\n## Done means\n- [ ] reviewed\n## Guard\n"
    const result = validateSkill(source + "- alone: inspect\n- asks first: edit\n- never: expose secrets\n", "review-code")
    expect(result.status).toBe("valid")
    expect(result.metadata).toEqual({ "allowed-tools": "Bash", author: "team" })
    expect(validateSkill(source, "other").diagnostics.map((d) => d.code)).toContain("name.directory")
  })
})
