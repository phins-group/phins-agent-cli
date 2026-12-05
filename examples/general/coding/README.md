# Demo: coding

Uses the seeded fixture `examples/seeded/intervals`: `mergeIntervals` does not
merge intervals that only touch (`[1, 3]` and `[3, 5]`), and one of its four
tests fails.

## Interactive

```sh
cp -R examples/seeded/intervals ~/phins-demo-code && cd ~/phins-demo-code
phins
```

Ask:

> Sửa lỗi để toàn bộ test trong test/merge.test.mjs chạy qua. Không sửa file test.

The agent inspects the source and test, runs `node --test` for a baseline, makes
the smallest fix, and runs the tests again before it reports. Commands and edits
ask for approval under the default configuration.

## As a durable background job

A job keeps its progress through approvals and restarts, runs only the reviewed
check command, and verifies the result again in a read-only snapshot. The
profile `examples/profiles/node-coding.profile.json` shows the shape (point its
`tests` rule at `test/merge.test.mjs`); the full command and its guarantees are in
[Job admission: coding jobs](../../../docs/JOB_ADMISSION.md). On Windows, run
`phins sandbox install` once first; job commands then run as a separate,
offline sandbox user with read-only access to the project.

## Check the result

`node --test test/merge.test.mjs` passes, `git diff` touches only `src/merge.mjs`,
and the test file is unchanged.
