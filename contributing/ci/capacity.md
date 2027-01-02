---
summary: "Runner registration budget, concurrency headroom, and measured shard timings"
title: "CI capacity and shard weights"
read_when:
  - You are tuning CI concurrency or shard counts
  - You need the measured timings behind shard packing
---

## Boat start admission

Ordinary admitted Boat CI uses the GitHub-hosted plan and spends starts on its
longest eligible Node rows first, with at most 20 Boat jobs per run. Preflight reads
`GET /api/v1/limits` for the configured `BOAT_ORG`, using the existing
`BOAT_API_KEY`. It uses included limits only, leaves 20% daily headroom, and
paces the observed hourly usage against 80% of the daily limit divided by 24.
It also retains 20% of the minute allowance. For a 2,400-start plan, those
targets are 1,920 starts per day and 80 per hour.

When no Boat starts are admitted, including unknown, exhausted or mismatched
account state, CI uses the GitHub-hosted plan without allocating Boat or
Blacksmith jobs. A positive allowance also keeps overflow on GitHub-hosted
runners. Only rows mapped to `boat-large` or `boat-xlarge` can use the allowance,
preserving the hosted plan's 16 GiB memory floor and at most four-CPU envelope.
The prepared-workspace test stays hosted. Selected Boat rows retain their group
memory and worker limits; other rows keep the complete hosted test inventory.

This is a quota snapshot, not an atomic reservation. Concurrent preflights and
other workflows can consume the observed allowance; the reserve absorbs ordinary
overlap but is not a hard account-wide cap. Explicit qualification and release
workflows retain their own admission. No wallet top-up or paid overflow is enabled.

`CI Boat Recovery` handles a completed first attempt whose only failed workload
jobs stopped in Boat runner setup with a sandbox-start plan-limit annotation. It
rechecks the current same-repository PR or branch head and requests one failed-job
retry. Existing retry routing uses GitHub-hosted runners. It does not retry actual
test failures, cancelled runs, superseded heads, or a second attempt. The recovery
workflow reads GitHub metadata only and never checks out the failed run's code.

## Runner registration budget

The CP10 candidate emits 122 Node rows for its broad PR. At 96 active rows,
26 wait for an earlier row to finish even when capacity is available; the
measured-overhead model projects a 13.6-minute workflow wall from that second
wave. Admitting all selected rows in one wave changes neither their work nor
the modeled vCPU-minutes. The final PR/main caps remain 130/70, as does the
5,110-registration arrival envelope, which already budgets all 130 PR rows
inside five minutes. Current compact limits are 90 native and 96 hosted rows. This is planned admission,
not proof that the provider supplies 130 runners simultaneously. Naturally occurring runs
supply the actual wall evidence.

