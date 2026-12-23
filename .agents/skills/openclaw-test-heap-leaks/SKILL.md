---
name: openclaw-test-heap-leaks
description: Investigate OpenClaw pnpm test memory growth, Vitest OOMs, RSS spikes, and heap snapshot deltas.
---

# OpenClaw Test Heap Leaks

For `pnpm test` memory investigations, use [metric collection](../openclaw-test-performance/SKILL.md#metric-collection) and [verification](../openclaw-test-performance/SKILL.md#verification). For runtime closures, use [the dedicated harness](#validating-runtime-fixes-not-test-memory).

## Workflow

1. Reproduce the failing shape first.
   - Match the real entrypoint and worker budget. For a broad unit-fast baseline with per-config max RSS and top-file timing, start with:

     ```bash
     pnpm test:perf:groups \
       --config test/vitest/vitest.unit-fast.config.ts \
       --allow-failures \
       --output .artifacts/test-perf/unit-fast-memory.json
     ```

   - For a suspected file, rerun that file with one worker and collect wall/RSS evidence: `/usr/bin/time -l pnpm test <file> --maxWorkers=1 --reporter=verbose`.
   - Preserve the printed config or shard for worker- or config-specific reports.

2. Collect the strongest available heap evidence.
   - Run `pnpm test:perf:profile:runner -- --output-dir .artifacts/test-perf/vitest-runner-profile -- <file>` for a CPU profile plus a sampling heap profile of the unit runner. Open the heap profile in DevTools and inspect the largest allocation families.
   - Sampling `.heapprofile` output is not a `.heapsnapshot`; do not pass it to the snapshot delta helper.
   - When a dedicated harness or another known producer emits repeated `.heapsnapshot` files, compare snapshots from the same PID with `.agents/skills/openclaw-test-heap-leaks/scripts/heapsnapshot-delta.mjs`.
   - If no snapshot or heap profile is available, RSS growth is useful triage evidence, but keep the leak classification inconclusive.

3. Classify the growth before choosing a fix.
   - Transformed strings, `Module`, `system / Context`, bytecode, descriptors or property maps suggest a retained Vite/Vitest graph.
   - App objects, caches, buffers, handles, timers, mocks or SQLite state suggest a lifecycle leak.
   - Confirm with retainers or dominators in DevTools. Names alone never prove a leak.

4. Fix the responsible layer.
   - Change Vitest project ownership or process lifetime in `scripts/test-projects.test-support.mts` and the owning config only after same-shape proof of worker retention. Reserve `test/vitest/vitest.unit-fast-isolated.config.ts` for audited stateful tests needing a fresh graph.
   - For lifecycle leaks, fix cleanup at the test or runtime owner. Check `afterEach`/`afterAll`, module resets, globals, DB handles, listeners and timers.

5. Verify with the most direct proof.
   - Re-run the same grouped or scoped command and confirm the max-RSS trend or OOM is reduced.
   - When a dedicated producer emits heap profiles or snapshots, repeat the same producer and compare equivalent artifacts.
   - For routing or config changes, verify the expected Vitest config or shard starts and the affected tests complete.

## Heuristics

- `scripts/test-projects.mts`, `scripts/test-group-report.mts`, and `scripts/run-vitest-profile.mts` are the current execution, grouped-RSS, and profile entrypoints.
- The `[test] starting ...` lines identify the Vitest config or shard to reproduce.
- `.artifacts/vitest-shard-timings.json` stores config/shard durations for scheduling. It is not a file-level memory-hotspot or behavior manifest.
- Compare repeated intervals in one PID for recurring retained families.

## Snapshot Comparison

- Direct comparison:
  - `node .agents/skills/openclaw-test-heap-leaks/scripts/heapsnapshot-delta.mjs before.heapsnapshot after.heapsnapshot`
- Compare the earliest and latest snapshots for one process in a lane. Use `--pid` to select it; otherwise the helper chooses the PID with the most snapshots:
  - `node .agents/skills/openclaw-test-heap-leaks/scripts/heapsnapshot-delta.mjs --lane-dir <snapshot-directory>`
- Useful flags:
  - `--top 40`
  - `--min-kb 32`
  - `--pid 16133`

Read the largest positive deltas first. Classify and confirm them as in step 3.

## Validating runtime fixes (not test-memory)

- `pnpm leak:embedded-run` — runs `scripts/embedded-run-abort-leak.ts`. Loops N
  aborted runs in a function-shaped scope mimicking `runEmbeddedAttempt`,
  writes heap snapshots, and reports a PASS/FAIL verdict on retention growth
  using `FinalizationRegistry` for tracked-instance counting plus RSS delta.

Modes:

- `closure-extracted` (default) — production fix shape (helper at module scope).
- `closure-inline` — pre-fix shape (closure inside the runner scope). Use as a
  sensitivity check: if it passes you've broken the harness, not fixed a bug.
- `synthetic-leak` — deliberately retains via a module-level bucket. Use to
  confirm the harness can detect leaks before trusting a PASS on a real fix.

Snapshots land in `.tmp/embedded-run-abort-leak/`. Diff with the same script
as above:

```
node .agents/skills/openclaw-test-heap-leaks/scripts/heapsnapshot-delta.mjs \
  .tmp/embedded-run-abort-leak/baseline-*.heapsnapshot \
  .tmp/embedded-run-abort-leak/batch-N-*.heapsnapshot --top 30
```

When fixing a different runtime leak, add a new harness alongside this one
rather than retrofitting it. The fixture function should mimic the lexical
scope of the function where the leak lives, not be a generic abort-loop.

## Output Expectations

Report command, config/target, snapshot PID, retained families, classification and retainer evidence, fix, verification and gaps from snapshot overhead.
