---
name: business-flow-analysis
description: Map a business process from documents, code or data as a cited Mermaid diagram, then find bottlenecks and improvements.
---
# Business flow analysis

## Inputs

- The process to analyse and its boundaries (start trigger, end state).
- Sources: documents, source code, database schema, logs, exported data, notes from the user.

## Procedure

1. **Look:** collect the sources. Read process documents first, then the code or data that implements the process (routes, state machines, status columns, job schedulers, email templates). Note who or what performs each step.
2. Build the current-state ("as-is") flow: actors, steps, decisions, hand-offs, systems, inputs and outputs, and timing where known. Cite the source (file and line, document section or data query) for every step. Mark steps that are inferred rather than evidenced.
3. Draw it as Mermaid (`flowchart` for steps and decisions, `sequenceDiagram` for system interactions) in a Markdown file under `outputs/`.
4. Analyse: manual hand-offs, waiting points, rework loops, duplicate data entry, missing controls, single points of failure, compliance risks. Use data (volumes, durations, error rates) when available through the `data-analysis` skill.
5. Propose a "to-be" flow with prioritised improvements. For each: expected benefit, effort, risk, and whether it can be automated (hand automation candidates to the `automation-design` skill).
6. **Check:** walk one or two concrete cases (a real record, a test scenario or a documented example) through the as-is diagram and confirm every step exists in the sources. Fix any step that cannot be traced.

## Done means

- [ ] The as-is flow is a Mermaid diagram with a cited source for each step.
- [ ] Inferred steps and open questions are labelled.
- [ ] Improvements are prioritised with benefit, effort and risk.

## Guard

- alone: read documents, code and data in the workspace, write analysis files under `outputs/`.
- asks first: contacting people or external systems, changing any production system or process configuration.
- never: present inferred steps as confirmed facts, include personal data that the analysis does not need.
