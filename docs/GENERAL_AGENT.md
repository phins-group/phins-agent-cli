# Using PHINs Agent for everyday work

PHINs Agent starts with the general agent `phins`. It works inside the folder you
open, on four kinds of work, and asks before anything it was not allowed to do.
Each section names the demo in [`examples/general`](../examples/general) that
shows it end to end, with a way to check the result.

| Work | Ask for | Demo and check |
| --- | --- | --- |
| Data analysis | Figures, comparisons, data-quality findings and a short report from CSV, Excel or JSON | [data-analysis](../examples/general/data-analysis): figures must match `expected.json` |
| Business-flow analysis | A cited as-is diagram, bottlenecks with numbers, prioritised improvements | [business-flow](../examples/general/business-flow): score with `rubric.md` |
| Automation | A routine that repeats work on a schedule, within a budget | [routine](../examples/general/routine): run history and the digest it keeps |
| Coding | Fix, change or review code, with tests run before and after | [coding](../examples/general/coding): tests pass, only the source changes |

## How it works

- **Skills first.** For specialised work the agent loads a built-in skill
  (`data-analysis`, `business-flow-analysis`, `automation-design`,
  `report-writing`, `connect-service`, `skill-authoring`) and follows its
  procedure and checklist. Project skills in `.phins/skills/` work the same way.
- **Results you can re-run.** Analysis scripts and reports go under `outputs/`.
  Every figure should come from a file or a computation the agent ran, with its
  source named.
- **Python packages need your approval.** When the standard library is not
  enough, `python_env` shows the exact package list and installs only after you
  approve it: hash-locked wheels in `.phins/python`, created with
  [uv](https://docs.astral.sh/uv/).
- **Project memory.** Preferences and decisions worth keeping go to
  `.phins/memory/`, one short file each, indexed by `MEMORY.md`, and are read at
  the start of later sessions. Secrets never go there.
- **Connectors.** `phins mcp add` connects local MCP servers (files, databases,
  business tools); secrets stay in environment variables. See
  [Connectors](LOCAL_OPERATION.md#connectors-mcp).

## Safety and cost

- The default configuration allows reading and asks before edits and commands.
  Allow more only for the actions a task needs, in the project's `phins.json`.
- Background jobs and routines run under a permission profile; their commands
  run in an OS sandbox (macOS, Linux, or Windows after a one-time
  `phins sandbox install`). See [Job admission](JOB_ADMISSION.md).
- Routines never spend before `phins routine approve`. Each run has a cost cap,
  and all routines together stay within `routines.spending_limit_usd`
  (15 USD by default). Costs are estimates from catalog prices, not provider bills.
- Model choice and prices: [providers and models](../README.md#providers-and-models).
