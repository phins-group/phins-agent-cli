# Release notes

## 0.2.0 (2026-12-05)

PHINs Agent becomes a general agent: data analysis, business-flow analysis,
automation and coding, with Windows on par with macOS.

- **General agent `phins` by default** with built-in skills for data analysis,
  business-flow analysis, automation design, report writing, connecting services
  and writing skills. The `build` coding agent stays unchanged for Orbit.
- **Project memory** in `.phins/memory/`, read at the start of later sessions.
- **Python packages with approval:** `python_env` installs an approved, exact
  list as hash-locked wheels into `.phins/python` through uv.
- **Routines:** recurring work on a cron schedule as budgeted background jobs
  (`phins routine`), with per-run, monthly and total caps (15 USD by default).
- **Connectors (MCP):** `phins mcp add|list|remove`; secrets are stored only as
  environment references; jobs and routines call only the MCP tools they were granted.
- **Lower cost:** provider catalog for 11 providers with prices; default model
  MiniMax M3 with cheaper helper models; prompt caching and compaction tuning.
- **Windows:**
  - Background jobs. Profiles without commands use file tools. Commands run in
    an offline sandbox user via sandbox-runtime's srt-win, installed once by the
    user with `phins sandbox install` (one administrator prompt).
  - Durable coding jobs with snapshot verification.
  - Task Scheduler startup definitions (`phins job startup --platform win32`).
  - A full Windows test suite in CI.
- **Demos you can check:** `examples/general`, with oracle answers and a scoring rubric.
- Fixes: Gemini thought signatures on OpenAI-compatible tool calls, gpt-oss
  continuation deltas, malformed tool JSON, a race when a project host shuts
  down, and routine runs settled before their job started.

Known limits:
- Windows and Linux job commands are read-only. Windows commands run one at a
  time per host and need programs readable by the sandbox user.
- `job watch --notify` is not available on Windows.
- Live model quality on the demos has not been measured yet.
- Binary releases do not include srt-win.exe. On Windows, the downloaded binary
  runs jobs without commands; sandboxed job commands and durable coding jobs
  need PHINs run from source.
