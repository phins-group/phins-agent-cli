---
name: report-writing
description: Write a sourced report, brief or summary from completed analysis into outputs/.
---
# Report writing

## Inputs

- The findings, data outputs and sources produced by earlier work.
- The audience and the decision the report supports, if the user stated them.

## Procedure

1. **Look:** gather the results, scripts, charts and sources that the report will rely on. Do not introduce numbers that are not in them.
2. Structure the report: title; a summary of three to five sentences stating the answer; key findings with figures; method and data sources; limitations and open questions; recommended next steps when the user asked for them.
3. Write in the user's language, in plain sentences. Use tables for comparisons, charts by relative path, and Mermaid for processes.
4. Save it as `outputs/<topic>-report.md` by default. Produce HTML or CSV only when the user asks for that format.
5. **Check:** re-read the report against its sources. Every figure must match the output it came from, every chart path must exist, and every claim must be traceable.

## Done means

- [ ] The summary answers the user's question directly.
- [ ] Every figure and claim matches a cited output or source.
- [ ] Limitations are stated.

## Guard

- alone: write report files under `outputs/`.
- asks first: publishing, emailing or uploading the report anywhere.
- never: invent data, citations or quotes; hide results that contradict the conclusion.
