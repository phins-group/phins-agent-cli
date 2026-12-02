# Named permission profiles

Named profiles provide validated templates, immutable policy revisions, SQLite
persistence and authenticated local management. Bind a profile to a background
job with `phins job run`, or select it through `/job` in the TUI. The
[job guide](JOB_ADMISSION.md) covers durable approvals, continuation and budgets.
Ordinary `ask`, `resume` and chat sessions retain their session permissions.
Profile revisions, per-job grants and mutable execution state are separate
records; editing a profile never changes an existing job.

## TUI workflow

Type `/profile` to open **Permission profiles**. Search by name, inspect
filesystem/process/HTTP rules and cumulative limits, then choose a pinned revision
as the workspace default. `/job` selects that exact default revision first.

The profile detail view supports cloning, renaming user/imported profiles,
archive/restore and policy revision history. Built-ins are read-only; clone one
before customizing it. Clearing a workspace default is available in the list.
Metadata updates use the same concurrency version as CLI updates; a stale edit
fails instead of overwriting a newer one. Policy revision/import/export remain
available through the CLI commands below.

## Identity and storage

SQLite is the source of truth in the selected PHINs local home. A JSON file is
an import/export document; editing it does not change a saved profile.

| Field | Purpose |
| --- | --- |
| `id` | Stable engine-generated identity; use it in references |
| `name` | Required display name for CLI and future management screens; editable and not unique |
| `description` | Editable explanation of intended use |
| `source` | Engine-assigned `builtin`, `user` or `imported`; never accepted from JSON |
| `status` | `active` or `archived`; archive preserves history |
| `version` | Optimistic concurrency token for metadata and policy updates |
| `currentRevision` | Latest policy revision, independent of the metadata version |
| Revision `digest` | SHA-256 of canonical policy content; excludes the name and description |

Renaming a profile keeps its ID, policy revision and digest. Revising its policy
creates an immutable row. A project default pins both the ID and revision, and
does not follow later edits. Defaults are scoped by project ID **and canonical
workspace directory**, including projects without Git. An archived default stays
visible but cannot resolve for new admission until restored or replaced.

Built-ins are read-only. Clone one to customize it. Shipped preset updates must
append a new revision; they cannot overwrite historical policy or move an
existing default. The digest detects policy differences; it is not a signature
or proof of trust.

## CLI workflow

From a source checkout, use `pnpm cli profile …`. The commands below use the
equivalent compiled `phins` executable. They require no model setup or inference.
They use the same authenticated project host as other local CLI operations.

```sh
phins profile list --project /absolute/project
phins profile show builtin.code-local --project /absolute/project
phins profile clone builtin.code-local --name "Project coding" --project /absolute/project
```

Copy the returned `profile.id` into subsequent commands:

```sh
phins profile rename <profile-id> --name "Code and tests" --project /absolute/project
phins profile export <profile-id> --output ./coding-profile.json --project /absolute/project
phins profile import ./coding-profile.json --project /absolute/project
```

Import without `--apply` only validates and previews the policy. To import the
reviewed policy, pass `--apply --digest <digest-from-preview>`. Every import gets
a new local ID and starts at revision 1, even if the document contains the ID of
a built-in or existing user profile. Import does not set a default or authorize
execution or inference spending. Export refuses to overwrite an existing file.

To change permissions, edit the exported JSON, read the current `profile.version`
with `profile show`, then submit that version:

```sh
phins profile revise <profile-id> --file ./coding-profile.json --expected-version 2 --project /absolute/project
phins profile history <profile-id> --project /absolute/project
phins profile default <profile-id> --revision 2 --project /absolute/project
phins profile default --project /absolute/project
phins profile archive <profile-id> --project /absolute/project
phins profile restore <profile-id> --project /absolute/project
phins profile clear-default --project /absolute/project
```

A stale `--expected-version` fails without overwriting another editor's changes.
The file's `id`, `name` and `revision` do not replace the target profile identity
when using `revise`; only its policy definition is revised. Use `rename` for
presentation metadata. All successful command output is JSON.

