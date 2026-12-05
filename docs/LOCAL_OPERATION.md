# Local operation

Use `pnpm cli setup` for masked key/model setup, `pnpm tui <project>` for the TUI
and `pnpm cli ask "request" --project <project>` for a single request.
`pnpm cli --help` lists commands. `/setup` and `/models` work in the TUI.

To assess a dependency upgrade, run `phins ask --impact "Assess upgrading PACKAGE
to VERSION" --project <project>` or use `pnpm cli ask --impact` from source. This
uses the plan agent and its configured tool permissions. It checks cited file
lines against successful `read` results from the same request. If target
evidence is missing, it shows the matched current sources and marks the upgrade
impact unverified. A reported millisecond-to-second timeout example must match
the conversion. Migration proposals still require review and execution of the
planned checks. With `--format json`, read `impact.status` for the assessment
outcome and `status` for the request lifecycle.

The source launcher stores state in `.local/home`. The standalone `phins` binary
opens the TUI by default and stores its separate profile in `~/.phins-agent-cli`.
Both support `PHINS_LOCAL_HOME`. Keys are local database records, not encrypted
OS keychain entries. Existing explicit `PHINS_CONFIG`, `PHINS_CONFIG_DIR` and
test-profile overrides are preserved. See [standalone builds](BINARY_DISTRIBUTION.md).

## Configuration

Embedded local hosts can set `PHINS_AGENT_IDLE_TIMEOUT_SECONDS` on the
`agent-host` process. It defaults to 15 seconds. Set it to `0` to disable
idle shutdown. The idle window requires no live client lease, active request
or background work. Shutdown closes the listener and removes the runtime
registration while preserving the local database.

