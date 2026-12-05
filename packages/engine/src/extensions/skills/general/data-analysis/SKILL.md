---
name: data-analysis
description: Analyse CSV, Excel, JSON, SQLite or log data with a reproducible script and report verified findings and charts.
---
# Data analysis

## Inputs

- The question to answer and the data files, folder or database to use.
- Any definitions the user gives (metric formulas, time ranges, filters).

## Procedure

1. **Look:** list the candidate data sources. For each one, read the header and a small sample, then record row count, columns, types, units, time range and obvious quality problems (missing values, duplicates, mixed formats, outliers).
2. Turn the request into explicit questions and metric definitions. When a definition is ambiguous and changes the answer, ask once; otherwise state the assumption.
3. Write the analysis as a script under `outputs/` (Python with the standard library, pandas or DuckDB when available; otherwise Node or SQL). The script reads the original data read-only, computes every reported number and writes results to `outputs/` (CSV/JSON tables, PNG or SVG charts).
4. Run the script with `bash`. When the standard library is not enough and the `python_env` tool is available, call it with `install` and the smallest package list the analysis needs (the user approves; downloads are hash-verified), then run the script with the interpreter it reports. Without that tool, report exactly what is missing and continue with what is installed.
5. Interpret the results: answer each question, note effect sizes rather than only direction, and separate correlation from causation.
6. **Check:** re-run the script from a clean state and confirm the numbers match what you report. Cross-check at least one key figure by an independent method (a second query, a manual count on a sample, or the `verifier` subagent).
7. Report with the `report-writing` skill when the user wants a document; otherwise answer directly with the key numbers, the script path and the output files.

## Done means

- [ ] Every reported number is produced by a saved script under `outputs/`.
- [ ] Data quality issues and assumptions that affect the answer are stated.
- [ ] Key figures were re-computed or independently cross-checked.

## Guard

- alone: read the selected data, write scripts and results under `outputs/`, run local analysis commands the session permits.
- asks first: installing packages, downloading external data, modifying or deleting source data, sending data to any external service.
- never: fabricate or round away numbers to fit a story, print secrets or personal data beyond what the question needs, overwrite the original dataset.
