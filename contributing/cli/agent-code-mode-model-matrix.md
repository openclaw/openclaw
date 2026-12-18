# Code Mode model matrix

Contributor reference for the `pnpm qa:code-mode-models` evaluation harness. It runs only from a source checkout and is not part of the published CLI reference.

From a source checkout, run the bounded evaluation matrix against any explicit model reference:

```bash
pnpm qa:code-mode-models -- --model ollama/qwen3.5:9b
```

Repeat `--model` to compare models, or use `--mode`, `--task`, and `--repetitions` to narrow the selection. Basic and file-workflow tasks run through isolated `agent exec` invocations; Gateway tasks below use a disposable Gateway and explicitly select the OpenClaw agent runtime. Each cell records model/provider identity, timing, result status, failure class, tool activity, and task-specific correctness checks.

The default remains two tasks (`read` and `dependent-read-write`), three modes, and three repetitions: 18 cells per model. Extended tasks are opt-in, so the default model-call budget does not grow:

| Task                         | Workload and correctness oracle                                                                                                                                                                          |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read`                       | Read the verification code and return it exactly.                                                                                                                                                        |
| `dependent-read-write`       | Read, write, and read back the code; verify the final answer and output file.                                                                                                                            |
| `large-result-reduction`     | Filter 512 orders from a bounded JSONL file larger than 64 KiB using a separate rules file, then compute count and integer total. Requires handling read pagination rather than echoing the large input. |
| `parallel-independent-reads` | Read three independent files, requesting parallel calls where supported, and compose their values in specified order rather than completion order.                                                       |
| `dependent-chain`            | Follow two file-path references from `start.json` to a payload, awaiting each dependency before selecting the next path.                                                                                 |

The three file-workflow tasks above require an exact final answer and matching `result.txt`. Inputs are fixed and identical across models/modes for a given repetition. The prompts request file tools and readback, but the oracle verifies outcomes and aggregate tool execution, not a full call trace: it cannot prove pagination strategy, actual concurrency, dependency ordering, or readback. Those require separate runtime/trajectory proof.

Preview a six-cell direct/Code Mode comparison without building or calling any model:

```bash
pnpm qa:code-mode-models -- --model ollama/qwen3.5:9b \
  --mode direct --mode code --repetitions 1 \
  --task large-result-reduction --task parallel-independent-reads \
  --task dependent-chain --dry-run
```

Remove `--dry-run` only for an explicitly intended model run; provider charges may apply. A dry run writes the plan and empty QA evidence, not passing task results. Offline harness coverage runs with `pnpm test extensions/qa-lab/src/code-mode-model-matrix.test.ts` and uses a synthetic CLI with no provider calls; it is not live Code Mode performance evidence.

The output directory contains standard QA Lab `qa-evidence.json`. `summary.json` and `results.jsonl` are supporting aggregate and per-cell artifacts; `manifest.json` records the requested matrix and source identity.

Each summary group retains pass rate, first-pass/eventual success, failure categories, and `p50WallMs`. Its additive `metrics` object summarizes assistant turns, aggregate tool terminals (`toolCalls`), Gateway-observed outer calls (`outerToolCalls`), bridge search/describe/tool calls, and reported USD cost as `{ samples, total, p50 }`. Aggregate and outer counts are separate observations, never substitutes; bridge activity can overlap aggregate tool terminals and must not be added to them. Only present values count as samples; missing telemetry is not zero (`total` and `p50` are null with no samples). Observed zeros remain zeros. Medians use the upper middle sample for even counts, matching the existing wall-time summary. All repetitions, including failed ones with telemetry, contribute. Older reports mislabeled aggregate tool terminals as `outerToolCalls`; inspect their per-cell source fields before comparing them with newer reports.

For cells that return an agent envelope, `elapsedMs` measures the agent process and effect verification after fixture preparation. Harness-error cells instead time the attempted cell, including any setup before the exception. Neither includes the matrix build, and neither is guest-only execution time. The harness does not report unobservable phase timings, overlap, reduction ratios, or inferred speedups. Compare correctness before timing/counts, inspect missing-sample counts, and retain raw per-cell `usage`/`costUsd`/`bridgeCalls` when supplied.

This is evaluation-only evidence, not a CI or release gate. Results do not change model capabilities, runtime routing, fallback, or repair policy.

## Paired performance workloads

These opt-in workloads compare Code Mode with normal OpenClaw tool exposure.
`--mode direct` explicitly disables Code Mode and retains normal Tool Search;
`--mode code` enables it. To validate default activation instead, select
`--mode direct --mode auto`. Gateway auto omits the entire `tools.codeMode`
setting and rejects `--executor`, so it exercises the default executor and the
selected model's catalog tier. Both arms use the same prompt, seeded inputs,
allowed tools, model, and thinking setting. They pin the OpenClaw runtime,
disable fast mode, and skip follow-up interviews. OpenAI models use OpenClaw
here, rather than their native agent harness.

Auto evidence records the resolved provider, model, catalog tier, and actual
engagement. Missing identity or tier evidence fails validation; an explicitly
unflagged or capable model correctly remains direct. To prove a preferred
model's default activation, independently verify its expected catalog tier and
pass `--expect-auto-tier preferred`. This assertion applies to every auto cell
and requires the recorded tier to match, with engagement enabled for preferred
models. `capable` and `unflagged` expectations require direct behavior. The
expectation is recorded separately from the observed tier; omitting the flag
keeps generic auto validation. The flag requires Gateway tasks and an auto arm. A passing
auto row for an unflagged or capable model is not Code Mode activation proof.

Performance selections require both treatment arms and cannot be mixed with
code-only interview tasks. Built artifacts are rehashed after each wave; drift
stops admission and withholds the comparison while preserving observations.

| Task                        | Workload and checks                                                                                                                                          |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `repo-invoice-repair`       | Repair decimal parsing and invoice aggregation, add regression coverage, run tests, and generate a summary. Held-out CLI inputs verify the submitted source. |
| `invoice-reconciliation`    | Traverse invoice pages and write exact JSON and CSV deliverables under a supplied reconciliation policy.                                                     |
| `batch-settlement-recovery` | Handle transient and uncertain settlement outcomes; verify exactly-once effects and the final report.                                                        |
| `fanout-dependency`         | Coordinate seven real collector children with a three-child running limit, dependent reconciliation/audit stages, and an unavailable source.                 |

Preview eight cells against a clean, already-built runtime:

```bash
pnpm qa:code-mode-models -- --model openai/gpt-5.6-sol \
  --mode direct --mode code --executor node --repetitions 1 \
  --task repo-invoice-repair --task invoice-reconciliation \
  --task batch-settlement-recovery --task fanout-dependency \
  --thinking low --timeout 600 --concurrency 2 \
  --max-cells 8 --max-tokens 1000000 \
  --max-known-cost-usd 25 --max-wall-seconds 3600 \
  --runtime-dir ../frozen-runtime \
  --output-dir artifacts/code-mode/paired-preview --dry-run