Background workflows are available through `/jobs`: approval/outcome inbox,
checkpoint recovery, explicit candidate file selection/import and separate
acceptance verification. CLI adds `job inbox`, `job recovery`, `job reconcile`,
`--verification-only`, one-shot `--at` scheduling, `job watch --notify`, and
`job startup --platform darwin|linux|win32` to print a user-service definition without
activating it. See [job operation and recovery](JOB_ADMISSION.md#attention-inbox-and-notifications)
for grant deadlines, partial results and the OS activation boundary.

Use `configs/nebius.example.json` for private configuration. Current fields are
`providers`, `agents`, `commands`, `permissions`, `attachments` and `snapshots`.
`skills` is an array of locations; sampling is under `request.body`.
Per-agent permissions are arrays of `{ "action": "edit", "resource": "*", "effect": "deny" }`.
The schema is `packages/engine/src/settings/config.ts`.

Invalid/unsupported configuration fails startup. There is no V1 migration or LSP;
use tests, compilers and linters. Custom agents use `.phins/agents/`, current
frontmatter and a prompt body. The provider example asks before writes/commands
and denies external-directory access. Review project plugins/MCP/tools first;
do not grant everything merely to finish a demonstration.

## Skill Library

Open `/skills`, or `/help` then Ctrl+S. The library lists local, built-in and
configured remote sources, including malformed and shadowed candidates. Search
matches names and sources; the Status and Source actions cycle filters. Enter
opens details with static diagnostics, metadata, the SKILL.md SHA-256, bundled
file inventory and trigger fixtures. A shadowed candidate cannot be selected as
the active skill. Existing legacy Markdown skills remain executable under their
original rules; diagnostics are advisory and do not grant or revoke permissions.
Details show the selected agent's current skill permission. Tool permissions
remain separately checked at invocation time.
Provenance distinguishes implicit project skills, personal skills in the global
config directory, and explicitly configured paths/URLs. It records the declaring
config file when available. Higher source priority wins; within one source,
later sorted file paths win, preserving the existing resolution rules.
At 110 columns or wider the library shows the list and selected skill details
side by side. Narrow terminals keep the list-to-detail navigation and restore
the search text and selection when returning.

`Reload local skills` invalidates the location's local cache. Inspection and
local reload do not fetch remote sources. `Refresh configured remote source`
downloads only a source already registered in that location. The endpoint accepts
the catalog's opaque source ID, not a new URL. Failed refresh leaves the old
catalog usable. Refreshes are serialized, cancellable and bounded to 60 seconds,
100 skills, 1,000 files per skill, 5 MiB per response and 64 MiB per source.
Complete immutable snapshots are retained so already-running tools do not lose
their resource paths. Snapshot garbage collection is not automatic.

Remote `index.json` supports the original `files: ["SKILL.md"]` and optional
digest entries `files: [{"path":"SKILL.md","sha256":"<64 hex characters>"}]`.
Every provided digest is checked. A digest verifies downloaded bytes against the
manifest; it is not an author signature or proof that a script is safe. Review
third-party scripts before running them. Inspect, validate and refresh never run
bundled code. `allowed-tools` is informational; engine permissions still apply.

For a local skill, `Propose improvement from feedback` places a review-only
request in the existing input draft. It classifies a repeated correction as a
checklist, reference or assertion change, or treats it as a one-off correction.
The draft asks for a diff and changelog, pins the expected SKILL.md fingerprint,
and requires a separate request before applying changes. It does not submit a
model request or write files by itself. After an approved edit, run
`pnpm skills:check` and relevant regression tests, then reload the library.
Trigger cases are static fixtures; this UI does not claim measured routing
accuracy and does not automatically run paid replay evaluation.

Skill management uses the existing authenticated local transport and shared
runtime codecs. The legacy `/api/skill` response remains unchanged; inspection,
reload and refresh are additive location-scoped routes. Terminal management
clients follow the existing profile/job transport pattern, without editing the
legacy generated SDK.

The feedback mechanism is covered by an isolated scripted-provider integration
test: the agent reads the skill through the normal tool path and returns a
unified diff that passes `git apply --check`; the original file remains unchanged.
This qualifies the local mechanism, not the quality of a live model's proposals.

## Windows job sandbox

Job commands on Windows run through sandbox-runtime's srt-win as a dedicated
`srt-sandbox` user with no network. Install it once with `phins sandbox install`
(one administrator prompt); `phins sandbox status` shows its state and
`phins sandbox uninstall` removes the user and its network filter. PHINs never
installs it on its own. Profiles without commands need no install.

## Connectors (MCP)

Local MCP servers connect the agent to other systems: files, databases,
business tools. Add one to the project's `.phins` config:

```sh
phins mcp add files npx -y @modelcontextprotocol/server-filesystem ./data
phins mcp add crm crm-mcp-server --env CRM_TOKEN
phins mcp list
phins mcp remove crm
```

- **Secrets:** `--env KEY` or `--env KEY=HOST_VAR` stores only a reference,
  `{env:HOST_VAR}`; the value is read from the host's environment when the
  server starts. The command refuses anything that is not an upper-case
  variable name, so a pasted token is never written to the config. You can also
  write `{env:NAME}` inside any MCP `environment` or remote `headers` value by
  hand. A server whose variable is missing does not start, and `phins mcp list`
  names the missing variable. The server receives only the variables named in
  its config, not the rest of the host environment. A host started by a
  startup definition needs those variables in that definition.
- **Status:** `phins mcp list` connects the servers and prints each one's
  status, error and registered tool names. It never prints environment or
  header values. Config changes apply when the project host restarts; it stops
  after a short idle period.
- **Sessions:** MCP tools are available in sessions and obey the config's
  `permissions` like any other tool.
- **Jobs and routines:** a job sees no MCP tool unless it was started with it,
  and a job without such a grant never starts the workspace's MCP servers.
  For a routine, name the tools with `phins routine create --mcp-tools a,b`
  (the names `phins mcp list` prints); approving the routine grants exactly
  those. A call to any other MCP tool returns an error and never reaches the
  server. MCP servers run outside the job sandbox, so grant only tools whose
  effects you accept on every run.
- **Remote servers** stay limited to the explicit config chosen by
  `PHINS_CONFIG`, with `mcp.remote_enabled: true` and `allowed_tools`.

## Display

Nebius model refresh combines account-visible IDs and public metadata. Tokens/
Context reflect reported usage; context includes input, cache, output and
reasoning. Cost is an estimated session total, not a bill. Unknown metadata shows
a dash; tiny costs show `<0.0001`. Configured rates/limits take precedence.

Session titles derive locally from the first request without an extra model call.
Manual titles persist. `/help` → Ctrl+T controls the English/Vietnamese brand line.

## Limits

The hardened coding workflow requires a qualified job sandbox: macOS Seatbelt,
Linux bubblewrap or, on Windows, srt-win after `phins sandbox install`. Windows
job commands are read-only and run one at a time per host; the programs they run
must be readable by the sandbox user (machine-wide installs). Final snapshot
tests cannot require network or writes; install dependencies first. State
isolation alone is not OS containment. CPU/memory/process-count quotas remain
unqualified.

## Optional cumulative spending guard

Setup does not create a USD allowance. Create a reviewed private policy with
`limitUSD`, `priorUSD`, `endpoint`, `model`, `inputPerMillion`, `outputPerMillion`,
`maxOutputTokens` and `maxRequestBytes`. Verify prices and retain prior charges.

```sh
bun scripts/spending.ts init /absolute/private/budget.db /absolute/private/policy.json
bun scripts/spending.ts status /absolute/private/budget.db
```

Launch with `PHINS_SPENDING_LEDGER` pointing to the ledger. Initialization refuses
an existing ledger. The guard reserves each attempt and retains uncertain charges
across restarts. It supports pinned text-only HTTP with an output cap; unknown
prices or changed endpoint/model fail closed. It does not override service billing.

## Troubleshooting

- Missing key/model: run setup and verify account availability; never paste keys
  into issues or recordings.
- Unsupported snapshot/sandbox: use the qualified Mac environment.
- Failed/stopped task: inspect tools and report the failure rather than claiming
  success from the final message.
