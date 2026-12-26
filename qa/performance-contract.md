# QA performance pack

For a local built checkout:

```sh
pnpm perf:qa --target-root . --output-dir .artifacts/qa-performance/local
```

Run the co-versioned trusted harness against a separate built source target:

```sh
node --import <trusted>/scripts/tsx.mjs \
  <trusted>/scripts/qa-performance.mts \
  --target-root <built-source> --output-dir <empty-directory> \
  --profile smoke --repeat 3 --lane mock-provider
```

Profiles are `smoke`, `diagnostic`, `soak`, and `release`. Lanes are `mock-provider`, `mock-deep-profile`, `live-openai-candidate`, and `gateway-cold-turn-calibration`. The `source` lane calls the existing source-probe owners through the same CLI. Benchmark lanes select `gateway-concurrency`, `gateway-memory-caps`, `vitest-pair`, or a Node-cache workload; pass their native workload arguments after `--`. They retain native measurement reports, exit status, and cleanup/admission checks. Repository primitives under `scripts/lib/` are not independent command entry points.

```sh
pnpm perf:qa --lane gateway-concurrency -- --entry dist/entry.js --runs 1
pnpm perf:qa --lane node-cache-diagnostics -- --output .artifacts/cache-diagnostics --run-attempt 1
```

The workflow uses `lane=runtime` for the default product pack, or an explicit QA lane for a subset. There is no backend selector. Profiles and `--gate` apply only to runtime lanes. Source probes remain advisory and default to three repeats; they reject `--profile` and `--gate`. Use `--gate` on runtime lanes to make measured threshold regressions blocking. Correctness, missing selected measurements, failed setup, and unconfirmed cleanup always fail.

Product-pack Gateway workloads use QA Lab's existing owned foreground lifecycle with isolated config, state, ports, process-tree cleanup, and real HTTP/WebSocket readiness. GitHub and Crabbox mock/source runs share the existing separate-user build and execution owner; only workflow-owned controller code runs with GitHub runner privileges. Cold startup measures Gateway launch-to-ready after fixture preparation; warm startup measures stop/relaunch-to-ready. These are not native service-manager timings. No OCM service is installed or changed.

An explicit `--model` is required for the live lane. Bare model IDs are normalized to `openai/<id>` for live and `mock-openai/<id>` for mock. Mock selection never switches to live credentials. Each local-turn sample executes real public-launcher `agent --local` processes, with a same-session second turn. Provider timing comes from actual client request/body completion observations, without request content. Harness/provider work is not added to product process-tree RSS.

Runtime and source packs execute as QA script scenarios. The existing QA command lifecycle owns process settlement, and the existing script runner records invocation/occurrence evidence, producer receipts, logs, and the final result under `qa-run/qa-evidence.json`. The producer links the unchanged native report with its SHA-256 and candidate identity. Missing or invalid producer evidence cannot turn an exit-zero process into a passing QA result. The outer script deadline is six hours, with two minutes for cancellation cleanup; the workload measurement limits and acceptance policy are unchanged.

The repository-side bootstrap calls native benchmark primitives directly; it does not add a subprocess or its own signal-forwarding lifecycle. Native cache diagnostics remain loader-free, and their synthetic diagnostic results are not relabeled as release E2E coverage. Native benchmark arguments and raw measurement formats remain workload-specific.

## Selected coverage

| Profile    | Mock cells                                                                                                                                |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| smoke      | fresh-install:fresh; bundled-plugin-startup:fresh; gateway-performance:many-bundled-plugins; agent-cold-warm-message:mock-openai-provider |
| diagnostic | gateway-performance:many-bundled-plugins; agent-cold-warm-message:mock-openai-provider                                                    |
| soak       | gateway-performance:many-bundled-plugins; gateway-performance:slow-filesystem; agent-cold-warm-message:mock-openai-provider               |
| release    | smoke cells plus fresh-install:onboarded-user                                                                                             |

Deep profiling omits bundled-plugin-startup. Live selects only the local agent cell with `live-openai-provider`. Calibration selects only `gateway-cold-turn-calibration:mock-openai-provider` on supported hosts.

The onboarded fixture executes target onboarding and verifies its persisted completion state. Plugin pressure stages 80 local fixture packages, enables them in the isolated QA config, refreshes the registry through the target CLI while offline, and verifies visibility before startup. Filesystem pressure creates 250 discoverable package directories and verifies all are inspected. Fixture setup completes before the measured Gateway startup window.

Calibration creates and subscribes a real Gateway session, sends its cold turn through `sessions.send`, checks the associated run completion and latest final assistant history, and records the first streamed answer. Settled Gateway RSS is sampled after at least 120 seconds. Requested process-tree sampling is 250 ms; actual cadence, collection overhead and raw unavailable values remain visible.

## Evidence and policy

Outputs are `qa-performance.json`, `qa-performance.md`, and per-cell/repeat raw samples and optional profiling artifacts. The native schema is `qa-performance.v1`. It binds target and trusted harness SHAs, fixture/config hashes, Node/platform/host identity, selected cells and repeats, instrumentation, phase/role samples, correctness, regressions, artifacts, and cleanup. Raw cell directories are exclusive so stale profiler files cannot satisfy a new run. Missing, substituted, duplicate, or incomplete selected evidence fails validation.

Markdown includes count/median/p95/max phase timings, observed root/tree RSS, observed CPU percentages, and sampler overhead. CPU windows span at least the requested sampling interval; short endpoint gaps are retained raw but do not inflate percentages. A successful phase shorter than that interval retains null CPU percentages instead of a noisy rate; duration, RSS, and raw observations are still required. Missing CPU data for a full measurement window remains a correctness failure. RSS peaks and CPU remain observed samples, not exhaustive exited-child totals. Target runtime observations include CPU endpoints, OS RSS high-water and event-loop delay. Instrumented samples require real CPU-profile, Brotli-compressed heap-snapshot and gzip-compressed trace JSON files and never enter ordinary acceptance gates.

Acceptance uses the co-versioned scenario, surface-role, and profile limits in `performance-policy.ts`, including the existing Node-major RSS baseline budgets. It does not invent a generic prior-report percentage rule. Threshold precedence is surface, then profile-surface calibration, then scenario; role precedence is profile, then surface, then profile-surface role calibration. The scenario therefore wins when both it and a profile specify warm pre-provider latency. Changes to these budgets or measurement-method equivalence require reviewed calibration, not an arbitrary report comparison flag.

QA reports start a new measurement series. Historical external-evaluator data is not relabeled or compared as the same methodology. Functional proof and calibration are distinct: busy-host runs verify execution and raw evidence, not quiet-host performance equivalence. Report unrun platform, live-provider, and diagnostic coverage explicitly. The generic release evidence ledger keeps its existing workflow/job/artifact format.