The current automatic main/PR inventory has a conservative union of 71 potentially
self-hosted non-Node rows. Retain an 84-row allowance, including thirteen reserved
rows, alongside the unchanged 70/130 Node caps. The four-main/21-PR arrival
envelope is **5,110 registrations**, leaving 890 below the 6,000 operating target.
PRs from first-time and unknown authors now reach Blacksmith too; the observed
21-arrival peak predates that population, so re-measure PR arrivals after rollout.
Historical 5,010/5,085/5,160 calculations below describe earlier inventories;
this fresh count includes the five type stripes and five Windows rows.
See [critical-path routing](routing-costs.md#hosted-assignment-on-the-critical-path).

OpenClaw's current GitHub runner-registration bucket reports 10,000 self-hosted
runner registrations per 5 minutes in `gh api rate_limit`. Re-check
`actions_runner_registration` before each tuning pass because GitHub can change
this bucket. The limit is shared by all Blacksmith runner registrations in the
`openclaw` organization, so adding another Blacksmith installation does not add
a new bucket.

Treat Blacksmith labels as the scarce resource for burst control. Jobs that
only route, notify, summarize, select shards, or run short CodeQL scans should
stay on GitHub-hosted runners unless they have measured Blacksmith-specific
needs. Any new Blacksmith matrix, larger `max-parallel`, or high-frequency
workflow must show its worst-case registration count and keep the org-level
target below about 60% of the live bucket. With the current 10,000-registration
bucket, that means a 6,000-registration operating target, leaving headroom for
concurrent repositories, retries, and burst overlap.

Ordinary upstream hybrid push and scheduled runs, and same-repository PRs, route
`preflight`, the selected `pr-failure-report`, and `openclaw/ci-gate` to hosted
`ubuntu-24.04`. Fork first attempts retain Blacksmith preflight and gate, with
the reporter already hosted. Dispatch qualification/release overrides, runner
groups, retries and other backends are unchanged. RunsOn and default Blacksmith
preflight retain the 4-class. The earlier 16-class placement addressed hosted
assignment stalls, not a measured compute requirement.
On October 13, 610 existing 4-class preflights over 24 hours had no OOM events,
113-second p95 duration, and 14.31% p95 peak memory. A representative job exposed
two CPUs and 7.65 GiB RAM. Local full and changed manifest plans also fit two CPUs
and 4 GiB without swap, with identical outputs to four CPUs. Keep the 20-minute
deadline, planner profiles, cache trust, and hosted retry/manual/override routes.
These observations do not establish matched-workload billing savings. The
ordinary same-repository hybrid control move removes three Blacksmith assignments
per PR and two per main run. Security retains its existing optional hosted
admission. The conservative registration reservation remains unchanged; the
earlier control assignments were included in the reserved 5,110 envelope. See
[queue exposure and estimated hosted cost](routing-costs.md#hosted-assignment-on-the-critical-path).
The exposed live bucket still reported 10,000; its pooled reader's unused quota
does not establish organization-wide free capacity. The remaining 890 allowance must cover
adjacent repositories, releases, retries and carryover. This routing trial does
not prove available physical capacity or faster preflight execution.

The protected cache warmer has two platform rows: the existing Linux workload and one hosted macOS pnpm-store publisher. Its per-ref concurrency and pending-run coalescing are unchanged. Each admitted warmer run adds one hosted macOS job and no Blacksmith registrations; pull-request CI adds no writers or jobs. Native producer and consumer measurements must include cache transfer, extraction, installation, and archive size before claiming a setup-time saving.

Every admitted upstream main run selects the published-upgrade tripwire in the
reserved `docker-seed-e2e` job, already included in the current 5,110-registration
arrival envelope.
Docs-only main tips remain excluded by the `**/*.md` and `docs/**` push filters.
Admitted main pushes retain the same two non-canceling parity slots; the bound
includes both active runs and both coalesced successors. It does not assume
that every pushed commit starts a run.
The weekly Update Migration dispatch uses one targeted Docker group per
supported baseline for native operator state and keeps synthetic cleanup on
the candidate-relative predecessor. If that predecessor is outside the
supported set, it adds one existing matrix row: at most five targeted jobs,
plus image preparation, the group planner, and the hybrid ref validator, for
at most eight Blacksmith registrations per weekly run. Its separate non-canceling concurrency group
coalesces pending scheduled runs and cannot cancel manual validation. Release
checks reuse the same bounded grouping and unchanged 32-job cap: at four
distinct baselines, normal Package Acceptance selects 16 targeted jobs (17
when the predecessor needs its own row) and release soak selects 20. The
three-scenario group limit and 32-job concurrency cap are unchanged. The additional weekly burst and expanded release jobs
share the existing headroom for releases, adjacent repositories, and carryover;
the live shared bucket must still be checked before further fanout changes.

Hourly extension runtime checks reuse the existing Plugin Prerelease owner,
with its unchanged `max-parallel: 12`. The current inventory emits eight batch
rows, eighteen Telegram file rows, and six file rows for plugins without package
metadata and root extension tests: at most 32 Blacksmith registrations per
admitted hourly run, including turnover. A single non-canceling schedule slot
prevents overlap with another hourly extension run. Allowing an active run to finish and its pending replacement to start within
one five-minute bucket reserves two complete inventories, or 64 registrations.
Adding these to the 5,110 automatic-run envelope gives 5,174. The complete hourly
Node inventory has a separate 77-row cap, seven above the unchanged 70-row push
cap. Reserving those seven rows across all four main arrivals adds 28 registrations,
for a conservative 5,202 envelope, below the 6,000 reference target. This does not
spend the savings from removing normal CI's seven partial extension rows or
unrelated PR extension jobs. Manual/release admission remains
outside that envelope. Recompute the inventory and check the live organization
bucket before further increases.

The three Mac Node parts add two hosted jobs per run on `github` and `hybrid`, with no added Blacksmith registrations there. Normal Blacksmith routing adds two registrations per qualifying attempt-1 push or PR; manual runs and retries remain hosted. The matrix concurrency cap is three. GitHub's documented Enterprise macOS concurrency allowance is 50, shared with other hosted Mac workflows; it does not guarantee immediate runner admission. No runner class or repository capacity setting changes with this split.

`Release npm Cache Warm` (`release-npm-cache-warm.yml`) runs a hosted Linux job on scheduled and manual triggers to prepare an npm download seed from the latest published OpenClaw package with lifecycle scripts disabled. Its concurrency group is separate from push-triggered Vitest warming, so newer pushes cannot cancel a pending seed. Scheduled runs publish from `main`, so new release branches can restore that seed through GitHub's default-branch cache scope. Each seed starts empty and contains only the current baseline dependency graph. Cross-OS release checks first restore their candidate-specific cache, then a matching runtime/suite cache, then this shared seed. Only successful manual checks on `main` save candidate-specific downloads; disposable release branches restore without publishing branch-local copies, including on reruns. Only npm's content-addressed `_cacache` directory is archived; install prefixes, OpenClaw state, npm logs, and executable `npx` caches remain fresh. The producer and consumers use the same relative archive path and enable cross-OS archives. npm retains normal freshness and integrity checks and downloads missing platform-specific packages. This adds one hosted Linux job per scheduled or manual warmer run, no jobs on pushes, and no Blacksmith registrations.

Upstream PRs use the bounded changed-owner Node plan, including protected transitive consumers and fixed smoke tests. Broad inputs retain their owner coverage; missing or unresolved selection fails preflight. Upstream pushes use the integration compact. Native compact profiles are capped at 90 rows and GitHub-hosted at 96 rows, and plugin fallback packing is capped at 50. The final standard Node matrix also enforces 70 push rows, 77 main-tier validation rows, or 130 PR rows, including precise plans. Missing changed paths, missing current planner capabilities and planner errors fail preflight instead of emitting an incomplete successful matrix. Approved historical dispatches retain their full named plans. Count every emitted matrix row and nonmatrix job, including the conservative six-row Android inventory, independently of concurrency.

Android admits all four normal rows together regardless of runner route or attempt. With the former two-row cap, the hosted Wear job in [run 45383364302](https://github.com/openclaw/openclaw/actions/runs/45383364302) queued for 15.3 minutes and ran for 14.1 minutes. Four-way admission removes the workflow-imposed second wave without changing job count, placement, or planned runner-minutes. The conservative six-row registration allowance and the `4 × 150 + 21 × 210 = 5,010` registration envelope remain unchanged; the hybrid hosted offload budget still counts emitted rows, not concurrency. Runner availability and the actual wall-time gain still need timing from normal runs.

Preflight reserves the actual appended plugin Node rows before packing compact
core work. Hosted tooling tail compaction therefore starts when the remaining
Node budget is exceeded, even below the standalone compact cap (90 native or 96 hosted rows). Dist
descriptors belong to their separate matrix and do not consume this Node budget;
they still count toward the compact cap. The existing file-owner splitting,
timing weights, process boundaries, runner requirements, and admission limits
remain authoritative. If compaction cannot fit the complete inventory, preflight
fails instead of dropping work or increasing either cap.

GitHub-hosted and hybrid compact plans retain their usual short split targets when they fit.
If newly measured work still exceeds the row cap after normal packing retries,
the planner rebuilds from the same owners with a larger non-tooling time target.
It tries a scale based on the excess row count, then at most an eightfold scale.
GitHub-hosted plans cap the composite target at 1,680 seconds, below half the ordinary 60-minute
deadline. These are planning targets, not wall-time guarantees. Tooling file
partitions, incident-backed file ceilings, distinct-family rules, worker limits,
prerequisite ownership, row caps, and execution deadlines remain in force.
Every resulting job must fit its existing deadline, or admission still fails.
Hybrid recovery changes only the split targets: native bin budgets stay fixed.
The same split owner retains a separate hosted retry estimate, including complete
timing generations and worker-specific observations. Each recovered hybrid job
must also fit its existing deadline after adding hosted preparation once.
Packing checks that combined retry cost before joining groups, including runtime
placement, measured rebalancing, and final row-cap compaction. Native overlap
does not discount the serial hosted retry. Whole-config jobs retain their existing
120-minute allowance; a merge retains the shorter contributing job deadline.

Hosted tooling packing searches exchanges only for incoming tooling units.
Other owner groups remain separate anchors that can receive tooling; moving an
anchor into another bin is never admitted. Skipping those impossible exchanges
preserves the same placement order, inventory, and capacity checks.

Pure Blacksmith partitioning uses its native timing history, file costs, and
preparation budget. GitHub-only measurements cannot add native partitions.
GitHub and hybrid plans retain hosted costs; hybrid must still fit its hosted
retry path. Native worker limits, file coverage, and packing budgets are unchanged.

The approved row-cap increase raises compact plans from 80 to 90 rows and final Node matrices from 64/120 to 70/130 push/PR rows. It reserves room for the measured isolated Gateway-server family and measured plugin-envelope packing. At the limits, each run can admit six more Node registrations on push or ten more on PR; compact rows are already included in that total. Across the retained four-main/21-PR arrival envelope, the increase is `4 × 6 + 21 × 10 = 234`, taking the conservative ceiling from 4,776 to 5,010. Runner classes, workers, matrix concurrency and timeouts retain their existing policies. The cap increase alone does not establish a runtime improvement.

Full manual Node plans split the Gateway isolated/database-worker cohort with
the existing 64-file envelope limit and fixed file weights. Run
35727279415 exhausted its 60-minute job after completing the 18 isolated files
and passing cases from only 137 of 235 database-worker files. The current 257-file
inventory now occupies five complete, disjoint stripes, adding four manual jobs
while preserving both configs, two workers and the job deadline. Dispatches
route these rows to GitHub-hosted runners, so the split adds no Blacksmith
registrations. The final 70/130 push/PR row caps are unchanged;
neither the file limit nor advisory weights guarantee a wall time.

The shared plugin catch-all, QA and provider suites use native Vitest sharding, sized from the existing 90-file envelope budget. Their complete configs still own discovery and exclusions; the counting inventory never narrows execution to the directly changed plugin. At `2f7fb353`, the catch-all has 486 counting entries and 474 effective files across six jobs, QA has 238/232 across three, and providers have 275/256 across four. Counting entries include files excluded by Vitest, so the budget is conservative. Each job retains its existing worker limits, isolation policy and per-file module cleanup.

Process-bounded plugin fallback uses each test file's effective config owner,
including files migrated from ordinary plugin suites to database workers.
Broad fallback retains the complete selected config inventory, including
built-in plugins without package manifests; plugin-only changes keep their scope.
Even a single bounded envelope retains its explicit file scope, so it cannot
silently execute the larger whole config. Uneven bounded chunks use their own
file counts with the existing cost rates; native Vitest shards retain equal
shares of the complete config estimate.

All files routed to the database-worker config share a 20-file CI job ceiling,
including every co-located envelope. The effective config owns classification;
migrated files also retain any tighter original plugin job and process limits.
This partitions the 185-file native envelope from [run 35176277297](https://github.com/openclaw/openclaw/actions/runs/35176277297)
into ten non-overlapping envelopes. That run continued passing tests for more
than 58 minutes before the job deadline; it is a lower bound, not a completed
family timing sample. In [run 35477485803](https://github.com/openclaw/openclaw/actions/runs/35477485803),
root-only counting allowed 149 database-worker files in one serial job; its
test step took 27 minutes 30 seconds. The ceiling now prevents both oversized
migrated envelopes and their reassembly during cost packing. Fork isolation,
process file limits, worker limits, timeouts, and the 50-job fallback cap stay
unchanged. Cost estimates remain advisory; hosted CI must establish the resulting
job durations.

Ordinary Codex tests use isolated thread workers and inherit file parallelism from the shared worker budget. Each file retires its mocked module graph and globals; an ordinary process contains at most 24 files. Database-worker-routed Codex tests already use isolated forks and retain an independent 12-file bound. The 300-second no-output watchdog, test deadlines, and assertions remain unchanged. These scheduling bounds are independent of the timing-weight calibration; a larger process bound does not by itself establish a wall-time or matrix-row improvement.

Precise and fallback plugin envelopes share the same packing owner and a 300-second aggregate estimated budget per job, including multiple envelopes of the same config. This budget belongs only to changed-extension jobs; compact core budgets are unchanged. Members retain compatible runner/dist requirements and run one at a time. Packing retains each produced envelope's child process, environment, native shard arguments and include scope, including process-bounded Codex, Matrix and Telegram work. Envelopes with identical preparation requirements share one build before their separate processes run; its cost is charged once. Different preparation modes remain separate, and an envelope above the budget stays alone. Worker limits, runner classes, timeouts, coverage and serial stop-on-failure behavior are unchanged.

On the September 22 counting inventory, increasing this admission budget from 240 to 300 seconds packs the same 119 envelopes into 40 instead of 47 jobs. Their aggregate estimated work remains 10,140 seconds. Seven fewer checkouts/setups save an estimated 315–420 machine-seconds at 45–60 seconds per job. This is a packing projection, not measured elapsed-time proof; see [routing costs and the 15-minute qualification](routing-costs.md). All four row caps remain unchanged.

For explicitly bounded plugin configs, the prerequisite owner identifies files that need a built runtime. When those files span multiple envelopes, the producer groups them before applying the existing file limits, so unrelated tests do not cause repeated runtime builds. Each resulting envelope retains its actual prerequisite charge and measured file costs. Whole-config native Vitest shards retain their complete discovery and preparation contract.

Most fallback rates use median wrapper seconds per counting file from 371 successful envelopes across four contributing PR runs in a ten-green-run sample: [35490342736](https://github.com/openclaw/openclaw/actions/runs/35490342736), [35490482496](https://github.com/openclaw/openclaw/actions/runs/35490482496), and [35491344005](https://github.com/openclaw/openclaw/actions/runs/35491344005). The 27-config table includes Feishu at 0.411 seconds/file. Existing runtime preparation allowances remain conservative additions to these fallback estimates.

The Codex rates were refreshed after the app-server fixture began reusing database workers. The newest three successful qualifying PR runs at the September 20, 2026 21:25 UTC cutoff were [35537834254](https://github.com/openclaw/openclaw/actions/runs/35537834254), [35537743091](https://github.com/openclaw/openclaw/actions/runs/35537743091), and [35537672782](https://github.com/openclaw/openclaw/actions/runs/35537672782), all on two detected CPUs with a two-worker budget. Ordinary Codex envelopes, then serial, have a median rate of 2.490 seconds/file across 78 observations. The database-worker config's overall median, which includes Codex, changes from 7.582 to 7.599 seconds/file across 114 envelopes. Explicit database-worker app-server files use a conservative 17.31 seconds/file, rounded up from the slowest 11-file envelope's 190.394 seconds; the previous floor was 46.26. This keeps the native tail visible above the mixed config median. Summed case time is a different measure: those app-server files averaged 11.672 seconds across 207 file observations. The wrapper rates already incorporate worker scheduling and must not be divided by the worker count again.

This calibration preserves execution policy: ordinary Codex files remain serial and non-isolated, database-worker-routed Codex files retain isolated forks, and both keep their 12-file process bound. The 300-second no-output watchdog and test deadlines remain unchanged. Weight changes affect packing and predictions, not per-file scheduling.

The caps are 90 native or 96 hosted compact rows, 130 final PR Node rows and 70 final push Node rows; changed-extension fallback retains its 50-row cap. At the earlier 240-second budget, replaying PR #153435's 38 changed paths and a broad SDK fallback on the `9034c0aa` counting inventory with the refreshed Codex rates emitted 124 envelopes in 48 extension rows, down from 50 rows with the same envelope inventory and process bounds, for both changed sets:

| Profile    | Compact PR rows | Final PR Node rows before → after | Final push Node rows |
| ---------- | --------------: | --------------------------------: | -------------------: |
| Blacksmith |              76 |                         124 → 122 |                   56 |
| GitHub     |              82 |                         130 → 128 |                   54 |
| hybrid     |              72 |                         120 → 118 |                   47 |

Compact PR counts include two dist descriptors outside the Node matrix. Compact and push counts are unchanged because these Codex configs are outside compact groups, and upstream pushes do not append changed-extension envelopes. The largest Codex prediction falls from 609 to 291 seconds, including the existing 100-second runtime-preparation allowance. The remaining extension floor is 380 seconds in a non-Codex database-worker group. Overall longest predicted rows are 623 seconds on Blacksmith, 380 on GitHub, and 518 on hybrid. Every profile fits the landed caps, and the conservative registration ceiling remains the landed 5,010 bound.

With the effective-config ceiling and prerequisite grouping applied to the `f5138cb0b27f` inventory, broad fallback covers all 482 database-worker files exactly once in 47 jobs, with at most 20 worker files per job. The all-packaged-plugin precise plan covers 478 worker files in 47 extension jobs plus one selected core-test job; broad fallback additionally owns four built-in plugin files. Blacksmith, hybrid and GitHub final broad PR Node counts are 119, 113 and 125; push counts are 54, 44 and 49. Regular Codex runtime consumers share one prepared envelope instead of three, and Telegram consumers share one instead of two. The sole prepared database-worker envelope retains its original 11-file scope and the refreshed 291-second estimate. The total forecast is 10,167 seconds. These are planner counts and estimates, not new runtime measurements. The shared packing algorithm, current measured rates, time budgets and all row caps are unchanged.

Median rates are estimates, not elapsed-time guarantees. Before the Codex fixture change, replaying the historical 123-envelope layout against the largest matching observed child spans gave a 432.758-second combined envelope sum at 240 seconds, versus 520.688 seconds at the interim 320-second budget; its slowest individual envelope took 508.783 seconds. Whole-config observations can have different file inventories across source revisions. These are historical forecasts, not measured walls for the current combined jobs. The original job in run 35490342736 bundled 17 envelopes into 2,015.674 seconds of child spans and 2,049 seconds of wall time despite a 240-second prediction. Native PR CI must verify the improvement toward the ten-minute PR objective. Exact config/include-set observations and successful PR-run ingestion in the timing refit remain follow-up work; narrow PR samples must not prune unrelated observations merely because they were not selected.

GitHub-hosted core storage/state stripes also have a 64-file admission ceiling. In [run 35477045216](https://github.com/openclaw/openclaw/actions/runs/35477045216), a 203-file serial stripe continued passing tests until the one-hour job deadline; its 196-file sibling completed in 2,867 test seconds. The compact split owner bounds each hosted prerequisite-preserving stripe independently of older timing estimates, and the existing distinct-family rule prevents reassembly in one job. Blacksmith and hybrid retain their existing measured partitioning. Every file remains covered once, with fork isolation, serial file execution, worker limits, deadlines, and the 96-row hosted compact cap. This is a workload bound, not a measured new runtime; hosted CI must establish the resulting duration.

Eligible Blacksmith and hybrid compact bins with multiple ordinary groups request the existing 32-vCPU runner with two child-process slots. Initial packing retains the 360-second aggregate budget and completes Gateway serialization, runtime placement, and worker pinning before compaction. Required memory-based runner promotions apply before runtime placement compares donor and recipient capacity. Only jobs already admitted on the 32-class with two child-process slots are then repacked into 500-second bins. Those jobs may share capacity across logical runner classes while each child retains its original runner metadata and worker ceiling. Existing serial jobs retain their membership, ordering, estimates, and worker limits; widening their initial packing can concentrate slow Gateway work even when their final estimate remains below 360 seconds. Compatible parallel groups can fill the new budget without the ten-group cutoff retained by serial jobs. Blacksmith serial jobs retain their 200/276-second budgets; hybrid serial jobs retain 210 seconds. Exclusive jobs retain 150 seconds by default. Only complete ordinary hybrid bins of non-build CLI groups may use 250 seconds and share split siblings; every child must still fit 150 seconds. Groups above their existing serial cap stay alone. Exclusive groups, original single groups, dist descriptors and jobs with runtime preparation remain serial. Hybrid exclusive and dist bins retain their existing prerequisite sharing. The shard executor admits at most two processes only when the actual host has at least eight available CPUs and 24 GiB of memory; smaller capacity admits one. Each overlapping child keeps two Vitest workers, including a singleton left after compaction; inner project parallelism remains one during outer overlap. Serial source-only Telegram database-worker envelopes have the narrower [inner-process exception](routing-costs.md#telegram-process-overlap). Commands files follow the measured worker allocation in serial self-hosted rows, with a two-worker fallback for hosted, constrained, frozen, or overlapping execution; the existing non-isolated fork runner retains file-boundary cleanup. The primary `github` profile stays serial at 210 seconds. Preflight records the actual row count for each source revision; full inventory comparisons must preserve every original child plan and test input. Native elapsed-time, memory and cleanup evidence must establish the actual effect.

The `github` compact planner can place smaller ordinary groups on an already-required stronger logical runner. Each emitted job retains its strongest capacity owner, serial execution, original child processes and worker limits, the 210-second budget, and the ten-group limit. SDK and plugin runtime consumers are separated from ordinary files before packing; the SDK light project intersects shared include lists with its own inventory. Parent-derived fractional costs are rounded only at the emitted job boundary, so rounding small consumers cannot create a redundant runtime build. The shared packer can exchange groups to fill compatible capacity while rechecking complete replacements. Runtime-only hosted groups may share their strongest prerequisite within the existing 210-second serial budget; the build itself costs 160–166 seconds and is charged once per job. No-build exclusive groups keep their 150-second limit. Stranded tooling tails are sized against remaining compatible capacity before normal admission is reapplied. Exclusive, dist, oversized, and runtime-preparing bins retain their separate constraints.

The September 16 capacity repair removes the blanket post-packing 32-to-16 downgrade and the three named compact 32-to-16 overrides. On the inspected inventory, 18 existing hybrid jobs per push or broad PR return to the 32-class; the Blacksmith profile restores 19 push or 36 broad-PR placements, including agent-support and tooling. This changes zero total runner registrations and adds no hosted rows, so the conservative 5,010-registration envelope remains unchanged. Restoring real-Gateway E2E adds one 32-class assignment when that job is selected, for 19 hybrid assignments in total on this inventory, still with zero additional registrations. Other workflow sizing remains in place. These counts depend on the inventory; verify the emitted plan and actual eight-CPU/24-GiB admission before claiming a wall-time improvement.

Current pure Blacksmith plans use the 16-class for source-only serial tooling jobs whose complete file inventory has no compiler/artifact capacity fixture or explicit runner/memory anchor. Each group keeps its two-worker pin. Builds, dist, mixed configurations, overlapping jobs, and unknown file inventories retain their planned capacity. This final allocation rule preserves packing, group identities, test coverage, deadlines, and runner registrations; hosted and hybrid plans are unchanged. Existing Blacksmith file estimates remain historical estimates, so compare observed complete-job cost and duration after the change rather than assuming half the runner rate means half the bill.

Failed-job-only hybrid retries retain their original matrix and its admitted aggregate estimates when routing to hosted Ubuntu. They do not repack to 210 seconds. The existing capacity gate reduces concurrency to one on those hosts, while the retained two-slot descriptor keeps the two-worker child budget. Such retries can exceed the eight-minute normal-run objective; existing 60/120-minute job deadlines and watchdogs are unchanged. Requested runner labels do not establish actual CPU or memory capacity.

The final Node matrix admits longer estimated jobs first across compact and plugin descriptors. Plugin estimates reuse the extension batch cost owner, including existing process boundaries; runtime preparation is charged separately from the same prerequisite table used by compact jobs. Equal estimates and historical descriptors without estimates keep their original order. PR first attempts, including forks, whose Node planner backend is Blacksmith or hybrid admit up to 130 active Node rows on the default Blacksmith, explicit Blacksmith, or hybrid backend, matching the unchanged PR matrix cap. Hosted plans, RunsOn, retries, frozen targets, main, and all manual dispatches retain the 96-job ceiling. Admitted main and PR qualification dispatches also retain 96; this PR-event optimization is not part of their routing parity contract. In run `33449014227`, all 96 slots were occupied when the late QA job started; that dependency delay was matrix admission, not evidence of runner-registration throttling.

Expanded serial large/small jobs admit 360 predicted seconds; eligible hybrid parallel bins initially admit 360 before the final parallel-only compaction to 500 seconds. Native profiles retain a 90-row compact cap; hosted planning retains 96. The 150-second file-split and default exclusive-group budgets stay unchanged; complete non-build CLI bins alone may use the 250-second ordinary hybrid admission budget. The PR-only performance lifecycle file retains its 136-second fallback from native spans of 127.288/135.808 seconds in runs 33532741896/33545657559; upstream pushes omit that tooling family. Fork PR first attempts from any author plan Node shards with the default Blacksmith backend when repository variables are unavailable, and every profile participates in the same registration bound. The widest current workflow profiles retain up to 87 other potential rows (14 nonmatrix and 73 matrix), or 88 for historical targets without the UI named-project contract. The conservative cap-based envelope already includes twelve Control UI shards plus the browser-extension row on every profile. Excluding the four unconditionally hosted iOS rows, three hosted macOS Swift phases, and the hosted aggregate gate gives the conservative ceiling of 80 potentially eligible rows. This includes the new Control UI performance job; keep the ceiling rather than spending savings from consolidated checks. With the final Node caps, the bounds are 150 registrations per main run and 210 per PR. Two active main slots, both pending successors and the observed peak of 21 non-skipped PR arrivals give `4 × 150 + 21 × 210 = 5,010` registrations in five minutes. This leaves 990 within the 6,000 reference operating target for release work, adjacent repositories and carryover; it does not prove those arrivals fit. The earlier 19-arrival estimate is obsolete. Using the prior 4,826-registration reference, the bounded 2026-09-02 cohort audit counted 321 unassigned Blacksmith jobs and reserved nine auxiliary rows, giving `4,826 + 321 + 9 = 5,156` planned registrations and an 844-row allowance below that reference. Its 40 exact attempts covered 4,830 jobs; queued observations spanned 21:50:48–21:57:11 UTC and were not simultaneous. Already-assigned jobs, old approval-waiting runs, unobserved retries and unlisted organization work remain outside that cohort, so this is a conditional planning bound rather than a live organization balance. Evaluate a single PR trial using its actual emitted rows separately from the rollout model. Budget all six npm qualification jobs and the relevant full-release children; a shared-token quota response or unused bucket does not establish organization-wide usage or physical runner capacity.

`checks-ui-e2e` emits up to eleven rows for ordinary upstream PR/main plans with the named-project contract and a known changed-path inventory: ten weighted Control UI shards and one browser-extension row. PRs that select only the affected test files use fewer Control UI shards. Full manual inventories, forks, and unknown changed paths retain thirteen rows, so the existing registration ceiling is unchanged. Six shards timed out in 21 of 47 hourly main runs (2026-11-11 to 2026-11-13): hosted AMD EPYC 7763 runners took 1.31-1.36 times the planned cold wall, and the tallest cold shard (about 1,020 seconds with bundle build, Chromium launch and the compiled-worker preparation) reached the 20-minute step limit. Nine shards brought it to about 715 seconds, but the inventory has since grown to 1,090 files and full-inventory PR runs reached the limit again (2026-12-23); ten shards apply to PR and main plans alike. Control UI shards use the 16-class; the browser row uses the 8-class unless admitted to hosted Ubuntu by the bounded hybrid plan. Historical targets without the contract retain four total rows on the Blacksmith planner profile or fourteen on GitHub and hybrid profiles. The 2026-09-02 inventory at `49fb9c5` contains 359 files: 329 parallel bundle consumers, three parallel self-owned files, seven serial bundle consumers, and 20 serial private source/custom-build files. Ordinary CI excludes seven real-Gateway files, leaving 352. Four native projects represent resource ownership without adding jobs or execution phases: `ui-e2e-bundled` and `ui-e2e-standalone` share group 0 with two workers by default or three in ordinary CI, then `ui-e2e-serial` and `ui-e2e-serial-standalone` share group 1 with one worker. Local throttling and explicit worker limits still apply. The shared weighted sequencer charges each file by its measured duration divided by that project's effective worker count and assigns every discovered specification once across the selected Control UI rows. The root config keeps the complete inventory visible for discovery. Serial scheduling still protects private source servers that share a Vite optimizer cache, real Gateways, and the runtime-budget measurement; test cases, deadlines, and isolation are unchanged.

Every selected project discovers Chromium. The first selected bundle-consuming project builds one private production bundle/preview and publishes its URL through Vitest's invocation-scoped root context; later consumers share it until invocation teardown. Standalone projects have no bundle setup or URL bridge, so standalone-only selections skip that build. Enabled manual proof capture uses the shared upload directory, including the MCP and Logs suites.

Ordinary and real-Gateway Control UI jobs upload allowlisted `failure.public.json` summaries and retain them for seven days, with separate artifact paths for each job and run attempt. When the ordinary mocked-Gateway E2E test step fails, it also uploads the existing `failure.private.json` reports and `failure.private.png` screenshots as `control-ui-e2e-failure-<shard>-<attempt>`. The reports include the final page URL and a bounded, timestamped browser event trace (main-frame navigations, console messages, page errors, and failed requests), rather than a Playwright Trace Viewer archive. Collection runs only after failure, adds no recording work to passing tests, and caps the additional artifact at 64 MiB per shard before compression; omitted files produce warnings. Real-Gateway jobs retain the public-summary-only boundary. Older frozen targets without matching captures produce no upload.

The real-Gateway lane uses three concurrent jobs for main-tier validation, three jobs capped at two concurrent for eligible releases and exact builds with a compatible target planner, and two jobs for ordinary PRs. Measured timings balance serial work before audited parallel files and order cold starts. Selected standalone companions share each row's existing two-worker phase after serial execution without acquiring a bundled preview. The real node/SSH desktop resize composition is release-only; its bootstrap runs once on the first row only when the desktop spec belongs to the already selected inventory. Full manual/release runs and direct desktop-spec edits select it. Frequent authenticated-resize, view-only filtering, revocation, takeover, and UI sizing tests remain in ordinary CI; real guest geometry and the complete two-browser/two-transport composition remain in release verification. The planner owns row placement; it and the Vitest config consume the same parallel-eligibility allowlist in `vitest.ui-paths.mjs`. Each job requires a clean checkout and completed runtime, private QA, and standard Control UI artifacts from `OPENCLAW_BUILD_PRIVATE_QA=1 OPENCLAW_RUN_NODE_SKIP_DTS_BUILD=1 pnpm build`; `build-artifacts` retains SDK declaration generation and validation. Source and built outputs stay unchanged until all workers and children finish, and readiness failures stop without rebuilding or falling back. Audited fixtures keep their private HOME, state, ports, cleanup, and existing two-worker bound. Selected invocation-preview consumers and the platform-family fixture serve the validated standard Control UI assets through private previews without rebuilding them. The preview passes the artifact identity to default mocked Gateway hellos; explicit identity overrides and build-skew checks remain intact. Ordinary local runs retain private UI builds. Exact builds use the checked-out revision's own real-Gateway inventory. Targets without the prebuilt config, group codec, or shard planner retain one complete job; the ordinary local config keeps its serial policy.

The original two-worker rollout had a controlled Linux comparison covering its then-complete inventory of 14 files and 25 tests, reducing invocation elapsed time from 309.374 to 202.027 seconds. Those historical results do not measure later allowlist additions, complete CI timing, or achievement of the CI latency target.

Eligible `control-ui` rows request `blacksmith-16vcpu-ubuntu-2404`; the browser-extension row keeps the 8-vCPU request when optional hosted admission is closed, and eligible real-Gateway jobs request the 32-class. Backend, event, contributor-trust and cache-write boundaries are unchanged, including hybrid first attempts and trusted contributor forks. Historical [run 33692146223](https://github.com/openclaw/openclaw/actions/runs/33692146223) had two slowest UI rows requesting the 8-vCPU label but reporting two CPUs; their 356/383-second test steps set the 8:20 non-Windows wall. That run's 32-vCPU jobs reported eight CPUs. The larger request added no workers. In historical [run 33695337496](https://github.com/openclaw/openclaw/actions/runs/33695337496), all twelve UI rows on the 32-class reported eight CPUs and finished by 4:38 from workflow creation, with 102–145-second test steps. Those measurements do not establish timings on today's 16-class route. Stale file weights still need the existing refit's independent-run and replacement thresholds, rather than a one-run manual adjustment.

In [run 35028248954, UI job 6/7](https://github.com/openclaw/openclaw/actions/runs/35028248954/job/104582299257), the six-shard Control UI plan requested the 16-class and reported four CPUs. Setup took about 3m45s before the test command. The job recorded 168 passing tests and three failures before cancellation about 25m07s after runner startup; a test completed three seconds before cancellation. The twelve-shard plan still needs native CI timing proof, and widening the plan does not resolve those assertions or guarantee completion within the unchanged deadline.

Real-Gateway rows request the 16-class for current targets and retain the 32-class for frozen or unclassified targets. Main-tier validation adds one job and possible registration over the two-row plan; ordinary PRs omit this lane. Blacksmith real-Gateway rows have a 30-minute job budget and hosted fallbacks retain 40 minutes. This scoped allowance adds no jobs, registrations, or workers and leaves test deadlines unchanged. It follows a confirmed 20-minute job timeout with 16 of 17 files complete in [run 38590548763](https://github.com/openclaw/openclaw/actions/runs/38590548763/job/115948443520); a natural run must establish whether the allowance is sufficient. The split does not change backend, contributor-trust, retry, or cache routing.

The browser-extension row prepares only its native-host runtime JavaScript and assets through the existing `qaRuntime` build profile rather than rebuilding declarations and the Control UI. Both the eleven-row ordinary plan and thirteen-row full-inventory plan stay inside the existing conservative registration bound. A failed-job-only retry retains its previously emitted matrix, including older plans with six Control UI shards. PR retries and hybrid push retries select hosted Ubuntu through live routing, so they may take longer; the existing 25-minute timeout is unchanged. Rerunning preflight selects up to ten Control UI shards for an ordinary known-inventory plan, or twelve for complete validation, plus the browser-extension row. Matrices emitted before worker metadata existed retain the two-worker fallback. Upstream push retries on the Blacksmith profile retain Blacksmith routing. The `max-parallel` ceiling stays 14 for historical targets without the named-project contract, which retain their previous width. Physical capacity must be checked separately from the registration bound.

The previous thirteen-serial-shard layout consumed 4,258 job-seconds in successful [run 33494931388](https://github.com/openclaw/openclaw/actions/runs/33494931388) on 2026-09-01, averaging 327.5 seconds per Control UI row; preflight added 39 seconds and the tail row took 363 seconds. The current projects reduce the modeled body through bounded bundled concurrency. In run `33638745824`, twelve successful first-attempt Control UI rows had median/p90 test steps of 197/235 seconds, while their checkout median reached 116.5 seconds. Reducing thirteen Control UI shards to twelve removed one repeated checkout and setup without combining the separate browser-extension work. The current Control UI target is eight minutes per ordinary job within the fifteen-minute PR/main workflow objective. Measure queueing, checkout, setup and test work separately; the final gate still waits for the other selected jobs. The historical serial layout and the single hosted retry are not paired performance comparisons.

Upstream-repo CI keeps Blacksmith as the default runner path for pushes and first-attempt same-repo pull-request runs when the backend is unset or `blacksmith`. Hybrid keeps the heavy set plus the named critical-path plateau lanes on Blacksmith for attempt 1; other light lanes and every rerun Blacksmith lane use GitHub-hosted capacity. Pull-request retries of both UI E2E jobs use GitHub-hosted Ubuntu in every mode; push retries remain on their normal backend unless hybrid fallback applies. Manual `workflow_dispatch` and other repository runs use GitHub-hosted runners for the main test/build lanes. With an unset or `blacksmith` backend, ordinary upstream manual dispatches (`release_gate: false`) can still run the seven `check-shard` rows on their Blacksmith matrix runners; release-gate check rows remain hosted. Same-repo hybrid Full Release Validation sends only frozen-candidate lint to its matrix runner, both for exact main-ancestor SHAs without a release context and for upstream release-context candidates. These manual admissions are outside the main/PR arrival estimate above. The [`github` backend](runners.md#runner-backend-modes) provides a manual repository-wide fallback; upstream runs do not check Blacksmith queue health or mutate the variable automatically.

## Vitest worker sizing

### Fixed job preparation

The September 20 overhead sample measured all job steps in green main run
`35520044205` and green PR run `35456568835`. Main had 72 active jobs and a
16m45s workflow wall; the PR had 152 active jobs and a 26m25s wall. Checkout
medians were 9/8 seconds and Node setup medians were 13/13 seconds. Across each
run, checkout plus setup consumed 30.63/82.18 machine-minutes. The jobs API
reports composite setup as one step; sampled logs confirmed dependency/store
hits and measured cold worker preparation at 7.1–21.7 seconds inside test steps.
These different inventories are baselines, not a paired performance comparison.

Compiled-worker reuse adds no jobs, registrations, test processes, or workers.
It uses the existing protected warmer and restore-only Actions cache mechanism.
The warm result must include transfer, validation, and joined cleanup; an archive
hit alone does not establish savings. Initial PR runs remain cold until the
protected warmer publishes the new namespace. Removing unused build archive
uploads saves their measured 5–6 seconds plus packing and plugin-asset upload
time in the artifact job, which was not the finishing bottleneck in either
baseline. Node runtime builds remain separate to preserve parallel startup and
private-QA output variants. Checkout already fetches depth-one selected source;
historical test prerequisites and revision-comparison inputs stay with their
existing owners.

Keep the full source checkout for UI E2E jobs. An October 16 blobless sparse
checkout trial excluded 48.31 MiB of logical mobile/macOS app content, but its
Blacksmith UI checkout took 56s and its hosted browser checkout 58s in
[run 38866595993](https://github.com/openclaw/openclaw/actions/runs/38866595993).
Full UI checkouts in that run took 22–38s. These small, unpaired samples did
not qualify the trial for rollout and do not establish a billing delta.
Future trials must include filtered fetch, lazy materialization, and harness
export in complete checkout timing; omitted logical bytes are not transfer or
cost savings.

A Linux Testbox check on four CPUs, 15.4 GiB RAM, and Node 24.19.0 measured
preparation plus joined cleanup at 8.43/9.44 seconds without reuse and 3.21/3.17
seconds after restoring a 30 MiB archive. Peak process RSS fell from
2.59–2.66 GiB to 0.55 GiB. The two-sample midpoint saves 5.75 seconds before
download and extraction; transport must cost less than that to improve a
consumer's wall. The producer took 9.38 seconds on a cold cache. These are
preparation measurements, not full-workflow or production cache-hit rates.

At 36 runs per eight hours, one second saved across 152 active jobs is 1.52
machine-hours per eight-hour window, or 4.56 hours if that rate persists all day.
Use each run's actual eligible count; requested vCPU cost and machine wall time
are separate measures.

### Worker ceilings

Current serial self-hosted Node jobs sample the shared worker scheduler after
runtime preparation. Hosts with fewer than eight available CPUs or less than
24 GiB retain the workflow's existing CPU-based ceiling. Hosted runners, frozen
targets, and overlapping plans also retain their existing ceilings. Interactive
local scheduling is unchanged.

| Requested Blacksmith class | Observed CPUs / RAM | Serial job ceiling with headroom | Overlapping child ceiling |
| -------------------------- | ------------------- | -------------------------------: | ------------------------: |
| 4 / 8                      | 2 / 7.66 GiB        |                                2 |                         2 |
| 16                         | 4 / 15.42 GiB       |                                3 |                         2 |
| 32                         | 8 / 30.95 GiB       |                                8 |                         2 |

Group pins can lower these ceilings. The `agentic-gateway-core-2`,
`agentic-agents-embedded-base-*`, `agentic-agents-embedded-run`, and
`agentic-agents-tools` families, commands groups, and the whole `agentic-cli`
group use measured workers on Blacksmith and hybrid profiles, with
`fallbackMaxWorkers: 2`. Full CLI bins request
`blacksmith-32vcpu-ubuntu-2404` after packing and retain serial execution. The
observed eight-CPU/30.95-GiB allocation can admit eight workers; actual CPU,
memory, and load still determine the ceiling. The shard runner applies the
two-worker fallback on hosted, frozen, constrained, or overlapping execution,
intersected with any lower job or group limit. The four-CPU/15.42-GiB 16-class
allocation receives that fallback even when the workflow ceiling is three.
GitHub-hosted planning, `agentic-cli-process`, and other timing-sensitive groups
retain their existing pins. Gateway plans still run exclusively; unproven
siblings sharing its serial bin retain their two-worker group caps. The CLI
inventory, split policies, timing weights, and admission budgets are unchanged.

The `agentic-gateway-server-isolated` family, including its database-worker
config, keeps two workers on Blacksmith and hybrid profiles. Current-source
first-sign-in CI exceeded its unchanged 90-second deadline under the eight-worker
allocation; an eight-worker baseline control completed in 85.4 seconds, leaving
little margin. The two-worker budget restores cold-startup headroom without
changing test deadlines, assertions, inventory, or cleanup. Existing host admission
and fallback rules, the independently planned GitHub profile, and the separate
four-worker Gateway methods policy remain unchanged.

The historical [September 20 paired check](https://github.com/openclaw/openclaw/actions/runs/35543209292)
at source `39b3aa10677c99af54e3bffb43cadf3bb6c89eb8` used the same eight-CPU,
30.95 GiB, Node 24.19.0 Testbox for a fixed 2/8/8/2
sequence, with fresh JavaScript cache paths for each round. Every round ran the
same 114 files and passed 2,776 tests with one existing skip. Two-worker walls
were 481.535 and 474.459 seconds; eight-worker walls were 225.123 and 225.151
seconds, a 52.9% reduction in the midpoint. Peak summed process RSS rose from
8.71 to 20.70 GiB, and aggregate user plus system CPU increased about 8.1%.
No descendant processes survived a round. The remaining 14 runtime-bearing
files also passed at eight workers, with 39 passing tests, one existing skip,
and 14.96 GiB peak summed RSS. These measurements cover that source's 128-file
cohort. Its inventory and shared Gateway fixtures have since changed;
candidate-specific functional, memory, and cleanup proof must be recorded
separately. The 52.9% result does not establish a current-source or whole-CI
speedup. Existing two-worker timing generations stay
as advisory floors until the normal complete-group refit replaces them.

Commands splitting and packing retain the conservative two-worker retry budget.
File floors and known worker-specific observations are charged before packing;
the later worker selection cannot add unbudgeted work to a full row.
After placement, their predicted child seconds use the expected allocation:
eight on uncapped serial 32-class rows and two on constrained or overlapping rows, capped
by file count and bounded below by the longest file. Runtime preparation is not
divided. Separate timing identities preserve direct two/eight-worker samples;
new parallel observations are not divided as though they were serial. Live
CPU load and memory pressure can lower the scheduler's allocation.

Embedded base, attempt-runner, and tool files follow the shared scheduler's file
parallelism. The base keeps three balanced stripes for its large harness files;
the separate overflow-compaction and incomplete-turn configs remain serial.
Parallel agent wall times use distinct timing keys. Until those measurements
arrive, the planner divides legacy serial costs by two effective workers while
retaining the largest indivisible file's cost. Fresh parallel measurements
replace that fallback without another discount.

Agents-core files share the configured worker pool, including local scheduling
and its one-worker throttle. Compact agents-core groups retain a two-worker cap.
Their initial estimates divide serial timing history by the effective file
workers, preserving the cost of an indivisible file. Separate parallel timing
keys let subsequent measurements replace those estimates without being divided
again. The file inventory and import-heavy CLI stripes remain unchanged.

Tooling files use the shared worker scheduler instead of forcing one file at a
time. Compact tooling groups retain their two-worker cap and exclusive child
admission. Their planner estimate uses current file costs divided by the effective
worker count, bounded below by the longest file; a single slow file cannot benefit
from file parallelism. Historical serial group totals no longer floor those
estimates. Docker helper fixtures retain their separate serial config, and the
isolated tooling config keeps fresh module state without disabling file parallelism.
Focused tooling plans defer unrelated full-suite inventory discovery and retain
both the boundary and built TUI checks. Other precise selections and broad plans
keep their complete registered suite owners.

The specialized Codex, Slack, Telegram, package-contract, and release-only plugin
configs also inherit file scheduling from the worker ceiling. Codex, Telegram,
package contracts, and plugins keep isolated module graphs. Slack uses file-local
transport fixtures and the existing runner's module cleanup between files, so
forks can reuse their prepared dependencies. Slack and the plugin runtime use
forks for the application main-thread SQLite worker broker. Ordinary
Telegram files share a process within each existing ten-file job envelope, while
native Telegram database-worker files retain their one-file process lifetime.
The plugin shard stays release-only. These changes reduce process overhead and
allow file concurrency without expanding the job inventory or worker budgets.
Slack and Telegram multi-file estimates conservatively discount their historical
serial rates by 1.2 after two-worker qualification. Singleton and native-worker
costs stay unchanged; new parallel measurements replace those serial references
without another discount. Packing saves one Node PR row on each runner profile,
with unchanged compact and push budgets.

The [September 19 check](https://github.com/openclaw/openclaw/actions/runs/35441442486)
ran two predefined samples per cell on eight CPUs, 30.95 GiB, and Node 24.19.0.
All twelve samples passed. Single-plan cells ran all 293 core-2 files; two-plan
cells also ran the complete core-1 group concurrently through a disposable
check-only admission exception. Production Gateway exclusivity remains intact.
The default resolved to three workers.

|     Workers | Plans | Wall seconds, both samples | Peak summed RSS | Peak process RSS |
| ----------: | ----: | -------------------------- | --------------: | ---------------: |
| 3 (default) |     1 | 313.0 / 288.8              |        5.92 GiB |         5.63 GiB |
|           6 |     1 | 248.5 / 239.7              |        8.49 GiB |         8.12 GiB |
|           8 |     1 | 252.5 / 254.5              |       10.08 GiB |         9.69 GiB |
| 3 (default) |     2 | 364.9 / 347.2              |        9.04 GiB |         5.66 GiB |
|           6 |     2 | 359.0 / 316.4              |       12.12 GiB |         7.46 GiB |
|           8 |     2 | 380.0 / 339.6              |       14.71 GiB |         8.59 GiB |

Eight workers reduced the single-plan midpoint by 15.8%; six reduced it by
18.9%. Eight did not improve the combined two-plan wall, and six was slightly
faster in both layouts. These two-sample comparisons do not establish a precise
optimum or a full-workflow speedup. No failures were rerun, and no test assertions
or deadlines changed.

The CI memory tiers reserve 25% of total capacity for other work. Two copies of
the worst eight-worker single-plan RSS need `2 × 10.08 = 20.16 GiB`, fitting
within `28 × 0.75 = 21 GiB`. The six-worker bound is
`2 × 8.49 = 16.98 GiB`, fitting within `24 × 0.75 = 18 GiB`. Actual overlapping
RSS already includes both plans and is not multiplied again. This gives six
workers from 24 to below 28 GiB and eight from 28 through 128 GiB on hosts with
at least eight CPUs. Larger memory tiers, explicit overrides, the 16-worker cap,
load backoff, cgroup constraints, and the free-memory limits remain in place.
At most 8 GiB of free/process-available memory still caps automatic workers at
two; at most 4 GiB caps them at one. Committed timing weights are unchanged.

## Owner-path and release coverage

Docker seed runs one published-upgrade survivor on every admitted upstream main
run; QA Smoke retains owner-path selection. Ordinary manual CI and Full Release
Validation select all six Docker seed lanes. Main builds the complete runtime,
workspace package declarations, and public SDK declarations through
`ciArtifacts` before standard packaging;
manual/release runs retain full package generation. Pull requests and their
exact-head fallback dispatches omit these jobs,
real-Gateway UI, and named built-process verifiers. Unit/boundary and mocked
Gateway coverage remain. The complete-file proof inventory belongs to
`scripts/lib/ci-test-tier-policy.mts` and applies to precise and compact PR
plans after owner resolution. Retained main proofs and the full manual inventory
keep every assertion.

The Windows planner consumes all explicit files in the two existing package
scripts and keeps every file intact. Reference run `35520647082` had
689/837-second Windows jobs. The first five-row run `35530187452` passed all
Windows tests in 333/496/425/450/370 seconds, exposing both uneven file costs
and a duplicated 67.2-second runtime build.

The planner now uses elapsed whole-file segments from that run, including
imports and hooks, instead of summed concurrent case times. Shared Vitest
metadata groups compatible project files together; an oversized project splits
only at file boundaries. The shared runtime prerequisite owner places its
consumers together, so preparation happens once before Vitest workers start.
This includes the ordinary Claude CLI executable-launch integration test: its
native, Node-leading, and npm-shim variants reuse prepared dist instead of
building TypeScript inside the 240-second CLI-preparation budget. Current project
invocations fall from 72 to 35, without changing process isolation or coverage.
The model reserves 104 seconds per row for observed setup, shared worker
compilation, and wrapper transitions, plus 68 seconds for the one runtime
preparation. It retains a three-second fallback for unmeasured files.
That initial calibration predicted 489 seconds with four rows and 412 seconds
with five. It retained all 133 reference files and the shared worker-artifact
fixture. Those estimates did not include the later worker-deployment slowdown.

The worker-deployment file passed in 665.5 seconds in
[run 49627317712](https://github.com/openclaw/openclaw/actions/runs/49627317712)
and 826.737 seconds in the
[exact Windows replay](https://github.com/openclaw/openclaw/actions/runs/49636698183).
Its price is now 826.8 seconds, rounding the slower observation upward to the
model's 0.1-second precision. The existing packing algorithm gives this whole
file its own row; its 931-second prediction includes the 104-second setup reserve.
The five-row cap, complete inventory, worker policy, and deadlines stay unchanged.
This corrects placement and the estimate; it does not speed up the test itself
or prove a hosted wall-time reduction. The worker-artifact price stays unchanged
pending a separate calibration.

The worker-artifact fixture remains a Windows follow-up: the reference logged
one shared 18.087-second compile, then at least 139.608 seconds before its last
case finished (213.267 seconds summed concurrent cases). The first five-row run measured 170.203 seconds elapsed for the whole file
versus 217.299 summed concurrent case seconds. Profile generation
copy/verification and borrower startup on Windows before another optimization.

The original calibration's historical projections left the reference
924-second critical path unchanged through proof tiering alone.
With that five-row Windows model and every C1–C6 target shard at or below 500 seconds,
retaining the recorded Node matrix waits gives 793 seconds, led by compact-small-46.
If all job queues instead stay below eight seconds, compact-small-4 still gives
680 seconds. The 96-row Node concurrency cap caused observed waits of 140–160
seconds; reducing proof admission does not prove those waits disappear. Neither
scenario claims the ten-minute goal is already achieved. These projections
predate the worker-deployment recalibration and do not describe its 931-second row.

Full-tier Windows expansion adds at most three non-Node registrations. Without
spending any PR proof savings, use 83 potentially eligible non-Node rows and the
unchanged 70/130 Node caps: `4 × 153 + 21 × 213 = 5,085`, leaving 915 below the
6,000 reference envelope. Historical calculations elsewhere on this page use
the earlier two-row Windows inventory. Compact90, push70, PR130, and the
96-concurrent-Node limit remain unchanged. The daily timing refit still observes
main and release proofs; no committed weight baseline was changed for tiering.

| Lane                            | PR coverage                                                                                             | Main/manual and full release coverage                                                                       |
| ------------------------------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Docker seed                     | Existing per-lane changed owners, alongside selector/update/Doctor/state tests                          | Published-upgrade survivor on every admitted upstream main run; all six lanes on ordinary manual/release CI |
| QA Smoke CI                     | Existing QA/channel/packaging owner scope, alongside focused unit suites                                | Owner-selected main; complete supported smoke profile on manual CI                                          |
| Real-Gateway UI                 | UI units and mocked-Gateway browser projects                                                            | Existing selected main/manual real-Gateway inventory                                                        |
| Built process proofs            | Browser registration, Doctor persistence, Discord multipart, SQLite store, watch and TUI boundary tests | Native host, Doctor, Discord, SQLite, watch and TUI canaries in build-artifacts                             |
| Doctor refusal / Codex recovery | Doctor admission/repair and harness replacement/cancellation boundaries                                 | Complete files in main/manual Node plans                                                                    |
| Windows                         | All 133 native unit/boundary/process files in measured whole-file rows                                  | Same inventory, historical targets retain their package commands                                            |

## Measured shard weights

Infrastructure and host-owned SQLite test consumers also follow the existing
worker ceiling, retaining isolated forks and fixture-owned home/state directories.
Directory-sensitive regressions run in joined child processes, and backup command
fixtures consume the invocation's prepared runtime. File parallelism does not add
compact groups, runner registrations, or a separate worker budget.

Gateway core, database-worker, methods, methods-isolated, server, and
server-isolated configs run with exclusive plan admission. Cold in-process
Gateway boot measured 37 seconds alone and 50 seconds under contention against
a 90-second test budget. Ordinary packed plans before each exclusive plan join
before it starts; the exclusive plan joins before later plans start. Ordinary
spans admit at most two plans on CI hosts with at least eight available CPUs and
24 GiB memory. Root, full-agentic, and Gateway aggregates retain the same fence.
Portable runners without joined process groups keep Gateway-containing jobs
serial, as do callers sharing a final cache leaf. Plan admission retains the
existing summed duration budgets, runner allocations, and per-plan worker limits.
This adds no jobs. The shard runner enforces the same exclusive fence even when
a caller requests two plans. Precise changed-test
selection retains the Gateway config owner and its admission metadata.
Gateway admission is finalized before runtime placement, so inventory changes
retain the admitted job ceiling instead of creating a different group policy.

Direct CI invocations with multiple literal test-file targets use this bounded
admission when their process groups and cache leaves are scheduler-owned and
their output goes to the console only. Outside GitHub Actions that is the
default. In GitHub Actions, or when an E2E or package-contract plan is selected,
request it with a console reporter such as `--reporter=dot` and
`--coverage.enabled=false`, or use the existing multi-invocation JSON report
owner. Runs with `--api` or `--inspect` stay serial by default because plans
would share the port; do not add those output flags to them. Coverage, file and custom reporters stay serial, and so do GitHub summary
reporters; explicit parallel overrides retain their caller-owned output policy.
Outside GitHub Actions the 24 GiB floor also counts a container memory limit.
Selected specs and file membership remain unchanged. Explicit local parallel
settings and full-suite continuation retain their existing behavior. Focused CI
shards stop admission after failure even when inner processes overlap, unless
ordinary joined failures have explicit continuation enabled. Automatic admission
also stops after an unverified join and drains admitted work; bounded scheduling
does not establish that a full protected proof fits its lease or workflow deadline.

Ordinary compact Gateway bins retain their 300-second predicted test budget.
Formerly parallel bins keep their two-worker ceiling through the job environment,
except measured Gateway bins whose other groups retain that ceiling individually.

Gateway methods use four workers only in serial, non-frozen self-hosted jobs
with at least eight actual CPUs and 28 GiB RAM. Constrained hosts, overlapping
jobs, hosted retries, and frozen targets retain two workers. The four-worker
timing identity stays separate from two-worker history. Three Linux Testbox
replays of the original slow row passed with peak summed RSS below 9 GiB and
at least 6.7 GiB available on a four-CPU, 15.4-GiB machine. The smaller proof
host explicitly exercised four methods workers; production admission keeps the
larger memory reserve. These replays establish the tested row, not a whole-CI
latency guarantee.

The planner retains aggregate work limits and also admits parallel bins only when
the executor's ordered two-slot queue fits 300 test seconds. The reported test-step
wall uses that same queue, so the longest child is never divided by two. Once-per-job runtime preparation
is separate: 52 recent 8-class builds took 41–55 seconds, so its planning reserve
is 60 seconds. The private-QA reserve remains 104 seconds. Include checkout,
setup, preparation, dependency waits, and the final gate in workflow projections.

Oversized CLI and Blacksmith agent-support families use the existing file
splitter, preserving complete inventories and their serial resource policy.
Precisely selected, source-only CLI, Gateway client/server, and embedded-agent
jobs use the 16-class when every serial group has one qualified config, one or
two explicit files, and a two-worker pin or fallback. A job-level two-worker cap
also qualifies when the group has no explicit pin. An explicit wider worker
pin keeps the planned capacity. Apply this choice after packing; keep complete
families, unqualified configs, builds, memory floors, and explicit large-runner
anchors at their planned capacity. Resource-gated tooling tests remain outside
this rule.
RunsOn inherits the same hybrid choice for these retained Blacksmith jobs.
The singleton `src/gateway/mcp-app-extension-runtime.test.ts` in `gateway-core`
and `src/agents/cli-runner.helpers.test.ts` in `agents-core` also qualify under
the same guards. Other files in those configs retain their planned capacity.
At `137e7b2abc87`, a serial five-file replay through the production executor
passed all 56 tests on both Bun (93.8 seconds) and Node (125.2 seconds) on a
[16-class Testbox](https://github.com/openclaw/openclaw/actions/runs/39097664576).
The machine supplied four CPUs and 15.42 GiB RAM. Whole-machine peak used memory
was 5.00 GiB on Bun and 5.22 GiB on Node; both observed zero OOM kills and at most
268 KiB of swap use. The replay included the selected embedded-agent and Gateway
client siblings. Its infra file remains outside this rule: the current planner
permits parallel execution without the required two-worker bound. These are
capacity measurements; native billed savings still need post-merge observation.
The isolated `attempt.llm-boundary.cache-stability.test.ts` selection also uses
the 16-class when it is the group's only file and the same guards hold. A complete
replay at `33488188fcab` passed all 19 tests in 105 seconds through the production
shard executor, using four CPUs, a 12-GiB memory limit, and no swap. Peak memory was
4.23 GiB with no OOMs. This qualifies that file only; any unqualified isolated
sibling keeps the whole job at its planned capacity. Native latency and billed
savings for this selection still need post-merge observation.
The singleton `src/gateway/board-store.test.ts` selection also uses the 16-class
when it is the job's only group, with two explicit workers and a two-worker
fallback. Its 28-GiB worker-admission threshold remains intact. A complete replay
at `ece4639ff930` passed all five tests and joined cleanup in 40.78 seconds on
four CPUs and 15.42 GiB RAM. Maximum process RSS was 3.17 GiB; this is not an
aggregate VM peak. This qualifies only that exact selection, not the database
worker family or mixed jobs. Native billed savings still need observation.
Ordinary self-hosted groups can share the existing promoted 32-class capacity
across logical classes, and the existing group exchange fills stranded capacity.
Hybrid packing keeps descending-cost initial placement when the completed plan
fits its row cap, preserving existing serial Gateway recipients for runtime work.
Only an over-cap plan is rebuilt once with serial Gateway groups before flexible
parallel groups, preserving space for repeated stripe families before the final
parallel repack. The alternate reruns all admission and runtime-placement checks
with the same family, time, and worker constraints; it still fails if over cap.
The final 70/130 push/PR caps remain unchanged. Native compact admission allows 90 rows, while hosted admission allows 96. Native tooling bins retain separate
two-worker child processes and a 300-second test budget. Rows containing the
partitioned changed-Node planner proof use 150 seconds in both initial packing
and measured rebalancing; both reserve 60 seconds for job setup.

Hourly hybrid main validation carries the complete tooling family, so its ordinary
tooling rows use 420 test seconds plus 60 seconds of setup in initial packing,
measured rebalancing, and final capacity packing. Planner-proof rows keep 150 seconds; PR, push, release,
and hosted plans keep their budgets and emit identical matrices. A 480-second row
stays within the eight-minute objective and below main's existing 500-second
parallel rows. On the October 14, 2026 inventory, main's first packing pass planned
80 jobs and reached the 78-job compact cap (76 Node plus two dist rows) only after
the Gateway-first rebuild and final pair merge, so any new group failed preflight.
The denser tooling budget packs the first pass into 77 jobs (76 of 77 final Node
rows) and leaves both fallbacks in reserve; planner probes fit one to three new
25–280-second groups. Child processes, worker limits, runner classes, timeouts,
timing weights, and the row-cap guard are unchanged. These are planning targets,
not measured job-duration guarantees.

Hosted hourly tooling retains its existing
720-second total budget (660 seconds of tests plus setup) to keep the integration
tier within the hourly row cap. It uses complete hosted file prices without native
wall observations. GitHub and hybrid tooling use the same file packing for
hosted retry budgets. A companion may fill an indivisible file's spare worker
only when it adds no predicted wall time and stays within the existing 300-second
whole-job budget.

The native compact allowance of 90 fits the partitioned planner proof inside the
existing final PR limit; it does not increase the maximum Node matrix size.
The changed-Node planner proof is partitioned by ownership across seven files,
retaining every existing assertion. Independent dependency-hub scenarios run in
separate cases from leaf-config ownership, preserving the existing deadlines.
Two workers and serial outer admission remain unchanged. Cold file estimates use the observed case costs
plus a startup allowance until complete split-file CI observations arrive.
Indivisible files above 150 seconds keep their recorded cost and require a
separate test-owner repair; admission never clips their prediction. The worker-artifact CI fixture
retains the native 32-class allocation: three generation-retention cases require
eight CPUs and 24 GiB, and the constrained replay already used 6.05 GiB before
those cases ran. Its two-worker policy stays unchanged.

The large workspace inventory proof runs in its own `agentic-gateway-core-inventory`
invocation, with exclusive plan admission in full CI plans. Its
13,000-file staging, apply, serialized journal, and recovery checks retain their
120-second deadline without competing with sibling Vitest files.

Within its exclusive plan, the Gateway database-worker cohort runs files in
parallel forks under the existing Vitest worker ceiling. Each fork retains the
non-isolated runner's file-boundary cleanup for native database owners, admission,
and module state. One worker still runs files serially; the file inventory and
no-output watchdog are unchanged.
Shared test port claims cover both child-process startup and in-process listener
lifetimes, including the handoff before a child binds its socket.

Gateway server files also run in parallel forks, with a two-worker compact cap
on every runner profile. The two native Vitest subprocess lifecycle fixtures run
first in a serial project within the same config; their cold Gateway collection
must not contend with ordinary files. The remaining files keep their parallel
phase. The planner retains each native fixture's measured cost and divides only
the remaining legacy serial work by the effective worker count; one-file groups retain
their indivisible cost. Whole parallel invocations and sums of split invocations
record separate timing identities. Singleton stripes restore the whole parent's
per-file cost without multiplying measured child spans again.
The existing file splitter and job packer consume those adjusted costs within
the unchanged row and duration budgets.

Complete hybrid main and pull-request plans retain their existing jobs and runner
allocations while admitting measured runtime groups within 440 seconds, including
the existing 100-second build allowance. This reserves 40 seconds of the
eight-minute objective for checkout/setup; it does not change test deadlines or
guarantee elapsed time. Only non-exclusive jobs without dist or private-QA
preparation participate. A whole runtime group can move to an already-required
equal-or-stronger runner only with its own explicit worker limit.

The recipient can already prepare a runtime or have spare ordinary capacity. An
ordinary recipient becomes serial and prepares one runtime; its previously
parallel groups retain their two-worker allowance through explicit pins. Their
prepared timing identities remain unchanged, preserving complete parent
generations. The CI executor applies the smaller of the supplied
job ceiling and group cap. When transfers have the same maximum estimate, the
planner prefers the recipient with more remaining time. This can add a runtime
build while reducing requested process concurrency, without adding a job or
runner registration. Count that preparation cost when verifying the result.

Both replacement bins must pass the shared family, group-count and budget
checks. If no transfer fits, CI retains the complete existing plan and reports
its over-budget estimate; an optimization cannot suppress test coverage.
Recipient capacity must preserve the donor job's fixed runner anchor, including
any earlier promotion of that group. Exclusive, private-QA, dist and hosted
policies remain unchanged. Precise changed-file plans retain their original
placement templates and admission floors.

The refit stores typed runtime-placement observations from the emitted group
descriptor, successful complete envelope and runtime-readiness marker. Configs,
group environment, complete file membership and prebuild mode accompany each
measurement. An exact matching observation takes precedence. When it is absent,
the largest compatible observation whose files are all still present supplies an
advisory floor. This retains known work after a file is added without summing
overlapping observations, borrowing another environment's cost, or interpreting
directory/glob selectors as complete files. A later exact measurement can lower
the estimate after an optimization.

These observations use the same independent-run sampling rules and apply only
after file splitting. They do not reconstruct a full parent or change the test
partition. Existing parent and exact-child timing keys retain their meaning.
Wrapper preparation is already included in each observation; the separate shared
runtime build is charged once per job. Unknown groups retain positive fallback
costs. Native evidence with the same inventory must verify latency, actual
resources and cleanup before claiming improvement.

`config/ci-test-timings.json` records CI measurements for UI and Gateway E2E files,
tooling files, and compact Node groups. UI and compact packers prefer active weights over their in-source cold-start
tables. UI E2E keys are repo-relative paths, including tests under `ui/src/pages/`,
and every file estimate includes the measured fork, import, and setup overhead.
Compact groups have separate Blacksmith, GitHub-hosted and Boat measurements,
selected from jobs API runner labels; hybrid and large-group stripe adjustments
continue to use their existing policies. The Boat profile starts empty and accepts
only plain `boat-xlarge` jobs with 16 observed CPUs, 28–32 GiB RAM, one admitted
plan and an explicit worker ceiling. Other sizes, label variants, mixed-provider
labels and unqualified resource records do not contribute. The build-only Boat
pilot supplies no test-duration measurements.
Runs with rejected compact-runner provenance retain historical weights for
unobserved groups, while accepted jobs can still refresh their measurements.
Compact weights use the complete `[shard:x] begin` to `end` span, preserving
process startup and any contention in the measured run. Ordinary Blacksmith compact jobs may execute two groups concurrently; serial
jobs retain `planConcurrency: 1`. The refit preserves each complete child span,
including contention, without subtracting setup or rewriting historical costs. Runner-profile
calibration remains a separate admission policy.

A source-only singleton on the native 32-class can also retain a stable timing
identity across shard renaming and repartitioning. This profile requires eight
actual CPUs, 28–32 GiB RAM, an eight-worker ceiling, one admitted outer plan,
and a confirmed current self-hosted run. The exact config, file, and supported
environment identify the measurement. Two independent successful observations
are still required. Only the final serial singleton row uses this price; packing,
shared rows, hosted execution, and fallback worker policies keep their existing
estimates. These complete child spans already include process overhead.

For split compact groups, the refit also records the parent cost from a complete
generation within one run and runner profile. It sums each part's median span,
takes the largest complete generation or direct parent measurement in that run,
and applies the same two-run minimum and median rules. The stable parent estimate
survives file additions and repartitioning, while exact child keys continue to
describe only their original inventory. Partial generations cannot create or
lower a parent estimate; observing a child preserves an existing parent during
pruning. Parts from different runs, profiles, or generations never form a total.

Gateway E2E uses the same greedy partition owner as UI E2E. Measured file durations
include suite hooks; new files use source bytes scaled by the discovered files'
measured seconds per byte. Without measurements, Gateway partitions use source
bytes alone. The CLI JSON suite is split by command family so its existing cases
can run across the four shards without an indivisible serial tail.

The compact plan is built once in preflight. E2E shards build their partitions
independently, so they must read the same committed file from the checkout. They
never download timing artifacts or consult restored timing caches. Missing or
invalid timing files, or `OPENCLAW_CI_TEST_TIMINGS=0`, use the cold-start estimates
for the entire file; stale keys cannot change the discovered test inventory.

With an authenticated `gh` CLI, run `pnpm ci:timings:refit` to regenerate the file.
Each invocation freezes one UTC upper bound and a lower bound seven days earlier.
The scheduled refit first captures complete raw observations in the job's temporary
directory. It then checks out current `main`, prepares that checkout's dependencies,
and replays the capture without GitHub requests. Replay uses the fresh timing
baseline and recomputes changed UI files before the existing planner admission and
publication checks. The report records both collector and replay revisions. A
source change after replay can still invalidate publication; capture does not
relax that guard. The temporary capture is not a published timing artifact.
Every run-list page uses both bounds. Returned run creation timestamps outside
that window fail validation. Before downloading logs for a run, the collector
validates all captured attempts' job metadata. Successful jobs with missing
completion, invalid provenance, stale starts, reversed chronology, or completion
after the metadata observation time still fail validation.

A run created inside the window can finish after its frozen upper bound while
earlier cohorts are being collected. When otherwise valid successful jobs end
after that cutoff, scheduled sampling skips the entire run, reports its ID and
cutoff, and seeks a replacement without consuming the sample quota. It never
downloads that cohort's logs or drops only the late jobs into an apparently
complete inventory. Explicit `--tooling-run` requests instead fail with the run
ID and cutoff; neither path moves the window.

The refit seeks up to five completed scheduled `ci.yml` runs on `main` with a
success or failure conclusion and parsed compact measurements from successful
jobs. Scheduled CI owns main validation even when per-push test work is
disabled, so skipped push runs cannot hide its measurements.
UI file samples are excluded when the test file differs from the sampled main
revision. Those files retain their existing prices until matching-source samples
satisfy the normal independent-run and replacement-band rules. Excluded samples
never supply evidence for pruning a changed file's price. Shared helper or product
changes can still affect unchanged tests; these weights remain advisory.
Cancelled, timed-out, neutral, and other workflow outcomes are excluded.
Docs-only runs and unparseable logs do not fill that quota. Failed workflows
supply positive timing samples only: their missing jobs never count as evidence
for pruning absent keys. Successful workflow cohorts retain their existing
pruning policy, including when mixed with failed-workflow samples.
It also seeks the newest five completed `ci.yml` `pull_request` runs with a
success or failure conclusion and contributing compact or numbered tooling
measurements from successful jobs, skipping docs-only and unparseable cohorts.
Cancelled runs do not supply samples or fill the quota.
The collector recognizes ordinary, `changed-compact`, and
`changed-config-compact` jobs and reads each log once for both timing families.
These tests execute the PR merge-ref; `source` records that provenance separately
from upstream main and release runs. PR plans may select a subset, so their
measurements never prune unobserved compact, runtime, or tooling weights.
PR and manually dispatched release compact samples update only exact selector
child keys: a selected subset can share the reduced full inventory's parent name,
so neither its children nor unqualified direct spans can reprice that parent.
Capture replay derives this selection policy from the recorded source. Main's
direct sampling and complete-generation folding remain unchanged.
Compact samples retain their emitted inventory keys and runner profile. When a
historical key has different or ambiguous worker ceilings, the refit retains its
previous price instead of averaging unlike policies, including folded parent
costs. It intersects declared job and group worker limits using the executor's
minimum rule and resolves declared fallback limits from the executor's recorded
CPU, memory, plan admission, runner environment, and frozen-target facts. Unknown
fallback admission retains the previous price. Reliable inherited limits also
become part of runtime-placement identity. These ceilings describe admitted
limits, not actual workers under dynamic memory pressure.
An admitted ceiling that conflicts with an explicit `#workers-N` or
`#file-parallel-N` timing identity cannot replace that identity's price, even
when every observed run used the same fallback.
Current tooling file measurements are active in the planner. The refreshed
September 26 cohort, bounded serial packing, and ordinary capacity reuse fit
the existing row caps without activating the older over-cap plan from run `35506602947`.
The map keeps separate Blacksmith, GitHub and Boat measurements; Boat uses the
resource and worker qualification above. Numbered tooling
parents and their child timing keys change when files move, so per-file costs
survive repacking. Direct profile measurements are not scaled; hosted fallbacks
use measured Blacksmith files with the existing hosted factor. Unmeasured files use
the remaining cold hints or the positive two-second default.

Successful complete tooling invocations in compact CI jobs, including scheduled
main and PR jobs, contribute file measurements through the same parser. Tooling
maps retain unobserved files even when a successful main run covers the full
inventory; ordinary refits still require two independent runs per file and profile.
Native file summaries include suite hooks. Without native file time, a single-file group recording
exactly one successful tooling process uses its complete begin-to-end span,
even if reporters duplicate their summaries. Multiple processes and older
verbose-only logs retain the existing summary or summed-case fallback.
Those case costs exclude import/setup and can exceed wall time for concurrent
cases, so they are packing weights rather than claims of per-file wall time.
Direct-target jobs contribute complete single-config process spans, bound to
the declared target/config pairs and the job's completion receipt. Missing or
ambiguous evidence is ignored; direct-target samples never create compact-group prices.
Retries contribute one median per file, profile and run. Ordinary refits require
two independent runs and retain the 15% write threshold. Partial PR plans do not
prove that absent files disappeared, so tooling maps retain unobserved files.

For an explicit reviewed seed, use `pnpm ci:timings:refit --tooling-run <id>`
(repeatable). It validates successful PR workflow and job metadata, permits a
single run only for tooling, preserves all other timing maps, and records the
seed run IDs and merge-ref provenance in `source`. The initial tooling seed uses
run `35506602947`; subsequent daily samples replace it under the ordinary rules.

It also samples up to five successful manual runs with parsed Gateway E2E
measurements from each release-check workflow. Successful preparation or targeted
runs without those measurements do not fill the sample quota. Run searches
remain bounded by 25 pages and GitHub's
1,000-result filtered-query limit. Incomplete pagination fails without writing.
Main pages contain up to 100 runs so cancelled tips do not exhaust that search
before contributing runs; the requested contributor quota remains unchanged.

For each selected run, the refit captures `run_attempt` and enumerates attempts
one through that value. It verifies each job's run ID, attempt and workflow SHA
before reading successful, completed jobs. This retains original successful jobs
when a partial retry runs only failed jobs. Duplicate run and job IDs do not add
samples. Ordinary manual CI dispatches remain excluded because their measured
target can differ from the workflow head. Release workflows validate their
selected target before tests. Their workflow SHA identifies tooling, not the
measured source.

Use `--runs <n>` to change the run quota, not the seven-day window.
Use `--repo <owner/repo>` to select a repository, `--out <path>` to write elsewhere,
or `--dry-run` to report changes without writing. The report separates main and
release observations, with one row per run showing its attempt range, workflow
SHA, creation date, conclusion, combined profiles and timing-job count. Reporting
and sample selection share that run's reduction; retries remain one observation.

For a scoped repair using already downloaded main-job logs, use the same
`refitTestTimings` reducer with verified successful job metadata and the current
timing file. Preserve independent run IDs and runner labels.
Set each run's `completeInventory` fact explicitly: successful workflows may
supply pruning evidence; failed or partial workflow inventories may not.
Two contributing runs refresh eligible keys without enabling the three-run pruning rule for
unobserved groups; do not substitute job totals or local timings for child spans.
Keep the input run IDs and replacement table in the PR. The September 16 CLI
refresh used successful jobs in runs `35042635751` and `35044335386`: complete
child spans of 569.841 and 620.791 seconds replace the stale 136-second weight
with a rounded median of 595 seconds. Plugin fallback costs have a separate
estimator and are not inputs to this compact timing reducer.

The September 23 scoped refresh uses successful main runs `35791016837` and
`35792496414` for the five second-tier compact rows and their displaced groups.
Complete Gateway-methods generations replace the stale 510-second parent with
1,023 seconds; partial stripe samples do not supply a parent total. The same
reducer refreshes 25 other eligible Blacksmith compact prices, including the
197-second media/UI group and 226-second security group. Partial inventories
preserve unrelated timing entries. Worker limits, runner classes, admission
budgets, and matrix caps stay unchanged; exact-head CI measures the resulting
packing rather than treating estimates as a wall-time guarantee.

The September 16 compact refresh sampled all 168 successful compact jobs in six
green main runs: `35117379165`, `35120372547`, `35123270863`, `35124135571`,
`35125714752`, and `35126089717`. Their 132 complete selector generations contain
no partial parent totals. The unchanged reducer supplies every replacement and
removal, retaining its independent-run minimum, outlier filter and 15% threshold.
The scoped output applies only its Blacksmith compact map; UI, Gateway E2E,
runtime-placement observations and hosted measurements retain their prior values.

| Compact family                |      Previous Blacksmith seconds | Six-run parent/span median | Refitted seconds |
| ----------------------------- | -------------------------------: | -------------------------: | ---------------: |
| Infrastructure storage/state  | 104 (unmeasured parent fallback) |                  1,403.158 |            1,403 |
| Doctor config/state           |  67 (unmeasured parent fallback) |                    614.943 |              615 |
| Runtime config                | 113 (unmeasured parent fallback) |                    847.352 |              847 |
| Infrastructure system/runtime |                               86 |                    692.647 |              693 |
| Gateway core-3                |                              167 |                    381.772 |              382 |
| Commands Doctor               |                               61 |                    304.648 |              305 |

Storage/state parts 2 and 3 measured 735.136 and 623.723 seconds; Doctor
config/state part 2 measured 505.405 seconds. Existing selector splitting turns
the hybrid storage/state family from three parts into ten, Doctor config/state
from two into five, and runtime config from three into six. Their complete file
inventories, process isolation, worker limits, naming scheme and timing-key
generation remain owned by the existing planner. Repartitioned children receive
new membership keys; the measured parent survives that change. Blacksmith also
adds Gateway core-1 and core-2 to its existing split-owner list after their
complete measurements reached 578 and 491 seconds. Hybrid and hosted already
split those owners. Standalone agent support retains its existing whole-group
contract.

PRs changing the compact planner or timing inputs now select their owner tests,
affected transitive import consumers, protected regressions, and fixed smoke
set on every backend. The complete compact
inventory still runs hourly on main; Full Release Validation retains its full
named plan. Changed-owner rows target at most 150 estimated test seconds while
preserving whole files, existing runner classes, and the 130-row PR cap. A single
indivisible file or standard group can exceed that target. These admission estimates do not prove
job wall time or setup/build/queue savings; before/after replay evidence belongs
with the change's landing evidence.

The September 16 refresh retained three families' previous complete timing entries to avoid hosted expansion:
`agentic-gateway-server-isolated`, `agentic-gateway-core-runtime`, and
`agentic-agents-core-spawn-production-boundary`. Applying their Blacksmith refit
would have expanded the hosted fallback beyond its then-current 80-row compact cap. No two independent
recent hosted samples were available to calibrate them. That scoped refresh
therefore deferred those families rather than introducing extra hosted rows or
inventing hosted measurements. The unscoped refit and all observed overruns belong
in the PR evidence for a later capacity-aware refresh. The `agentic-cli-process`
family also retains its prior timings: distributing its new parent total by the
existing file weights prices an indivisible child at 239 seconds, beyond its
200-second contract. That family needs a separate file-cost refit; its assertions
and budget remain unchanged.

The September 21 isolated Gateway refresh replaces its original one-file
30-second weight with 1,043 seconds. The unchanged refit reducer measured the
complete child spans in the newest five successful main-push contributors within
the frozen September 14–21 window ending at 14:07:53 UTC: `35591186572`,
`35592313474`, `35593033375`, `35601102699`, and `35607421993`. The median is
1,043.136 seconds across both `gateway-server-isolated` and
`gateway-database-workers`; one child's wall is not the complete family cost.
Two repeated inventory-specific children retain their measured 396- and
690-second weights. Other families and profiles keep their existing measurements.
The matching fallback covers future inventory changes without suppressing refits.
The existing 150-second split threshold produces 12 children, including the
separate runtime-prerequisite child. This is distinct from exclusive-bin packing:
Gateway configs retain exclusive plan admission and their current worker policy.
With the tooling release tier and measured tooling workers applied, broad fallback
fits the unchanged caps: 111 hybrid, 120 GitHub, and 117 Blacksmith PR Node rows.

At the inspected inventory, hybrid compact descriptors change from 29 to 51 on
push and 53 to 75 on broad PRs; the maximum prediction remains 518 seconds for the
standalone CLI. At that revision, ordinary two-child bins remained within 360 seconds. Excluding dist,
the Node matrix uses 50 push rows and 113 broad-PR rows including 40 plugin rows,
within the then-current 64/120 caps. Blacksmith compact descriptors change from
34/52 to 59/77; the honest 804-second maximum belongs to standalone agent support.
Hosted plans remain byte-identical at 51/79 descriptors. Hybrid adds 22/22
registrations per push/PR, or 550 across the retained four-main/21-PR arrival
envelope; these rows consume existing reserved capacity, so the enforced
then-current 4,776-registration ceiling did not increase. Budgets and timeouts are unchanged.

The samples predate the 17:33 UTC runner-capacity restoration. They retain the
older allocation's contention, so these predictions are not a measured speedup.
Verify the restored eight-CPU/two-child admission, longest compact jobs, total
wall time and emitted registration counts on the PR and first main run.

The collector reads complete job inventories for up to four runs at a time,
bounded by the contributing samples still needed. Runs share four concurrent
requests, with up to three subsequent pages per run. Run selection, validation,
and reporting remain in source order. A ready run can fetch logs while later
inventories are pending; later failures wait for their position in that order.
Each run validates pages in order and shares a 25-page budget across attempts,
including pending reads. On failure, started reads finish without scheduling
further pages.

When a sampled job's log returns HTTP 404, the collector waits for sibling log
reads, discards every attempt from that run, and samples an older run. The omitted
run supplies neither measurements nor pruning evidence. Other log-read failures
remain fatal, including a sibling failure alongside the 404. Explicit
`--tooling-run` requests also fail when a requested log is missing.

Fewer than two independent main compact contributors fails the invocation.
It also fails if neither a compact key nor a runtime-placement observation meets the existing independent-run sampling rules.
Retained baseline weights and release measurements cannot satisfy these checks.
Both failures leave the timing file unchanged.
Measurements use successful ordinary UI, real-Gateway UI, Gateway E2E, and compact jobs; compact groups require an `exit 0` marker. Each entry needs at least two run samples;
multiple attempts within one run still contribute only one sample per key and
profile. Keys are pruned only when that profile has at least one observation in
each of at least three sampled successful workflows, and only if the key is absent from every
contributing run, including failed workflows. Duplicate run fragments with
incomplete inventory cannot become pruning evidence by changing their order.
Profiles with fewer complete-inventory contributing runs retain all previous
keys; missing or unparseable logs do not count toward the threshold. Removals
remain explicit in the dry-run and PR change tables.
Compact and runtime-placement costs retain the largest completed native test-runner
duration reported for the same active group as a lower bound. This prevents buffered
GitHub log timestamps from understating execution time while preserving larger outer
spans that include setup and cleanup. Groups without a matched native duration retain
their outer-span timing; overlapping invocation durations are not added together.
Samples above 2.5 times the key's median are discarded before taking the median,
and existing weights stay unchanged when the new median is within 15%. UI E2E
overhead is the median shard `(wall - body) / fileCount`, clamped to 0–5 seconds.

An empty `compactGroupSeconds.github` map is designed cold-start behavior:
main compact jobs normally run on Blacksmith, so the hosted profile keeps its
in-source `COMPACT_GITHUB_GROUP_SECONDS_HINTS` fallback until hosted observations
meet the sampling minimum. Later main attempts on the hybrid backend, or main
runs using `OPENCLAW_CI_RUNNER_BACKEND=github`, can fill it naturally. Once recorded,
hosted weights survive all-Blacksmith windows: pruning requires observations
from at least three hosted runs in the sampled window. Successful PR compact
samples retain their exact execution identities and never establish inventory
completeness or fold a selected subset into an unqualified family weight.

The `CI Test Timings Refit` workflow runs daily at 09:43 UTC and supports manual
dispatch on `main`. When weights change, it updates the single
`ci/test-timings-refit` branch and PR with bounded sampled run IDs and a link to
the complete report and generated JSON artifact, retained for 30 days. The JSON
is captured after successful replay, before planner admission or publication,
so rejected or deferred candidates remain available for diagnosis. Failed
collection retains only its report; later checkout or setup failures also retain
that collection report. The full changed-entry table
stays in that file instead of step outputs or the publisher's environment;
invalid or oversized run-ID summaries fail publication without truncating the
report. It never pushes to `main`; unchanged weights produce no commit or PR
update. The gitignored `.artifacts/vitest-shard-timings.json` remains a separate
whole-config timing cache for the local test-project runner, not an input to
these CI packers.

Collection runs once. If publication defers because generator inputs changed on
`main`, the workflow checks out fresh source and retries replay, all eight planner
admission checks, and publication once using the retained capture. Each attempt
has a separate report and artifact; the PR links the artifact from its published
attempt. Overlapping generated output and failed publication do not trigger this
retry. A second stale-input deferral leaves the existing PR protected for the next
refit.

The shared generated-PR publisher refreshes `main` and rejects stale generator
inputs or overlapping timing-file changes before its leased branch push. It
uses separate repository-scoped GitHub App tokens for branch and PR writes;
the workflow's `GITHUB_TOKEN` has only contents-read permission. App-created
events trigger CI without the `GITHUB_TOKEN`-specific workflow approval step.
Normal repository review and required checks still apply; this workflow does
not enable auto-merge. See
[GitHub's workflow-trigger rules](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow#triggering-a-workflow-from-a-workflow).

## Bounded hybrid hosted offload

Automatic upstream hybrid first attempts count the complete selected hosted inventory before adding short jobs: control and cache jobs, every selected check or Node matrix row, docs and i18n, performance, and hosted native jobs. Preflight records `hybrid_hosted_base_rows`, `hybrid_hosted_total_rows`, and `hybrid_hosted_offload`; the workflow guard independently expands the actual job gates, matrices, and runner expressions to verify the count. The ordinary same-repository hybrid preflight and gate, plus the selected PR failure reporter, are mandatory base hosted rows; they consume room before optional offloads are admitted. Fork, qualification and RunsOn controls retain their own accounting and routes. The performance row uses its existing `run_control_ui_performance` owner; no 40/45-row limit, job, or concurrency increase is introduced.

`HYBRID_HOSTED_BASE_ROW_LIMIT` is 40 and `HYBRID_HOSTED_ROW_LIMIT` is 45. At or below 40 base hosted rows, preflight may move `security-fast` and the browser-extension E2E row to hosted Ubuntu, adding at most two rows and never exceeding 45 through this admission. Above 40 base hosted rows, both retain their existing Blacksmith routes. The three `checks-ui` unit shards remain on the existing Blacksmith pool regardless of optional hosted admission; their tests, workers, and Blacksmith timeout are unchanged. An eligible base above 45 emits a warning with the row count and retains the complete base manifest. The 45-row budget bounds optional offload admission; it does not reject existing coverage or reshape noneligible fallback manifests: retries, manual and frozen targets, other repositories, and the `github` outage override retain their existing routing, including wholly hosted runs that can already exceed 45 rows.

After that admission, upstream main pushes and trusted Windows-selected PRs with a full compact Node plan and at least 500 predicted seconds in one serial row can move seven check rows to hosted Ubuntu: dependencies, five core test-type stripes, and runtime topology architecture. Extension package boundaries retain Blacksmith. Their previous hosted-row reservation remains in admission so other checks keep the same thresholds; the reported hosted total counts only actual offloads. The five stripes distribute the same complete compiler graphs formerly grouped into two rows and the central type-check job. The separate `hybrid_hosted_checks` decision requires fresh healthy [assignment evidence](runners.md#hybrid-hosted-assignment-guard) and enough room for every selected check within the same 45-row limit. Precise PRs without that measured latency floor retain their existing routes.

The six current hybrid extension-lint stripes are part of the base hosted inventory. The type split adds at most three Blacksmith registrations when hosted admission is unavailable; using the existing conservative four-main/21-PR arrival envelope, the 153/213 registration bound becomes 156/216, or 5,160 registrations, below the 6,000 operating target. No Node matrix cap or hosted admission limit changes. Reserving the additional real-Gateway row conservatively for every run raises that envelope to 157/217, or 5,185 registrations (`4 × 157 + 21 × 217`), leaving 815 below the operating target. This reservation does not spend ordinary PRs’ existing proof-tier omission; the eligible hybrid hosted inventory is unchanged because these rows retain Blacksmith.

Main pushes then consider lint and central test types under `hybrid_hosted_main_checks`; artifact builds retain Blacksmith. This admission consumes only the remaining hosted capacity and requires the earlier check admission. PRs retain Blacksmith for these two central jobs. The complete workflow targets fifteen minutes, including assignment and setup; compare exact-head timing against that target. Timeouts remain unchanged.

Control UI E2E shards, QA Smoke, real-Gateway checks, and Android retain their existing routes. Test inventory and worker limits remain unchanged. Security waits for preflight's original budget decision and still runs after a preflight failure unless the workflow was canceled. Hosted assignment delay and ordinary cache setup can offset compute savings, so compare the first exact-head run's hosted/Blacksmith row counts and queue times before widening admission.

## Related

- [Install overview](https://docs.openclaw.ai/install)
- [Release channels](https://docs.openclaw.ai/install/development-channels)