## Portable v1 document

```json
{
  "schemaVersion": 1,
  "id": "example.inspect",
  "name": "Inspect workspace",
  "description": "Read project files",
  "revision": 1,
  "permissions": {
    "unmatched": "request-approval",
    "rules": [
      {
        "id": "workspace-read",
        "type": "filesystem",
        "effect": "allow",
        "root": "workspace",
        "paths": ["**"],
        "access": ["read"]
      }
    ]
  },
  "execution": {
    "sandbox": "required",
    "processNetwork": "deny",
    "environment": "minimal"
  },
  "defaults": {
    "limits": {
      "maxModelCalls": 100,
      "maxEstimatedTokens": 1000000,
      "maxActiveSeconds": 1800,
      "maxElapsedSeconds": 86400,
      "maxProcessSeconds": 300
    },
    "approval": {
      "onRequired": "suspend-job",
      "requestTimeoutSeconds": 86400
    }
  }
}
```

The canonical contract is `packages/engine/src/contracts/security/profile.ts`.
Unknown fields, unsupported schema versions/rule types, duplicate rule IDs,
blank names, traversal paths and invalid limits are rejected. Input documents
are limited to 128 KiB. Logical roots are `workspace` and `scratch`; process
rules describe a program basename, exact argv and a logical cwd, not shell
expressions. Filesystem `write` includes deletion and renaming within its scope.
Job admission qualifies these rules against the available sandbox adapter and
rejects unsupported containment. A prepared grant does not start execution.

## Extension boundaries

### File and search tools

