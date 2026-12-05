# Background jobs and permission grants

A job binds a task to one immutable profile revision, workspace and set of
limits. The local host uses the existing session executor. When permission is
needed, it saves the exact action in SQLite and releases the worker, allowing
another job to run. Approval resumes that checkpoint without resetting budgets.

This source implementation supports `read`, `glob`, `grep`, `todowrite`, `write`,
`edit`, `apply_patch`, direct-command `bash` and profile-scoped `webfetch`.
macOS supports contained process writes;
Linux supports file-tool writes with explicitly read-only subprocesses through
schema v3; v4 adds disposable HOME/TMPDIR storage, and v5 permits scoped in-place
updates to existing regular files while keeping directories read-only. Preflight checks
actual OS support.
This guide does not describe an update already published in a downloadable release.

## Run a job

Use a locally built `phins` executable, or replace `phins` with `pnpm cli` from
source. Configure a provider and model before starting execution:

```sh
phins job preflight --profile builtin.code-local --project /absolute/project
phins job run "Fix the failing tests" --name "Fix tests" \
  --profile builtin.code-local --verify tests --request-id fix-tests-001 \
  --project /absolute/project
phins job status <job-id> --project /absolute/project
phins job approvals <job-id> --project /absolute/project
phins job approve <job-id> <approval-id> --digest <reviewed-digest> \
  --project /absolute/project
phins job cancel <job-id> --reason "Task cancelled" --project /absolute/project
```

`run` returns after submission. The local host owns execution; closing the CLI
or TUI does not cancel the job. Ordinary foreground sessions retain their own
ownership behavior.

`--verify tests` selects the exact `tests` process rule in the pinned profile
(`pnpm test` in the built-in coding profile). Use comma-separated IDs for
multiple checks. `--model provider/model` pins a model at start. Commands are
literal program/argv/cwd tuples; shell chaining, redirects and expansion are
unavailable. Executables must have been pinned during admission.

For an independent check of a Git snapshot, add
`--verification-mode snapshot-read-only`. The default is `workspace`.
The selected check must use the workspace cwd and keep host files read-only:

```sh
phins job run "Review the module" --name "Module review" \
  --profile <reviewed-profile-id> --verify <read-only-check-rule-id> \
  --verification-mode snapshot-read-only --request-id module-snapshot-001 \
  --project /absolute/git-project
```

`preflight` reports support/rejection reasons without creating a job. `prepare`
saves a grant without starting a worker or calling a model:

```sh
phins profile default builtin.inspect --revision 1 --project /absolute/project
phins job prepare "Review the module" --name "Module review" \
  --request-id module-review-001 --project /absolute/project
phins job start <job-id> --project /absolute/project
phins job list --project /absolute/project
phins job show <job-id> --project /absolute/project
```

Without `--profile`, preparation uses the directory's pinned default.
`--revision` and `--digest` require `--profile`. Stable request IDs make retries
idempotent; different inputs with the same ID conflict. Start options are also
immutable. Repeated start cannot revive cancelled work or reset its limits.

## TUI workflow

Type `/job`, or choose **Start background job** in the command palette:

1. Select a profile by name and revision.
2. Enter the task.
3. Select an acceptance check in the workspace or a read-only snapshot, or
   explicit unverified completion.
4. Review the workspace, task and profile; select **Start in background**.

`/profile` manages named profiles, rules/limits, pinned workspace defaults,
clone/rename, archive/restore and revision history. `/job` selects the pinned
default revision first.

`/jobs` opens status and pending approvals. Permission review shows the concrete
tool input. **Approve once and continue** applies only to that checkpoint;
**Reject** blocks it. Details include usage, evidence count, transcript access,
cancellation and safe continuation. Policy revision/import/export remain
available through `phins profile`.

## States, approvals and recovery

Admission status (`prepared`, `revoked`, `expired`) is separate from execution:

```text
queued → running → verifying → succeeded
             │                     or completed (no checks selected)
             └→ waiting_approval → queued
                        └→ blocked / cancelled / expired
```

`succeeded` requires every selected check to exit successfully, with persisted
output digests and workspace fingerprints covering the final snapshot.
`completed` means the agent finished without selected acceptance checks.
A failed check or ambiguous interruption is `blocked` with a reason. Checks use
the same qualified leaf, permission intersection and sandbox as other processes.

### Independent snapshot checks

`snapshot-read-only` requires the complete Git project root and 1–16 allowed
workspace process rules. The engine checks snapshot availability before calling
the model. After the agent finishes, it pins the snapshot and workspace digest,
materializes a separate copy, and runs the selected checks there. The copy is
read-only; checks cannot read the original workspace or scratch. Process
networking stays denied. Programs that write caches, coverage or build output
need a compatible read-only check or the ordinary `workspace` mode.

Checks use the same durable approval checkpoints and cumulative limits. Their
approval digest includes the snapshot; changing the workspace while approval is
pending blocks continuation. Completed checks are not replayed. A passing run
stores an immutable `independentVerification` reference containing the receipt
ID, snapshot, verifier digest and workspace digest.

This is independent execution of the configured check, not an external audit.
The profile pins literal commands and executable digests. A script inside the
repository is part of the snapshot and may have been edited by the agent;
select a reviewed immutable check when the acceptance oracle must be independent
of those edits. Coding jobs also preserve the original protected verification
inputs, as described below.

### Durable coding workflow on macOS and Linux

A host launched with `PHINS_CODING_WORKFLOW=1` or `PHINS_SAFE_MODE=1` now supports
coding jobs. Set these variables before the project's local host starts;
attaching a CLI or TUI to an existing host does not replace its launcher policy.
Safe mode includes the coding discipline and retains its reviewed-tool and
protected-path constraints.