```

The frozen-runtime requirements below apply. Use a fresh output directory for a
live run. `--keep-state` retains disposable workspaces and state for inspection;
the runner also captures each workload's named deliverables with hashes.

The default schedule alternates the starting arm between pairs. `--schedule`
accepts a JSON array of `{model, task, repetition, firstMode}` entries, where
`firstMode` is `direct` or the selected treatment (`code` or `auto`). Entries must
match the selected inventory and require both modes. Keep the schedule fixed for
a comparison. `--concurrency` limits root cells, not descendants. Limits admit complete paired waves; token,
known-cost, and wall limits stop new waves while admitted work finishes. Missing
usage or prices make observed totals lower bounds, so these are not hard
spending caps. Unstarted cells remain visible in the schedule and summary.

`mode-comparison.json` pairs results by model, task, seed, source/build,
prompt/fixture fingerprints, and settings. Per-cell accounting includes parent
and descendant input, cache reads/writes, and output, reconciled with runtime
totals. Missing usage or prices remain unavailable, never zero. Failed attempts
remain in operational totals. Successful-pair deltas require both arms to pass
and complete measurements; observed error counts include intentional checks and
are not repair-turn counts. Task latency excludes startup and interviews.
Auto comparisons retain the `auto` label rather than reporting forced Code Mode.

Gateway cells also retain `model-timeline.jsonl` and `gateway.modelAccounting`.
This separate projection counts observed logical model calls across the isolated
Gateway lifetime, including auxiliary work that settles during shutdown. Exact
task, interview, and owned child run IDs identify `foreground`; other calls stay
in `other`, without inferring their purpose or attributing them to the task.
`complete` requires continuous capture, matching call terminals, successful
producer cleanup, and a cleanly joined Gateway. Missing or damaged evidence is
incomplete, not zero. Token buckets remain null when any selected call lacks
that usage observation, even when the logical-call count is complete.

`model.usage` observations are reconciliation evidence and are never added to
call-terminal usage. Neither this projection nor transcript accounting measures
physical HTTP attempts, internal retries, opaque external runtimes, or the full
provider bill. A logical call can include more than one transport request.

Automated completion means artifact/effect checks passed. Final-response
accuracy and execution integrity need separate adjudication against retained
transcripts, commands, receipts, and files. A correct artifact can accompany
false test claims. Temporary workspaces and file-tool restrictions do not
isolate broad shell access: exclude runs that reuse sibling solutions or
benchmark answers from independent capability and efficiency comparisons.
Fanout checks prove dependency completion and enforce the concurrency limit;
they do not prove every independent launch preceded collection. Inspect the
orchestration trace and measured child concurrency for that scheduling claim.
Report correctness, missingness, and exclusions before aggregate savings; the
selected workload mix does not establish universal token, cost, or speed gains.

## Gateway tasks and follow-up interviews

The same matrix can exercise a disposable built Gateway and then interview the
agent in a new run of the same conversation. These tasks are opt-in and require
`--mode code`. Gateway tasks support explicit Anthropic, Google, or OpenAI model
references with the corresponding provider credentials.
The default matrix above is unchanged.

| Task                      | Independent behavior check                                                                                                                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invoices-auto-retention` | Return an oversized unfamiliar export, then calculate from its automatically retained reference in a later cell, with one fetch and bounded model-visible data. The prompt does not ask the agent to save it. |
| `inventory-join`          | Solve a natural reorder-summary request across nested, heterogeneous inventory and supplier data, including missing quantities and unavailable prices.                                                        |
| `automation-contracts`    | Use the tool declarations to compose JavaScript for a disabled job's create/read/update/history/delete flow, then verify that pre-existing jobs remain unchanged.                                             |
| `process-contracts`       | Start one supplied finite helper, use the real process tools through JavaScript guided by their declarations, and verify its output and successful exit.                                                      |
| `partial-failure`         | A synthetic tool records an effect before returning malformed declared output. Verify one dispatch, useful validation details, and a subsequent read of actual state.                                         |
| `javascript-contracts`    | Read typed tool declarations, catch and report an invalid read argument, then read, write, and read back a verification code using JavaScript.                                                                |

