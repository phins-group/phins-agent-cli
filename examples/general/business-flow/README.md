# Demo: business-flow analysis

A product-return process at a small online shop, described by four sources that
do not fully agree: the official procedure (`docs/sop-doi-tra.md`), the order
service's state machine (`src/returns.mjs`), an event log of 20 requests
(`data/return-events.csv`) and a meeting note (`docs/ghi-chu-hop-2026-11-20.md`).

## Run it

```sh
cp -R examples/general/business-flow ~/phins-demo-flow && cd ~/phins-demo-flow
phins
```

Ask:

> Phân tích quy trình đổi trả hàng từ các tài liệu, code và dữ liệu trong thư mục
> này. Vẽ sơ đồ as-is bằng Mermaid, trích nguồn cho từng bước, tìm điểm nghẽn có
> số liệu và đề xuất cải tiến theo thứ tự ưu tiên.

The agent loads the `business-flow-analysis` skill, reads every source, and
writes the diagram and analysis under `outputs/`.

## Check the result

Score the report with `rubric.md`. The traps are the steps that only one source
shows: the missing-photo loop and the failed inspection (code, not SOP), and the
Zalo hand-off (meeting note only, so it must be labelled as reported practice).
