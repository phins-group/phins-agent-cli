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

Background workflows are available through `/jobs`: approval/outcome inbox,
checkpoint recovery, explicit candidate file selection/import and separate
acceptance verification. CLI adds `job inbox`, `job recovery`, `job reconcile`,
`--verification-only`, one-shot `--at` scheduling, `job watch --notify`, and
`job startup --platform darwin|linux` to print a user-service definition without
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

## Display

Nebius model refresh combines account-visible IDs and public metadata. Tokens/
Context reflect reported usage; context includes input, cache, output and
reasoning. Cost is an estimated session total, not a bill. Unknown metadata shows
a dash; tiny costs show `<0.0001`. Configured rates/limits take precedence.

Session titles derive locally from the first request without an extra model call.
Manual titles persist. `/help` → Ctrl+T controls the English/Vietnamese brand line.

## Reviewed demo and limits

Follow [JUDGING_GUIDE.md](JUDGING_GUIDE.md). `pnpm demo:setup` stores its key/profile
under `.local/demo-ms-pr111/state`, separate from ordinary setup. The demo ignores project config,
requires a native macOS sandbox, protects its oracle and limits commands/correction.
Final snapshot tests cannot require network or writes; install dependencies first.
State isolation alone is not OS containment. CPU/memory/process-count quotas and
other platforms remain unqualified.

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
- Existing demo: preparation refuses overwrite. Use another source extraction
  for a fresh trial; preserve previous evidence.
- Failed initial tests: expected before repairing the historical input.
- Unsupported snapshot/sandbox: use the qualified Mac environment.
- Failed/stopped task: inspect tools and report the failure rather than claiming
  success from the final message.