For Linux, use schema v3 with `execution.processFilesystem: "read-only"` alongside
the required filesystem write rules. The [Node coding profile](../examples/profiles/node-coding.profile.json)
is a complete template for the check below. Import/review it before running the
job. `builtin.code-local` keeps its original writable-process policy and is
therefore still rejected on Linux; selecting the explicit v3 restriction is
required. macOS supports both profiles, with coding checks always read-only.

The host requires a complete Git project root, 1–16 distinct commands in
`PHINS_ALLOWED_COMMANDS`, and `--verification-mode snapshot-read-only`.
`--verify` must select exactly the allowed workspace process rules matching
those commands. Each string must parse as a pinned program and literal arguments;
unquoted shell operators and expansion are unavailable.
For example, a profile can contain this process rule alongside its reviewed
filesystem rules:

```json
{
  "id": "tests", "type": "process", "effect": "allow",
  "command": {
    "program": "node",
    "args": ["--test", "--test-reporter=tap", "test/add.test.mjs"],
    "cwd": "workspace"
  }
}
```

With that profile already configured, start a new project host through:

```sh
PHINS_SAFE_MODE=1 \
PHINS_ALLOWED_COMMANDS='["node --test --test-reporter=tap test/add.test.mjs"]' \
PHINS_PROTECTED_PATHS='["test"]' \
PHINS_MAX_CORRECTIONS=3 \
phins job run "Fix addition and verify it" --name "Fix addition" \
  --profile <reviewed-profile-id> --verify tests \
  --verification-mode snapshot-read-only --project /absolute/git-project
```

The agent can inspect with `read`, `glob` and `grep`, plan with `todowrite`, change
files with `write`, `edit` or `apply_patch`, and run reviewed checks with `bash`.
Before a mutation it must inspect source, record a plan, and run every reviewed baseline check. A failing
baseline is valid evidence; an invented result or an unreviewed command is not.
After each mutation, all checks must pass again. Failed rounds permit only the
pinned correction allowance (0–10, default 3). Ending the conversation before
those checks pass blocks the job.

Both agent-run checks and final snapshot checks keep host files read-only,
including persistent scratch, so a test command cannot bypass the write gate.
On Linux, a schema v4 profile can give each check private, bounded HOME/TMPDIR
storage for temporary caches or output. It is discarded after each command and
cannot carry data into the final check. Programs writing into the workspace
still need their output redirected or a different check. Final checks use a
separate snapshot copy and persist the independent receipt. Ordinary jobs that
do not enable this workflow retain their selected workspace/snapshot behavior.

SQLite stores inspection/plan progress, baselines, mutation epochs, failed
rounds and correction usage in the same transaction as each tool settlement.
Approval/restart resumes this state without rerunning completed tools or
resetting the allowance. The original snapshot and workflow configuration are
immutable. Changed launcher settings, protected verification inputs or workspace
content outside recorded checkpoints block continuation. Existing uncertain
effects still require reconciliation; this workflow does not authorize replay.

`todowrite` updates only the job's bound session. It is job-local bookkeeping,
not a new filesystem/network grant; existing permission ceilings may still ask
or deny it. Foreground coding sessions retain their existing tool workflow.

### File edits and workspace search

`edit` replaces exact text in an existing file. It requires both profile read
and write access. A patch update has the same requirement; adding or deleting
a file requires write access. The engine resolves and checks **every** patch
target before reading contents or writing anything. One durable approval covers
the complete patch input and all targets. An explicit denial anywhere rejects
the whole request. Existing host, agent, origin and delegation ceilings remain
effective. No profile schema change or process grant is needed for these tools.

Patches support at most 128 add/update/delete operations and 1 MiB of patch text.
Targets must be distinct, inside the grant's roots and outside protected paths;
symlink components and moves are rejected. All updates are prepared before the
first write. A missing exact match or invalid patch context can return to the
agent for correction without recording a mutation. Immediately before the first
write, the worker durably marks the action as executing. A later failure can
leave an applied prefix; the job blocks for reconciliation and will not replay
it. Patches are sequential, without atomic rollback. Completed results are
recovered without repeating tools; read-only preparation can be repeated if a
host stops before the first write.

`glob` returns file names and `grep` returns matching lines. Both stay inside the
workspace, skip protected names, Git metadata and symlinks, and return only files
with explicit profile read permission. Unmatched files requiring approval are
omitted; use `read` on a known path for an individual approval. Search still
observes its own host/agent permission ceiling. It does not grant access to
scratch or external directories. Profile rules and the requested pattern define
the search set; repository ignore files do not hide otherwise eligible files.

Each search has a 30-second deadline, scans at most 100,000 entries, accepts at
most 1,000 eligible files and returns at most 1,000 results (default 200). Narrow
the path or pattern if a scan bound is exceeded. Glob/include patterns are
limited to 512 characters; grep regular expressions to 4,096. Grep reads regular
UTF-8 files up to 8 MiB each and 32 MiB total, skipping binary/non-UTF-8 content.
It sends only authorized bytes to a trusted `rg` executable over stdin, without
repository executable lookup, inherited credentials or automatic downloads.
Install ripgrep on the host's trusted PATH before using job grep.

### Reproduce Linux coding qualification

For approval-timeout diagnosis, the fixed fixture batch can be observed without
changing its 30-second approval waits or 180-second coding-case limits:

These are fixture polling/test deadlines, not the runtime approval expiry in
the profile.

```sh
# Run in the isolated Linux qualification image, not an installed app home.
cd /work
PHINS_TEST_CLI_BINARY=/work/dist/phins bun scripts/qualification/job-approval-repro.ts --runs 3
```

