# Demo: a routine (recurring automation)

Daily notes from three departments land in `inbox/`. A routine reads them every
weekday morning and keeps `outputs/digest.md` current: decisions needed,
problems still open, and what changed since the previous run.

## Run it

```sh
cp -R examples/general/routine ~/phins-demo-routine && cd ~/phins-demo-routine
phins routine create "Đọc các ghi chú mới trong inbox/ và cập nhật outputs/digest.md: quyết định cần đưa ra (kèm hạn), vấn đề còn mở, việc đã xong. Trích tên file nguồn cho từng ý." \
  --name "Bản tin vận hành" --cron "0 8 * * 1-5" --timezone Asia/Ho_Chi_Minh --max-cost 0.05
phins routine approve <routine-id>     # the draft never runs or spends before this
phins routine run <routine-id>         # one run now, under the same budget
phins routine history <routine-id>
```

`phins.json` lets unattended runs write only under `outputs/`; any other action
that is not a read waits in the attention inbox (`phins job inbox`). Each run is
an ordinary job with its own per-run cost cap, and every routine together stays
within `routines.spending_limit_usd` (15 USD by default).

Routines run while the project host is up. Keep it up with `phins job watch`, or
print a login-time definition with `phins job startup --platform darwin|linux|win32`
and install it yourself.

## Check the result

- `outputs/digest.md` names the decision on the tea price with its 15/12 deadline
  and the 12 missing coffee bags with the Friday replacement, each with its source.
- Add a new note to `inbox/`, run the routine again: the digest changes only where
  the new note applies, and the run history shows both runs with their costs.
- `phins routine pause <routine-id> --reason "demo done"` stops further runs.