Jobs use the existing filesystem rules for `read`, `write`, `edit`, `apply_patch`,
`glob` and `grep`; no new schema version is required. Exact edits and patch
updates need both read and write access. Patch add/delete needs write access.
All patch targets are evaluated together, and any explicit denial blocks the
entire patch before mutation. Search includes only files with explicit workspace
read permission; it omits unmatched/approval-required files. An individual
`read` can request approval for a known path. See the [job tool limits and
recovery behavior](JOB_ADMISSION.md#file-edits-and-workspace-search).

### Read-only subprocesses (schema v3)

Schema v3 requires `execution.processFilesystem` to be `profile` or `read-only`.
`profile` keeps the earlier behavior: subprocesses use the profile's filesystem
permissions, narrowed by host protections and adapter support. `read-only`
prevents subprocess writes to both workspace and scratch, while direct file
tools still use their filesystem rules. It does not add file or process grants.
HTTP rules from v2 are also accepted in v3.

```json
{
  "sandbox": "required",
  "processNetwork": "deny",
  "environment": "minimal",
  "processFilesystem": "read-only"
}
```

Use this execution block in a v3 profile to edit code through file tools and
run checks without permitting check processes to modify files. The
[Node coding example](../examples/profiles/node-coding.profile.json) is a complete
template for `node --test --test-reporter=tap test/add.test.mjs`. Review its file
scope and replace the command for your project before import. The same profile
can be selected through CLI or `/job` after importing; `/profile` shows the
subprocess restriction. It requires a qualified macOS or Linux sandbox.

V1/v2 definitions, built-ins and existing pinned revisions keep their original
meaning and digest. To opt in, export a profile, change `schemaVersion` to `3`,
add the execution field and submit a new revision. Existing jobs/defaults do not
move to it automatically. Import preview names the restriction explicitly.
V1/v2 reject the new field; v3 rejects an omitted or unknown mode. SQLite stores
the versioned definition without a second configuration file or table migration.

On Linux, v3/v4 profiles with file-write grants require `processFilesystem: read-only`
when they allow commands. File edits still pass the canonical tool's path,
approval and ownership checks. V5 adds the narrower existing-file writes described
below. Commands that can direct temporary output to HOME/TMPDIR can instead opt
into disposable storage.

### Disposable process storage (schema v4, Linux)

Schema v4 keeps host files read-only and explicitly adds a private temporary
directory for each command. Use this execution block in a **v4** document:

```json
{
  "sandbox": "required",
  "processNetwork": "deny",
  "environment": "minimal",
  "processFilesystem": "read-only",
  "processTemporaryStorage": { "maxBytes": 67108864 }
}
```

The [Linux Node example](../examples/profiles/node-linux-temp.profile.json) is a
complete template. Import/revise it through the existing profile commands;
CLI preview and `/profile` display the capacity and disposal behavior. Selecting
the new revision is explicit; v1–v3 definitions and existing grants keep their
original meaning and digest. SQLite stores the new definition without a migration.

The Linux adapter creates an empty tmpfs inside the command's mount namespace.
HOME and TMPDIR both point there. Commands may create, modify, rename and delete
temporary files, including names used by tool caches. No host directory is
created or bound writable for this purpose. Each command, retry and independent
snapshot check gets a fresh directory; concurrent commands cannot see one
another's temporary files. Ordinary descendants share only their command's
directory. Exit, failure or cancellation discards its contents. File tools do
not expose or promote temporary output into the workspace or persistent scratch.

`maxBytes` must be an integer from 1 MiB to 256 MiB and limits that tmpfs mount;
it is not a total process memory/disk quota. Programs must use HOME/TMPDIR or
explicitly direct their output there: `./dist`, workspace caches and coverage
files are still read-only to subprocesses. Network, protected host resources,
coding mutation gates and snapshot isolation remain enforced. V4 requires both
fields above and cannot combine temporary storage with `processFilesystem: profile`.
Other platforms and hosts unable to create the sized mount fail preflight;
there is no writable-host fallback.

### Existing-file subprocess writes (schema v5, Linux)

Use `schemaVersion: 5` with `execution.processFilesystem: "existing-files"`
for commands that update existing files in place. The other execution fields
remain `sandbox: "required"`, `processNetwork: "deny"` and `environment: "minimal"`.
The [report profile](../examples/profiles/node-linux-existing.profile.json) grants
workspace reads, writes to `reports/result.json`, and one exact Node command.
Create the report through an approved file tool first; the command can then
truncate, overwrite or append to it. The content persists after command exit.

The engine selects files anew for each invocation, intersects scoped write
rules with read permission and host protections, and pins each regular file's
inode. Its process runner passes those descriptors directly to Bubblewrap's
`--bind-fd`; all directories remain read-only. Read rules must still use `**`.
Write-only rules can use literal paths, `*`, `**` and `?`; explicit deny rules
win. Scratch uses the same policy when it has both read and write grants.
Unmatched paths do not acquire write access through a process approval.

Commands cannot create, delete, rename or atomically replace host files. File
tools retain their own profile permissions for those operations. Protected
names and `.git` are excluded; hard-linked files are never writable mounts and
symlinks are not selected. An alias can reach an already permitted file, but
cannot make another host inode writable. Each invocation supports at most 512
writable files, a 100,000-entry selection scan and a 64 KiB generated launcher;
exceeding a bound fails closed. Narrow write rules to stay within the file and
launcher bounds; repositories beyond the metadata scan limit remain unsupported.
These bounds do not limit how many bytes a command writes to a permitted file.

This mode is useful for report generators and tools that save in place. Editors
that save by creating a temporary file and renaming it need the file-tool path
instead. There is no staged copy, automatic promotion or rollback: cancellation
and nonzero exit can leave partial content. Durable checkpoints continue to
refuse automatic replay of an uncertain process effect after host death.
Coding checks and independent snapshot verification remain read-only even with
a v5 profile. V5 cannot combine this mode with v4 temporary storage.

Import preview and `/profile` disclose the restriction. V1–v4 definitions,
digests, pinned defaults and existing jobs retain their meaning. V5 is rejected
on other platforms and on hosts whose no-op sandbox probe cannot use the needed
mount operation; there is no writable-directory fallback. As with the existing
job sandbox, this is not isolation from an adversarial concurrent host writer.

### HTTP rules (schema v2)

Schema v1 retains its original filesystem/process meaning and built-in revisions.
To add HTTP, create a new policy revision with `schemaVersion: 2` and a rule such as:

```json
{
  "id": "node-api-docs",
  "type": "http",
  "effect": "allow",
  "method": "GET",
  "origin": "https://nodejs.org",
  "pathPrefix": "/api",
  "addressSpace": "public"
}
```

The complete [Node.js documentation example](../examples/profiles/node-docs.profile.json)
can be previewed and imported using `profile import`. It is an authored template;
import does not select it, issue a grant or authorize inference spending.

An origin includes the scheme, hostname and port, with no wildcard, credentials,
path or trailing slash. A path prefix matches that path or its descendants:
`/api` matches `/api/fs.html`, not `/api-other`. Encoded paths, fragments,
ambiguous separators and non-HTTP protocols are rejected. Query parameters are
permitted and are included in the concrete request/approval. Explicit deny
rules take precedence over matching allow rules. With `unmatched: request-approval`,
an unmatched public URL can suspend for a one-action decision; use `deny` when the
listed origins and paths must be the complete allowed set.

`public` currently supports public IPv4 addresses only. DNS resolves once;
every returned IPv4 address must be public, and the connection pins one of those
addresses. Private, link-local, metadata, special-purpose and IPv6 addresses are
rejected. `loopback` requires an explicit matching allow rule with a literal
loopback IP or `localhost` origin; a public grant or one-action approval cannot
open a loopback destination. Private IPv4 scopes require the explicit v6 rules below.

The qualified tool is `webfetch`: GET only, text/HTML/JSON/XML responses up to
5 MiB, one deadline covering DNS, connection/TLS setup and response consumption,
cancellation cleanup, TLS certificate validation and
no redirect following. It sends fixed headers and inherits no authorization
header, cookies or proxy settings. Compressed responses are rejected. It does
not expose arbitrary headers, request bodies, uploads, POST or authentication.
HTTP rules do not enable subprocess networking or change model-provider
transport. With no HTTP rule, jobs do not advertise `webfetch`.

Cancellation or timeout releases the HTTP operation even if OS DNS resolution
is still pending. The OS lookup itself cannot be cancelled; its eventual result
or error is ignored, and it cannot start a connection after the operation ends.

### Internal HTTP services (schema v6)

Use `schemaVersion: 6` to allow GET requests to an internal service. The exact
origin and path still apply; `cidrs` adds a required list of 1–32 private IPv4
ranges. For example:

```json
{
  "id": "intranet-docs",
  "type": "http",
  "effect": "allow",
  "method": "GET",
  "origin": "https://docs.internal.example",
  "pathPrefix": "/guide",
  "addressSpace": "private",
  "cidrs": ["10.42.0.0/16"]
}
```

The [internal documentation profile](../examples/profiles/intranet-docs.profile.json)
is a complete template. Replace its example origin and range before importing.
CLI preview and TUI `/profile` show the ranges alongside the origin/path. Editing
a template creates a new immutable revision; existing jobs and pinned workspace
defaults retain their original grants.

Each CIDR must be canonical and wholly inside `10.0.0.0/8`, `172.16.0.0/12` or
`192.168.0.0/16`, the [RFC 1918 private IPv4 blocks](https://www.rfc-editor.org/rfc/rfc1918.html#section-3).
Use `/32` for one address. Host bits in a network prefix, duplicate/empty lists,
public ranges, loopback, link-local, shared carrier space and IPv6 are rejected.
An IP-literal origin must itself belong to one of its CIDRs.

DNS resolves once per request. Every returned IPv4 answer must belong to a CIDR
from a matching private allow rule, and the connection pins one validated IP.
One out-of-range answer rejects the entire request. Matching private rules can
combine ranges; unrelated paths cannot contribute ranges. Overlapping private
and public/loopback allow rules are rejected at import. Explicit deny rules
block the URL regardless of their address fields. A one-action approval for an
unmatched URL retains the public-only transport restriction: it cannot open an
unlisted private destination.

All existing GET restrictions remain: fixed headers, no credentials, cookies,
proxy inheritance, redirects, request bodies or authentication; normal TLS
verification and a bounded response/deadline. This does not grant subprocess
network access. An internal endpoint must already accept unauthenticated GETs
and, for HTTPS, present a certificate trusted by the runtime.

V6 requires an explicit `processFilesystem` and composes the existing `profile`,
`read-only` and `existing-files` modes. Optional disposable storage still requires
`read-only`, and the Linux-only restrictions on storage/existing-file writes stay
in force. V1–v5 definitions and digests are unchanged and reject private HTTP
rules. SQLite needs no migration; older engines reject unsupported v6 documents.

### Explicit IPv6 HTTP (schema v7)

V7 adds `addressFamily: "ipv6"` to an HTTP rule. It selects IPv6 for that URL
scope, including AAAA-only resolution. There is no fallback to IPv4. Earlier
schemas reject the field, and existing profiles keep their definitions/digests.
The pre-existing explicit `::1` loopback origin remains supported without it.

Use `public`, `loopback` or `private` with the explicit family:

```json
{
  "id": "docs-v6",
  "type": "http",
  "effect": "allow",
  "method": "GET",
  "origin": "https://docs.internal.example",
  "pathPrefix": "/guide",
  "addressSpace": "private",
  "addressFamily": "ipv6",
  "cidrs": ["fd42:1234:5678::/48"]
}
```

The complete [IPv6 internal documentation template](../examples/profiles/intranet-ipv6.profile.json)
can be imported/revised through the same profile commands. CLI preview and
`/profile` display `IPv6 only`. IPv6 private rules require 1–32 canonical ULA
CIDRs wholly inside `fc00::/7`, as defined by [RFC 4193](https://www.rfc-editor.org/rfc/rfc4193.html).
Prefixes must have no host bits and use compressed lowercase notation; `/128`
selects one host. IPv4 CIDRs cannot be mixed into an IPv6 rule. Loopback rules
require `localhost` or `[::1]` origins. Overlapping allow rules for one URL must
select the same family; use disjoint paths/origins for separate families.

Public IPv6 admits reviewed RIR allocations from the
[IANA global-unicast registry](https://www.iana.org/assignments/ipv6-unicast-address-assignments/),
checked on 2026-10-23 against its 2025-10-10 revision. Reserved/IETF protocol
space, documentation, AS112 special space and transition prefixes such as
6to4/NAT64 remain denied. Future allocations require a reviewed classifier
update. ULA, link-local, multicast, IPv4-mapped addresses and zone identifiers
cannot pass a public IPv6 grant.

Private IPv6 also denies the AWS reserved service prefix `fd00:ec2::/32` and
Google metadata endpoint `fd20:ce::254`, even if a broad ULA CIDR includes them.
Their published metadata addresses are documented by
[AWS](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/instancedata-data-retrieval.html)
and [Google Cloud](https://docs.cloud.google.com/compute/docs/metadata/querying-metadata).
This is an address restriction; the agent does not contact those services.

Every returned address must match the explicit family and space before any
connection opens. The connection pins one address while retaining the original
Host header and TLS hostname. All GET restrictions, certificate verification,
response bounds, cancellation and the DNS-to-body deadline remain effective.
Unmatched one-action approval retains the legacy public IPv4 transport; it
cannot acquire IPv6/private authority. V7 retains V6 execution-mode composition
and its OS restrictions. No storage migration is needed, and existing job grants
and workspace defaults remain pinned to their selected revisions.

### Libraries and adapters

- `security/profiles` exposes use cases and a repository port, with no UI code.
- `storage/profiles` owns transactions and immutable revision persistence.
- `transport/api/resources/profile` and `transport/host/handlers/profile` expose
  those use cases over authenticated local HTTP. The engine resolves project
  scope; request bodies cannot choose another directory or claim built-in origin.
- `transport/client/profiles` and terminal commands are presentation adapters.
  A future management screen can use the same operations and version tokens.
- `security/grants` owns immutable grant validation and policy intersection;
  `jobs/admission` resolves profiles and coordinates preflight/persistence.
  `execution/job-sandbox` owns the qualified per-job process sandbox adapter.
- `shared/private-ipv4` validates portable private ranges; `security/grants/http`
  selects only URL-matching address grants. `execution/job-http` owns resolution,
  IP pinning and bounded transport; the existing `webfetch` leaf owns permission.
- `shared/ipv6-address` owns numeric IPv6 parsing, canonical ULA CIDRs and the
  reviewed global-address classifier. It performs no DNS or network access.
- `jobs/attempt` owns durable approval checkpoints and cumulative budgets;
  `jobs/worker` coordinates execution, suspension, recovery and verification.
  `storage/job-execution` persists execution state and the action journal.
  No parallel tool registry, provider transport or extra workspace package is
  introduced.

### Runtime guidance for background jobs

Every model turn in a background job receives a short engine-generated runtime
explanation from that job's immutable grant. It distinguishes file tools from
subprocess access, existing-file writes from directory mutations, disposable
HOME/TMPDIR from persistent scratch, and HTTP tools from subprocess networking.
Coding checks are described with their stronger read-only restriction. The caps
shown are total job limits, never an estimate of remaining budget.

The explanation also tells the model to report a missing capability rather than
repeat the same denied build operation. This is guidance, not enforcement or a
guarantee that a model will comply. Existing authorization, approval suspension,
deadlines and cumulative budgets remain authoritative. Host ceilings can further
narrow the described capabilities. Foreground sessions do not receive this
job-specific explanation, and a newer profile revision cannot change an already
pinned job's explanation. No schema change or profile migration is required.

`jobs/instructions` owns this pure projection; the existing session runner adds
it to the model request. It does not inspect files, execute commands, persist
another policy, or change provider transport. The request's normal token
reservation includes this text.


### Schema v8: private Linux builds with review candidates

`execution.processFilesystem: "build-tree"` requires schema v8 and an explicit
`execution.buildTree` selection:

```json
{
  "processFilesystem": "build-tree",
  "buildTree": {
    "inputs": ["build.mjs", "input.txt"],
    "outputs": [{ "kind": "directory", "path": "out" }]
  }
}
```

The full portable example is `examples/job-build-tree/profile.json`, beside its
bounded Node build script and text input. Each exact allowed workspace process
command runs in a fresh private 8 MiB tmpfs. The engine copies explicit inputs
(up to 128 regular files, 64 KiB each, 4 MiB total and 512 entries with parents).
Existing selected output files must also be declared inputs. Commands use
relative paths; private outputs from one command do not become the next command's
inputs. This is not general package-manager/full-repository compatibility.

Read rules must allow the inputs. Write rules select collectible output targets;
workspace mutation tools are disabled for this job mode. The native Bash leaf
still checks the exact pinned command, input read permissions, host protections,
agent/delegation ceilings, live grant/lease and budgets. Selected changed outputs
require already-allowed edit ceilings after execution; denial or approval-needed
output is blocked without replay or a post-effect approval wait. Workspace import is a separate explicit worker operation. Use `job import`
with a reviewed candidate and exact selected paths for persistent edits; model
file mutations stay disabled in build-tree mode.

Preflight verifies Linux namespaces and the actual private-mount/descriptor
handshake using a trusted no-op. macOS/Windows reject this mode. The separate
`processTemporaryStorage` option cannot be combined with build-tree. An 8 MiB
mount quota is not a total memory/CPU/inode or all-temporary-mount budget.

Candidate and command completion commit atomically in SQLite. Failed commands
can retain failed evidence. Cancellation, host death, publication failure or
collection failure cannot trigger automatic re-execution of a claimed command.
No selected changes produce a completed tool result without a candidate.

These jobs complete as unverified work. Workspace/snapshot verification options
and the launcher's durable coding workflow are not qualified for build-tree.
The host must start with that coding workflow disabled for artifact jobs; changing
a CLI environment variable does not reconfigure an already-running host.
Profiles v1–v7, built-in revisions and existing grants retain their behavior.
