# Demo: data analysis

Synthetic sales orders for a small coffee shop chain, September to November
2026. The file holds two deliberate data-quality traps: one exact duplicate
line and one order with a blank region.

## Run it

Copy this folder somewhere outside the repository and start PHINs Agent there:

```sh
cp -R examples/general/data-analysis ~/phins-demo-data && cd ~/phins-demo-data
phins
```

Ask, in Vietnamese or English:

> Phân tích orders.csv: doanh thu theo tháng và theo khu vực, sản phẩm mang lại
> doanh thu cao nhất, tỷ lệ huỷ và hoàn tiền. Chỉ tính đơn completed vào doanh
> thu, loại dòng trùng lặp, khu vực trống ghi là Unknown. Viết báo cáo ngắn kèm
> script tính lại được.

The agent loads the `data-analysis` skill, inspects the file before computing,
and writes its script and report under `outputs/`. If it wants pandas or another
package, `python_env` asks you to approve the exact list first, then installs
hash-locked wheels into `.phins/python` (needs [uv](https://docs.astral.sh/uv/)).
The standard library is enough for this file.

## Check the result

`expected.json` holds the oracle answers under the rules stated in the prompt.
Every figure in the report should match it, and re-running the agent's script
should print the same figures. The report should also mention both traps: the
duplicate `DH0015` line and the blank region on `DH0014`.
