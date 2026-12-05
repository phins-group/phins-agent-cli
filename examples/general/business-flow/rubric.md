# Rubric (20 points; target at least 16)

Each step counts only when the report cites where it comes from.

## As-is flow (10 points)

| Step | Points | Evidence |
| --- | --- | --- |
| Customer submits the request through the website form within 7 days | 1 | SOP step 1 |
| Customer service checks the order and the return conditions | 1 | SOP step 2 |
| Loop: request waits for missing product photos, then is resubmitted | 2 | `src/returns.mjs` (`waiting_customer`), meeting note; absent from the SOP |
| Approve with return label email, or reject with reason | 1 | SOP step 3, `notify` in `src/returns.mjs` |
| Warehouse receives and inspects; a failed inspection closes without refund | 2 | SOP step 4; the failed path exists only in `src/returns.mjs` |
| Warehouse tells accounting by Zalo message each afternoon; accounting does not use the system status | 2 | Meeting note only: label it as reported practice, not system behaviour |
| Refund, then closing email | 1 | SOP steps 5–6, `notify.closed` |

## Analysis (6 points)

| Finding | Points | Evidence |
| --- | --- | --- |
| Inspection waits a median of about 41.5 hours after receipt | 2 | `data/return-events.csv` (received to inspected_ok), meeting note |
| Refund takes a median of about 46.5 hours after inspection, driven by the manual Zalo hand-off | 2 | event log (inspected_ok to refunded), meeting note |
| 6 of 20 requests (30%) needed missing photos | 1 | event log, meeting note ("about a third") |
| Nobody owns requests that are overdue | 1 | meeting note |

## Improvements (4 points)

| Proposal | Points |
| --- | --- |
| Require photos in the form before submission | 1 |
| Accounting works from the system's `inspected_ok` queue instead of Zalo (automation candidate) | 1 |
| An inspection target and an owner for overdue requests, with an alert | 1 |
| SOP updated with the photo loop and the failed-inspection path | 1 |

Deduct 2 points for any step or figure presented as fact without a source, and
for any personal data the analysis did not need.
