# PHINs Agent — Quick Start

**From Ideas to Impact.** PHINs Agent is a terminal-native general AI agent: it codes, analyses data, maps business flows and runs automations through approved tools in your workspace.

[Download v0.2.0](https://github.com/phins-group/phins-agent-cli/releases/tag/v0.2.0) · [Source code](https://github.com/phins-group/phins-agent-cli) · [Supported providers](../configs/providers.json)

> **Before you start:** You need an API key for a supported provider with available credits; the default is [Nebius Token Factory](https://tokenfactory.nebius.com/). Running the agent requires no Docker, npm installation, or local GPU. Setup takes around five minutes; model execution may take longer and incur charges.

## 1. Install and launch

Copy **one command** for your operating system. The installer selects the appropriate v0.2.0 build, checks its SHA-256 checksum, and starts the TUI. You can [review the installer source](https://github.com/phins-group/phins-agent-cli) before running it.

### macOS — Apple Silicon (M1/M2/M3/M4) or Intel

macOS 13+:

```sh
phins_installer="$(curl -fsSL https://raw.githubusercontent.com/phins-group/phins-agent-cli/main/install.sh)" && sh -c "$phins_installer" && "$HOME/.local/bin/phins"
```

### Linux — x64 or ARM64

Requires glibc 2.30+, `curl`, `tar`, and a SHA-256 utility (`sha256sum` or
`shasum`). Alpine/musl is not supported. If `curl` is missing on Ubuntu/Debian,
install it first:

```sh
sudo apt-get update && sudo apt-get install -y curl
```

On other distributions, install `curl` with your distribution's package manager.
Then install and launch PHINs Agent:

```sh
phins_installer="$(curl -fsSL https://raw.githubusercontent.com/phins-group/phins-agent-cli/main/install.sh)" && sh -c "$phins_installer" && "$HOME/.local/bin/phins"
```

The command stops if downloading or running the installer fails. The system
package command above may require administrator privileges; the PHINs installer
itself installs only for your user.

### Windows — x64

Windows 10 (1809+) or Windows 11. Use **Windows PowerShell 5.1** (included with
Windows) or **PowerShell 7** in Windows Terminal:

The installer checks for a 64-bit OS and verifies that the x64 executable runs.
Windows ARM64 TUI emulation is not qualified.

```powershell
irm https://raw.githubusercontent.com/phins-group/phins-agent-cli/main/install.ps1 | iex; if ($?) { & "$env:LOCALAPPDATA\PHINsAgent\bin\phins.cmd" }
```

**You should see:** PHINs Agent open with a **Ready** status. The installation does not require administrator privileges.

**Open an existing project later:**

macOS / Linux:

```sh
"$HOME/.local/bin/phins" "/path/to/your/project"
```

Windows PowerShell:

```powershell
& "$env:LOCALAPPDATA\PHINsAgent\bin\phins.cmd" "C:\path\to\your\project"
```

Replace the example with an existing project folder. Omit the path to start without specifying a project. Prefer a [manual download](https://github.com/phins-group/phins-agent-cli/releases/tag/v0.2.0)? Extract the full archive and run `./phins` (macOS/Linux) or `.\phins.exe` (Windows) from its folder.

## 2. Connect a provider

1. [Sign in to Nebius Token Factory](https://tokenfactory.nebius.com/) and create an API key under **API keys** ([official instructions](https://docs.tokenfactory.nebius.com/api-reference/introduction#authentication)).
2. In PHINs Agent, type **`/setup`**.
3. Select **Nebius Token Factory**, enter the API key, and keep the recommended model, **MiniMax M3** (`MiniMaxAI/MiniMax-M3`).
4. Submit a task to confirm inference works. Saving a model selection alone does not verify access.

To use another provider, copy its block from [`configs/providers.json`](../configs/providers.json) into your config and set `model` to `<provider>/<model>`.

**Keep your API key private.** Inference requires available credits and may incur charges.

## 3. Try a first task

Open a project you trust and describe the outcome you want, for example:

- "Find why the tests fail and fix it; run the tests before and after."
- "Analyse `data/sales.xlsx` and write a monthly summary report to `outputs/`."
- "Map our order-approval process from `docs/process.md` as a Mermaid flow and name the biggest bottleneck."

The agent loads the matching skill, plans, and asks before actions that need approval. Approve only what you expect. For demos with answers you can check, see [everyday work](GENERAL_AGENT.md).

## 4. Check the result

Review the changed files and, for code, rerun the project's tests yourself. Model behavior can vary, so rely on your own checks rather than solely on the agent's summary. `/sessions` reopens earlier work, and each session records its tool actions, usage and estimated cost.

## Troubleshooting

| Issue | What to do |
| --- | --- |
| `curl: command not found` | Install `curl` first using the Linux instructions above, then rerun installation. The app has not been installed by this failed download. |
| API key rejected (401/403) | Reopen `/setup`; verify your key and provider access. |
| Model request fails | Check model access, remaining credits, connectivity, and rate limits. |
| App does not start | Confirm your OS/CPU is supported. For manual installation, extract the full archive. On macOS, review **Privacy & Security** if prompted. |
| Agent stops early | Review permissions, run budget, credits, and independent test results. |

## Uninstall completely

Close PHINs Agent, then run **`uninstall --all`** for your operating system.

macOS / Linux:

```sh
"$HOME/.local/bin/phins" uninstall --all
```

Windows PowerShell:

```powershell
& "$env:LOCALAPPDATA\PHINsAgent\bin\phins.cmd" uninstall --all
```

**Warning:** After confirmation, `--all` removes the managed release and default PHINs Agent profile, including saved API keys, configuration, sessions, cache, and logs. External projects and certain custom or modified files are preserved; see the removal summary before confirming.

---

[GitHub Release](https://github.com/phins-group/phins-agent-cli/releases/tag/v0.2.0) · [Supported providers](../configs/providers.json) · [Nebius documentation](https://docs.tokenfactory.nebius.com/quickstart)
