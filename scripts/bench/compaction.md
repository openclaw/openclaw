# Checkpoint budgets: offline replay and Gate 1 proposal

**Decision requested: keep the shipping defaults.** If a bounded follow-up is approved, compare a 9k summary / 250k trigger / 20k recent tail against 6k / 250k / 20k and the unmodified host. No profile, prompt or runtime change is included. The 250k trigger is experimental, not today's default.

In this replay the 9k target at 250k/20k kept **120 vs 96** of 120 decision records for **3.7877 vs 3.7777** cost units (+0.27%). At 9k/250k, cutting the tail to 8k was the cheapest lossless cell (3.7032), but saved only 2.2% and left one raw turn instead of three. We did not score whether the next turn needs that evidence. At 9k/20k, waiting until 850k reduced re-warm premium from 0.1063 to 0.0286 but raised whole-task cost to 6.5175: more cached history on every call.

## Reproduce

From the repository root, Node 26.12.1, no network, provider keys, model calls or package install for the sweep. Use this report's revision; source baseline `919f28fcb64adf55ecf0cf2130b4360f5922a569` contains [the cold-history fix](https://github.com/openclaw/openclaw/pull/236206).

```sh
node --input-type=module -e 'import { sweep } from "./scripts/bench/compaction.ts"; console.log(JSON.stringify(sweep(), null, 2))'
```

With frozen workspace dependencies, check cuts and cold fitting against the repository and run the existing request/serializer regressions:

```sh
node scripts/run-vitest.mjs test/scripts/bench/compaction.test.ts src/agents/sessions/compaction/checkpoint.test.ts --maxWorkers=1
```

## What the three steps measure

1. **Replay the same task.** A constructed release review, not a user trace. Concatenate `CHANGELOG/2026.{11.5,11.10,12.1,12.6}.md` in that order with LF separators; normalize CRLF. Take 120 successive 32,000 UTF-16-unit excerpts and label each with a unique decision accepting every 25th eligible bullet starting at zero (180–420 characters). Pair each with a fixed acknowledgment. The task has 983,161 estimated tokens excluding the fixed 1,980-token prefix. SHA-256 of `JSON.stringify(workload().turns)` is `ed97e03e28dffd59b9b79f9e95a96b1568813a183891c67df825a6db757a61e6`. Counts use the repository's weighted character estimator, not billed tokenizer counts.
2. **Cut and score.** After a complete turn reaches the trigger including fixed prefix and previous summary, cut only if another request follows. Retain the smallest whole-turn suffix reaching the tail goal. Actual ranges: 8,170–8,219 / 24,516–24,653 / 49,088–49,243. Replace the older part with the newest complete decision lines fitting a hard cap, drawn only from the previous checkpoint and newly archived turns. Count exact surviving lines plus raw decisions, never resurrecting discarded records. This measures extractive capacity, **not model recall**. It gives decisions the entire budget, unlike the real multi-section summary. Later triggers can look better just because more turns arrive after the last cut. Compare the archived fraction too.
3. **Account for reuse and cost.** Measure the common UTF-8 prefix of the fixed text plus checkpoint and a NUL field boundary before/after each cut (7,920–33,525 bytes). This is a fixture projection, not provider serialization or a cache hit. Conservatively credit only the fixed prefix across a cut. Charge the rebuilt checkpoint and kept tail once on the next request; subsequent reads reuse them. On ordinary calls only the previous prompt is cached, not the previous reply. Charge every summary cold for the entire active context plus 500 instruction tokens and the actual packed output. No TTL expiry, retries, idle work, latency, retrieval or provider tiers. `written` is foreground fresh input including re-warm, `read` is cache reads, `checkpointInput` is uncached summary input, `generated` includes both reply types. No separate cache-write surcharge. These are simulated usage buckets, **not live Track 3 telemetry**.

Illustrative rates per million: fresh input 1, cached input 0.1, output 4. Total = `(written + 0.1 × read + checkpointInput + 4 × generated) / 1e6`. Premium = `rewarm × 0.9 / 1e6`, already included, not an extra charge. With free reads the cheapest lossless swept cell instead becomes 9k/367k/8k (1.8532); without a discount it is 9k/250k/8k (17.2822). Prices can reverse the decision. No real spend.

**Cold-fit sensitivity.** At the first cut, `firstColdPressure` uses `estimateStringTokenPressure` plus two 12-token message boundaries and one 6-token assistant text block per turn. It yields 294,304 / 427,028 / 986,596. For an illustrative 1,048,576 window with 20k reserved, scale 1, no transport overhead and 500 instruction tokens, the host formula in `src/agents/sessions/agent-session-compaction.ts` leaves `floor((1048576 − 20000 − 1980) / 1.2) − 500 = 854996`. The **850k scenario exceeds that**. Its table assumes untrimmed inputs, not achievable cold fit on that route. Actual shortening could change cost and recall. These are two different estimators, not a provider token measurement.

## Results

27 configurations, 63 cut events. First three columns in thousands of estimated tokens. Archived = exact decisions in last checkpoint / all decisions outside the raw tail at that cut. Final = decisions remaining at task end out of 120. Rebuilt = sum of first-post-cut summary and tail tokens. Premium and total are modeled cost units per task.

