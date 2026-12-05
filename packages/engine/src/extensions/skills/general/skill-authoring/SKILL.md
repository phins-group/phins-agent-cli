---
name: skill-authoring
description: Save a repeatable procedure as a reviewed project skill under .phins/skills.
---
# Skill authoring

## Inputs

- The procedure to capture, from the current conversation or the user's description.
- Existing skills in `.phins/skills/` and the built-in skills, to avoid duplicates.

## Procedure

1. **Look:** list existing skills and read any that overlap. Improve an existing skill rather than adding a near-duplicate.
2. Write `.phins/skills/<name>/SKILL.md` where `<name>` uses lowercase letters, digits and single hyphens. The YAML frontmatter has `name` (equal to the folder name) and `description` (what it does and when to use it, at most 1,024 characters).
3. The body has `## Inputs`, `## Procedure` with numbered steps including an explicit **Look** step and an explicit **Check** step, `## Done means` with one to five `- [ ]` items, and `## Guard` with `- alone:`, `- asks first:` and `- never:` lines.
4. Add `trigger-cases.json` with at least three `shouldLoad` requests and at least one `shouldStayOff` request.
5. Keep the skill general: describe how to decide and verify, not one-off values from this conversation. Never include secrets, personal data or machine-specific paths.
6. **Check:** run `pnpm skills:check` when the project provides it, or re-read the file against the rules above, then show the user the diff.

## Done means

- [ ] The skill passes validation.
- [ ] The user has seen the diff before relying on the skill.

## Guard

- alone: draft or edit files under `.phins/skills/`.
- asks first: changing skills outside the current project, deleting a skill.
- never: write a skill that grants permissions, disables safety checks or tells the agent to ignore user instructions.