The qualification Dockerfile builds `/work/dist/phins` before switching to
`nobody`. Omit `PHINS_TEST_CLI_BINARY` to exercise source. Each run uses a fresh private
TMPDIR/home and stops on its first failure. The observer emits JSON every five
seconds with job/owner/lease state, approval decisions, the last eight action
statuses, coding progress and available cgroup CPU/memory/PID counters. It reads
SQLite in read-only mode only under its fresh fixture parent. It never dumps
environment variables, credentials, tool inputs, file content or raw DB rows.
Successful fixture parents are removed; failed parents are retained for local
inspection while their container exists. A disposable `--rm` container still
removes those files on exit, so retain stdout/stderr outside the container.

Sampling can affect timing, and resource counters do not identify an old
timeout's cause. A passing rerun is not evidence that an intermittent failure
was fixed. No automatic rerun occurs after a failed batch.

From an allowlisted source export, build the disposable test image:

```sh
docker build -f scripts/qualification/jobs-linux.Dockerfile -t phins-job-qualification .
docker run --rm --network none \
  --security-opt seccomp=unconfined --security-opt systempaths=unconfined \
  phins-job-qualification
```

The image's default command runs focused engine checks with an isolated home.
For the actual worker and standalone binary scenarios:

```sh
docker run --rm --network none \
  --security-opt seccomp=unconfined --security-opt systempaths=unconfined \
  phins-job-qualification sh -ec '
    cd /work/packages/terminal
    bun test test/integration/job-file-tools.test.ts test/integration/job-coding.test.ts test/integration/job-verification.test.ts
    PHINS_TEST_CLI_BINARY=/work/dist/phins bun test test/integration/job-file-tools.test.ts test/integration/job-coding.test.ts test/integration/job-verification.test.ts
  '
```

The outer Docker settings allow the job's own user/PID/network/mount namespaces
and fresh `/proc`; the inner sandbox still denies network and process writes.
No host mounts or privileged container are used. The fixtures provide a local
scripted provider and private state without live inference. This procedure was
qualified on Debian ARM64 in Docker Desktop; other Linux hosts must pass the
actual admission probe and their own runtime qualification.

### Permission continuation

- A request binds the job/grant, checkpoint, concrete input, permission
  decision, workspace fingerprint and expiry. Explicit profile and existing
  agent/origin/delegation denials cannot be approved away.
- `job approve` / `job deny` accept a reviewed digest. If omitted, the CLI reads
  the persisted request's digest. The TUI sends the digest it displayed.
- Pending approvals survive restart and hold no worker or open process. A host
  with only waiting jobs may exit; the next CLI/TUI attachment restarts it
  against the same SQLite state.
- Expiry, revocation, changed workspace identity/content or changed pinned
  executables invalidate continuation. Rejected/expired requests require a new
  job; `resume` does not override the decision.
- Completed tool results can be republished into the transcript without running
  the tool again. A crash after effect admission but before durable settlement
  leaves an uncertain checkpoint. `job resume` refuses it: inspect and reconcile
  the actual effects before creating new work.
- `job resume` handles blocked work only with safe checkpoints and permitted
  approvals, retaining the original grant and counters.
- Cancellation revokes admission before interrupting and joining execution.
  Pending approval cannot revive cancelled work. Process groups have a host
  lifetime pipe guardian and an independent timeout. Restart never kills an
  unrelated process by reusing a stored PID.
- Bound sessions cannot be resumed, prompted, reverted or switched through
  ordinary session operations. Continue through the job commands.

Model calls (including retries), estimated tokens, active time and the elapsed
deadline are cumulative across attempts. Waiting consumes elapsed time, but
stops charging active time after cleanup. Estimates are not provider billing
receipts; the approved live-inference spending ledger remains separate.
Host ceilings cap a job at 100 model calls, 1,000,000 estimated tokens, 1,800
active seconds, 86,400 elapsed seconds and 300 seconds per process. Profiles or
admission requests can narrow those limits.

## What the grant binds

| Field | Meaning |
| --- | --- |
| `jobID`, grant `id` | Engine-generated identities, bound one-to-one |
| `projectID`, `workspace` | Canonical directory, device and inode |
| `scratch` | Private temporary root with its own physical identity |
| `profileID`, `profileName`, `revision`, `profileDigest`, `definition` | Immutable policy snapshot and display name |
| `limits` | Profile limits narrowed by the request and host ceilings |
| `enforcement` | Qualified adapter, launcher-policy digest, executable paths/content digests |
| `issuedAt`, `expiresAt` | Original admission time and elapsed deadline |

Admission atomically rechecks the selected profile/default after preflight.
Metadata edits and policy revisions never mutate grants. Archive prevents new
use; revocation is a separate append-only operation. Execution options and
completed action inputs/results are immutable; usage cannot decrease.

## Qualified scope and current limits