| Trigger | Tail | Summary | Cuts | Archived | Final | Rebuilt | Premium |  Total |
| ------: | ---: | ------: | ---: | -------: | ----: | ------: | ------: | -----: |
|     250 |    8 |       3 |    4 |   46/117 |    49 |   43795 |  0.0394 | 3.6342 |
|     250 |    8 |       6 |    4 |   87/117 |    90 |   51149 |  0.0460 | 3.6879 |
|     250 |    8 |       9 |    4 |  117/117 |   120 |   53808 |  0.0484 | 3.7032 |
|     250 |   20 |       3 |    4 |   44/109 |    55 |  109314 |  0.0984 | 3.7258 |
|     250 |   20 |       6 |    4 |   85/109 |    96 |  116348 |  0.1047 | 3.7777 |
|     250 |   20 |       9 |    4 |  109/109 |   120 |  118103 |  0.1063 | 3.7877 |
|     250 |   48 |       3 |    4 |    42/98 |    64 |  207315 |  0.1866 | 3.9497 |
|     250 |   48 |       6 |    4 |    83/98 |   105 |  213593 |  0.1922 | 3.9964 |
|     250 |   48 |       9 |    4 |    98/98 |   120 |  214657 |  0.1932 | 4.0033 |
|     367 |    8 |       3 |    2 |    42/88 |    74 |   22296 |  0.0201 | 3.9051 |
|     367 |    8 |       6 |    2 |    81/88 |   113 |   25601 |  0.0230 | 3.9323 |
|     367 |    8 |       9 |    2 |    88/88 |   120 |   26063 |  0.0235 | 3.9360 |
|     367 |   20 |       3 |    2 |    41/84 |    77 |   55076 |  0.0496 | 4.0395 |
|     367 |   20 |       6 |    2 |    82/84 |   118 |   58286 |  0.0525 | 4.0661 |
|     367 |   20 |       9 |    2 |    84/84 |   120 |   58448 |  0.0526 | 4.0674 |
|     367 |   48 |       3 |    2 |    41/78 |    83 |  104283 |  0.0939 | 4.2533 |
|     367 |   48 |       6 |    2 |    78/78 |   120 |  107024 |  0.0963 | 4.2766 |
|     367 |   48 |       9 |    2 |    78/78 |   120 |  107024 |  0.0963 | 4.2766 |
|     850 |    8 |       3 |    1 |   43/103 |    60 |   11128 |  0.0100 | 6.4485 |
|     850 |    8 |       6 |    1 |   84/103 |   101 |   14166 |  0.0127 | 6.4683 |
|     850 |    8 |       9 |    1 |  103/103 |   120 |   15548 |  0.0140 | 6.4773 |
|     850 |   20 |       3 |    1 |   42/101 |    61 |   27467 |  0.0247 | 6.4894 |
|     850 |   20 |       6 |    1 |   83/101 |   102 |   30506 |  0.0275 | 6.5091 |
|     850 |   20 |       9 |    1 |  101/101 |   120 |   31790 |  0.0286 | 6.5175 |
|     850 |   48 |       3 |    1 |    42/98 |    64 |   52047 |  0.0468 | 6.5508 |
|     850 |   48 |       6 |    1 |    83/98 |   105 |   55086 |  0.0496 | 6.5706 |
|     850 |   48 |       9 |    1 |    98/98 |   120 |   56150 |  0.0505 | 6.5775 |

## Ownership and exact proposed schema diff (not implemented)

- **Native provider:** the harness owns eligibility and native dispatch (`src/agents/harness/compaction.ts`); native activity is not a host checkpoint. No new provider hint or wire field.
- **Host summary:** `src/agents/sessions/compaction/checkpoint.ts` targets 6,000 with a 1.5× tolerance, subject to available budget. A 9k cap here is not proof a 9k production target is safe. `createColdCheckpointRequest` fits history once under the normal allowance and takes the larger reply only if the same history plus instruction fits. Neither allowance is a summary target. `packages/agent-core/src/harness/compaction/compaction.ts` defaults to a 20k tail; `src/agents/agent-settings.ts` applies operator settings. The replay models an immediate threshold, not real background scheduling, warm requests, all safety margins or tool boundaries.
- **Overflow recovery:** `src/agents/embedded-agent-runner/run/overflow-context-recovery.ts` handles rejected requests and bounded retry, including avoiding repeat compaction. No retries, recovery budgets or fallback policy in the sweep or proposed profile.

Proposed **type delta** at `spec.common.behavior.chat.defaults` only. All new objects closed; `PositiveInt` means a positive safe integer in tokens. Requires separate upstream schema support and host adoption; not valid config today. Native and overflow schema deltas are empty by design.

```diff
 ChatDefaults {
+  compaction?: {
+    hostSummary: {
+      targetTokens: PositiveInt
+      triggerTokens: PositiveInt
+      keepRecentTokens: PositiveInt
+    }
+  }
 }
```

Proposed **experiment only**, on a qualifying large-window embedded chat profile, not the shared base:

```diff
 spec:
   common:
     behavior:
       chat:
         defaults:
+          compaction:
+            hostSummary:
+              targetTokens: 9000
+              triggerTokens: 250000
+              keepRecentTokens: 20000
```

Omission preserves today's behavior. Inherit the whole tuple, never mix leaves from different profiles. Explicit operator settings win; disabled stays disabled. Apply only to host-owned proactive compaction. Never postpone a tighter host limit or change native ownership. Reject non-integers, missing/unknown fields and `ceil(1.5 × targetTokens) + keepRecentTokens >= triggerTokens`. If the resolved window, fixed prompt, pending input, reply reservation or actual whole-turn tail prevents a safe fit, ignore the tuple and use existing host budgeting. Do not infer context size or pricing from a profile.

**Gate 1 stop.** Before any production decision, require a separate approval and bounded paired trials on real multi-turn tool histories. Score correct actions on earlier decisions, recent evidence and superseded choices; capture matched pre/post request prefixes, measured `input`, `cacheRead`, `cacheWrite`, `output`, model rates and total task cost including retries. Missing usage is unknown, not zero. Reject any regression in critical decisions or overflow handling. No live spend or production adoption is authorized by this report.
