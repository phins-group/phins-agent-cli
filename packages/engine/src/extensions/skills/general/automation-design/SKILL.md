---
name: automation-design
description: Design and dry-run an automation or scheduled task with least privilege, cost limits and failure handling.
---
# Automation design

## Inputs

- The task to automate, how often or on what trigger it should run, and what counts as success.
- Systems involved and the credentials the user has already configured.

## Procedure

1. **Look:** understand the manual process first (use `business-flow-analysis` when it is not already clear). Identify inputs, outputs, decisions, failure modes and who must be told about failures.
2. Choose the simplest mechanism that works:
   - A deterministic script (shell, Python, Node) when every step is rule-based. It costs no model usage.
   - A PHINs job when steps need judgment. `phins job run "<instructions>" --profile <profile> --project <dir>` runs one durable job; `--at <ISO time>` schedules a single future run. Jobs keep their permission grant and budget and report to the attention inbox.
   - A PHINs routine when judgment work must repeat on a schedule or on demand. Save it with the `routine` tool (action `draft`): a name, self-contained instructions, an optional five-field cron with an IANA time zone, and a proposed `maxCostUSD` per run (add `monthlyUSD` for a monthly cap). A draft never runs or spends. The user approves it with `phins routine approve <id>`; then each run is a normal job under the workspace's default profile, and all routines together stay within the automatic spending limit (`routines.spending_limit_usd`, default $15). Each run receives the routine's notes and the previous run's report; three failed runs in a row pause it. A run also obeys the project config's `permissions`: any action that asks for approval makes the run wait in the inbox, so list in the README which actions must be allowed for unattended runs. A run sees no MCP connector tool unless the draft names it in `mcpTools` (exact names, as `phins mcp list` prints them) and the user approves it; propose only the tools each run needs.
   - Never create OS cron, launchd or systemd entries that call the model: that is automatic spending outside the approved budget. Scheduled routines run while this project's host is up; `phins job startup` prints a service definition the user can install to keep it up.
3. Write the automation under `outputs/automation/<name>/`: the script or job instructions, a README with trigger, inputs, outputs, permissions needed, expected cost per run, and how to stop it.
4. Use least privilege: name the exact commands, folders and MCP tools the automation needs and nothing more.
5. Handle failure: bounded retries, a clear error message, no partial writes left behind, and a notification path.
6. **Check:** perform a dry run on sample or copied data, show the result, and confirm nothing outside the intended scope changed.
7. Hand the activation step to the user: they approve the routine, install the schedule or start the job after reviewing the README.

## Done means

- [ ] A dry run succeeded and its output was shown to the user.
- [ ] Permissions, cost per run and the stop procedure are documented.
- [ ] Nothing was scheduled or activated without the user's approval.

## Guard

- alone: design the automation, write files under `outputs/automation/`, run dry runs on sample data, save routine drafts.
- asks first: activating schedules or services, approving or running routines, running against live data or external systems, anything that spends money on each run.
- never: grant the automation more permissions than it needs, embed secrets in files, bypass a denied permission.