- macOS and Linux preflight launch a bounded no-op sandbox probe. On Windows, profiles
  without process rules (such as `builtin.inspect`) use the `file-tools-v1` adapter:
  file tools and granted MCP tools, no shell. Profiles with process rules use
  `windows-srt-v1` (sandbox-runtime's srt-win), which needs a one-time
  `phins sandbox install` (administrator approval; PHINs never installs it itself).
  Commands run as the dedicated `srt-sandbox` user behind a WFP egress fence: they read
  only the granted roots and pinned programs, protected names inside them are denied,
  and they write nothing (profiles must be read-only, as on Linux). Sandboxed commands
  run one at a time per host, so one job's grants never reach another job's command;
  the srt-win helper is pinned in the host policy digest. Programs must be readable by
  that user (installed machine-wide). There is no unrestricted fallback.
- Linux requires Bubblewrap, ripgrep, socat and enabled user/PID/network/mount
  namespaces. The seccomp helper is supplied by the pinned sandbox-runtime
  dependency and embedded in local builds. Process profiles with filesystem
  write grants must explicitly select v3/v4 `processFilesystem: read-only` or
  v5 `processFilesystem: existing-files`. Other writable-process policies are
  rejected. Read-only profiles such as
  `builtin.inspect` remain supported with their existing definitions.
  V5 binds only explicitly writable existing regular files using inherited
  descriptors; directories remain read-only. Hidden paths can have disposable tmpfs masks.
  Existing sensitive filenames in workspace/scratch are masked before launch.
  Required OS/runtime paths are readable separately. This does not isolate a
  job from an adversarial concurrent host filesystem writer.
- Linux qualification uses Debian ARM64 in Docker Desktop with
  `seccomp=unconfined` and `systempaths=unconfined` on the **outer test container**,
  no host mounts and no container networking. The inner job sandbox retains its
  namespace and seccomp restrictions. Default Docker masking prevents its fresh
  `/proc` mount and preflight rejects that environment. Native Linux hosts and
  other architectures need their own qualification.
- Subprocesses use per-invocation OS filesystem rules, denied networking and a
  minimal environment. HOME/TMPDIR point to scratch or the separate verification
  copy; Linux v4 instead uses a fresh sized tmpfs per command (1–256 MiB).
  [Disposable storage](PERMISSION_PROFILES.md#disposable-process-storage-schema-v4-linux)
  is discarded on exit/cancellation and never copied back. Provider HTTP transport is
  separate from process networking.
- Process profiles require whole-root read patterns (`**`). V5 allows scoped
  write-only rules for existing files; earlier process modes still require
  whole-root write patterns. Narrow direct-file rules can be used without
  granting a broader subprocess.
  Required OS/runtime read paths are separate from workspace/scratch access.
- Direct file tools validate roots, protected names and canonical targets,
  rejecting symlink components. These application checks do not establish
  isolation from a hostile concurrent local filesystem writer. Process-group
  cleanup covers ordinary descendants, not deliberately detached processes.
- Jobs hold an exclusive workspace lease. Foreground sessions in one host
  retain concurrent execution through a shared lease; a job waits for the last
  foreground holder to leave. Approval waits release the job lease.
  External editors are not locked; changed content invalidates
  an approval. Fingerprints inspect up to 100,000 entries / 256 MiB, excluding
  protected credentials and Git paths. Larger workspaces fail closed.
- `webfetch` requires a schema v2 or later profile with HTTP rules. The qualified GET
  adapter checks exact origin, path prefix and resolved IP; it does not follow
  redirects or inherit credentials, cookies or proxies. Its deadline includes
  DNS, connection/TLS setup and response consumption. Cancellation/timeout ends
  the operation; late DNS results cannot open a connection. Subprocess network
  access stays denied. See [HTTP profile rules](PERMISSION_PROFILES.md#http-rules-schema-v2).
  Schema v6 adds explicit private IPv4 CIDRs for internal HTTP services, with the
  same GET, TLS, deadline and no-redirect restrictions. Public/loopback grants
  and one-action approval do not implicitly grant private-network access.
  Schema v7 explicitly selects IPv6 per URL scope, with AAAA-only resolution and
  no IPv4 fallback. Public IPv6 uses reviewed RIR allocations; private IPv6 uses
  explicit ULA CIDRs. See [IPv6 profile rules](PERMISSION_PROFILES.md#explicit-ipv6-http-schema-v7).
- A job starts the workspace's MCP connectors only when it was granted MCP tools,
  and calls only those tools (see routines below). Unqualified tools/plugins,
  additional network adapters, delegation and persistent process handles are unavailable.
  A tool extension needs leaf enforcement and recovery tests; a catalog marker
  alone cannot grant permission.
- Safe/coding jobs are qualified on macOS, Debian ARM64 Linux and Windows x64
  (`windows-srt-v1`, after `phins sandbox install`) with the durable workflow
  above. Coding checks always attenuate host file access to read-only,
  including when the profile selects v5 existing-file writes.
- Default checks run in the job workspace; snapshot mode attenuates access to
  a separate read-only copy. Results cover the selected checks, not correctness
  beyond them.

## Module boundaries

| Module | Responsibility |
| --- | --- |
| `contracts/jobs/job`, `contracts/jobs/execution` | Admission, execution, approval and evidence contracts |
| `security/profiles`, `security/grants` | Templates, immutable policy, intersection and revalidation |
| `jobs/admission`, `jobs/state` | Use cases and persistence ports |
| `jobs/worker` | Queue, lease, attempts, deadlines, cancellation and verification |
| `jobs/attempt`, `jobs/context` | Checkpoints, one-action approval and cumulative model boundary |
| `jobs/verification` | Snapshot subject, contained checks and immutable receipt references |
| `jobs/coding`, `sessions/run/coding-workflow` | Pinned checks, durable coding progress, correction gates and original protected inputs |
| `jobs/workspace`, `jobs/files`, `jobs/session-fence` | Root/content checks and bound-session enforcement |
| `jobs/search`, `workspace/search/ripgrep` | Per-file read filtering, bounded scans and trusted content-only matching through the existing search adapter |
| `execution/job-command`, `job-sandbox`, `job-process` | Literal argv, OS sandbox and process lifetime |
| `execution/job-sandbox-linux-files`, `execution/process/descriptors` | Bounded selection and pinned inode mounts; invocation-scoped descriptors through the existing process runner |
| `shared/private-ipv4`, `shared/ipv6-address`, `security/grants/http`, `execution/job-http` | Canonical ranges, explicit address families, URL-scoped grants and bounded IP-pinned GET transport |
| `sessions`, `tools` | Existing executor, canonical registry and leaf-owned permission checks |
| `storage/job-execution` | Transactional state and action journal, separate from immutable grants |
| `transport/api`, `transport/host`, `transport/client` | Authenticated local operations shared by CLI and TUI |
| `terminal/cli`, `terminal/tui` | Submission, selection, status and approval review |

Engine owns policy/execution; terminal owns presentation. Model transport does
not depend on profile/job storage. No new server/SDK package or public service is
introduced. Runtime tasks, grants, scratch and profiles are outside publication.
Only authored profile examples are portable source; runtime profiles and receipts
stay in the selected local home.

## Reproduce Linux qualification

Use the reviewed source export as the build context, without runtime stores or
private artifacts. The container uses a scripted local provider; it needs no
provider credentials or network access while tests run.

```sh
docker build -t phins-job-linux -f scripts/qualification/jobs-linux.Dockerfile .
docker run --rm --network none --cpus 2 --memory 2g --pids-limit 256 \
  --security-opt seccomp=unconfined --security-opt systempaths=unconfined \
  phins-job-linux
docker run --rm --network none --cpus 2 --memory 4g --pids-limit 512 \
  --security-opt seccomp=unconfined --security-opt systempaths=unconfined \
  --user root --workdir /work phins-job-linux sh -c \
  'pnpm build && chmod -R a+rX dist && su -s /bin/sh nobody -c "cd /work/packages/terminal && bun test test/integration/job-verification.test.ts test/integration/job-coding.test.ts && PHINS_TEST_CLI_BINARY=/work/dist/phins bun test test/integration/job-verification.test.ts test/integration/job-coding.test.ts"'
```

These outer-container settings permit the inner sandbox's namespace operations.
The image runs checks as an unprivileged user; only the build uses root to write
the container's build directory.
They are not flags for relaxing a job's policy. Windows subprocess writes, Linux subprocess
creation/deletion/renaming of host files and other Linux host configurations
remain unqualified. V5 existing-file writes use the same isolated container
setup; run `test/job-sandbox-files.test.ts` and `test/job-sandbox-linux.test.ts`
in engine, then `test/integration/job-existing-files.test.ts` in terminal.
Repeat the terminal test with `PHINS_TEST_CLI_BINARY=/work/dist/phins` after
`pnpm build`. Its fixture provider covers approval across restart, persistent
writes, cancellation of descendants and refusal to replay after host death.

### Private HTTP fixture network

Private-address requests need an opt-in fixture interface; ordinary tests skip
that case and never discover or contact services on the host LAN. Use a fresh
Docker **internal** network, a fixed private container IP and a fixture hosts
entry. No ports or host directories are exposed. If the example subnet overlaps
an existing network, choose another private subnet and update all three addresses.

```sh
network="phins-private-http-$$"
docker network create --internal --subnet 172.30.77.0/24 "$network"
trap 'docker network rm "$network"' EXIT
docker run --rm --network "$network" --ip 172.30.77.2 \
  --add-host phins-private-http.invalid:172.30.77.2 \
  --cpus 2 --memory 4g --pids-limit 512 \
  --security-opt seccomp=unconfined --security-opt systempaths=unconfined \
  -e PHINS_TEST_PRIVATE_HTTP_ADDRESS=172.30.77.2 \
  --user root --workdir /work phins-job-linux sh -ec \
  'pnpm build && chmod -R a+rX dist && su -s /bin/sh nobody -c "cd /work/packages/engine && bun test test/job-http.test.ts test/job-http-private.test.ts test/profiles.test.ts && cd /work/packages/terminal && bun test test/integration/job-private-http.test.ts && PHINS_TEST_CLI_BINARY=/work/dist/phins bun test test/integration/job-private-http.test.ts"'
```

The local provider is scripted and has no live inference credentials. This flow
checks CIDR rejection before connection, actual private-IP GETs, origin Host
preservation, no redirects/credential forwarding, grant pinning across profile
revision and host restart, duplicate approval, explicit URL denial and active
HTTP cancellation. It qualifies this local fixture setup, not arbitrary LANs,
private TLS issuers or authentication. Windows jobs have no network adapter.

For IPv6 qualification, create the internal network with both private subnets:
add `--ipv6 --subnet fd42:7068:696e::/64` to network creation, use an IPv4 subnet
that does not overlap existing Docker networks, and add `--ip6 fd42:7068:696e::2`
to the container. Add a second fixture hosts entry
`--add-host phins-private-http.invalid:fd42:7068:696e::2` and set
`-e PHINS_TEST_PRIVATE_HTTP_IPV6_ADDRESS=fd42:7068:696e::2` alongside the IPv4
fixture variable. Include `test/job-http-ipv6.test.ts` in the engine tests.
The terminal fixture then runs both IPv4 and IPv6 cases, against source and the
compiled binary. It checks pinned revisions across restart, no implicit private
authority, URL denial, redirect refusal and cancellation closing an IPv6 socket.
No host LAN interface or external service is used. Ordinary local runs retain
only the IPv6 loopback/controlled-resolver cases and skip private-interface jobs.


### Text output artifact contract (engine development)

The engine now defines a version 1 text changeset contract and a pure validator
for a future isolated Linux build tree. This is not an available process mode,
CLI command or automatic workspace import. Existing Linux directory restrictions
remain in force.

A candidate binds exact job/grant/attempt/checkpoint and input workspace digests
to the trusted worker's command result. It declares literal output files or
directories and explicit create/update/delete operations with SHA-256 and byte
counts for prior/new content. Rename uses delete plus create. UTF-8 text, BOM and
CRLF are preserved; binary content, executable-bit changes and empty directories
are unsupported. Limits are 128 KiB JSON, 16 selectors, 128 changes, 64 KiB per
blob and 256 KiB logical content total. Retention is bounded by 24 hours and the
grant expiry; persistence and lazy expiry cleanup are described below.

Validation rejects protected/ambiguous paths, overlapping selectors, mismatched
payloads, stale bindings and pinned-profile ask/deny decisions. It does not check
current durable cancellation/ownership or filesystem aliases and cannot authorize
a write. Future collection/import must perform those checks and use existing
canonical file tools. Failed command output can be evidence, never a passing
verification receipt. Candidate text remains untrusted tool data.


The internal Linux copy/collector core now has kernel fixtures using the
existing Bubblewrap wrapper. It copies explicitly selected regular files into a
private 8 MiB tmpfs, then collects declared text outputs only after process exit.
Inputs are bounded to 128 files, 64 KiB each, 4 MiB total and 512 entries including
parents. Missing, denied or structurally unsafe inputs fail; existing selected
outputs must be included as inputs. No writable host directory is mounted.

The engine verifies the namespace/mount before copying and retains a directory
descriptor through teardown. Collection uses an opaque single-use token, rejects
unsafe entries and mode changes, and returns a validated changeset without
workspace writes. The tmpfs data quota does not bound all process memory, CPU or
inode metadata. These component fixtures are separate from the admitted v8
worker workflow and source/binary recovery checks described below.


### Retained candidate review

The local CLI can now list and review candidates retained by an engine worker:

```sh
phins job artifacts <job-id> --project /absolute/workspace
phins job artifact <job-id> sha256:<candidate-digest> --project /absolute/workspace
```

The first command returns metadata only. The second returns exact before/after
UTF-8 text per changed file, preserving BOM and CRLF. Both use the authenticated,
workspace-bound local transport. There is no client endpoint to publish a
candidate. Explicit selected-file import is a worker operation described below.
Linux v8 build-tree jobs produce
candidates through the owned worker workflow described below.

SQLite stores immutable candidate metadata and bounded text payloads in one
transaction. Publishing is an internal worker operation requiring the current
owner lease, matching attempt, active grant, and a completed canonical Bash
checkpoint. Its workspace baseline and command outcome must match the candidate.
New checkpoints retain their attempt; completed legacy checkpoints stay readable
and cannot be relabelled for candidate publication.

Limits are 16 candidates per job, including retained metadata for expired
candidates, and 64 MiB of retained logical before/after bytes across jobs. Reused
content still counts per reference. Candidate payload expiry is at most 24 hours
and the grant deadline. Expired content is unavailable immediately and is deleted
lazily when artifact store operations run; immutable metadata remains. This is
logical retention, without a real-time or secure-erasure guarantee for SQLite/WAL.

Historical review remains available until candidate expiry after cancellation,
revocation or a later attempt. The response includes current job/execution state
and attempt. It is evidence review, never import permission or a verification
receipt. Failed command output retains its failure outcome. Content remains
untrusted data; review does not execute it or mutate workspace files.

Worker dispatch, atomic collector/checkpoint integration, CLI/TUI review and
source/binary collection recovery are implemented for the bounded Linux mode.
Explicit canonical-file import is available through the CLI. Reconciliation of
uncertain partial mutations remains open.
A crash before candidate persistence must not cause the command to execute again.


### Run a bounded private build (Linux, schema v8)

Build-tree jobs now dispatch through the canonical native Bash leaf. Create or
import a v8 profile with pinned input/output selections and exact process rules.
A small runnable example is included:

```sh
phins profile import examples/job-build-tree/profile.json --apply --project examples/job-build-tree
phins job run "Run node build.mjs once and report its candidate ID for review." --name "Build example" --profile example.build-tree --project examples/job-build-tree
phins job status <job-id> --project examples/job-build-tree
phins job artifacts <job-id> --project examples/job-build-tree
phins job artifact <job-id> sha256:<candidate-digest> --project examples/job-build-tree
```

The run requires an already configured model and its approved cumulative spending
ledger. Local qualification uses scripted providers and spends no inference budget.
The workspace should initially have no `out` files for this example; existing
selected outputs must be included in a revised input selection before rebuilding.

Each command starts from the host baseline and gets a private cwd/HOME/TMPDIR.
Original host roots are inaccessible; hidden paths may be disposable masks, so
a successful write to such a path is not proof of a host mutation. Only selected
private-tree changes become candidates. Host files stay unchanged, and direct
workspace mutation tools are blocked in this job mode.

The worker commits command settlement, candidate metadata/content and any job
progress in one transaction. A failure rolls the entire completion back. Restart
after commit restores the existing candidate/result; an executing checkpoint
without a completion remains uncertain and cannot be automatically replayed.
Input reads and exact command permissions are checked before execution. Output
permissions must already allow collection; a post-effect ask/deny blocks the job
without issuing an approval that would require running the command again.

Build-tree is Linux-only and uses the existing copy/output limits. It does not
combine with the durable coding launcher or independent verification options,
and never produces a passing workspace verification receipt. CLI and TUI review
are available; explicit import is described below. Wider platform/adapter
support remains separate work.

For source and standalone worker qualification inside the documented Linux image:

```sh
cd /work/packages/terminal
bun test test/integration/job-build-tree.test.ts
PHINS_TEST_CLI_BINARY=/work/dist/phins bun test test/integration/job-build-tree.test.ts
```

### Review output candidates in the TUI

Open `/jobs`, select a job, then choose **Review output candidates**. The list
shows retained candidate outcomes, attempts, file counts and availability.
Select a candidate to see its digest, creation/expiry times, current execution
and grant state, and changed files. Failed-exit candidates remain historical
evidence; review also works after grant revocation while content is retained.
Expired/purged content produces an explicit error and can be refreshed.

Select a file for a unified diff (CR and BOM are displayed as escapes), or choose **Before (escaped text)** and
**After (escaped text)** to inspect complete stored text as a JSON string.
Escapes distinguish newlines, CRLF and BOM; `File absent` differs from an empty
string. Ctrl+U / Ctrl+D scroll the review. Diff computation has a bounded
work/time budget; if exceeded, use the complete before/after views instead.
Returning to candidate details fetches current storage state again. Closing the
review does not cancel the background job. Viewing metadata and diffs is read-only.
**Select files for import** opens a separate selection screen. Toggle exact paths,
review their diffs, then review the selected list and explicitly confirm import.
The same authenticated import endpoint used by the CLI revalidates the request;
an error keeps the selection visible, without treating it as a completed import.

For build-tree profiles, the TUI offers only unverified completion and omits
unsupported verification mode fields when starting the job. Execution and
background ownership stay in the agent host.


### Explicitly import selected candidate files

After reviewing a successful Linux build-tree candidate, request exact paths:

```sh
phins job import <job-id> sha256:<candidate-digest> --paths-json '["out/report.txt"]' --project /absolute/workspace
phins job status <job-id> --project /absolute/workspace
```

The authenticated client lease is required. The request accepts only path
selection, never replacement content or an arbitrary host target. This first
version supports one immutable selection of 1–128 files per job, from its
successful current-attempt candidate after the source job has completed. Failed
commands remain evidence only. The candidate and grant must remain unexpired
and unrevoked; source workspace identity, original baseline, pinned profile and
host/executable policy must still match. Changing the selection requires a
separate job. Retrying the same request returns existing state without rerunning
completed writes or activating a blocked/cancelled import.

Import is background work owned by the existing agent worker, using the same
workspace lock, remaining active/elapsed budgets, permission ceilings, durable
approvals and cancellation. No model request is made. Only private worker
import authority enables the canonical write/delete leaves for those selected
paths. The model's build-tree mutation tools remain blocked. The leaves resolve
paths, recheck read/write permission, refuse links/protected targets and compare
expected original bytes immediately before replacing or removing a file. Create
uses exclusive creation; update/delete use the existing process-local mutation
lock with expected-byte checks. Text bytes, including BOM, CRLF, empty content
and missing final newline, are preserved. File modes and empty directories are
not imported. Renames are explicit create/delete selections. These locks
coordinate PHINs operations; hostile external filesystem races are not qualified.

Status exposes `artifactImport.paths`, `applied` and the pinned candidate/selection
digests. A completed canonical mutation and its applied-prefix progress commit
in the same short SQLite transaction. Effects are sequential, without atomic
batch rollback. A later denial, conflict, cancellation or crash can leave a
completed prefix. An executing checkpoint whose completion is missing is
uncertain even if its target appears changed: resume refuses to replay it.
Inspect status/checkpoints and workspace contents using the recovery workflow
below. Do not use a new request to bypass uncertainty. Cancellation revokes this job's grant; applied
files remain on disk. Import finishes unverified and grants no passing receipt.

When every selected file is applied and the import is completed, the job detail
screen offers **Verify imported workspace**. Choose a workspace profile and an
allowed acceptance check, review its command and mode, and confirm a separate
verification-only job. It runs the canonical process tool without a model turn
or a configured inference provider. Build-tree profiles cannot run workspace
verification. The new job owns its own grant, cumulative usage and evidence;
the import job stays unverified. A later workspace change invalidates the scope
of an earlier result. CLI equivalent:

```sh
phins job run 'Verify imported workspace' --name 'Acceptance checks' --profile builtin.code-local --verify tests --verification-only --project /absolute/workspace
```

### Attention inbox and notifications

Open `/jobs` → **Approval and outcome inbox**, or `phins job inbox --project
/absolute/workspace`. It lists the current unread approval wait, blocked state
or terminal outcome per job, rather than an event history. Review a job to act
on its exact pending approvals. **Mark this update as read** acknowledges only
the displayed digest; it does not approve actions or resume work. Acknowledgment
survives host restart. A new outcome or approval creates a new digest; stale
acknowledgments cannot hide it. Heartbeats do not create duplicate notices.

The attached TUI displays job attention and uses its existing notification
preferences. For attention while the TUI is closed, run:

```sh
phins job watch --project /absolute/workspace --notify
```

The watcher keeps an authenticated client lease, reconnects through the existing
project startup lock after host loss, and prints structured notices. Optional
desktop notifications use macOS `osascript` or Linux `notify-send` with literal
arguments, a timeout and no tool inputs or credentials. Desktop availability or
permission failures leave the durable inbox intact. Notifications repeat after
watcher restart until acknowledged; delivery is not an exactly-once OS service.
Ctrl+C/SIGTERM stops watching with the CLI's interrupt exit code (130), without
cancelling admitted jobs. No watcher prepares jobs, approves requests or renews
grants.

### Recovery and explicit reconciliation

For a blocked job, choose **Review recovery checkpoints**. Inspect each pending,
executing or completed checkpoint and its exact tool input. Safe continuation
is offered only with no current owner, no executing checkpoint, and all durable
approvals allowed; the worker rechecks admission, workspace and budgets when
continuing. An executing checkpoint remains uncertain even if the file looks
correct. Inspect actual workspace/external effects before replacement work.

**Record reconciliation and end job** requires a separate confirmation. It
records the reviewed digest and uncertain checkpoint IDs, retains the actual
effects and evidence, ends the job and revokes its grant. It does not certify
whether an uncertain command succeeded, reset a checkpoint, replay an effect,
roll back files or create replacement work. CLI supports a review note:

```sh
phins job recovery JOB_ID --project /absolute/workspace
phins job reconcile JOB_ID --digest REVIEW_DIGEST --note 'Observed effects and decision to retain them' --project /absolute/workspace
```

Concurrent/stale reviews and live worker ownership are rejected. Repeating the
same reconciliation request is idempotent. The record and terminal transition
precede revocation, so a crash cannot reopen execution; the same request can
finish revocation after restart. Existing checkpoint settlements remain immutable.

### One-shot scheduler and OS startup

`job run` and `job start` accept `--at` with an ISO timestamp containing `Z` or
an explicit UTC offset. The immutable execution options include `notBefore`.
Before that time the job stays queued, holds no workspace lock and makes no
model calls. Once due, the normal worker admits at most one owned attempt. The
original grant, model/process budgets and deadline still apply; the scheduled
time must precede that deadline. Cancellation before the due time revokes the
job. Retrying start cannot change the timestamp or reset usage.

The host stays available for queued schedules while the computer runs. After
sleep or a host restart, an overdue job runs only if its grant is still valid;
expired jobs do not run. Recovery of a crashed in-flight attempt still blocks
on uncertain effects. The one-shot scheduler itself has no implicit grant
renewal, automatic spending authority or wake-from-sleep facility; recurring
work uses routines below.

`phins job startup --platform darwin --project /absolute/workspace` prints a
launchd user-agent plist. `--platform linux` prints a systemd user-service unit.
`--platform win32` prints a Task Scheduler task (logon trigger, least privilege,
restart on failure) to import with `Register-ScheduledTask -Xml`; it has no
`--notify`, and with environment settings its paths and values cannot contain
`" % ! ^ & | < >`.
Add `--notify` to enable desktop notices. Export does not install, enable, start
or register a service. Review and save the printed artifact before separately
activating it through the OS's user-service manager. launchd starts at user login;
systemd needs a running user manager. Neither promises execution while powered off.

Definitions pin absolute executable/entry/project paths and the active local
profile/configuration paths, plus PATH and selected runtime switches. XML and
unit arguments are escaped without shell evaluation. API keys and arbitrary
environment variables are never exported; configure credentials in the selected
local profile separately. A moved source checkout/binary requires regeneration.
Stopping the watcher/service does not revoke jobs already owned by the host.

The launchd user-agent definition sets per-process file-descriptor limits to
8192 soft / 65536 hard. The macOS default of 256 can make the compiled runtime
exit before the watcher starts. These settings apply to this user service and
its children; they do not change global launchd limits or sysctl values. Check
the service's private stderr log if it repeatedly exits before registering a host.

The watcher does not set the project as its launchd working directory. The
absolute `--project` argument still pins its scope, and the agent host sets its
own project working directory after validating that path. If a project is
temporarily unavailable, the watcher retries without starting a host or model
request. The watcher executable itself must still be available to launchd.

### Routines (recurring work)

A routine is natural-language work that repeats on a schedule or runs on
demand. Each run prepares and starts one ordinary job under the routine's pinned
profile (or the workspace default), so grants, sandboxing, recovery and the
attention inbox are those of jobs. There is no second execution loop.

```sh
phins routine create "Summarise yesterday's orders into outputs/daily.md" \
  --name "Daily orders" --cron "0 8 * * 1-5" --timezone Asia/Ho_Chi_Minh --max-cost 0.30
phins routine approve <routine-id>            # optional --max-cost / --monthly overrides
phins routine run <routine-id>                # one run now, same budget rules
phins routine list | show <id> | history <id>
phins routine pause <id> --reason "..." | resume <id> | archive <id>
phins routine notes <id> "Context every run should receive"
```

- **Approval:** `create` and the agent's `routine` tool only save a draft, which
  never runs or spends. Only `phins routine approve` activates a routine.
- **Budgets:** every run carries an estimated per-run cost cap (`--max-cost`,
  from catalog prices; models without prices refuse to run). An optional
  `--monthly` cap skips runs once used up. All routines together stay within
  `routines.spending_limit_usd` (default 15 USD), captured at approval and
  counted from settled run costs plus the reservation of any open run. A run
  that would exceed it is not started and the routine pauses.
- **Schedule:** five-field cron in an IANA time zone. Missed slots, for
  example while the computer slept, are skipped and never replayed in bulk.
  A slot that finds the previous run still open is skipped, so runs never overlap.
- **Unattended permissions:** a run is limited by both the pinned profile and
  the workspace config's `permissions`. When the config asks for an action (the
  Nebius preset asks for everything except read, glob and grep), the run waits
  in the attention inbox, and later slots are skipped until it finishes. For
  unattended runs, allow exactly the actions the routine needs in the project
  config, and keep `external_directory` denied.
- **MCP tools:** a run sees only the MCP tools named by `--mcp-tools` at
  creation and granted by approval; see
  [Connectors (MCP)](LOCAL_OPERATION.md#connectors-mcp). These servers run
  outside the job sandbox.
- **Self-operation:** each run's task contains the instructions, the routine's
  notes and the previous run's final report, marked as data. Three failed or
  blocked runs in a row pause the routine with the last reason.
- **Host:** routines run while this project's host is up; an active scheduled
  routine keeps it up. Use `phins job watch` or the `phins job startup`
  definition (`--platform darwin|linux|win32`; Windows uses Task Scheduler and
  has no `--notify`) to keep it running.
- **Not yet:** an HTTP webhook trigger (the host port changes on every start, so
  a stable local endpoint needs its own design) and a TUI routine screen.
