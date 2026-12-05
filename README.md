# PHINs Agent

<img src="packages/terminal/src/tui/assets/phins-logo.png" alt="PHINs Agent logo" width="480">

> **From Ideas to Impact**

**PHINs Agent** is a terminal-native general AI agent. It writes and fixes code, analyses data, maps business flows, designs and runs automations, and operates processes, through approved tools in your own workspace. Its CLI and TUI share an engine with resumable sessions, inspectable actions and a spending cap.

**[Quick Start](docs/QUICKSTART.md)** · **[Download v0.2.0](https://github.com/phins-group/phins-agent-cli/releases/tag/v0.2.0)** · **[Supported providers](configs/providers.json)**

## Try it in your terminal

Download a standalone build for your platform. **No Docker, local GPU, or Bun/pnpm installation is needed to run the binary.**

The [one-command installation](docs/QUICKSTART.md#1-install-and-launch) detects your OS/CPU, verifies checksums and then opens the TUI. macOS/Linux use `install.sh`; Windows has a native PowerShell command. Direct downloads are also available below.

| Platform | Download |
| --- | --- |
| macOS — Apple Silicon (M1/M2/M3/M4) | [ARM64 build](https://github.com/phins-group/phins-agent-cli/releases/download/v0.2.0/phins-0.2.0-local-darwin-arm64.tar.gz) |
| macOS — Intel | [x64 build](https://github.com/phins-group/phins-agent-cli/releases/download/v0.2.0/phins-0.2.0-local-darwin-x64.tar.gz) |
| Linux | [x64](https://github.com/phins-group/phins-agent-cli/releases/download/v0.2.0/phins-0.2.0-local-linux-x64.tar.gz) · [ARM64](https://github.com/phins-group/phins-agent-cli/releases/download/v0.2.0/phins-0.2.0-local-linux-arm64.tar.gz) |
| Windows | [x64 ZIP](https://github.com/phins-group/phins-agent-cli/releases/download/v0.2.0/phins-0.2.0-local-windows-x64.zip) |

**Requirements:** a terminal, internet access, and an API key for a supported provider with available credits (or a local Ollama model). Supported OS versions and limitations are documented in the [Quick Start](docs/QUICKSTART.md).

Automatic installation on macOS/Linux also needs `curl`, `tar`, and a SHA-256
utility. The [Linux instructions](docs/QUICKSTART.md#linux--x64-or-arm64) explain
how to install `curl` if it is missing.

From the extracted build folder, launch PHINs Agent against a project you trust:

```sh
./phins "/path/to/your/reviewed/project"  # macOS / Linux
```

```powershell
.\phins.exe "C:\path\to\your\reviewed\project" # Windows PowerShell
```

Run `./phins` (or `.\phins.exe`) without a path to open normally, then enter `/setup` to save an API key and pick a model. For download and extract commands, use the [platform-specific Quick Start](docs/QUICKSTART.md).

## Providers and models

PHINs Agent talks to any provider that speaks OpenAI Chat Completions, the OpenAI Responses API or Anthropic Messages. [`configs/providers.json`](configs/providers.json) lists ready-to-copy blocks for Nebius, OpenAI, OpenRouter, DeepSeek, Mistral, xAI, Groq, Together, Fireworks, Gemini and Ollama. It gives each provider's verification status and prices.

The default is **MiniMax M3 on Nebius Token Factory**, chosen from a strict scenario comparison of nine Nebius models. Helper work uses cheaper models: search subagents use GPT-OSS 120B and history summaries use DeepSeek V4.1 Flash. Change them under `model` and `agents` in your config. No model weights are bundled; inference runs at the provider you choose.

## What makes PHINs Agent useful

- **General tasks, not only code:** Built-in skills guide data analysis, business-flow analysis, automation design, report writing and coding. See [everyday work](docs/GENERAL_AGENT.md) and the checkable demos in [`examples/general`](examples/general).
- **Actionable agent:** Plan, read/search/edit files, run commands and install Python packages (hash-locked, with approval) subject to permissions.
- **Test-driven correction:** Use failing test results for bounded follow-up changes; a verifier subagent can check the work.
- **Project memory:** Preferences and conventions saved in `.phins/memory/` carry into later sessions.
- **Connectors:** Local MCP servers with secrets kept as environment references (`phins mcp add|list|remove`); jobs and routines see only the MCP tools they were granted (see [Connectors](docs/LOCAL_OPERATION.md#connectors-mcp)).
- **Routines:** Recurring work on a cron schedule, run as background jobs inside an approved per-run, monthly and total budget (`phins routine`; see the [job guide](docs/JOB_ADMISSION.md#routines-recurring-work)).
- **Low cost by design:** Prompt caching, compaction with a cheaper model, pruning of old tool output and a per-run cost cap.
- **Reviewable output:** Inspect tool results, patches, sessions, usage, and estimated costs.
- **CLI + TUI:** Work in a terminal rather than switching to a hosted web interface.

```text
CLI / TUI → agent engine → selected context → model provider
     ↑                                            ↓
verification ← tests ← approved edits/tools ← model decisions
```

`packages/engine` manages agent workflows, providers, storage, and authenticated local transport. `packages/terminal` provides the CLI and Solid/OpenTUI interface. Primary technologies include TypeScript, Bun, Effect, and SQLite. See [Architecture](docs/ARCHITECTURE.md).

## Our Vision

We envision an AI-assisted engineering ecosystem that helps teams turn business
requirements into system designs, database schemas, working applications,
verified deployments, and continuously improving business processes.

This edition is a local CLI/TUI agent for coding, data, business-flow and
automation work. The diagram below illustrates our longer-term vision across CLI,
desktop, and web experiences, extending agent assistance to architecture, data
modeling, business workflows, and operations.

![PHINs Agent ecosystem vision](docs/our-vision.png)

## Run from source (developers)

Source workflow qualified on **macOS ARM64**. Install Node.js 22+, Bun 1.3.12+, pnpm 10.26.0 and Git, then run:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm cli --help
pnpm cli setup
pnpm tui /absolute/path/to/your/reviewed/project
```

For one request:

```sh
pnpm cli ask "Inspect this repository and explain its test command" --project /absolute/path/to/project
```

The release CLI also supports `phins uninstall`; `--all` additionally removes the default profile after confirmation. See [Uninstall](docs/QUICKSTART.md#uninstall).

Inside TUI: `/models`, `/new`, `/sessions`, `/compact`, `/setup`, `/help`, `/exit`.
`/profile` manages permission profiles and pinned workspace defaults; `/job`
starts background work and `/jobs` reviews status and approvals. See the
[profile guide](docs/PERMISSION_PROFILES.md) and [job guide](docs/JOB_ADMISSION.md)
for the local source scope, qualified macOS/Linux environments and OS requirements.

Credentials are stored locally, **not in an encrypted OS keychain**. Source runs isolate state beneath `.local/home` (overridable using `PHINS_LOCAL_HOME`). Keep credentials outside the project under review.

## Build and tests

```sh
pnpm source:check
pnpm check
pnpm test
pnpm build
pnpm test:coding
```

The local build generates `dist/phins` or `dist/phins.exe`. `pnpm build:all` targets macOS ARM64/x64, Linux ARM64/x64 and Windows x64. macOS binaries are ad-hoc signed, not notarized. Scripted-provider tests are distinct from real model evaluations.

**Known limits:** The hardened coding workflow is qualified on macOS, Debian ARM64 Linux and Windows x64; Linux and Windows job subprocesses are read-only, and Windows job commands need a one-time `phins sandbox install`. See the [job guide](docs/JOB_ADMISSION.md) for the exact environment and tool scope. Broad task success and CPU/memory quotas remain unqualified. Independent final verification requires tests that run without network access or filesystem writes. API inference consumes provider credits; application spending indicators are not provider billing caps. See [Local Operation](docs/LOCAL_OPERATION.md).

## License and third-party notices

PHINs contributions: Copyright 2026 Duy Huynh, **[Apache-2.0](LICENSE)**. Inherited MIT-licensed code retains its terms: [NOTICE](NOTICE), [Provenance](PROVENANCE.md), [Third-party licenses](THIRD_PARTY.md). `Apache-2.0 AND MIT` does not mean users may choose either license for every file. Respect applicable attribution and trademark rights.
