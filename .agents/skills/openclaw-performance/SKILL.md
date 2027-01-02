---
name: openclaw-performance
description: "Performance work in OpenClaw: a slow or heavy flow (latency, CPU, memory, SQL, RPC, renders), writing or reviewing a perf PR, or adding a cache. Count the work, delete waste first, cache last."
---

# OpenClaw Performance

Count operations the request can skip. Delete them before considering a cache.

## 1. Measure

Write the acceptance rule in the PR **before** the first run: flow, workload, metric, cold or warm, samples, and the change that counts as a win or a regression.

| Flow                            | Committed workload                                                                                                   |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| CLI startup                     | `pnpm test:startup:bench` (`:check` holds the budget)                                                                |
| Gateway startup / restart       | `scripts/bench-gateway-startup.ts`, `scripts/bench-gateway-restart.ts`, `scripts/perf/post-restart-burst-measure.ts` |
| Chat turn, frames per turn      | `scripts/bench-channel-turn.mts`, `scripts/perf/transcript-broadcast-measure.ts`                                     |
| Control UI cold load            | `scripts/bench-control-ui-cold-load.ts`, `pnpm ui:check-performance` (`:base` compares)                              |
| Control UI older-history paging | `scripts/bench-control-ui-history-depth.ts`                                                                          |
| Session list, multi-agent shape | `scripts/perf/team-shape-fixture.ts`, `src/gateway/session-list-viewers.perf.test.ts`                                |
| Concurrency, SQLite state       | `scripts/bench-gateway-concurrency.ts`, `pnpm test:sqlite:perf`                                                      |

- **Counts first:** operations per action (SQL statements, RPCs and frames, file reads, catalog or registry loads, spawns, renders) before wall time. Counts hold steady on a loaded host. A count that should be zero is the bug.
- **Real flow:** an isolated Gateway on the head under test, real transport, the slow path included. A mock Gateway, a stale build or a dev server measures something else.
- **Samples:** baseline and candidate interleaved (ABAB), at least 5 each, cold and warm apart; median and p95 with spread, run serially, host load recorded.
- **Rerunnable:** only committed scripts count; extend an existing one when none fits.
- **Profile:** `node --cpu-prof` per thread, or a browser performance trace, on the hot path.

Done when the flow has a committed workload, a baseline table and a written rule.

## 2. Find waste

Trace each dominant count to its caller and decide whether the request needs it. Check for:

- Optional runtimes loaded by startup or metadata lookups.
- Reads per archived row, regex setup per frame, spawns per lookup.
- Repeated admission, schema checks or backups on warm handles.
- Catalog rebuilds per agent, miss or TTL expiry.
- Optional provider calls blocking Usage, retries of unrelated reads.
- Per-turn payload copies, full reparses per token, whole rows sent for one change.

## 3. Fix in this order

1. **Delete** the waste. Keep checks that protect a contract and prove the contract still holds.
2. **Once at the owner:** callers consume the owner's recorded fact.
3. **Carry the prepared fact** through the hot path.
4. **Batch** independent work, and prove the batch keeps frames, latency tails and cold start steady.
5. **Cache**, with a written reason why steps 1–4 do not apply. Follow [root cache identity rules](../../../AGENTS.md#cross-directory-rules), invalidate from the owner's writes, bound the size, and add an interleaved work-count test. Check whether readers evict each other or the budget causes repeated misses.

A worker move or a deferral relocates cost; count main-thread and total work both.

Done when the waste is gone from the counts, or the PR says which step stopped and why.

## 4. Land

- Rerun the step 1 workload on baseline and candidate under the same rule.
- **Every user-facing metric holds or improves:** latency, p95/p99, frames, cold start, CPU, memory, counts. A repeatable regression under the workload's rule needs the owner's explicit acceptance in the PR, and a 20% move in a user-facing cell always takes precedence as a stop, never "within spread". Tiny measurement noise or jitter within the A/A spread (or sub-2 ms overhead on rare one-shot error-output paths when work counts and normal paths hold steady and no 20% stop triggers) does not require a PR waiver comment; note the measured spread and move on.
- Revert changes without a measurable gain.
- Benchmark tables do not replace [committed regression coverage](../openclaw-testing/SKILL.md#what-to-keep) for fixes or the interleaved cache test in step 3.
- PR evidence: workload command, acceptance rule, before/after table (counts and times, median and p95, samples), waste removed, and any metric that moved the wrong way.

## Related

Test-suite speed: [openclaw-test-performance](../openclaw-test-performance/SKILL.md). Test heap growth: [openclaw-test-heap-leaks](../openclaw-test-heap-leaks/SKILL.md). CI capacity: [openclaw-ci-limits](../openclaw-ci-limits/SKILL.md).