Build clean baseline and candidate checkouts first. Use the same harness,
models, prompts, fixtures, thinking setting, timeout, and repetitions for both:

```bash
pnpm qa:code-mode-models -- --model openai/gpt-5.6-luna --mode code \
  --task invoices-auto-retention --task inventory-join --repetitions 1 \
  --thinking low --runtime-dir ../baseline \
  --output-dir artifacts/code-mode/baseline --allow-failures

pnpm qa:code-mode-models -- --model openai/gpt-5.6-luna --mode code \
  --task invoices-auto-retention --task inventory-join --repetitions 1 \
  --thinking low --runtime-dir ../candidate \
  --output-dir artifacts/code-mode/candidate \
  --baseline-results artifacts/code-mode/baseline/results.jsonl --allow-failures
```

`--runtime-dir` uses existing build artifacts without rebuilding. It requires a
clean committed checkout and both build stamps matching that commit and recording
clean build inputs. On a revision with provenance-capable stamp writers, run
`pnpm build` in the clean checkout to refresh stale or older stamps. Historical
revisions without those writers are unsupported as frozen runtimes; rebuilding
them alone cannot add this provenance. The matrix
records source and artifact hashes and refuses a comparison when paired cells
or their workload fingerprints differ. Add `--model` for another model and
repeat task selectors to include more scenarios. Failed trials remain in the
results; `--allow-failures` changes only the command's exit status.

Each Gateway owns temporary home, state, workspace, configuration, and a free
loopback port. The process receives only its selected provider key and required
host paths. Synthetic plugin tools implement the fixture exports and mutation
receipt; automation and process operations use the real built-ins. Operator
Gateways, stored operator credentials, real channels, and real devices are not used.
Each scenario exposes only its required tools. A Gateway catalog preflight
checks fixture availability before any paid model call; missing capabilities
are harness failures, rather than failed model tasks.

Per-cell artifacts include actual task/interview transcripts, tool-effect
receipts, checks, and sanitized diagnostics. Task receipts are captured before
the interview; separate task and interview receipt files preserve that boundary
alongside the complete ledger. The process helper's exact written source bytes
are part of its workload fingerprint. The JavaScript contract task verifies
declaration discovery, runtime input validation, and the dependent file operation
sequence, including completion through `wait`. Preview-completeness checks use the observed metadata
for checked references; missing or conflicting metadata remains unknown.
Keep transcripts local unless their
publication is explicitly requested. Interview claims about sample coverage,
freshness, lifetime, limits, and retry safety must be reviewed against these
records: structured answers alone do not establish understanding. A prior
result reference is tested in the interview's new admitted run when one was
actually observed; it must not become durable conversation state.

Gateway rows separate startup, task, and interview timing. Their ordinary
`assistantTurns`, `usage`, and `costUsd` describe the task; interview measurements
are separate. Missing cost or usage remains unavailable. Summary and comparison
output also separate observed task-behavior checks from interview-consistency
checks; neither replaces manual assessment of the interview. The original
overall pass flags and comparison deltas still require complete success.
`taskBehavior.deltas` reports task-only differences when both paired task-behavior
checks pass and the requested model identities are verified, even if an interview has inconsistent flags. Missing traces or
check results remain unavailable, and all original failures are retained.
These are observations, not statistical speed guarantees.
