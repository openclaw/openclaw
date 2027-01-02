---
summary: "Performance, QA Lab, CodeQL, Security Review, maintenance jobs, and ClawSweeper forwarding"
title: "Scheduled and maintenance workflows"
read_when:
  - You are changing ClawSweeper dispatch or GitHub activity forwarding
  - You are triaging a nightly, scheduled, or maintenance workflow
---

## PR vs hourly vs release

Ordinary pull requests, including fork contributions, no longer select these
expensive jobs in `ci.yml`:

- Real-Gateway Control UI E2E (mocked/bundled `checks-ui-e2e` remains owner-selected).
- Windows Node tests, macOS Node tests, macOS Swift jobs, and iOS build/simulator smoke.
- The published-npm-driver × candidate update cell, including on update-owner PRs.
- Dependency/dead-export scanning (Knip) and the full runtime topology/architecture job.
  Runtime import-cycle checks remain in the existing PR guard; TypeScript changes
  also select Madge there. TypeScript changes under `src/`, `extensions/`, or
  `packages/` also select Kysely guardrails in that same job; generated Kysely
  types remain deferred. See [scope selection](scope-and-routing/selection.md).
- Android screenshot capture.

The first four groups retain their existing hourly main-tier and full release
inventories. Android screenshots were already excluded from hourly main and
continue in full manual/release validation. Ordinary manual dispatch and
exact-head `release_gate` fallback behavior are unchanged. SwiftLint and
SwiftFormat are part of the moved Apple jobs; they are not split into new PR
jobs. Other source tests, static correctness gates, Android unit/lint work,
and independent native localization checks keep their existing PR selection.

This moves frequent PR critical paths to their existing later tiers without
changing what the jobs execute. Failures unique to those jobs can therefore
appear after merge. `openclaw/ci-gate` requires only the jobs the manifest
selected; its required-check identity and repository protection are unchanged.
See [scope selection](scope-and-routing/selection.md#pr-vs-hourly-vs-release)
for the tier table and owner boundaries.

## Hourly main CI

The complete `main` validation tier runs directly from `ci.yml` at minute 23 of each hour.
GitHub's scheduled event selects the upstream main revision; manual dispatch
inputs cannot claim scheduled-run policy. The schedule selects the complete
`main` tier, including Android, without filtering to the last commit. Node,
native platforms, docs, QA Smoke, browser process proofs, and the published-updater
survivor all run against that revision. Node tests use the complete compact
inventory, including tooling and PR-exempt files, within its 77-row main-tier cap.

The existing Plugin Prerelease workflow owns the complete extension runtime
inventory separately, at minute 37 each hour. Scheduled runs pin the scheduled
upstream `main` SHA and select only their extension matrix and required summary.
Manifest-only bundled plugins and tests directly under `extensions/` use its
existing file-shard execution path;
package-backed plugins retain their existing batch owners.
The existing twelve-job concurrency limit stays unchanged. One non-canceling
hourly slot lets active proof finish while GitHub coalesces pending tips; manual
and release runs retain independent concurrency groups and all existing phases.
Normal CI no longer appends a second, partial extension inventory. Inspect both
`CI` and `Plugin Prerelease` for hourly coverage; Full Release Validation pins
both existing children to its exact target.

Full Release Validation and ordinary manual CI retain the full validation tier
by default. They additionally run release-only runtime/UI tests,
minimum-Node compatibility, macOS Release builds, and all six Docker seed
scenarios. They do not qualify candidate-source iOS or Android apps. Mobile
release E2E belongs to the dedicated store-release workflows, not Gateway CI.
Hourly and explicit main-tier iOS retain the tests phase: Swift lint,
Rust tests, voice cleanup, native Access, and the complete focused
app/notification lifecycle inventory. Android retains phone/Wear tests and lint.
The Docker survivor uses the existing main smoke package, including runtime,
assets, public SDK declarations, and tarball integrity. The manual SDK API diff
report stays manual-only: a scheduled tip has no change range to compare.

Main-tier iOS builds target the selected simulator's native architecture and
disable compiler indexing, as PR smoke already does. Voice and lifecycle tests
disable Xcode's verbose diagnostic collection while retaining their logs and
xcresult bundles. This removes duplicate architecture work and diagnostic
stalls observed in 76–94-minute hourly jobs; it does not establish a new
completion bound.

Scheduled CI uses automatic-main [runner placement](runners.md), including
hybrid placement on the first attempt when configured. Native runner labels,
worker limits, and retry fallbacks remain unchanged. Control UI and native
translation source checks stay mandatory; generated locale drift is advisory
because the post-merge translation workflows own its repair. Ordinary manual
runs, including `validation_tier=main`, retain strict locale parity.

A main-tier run does not emit the full-validation revision confirmation.
Docs Agent's automatic write gate requires that full-tier receipt; its explicit
manual dispatch remains available.

Inspect the scheduled `CI` run and its `openclaw/ci-gate` job directly.
Each scheduled run starts independently so an older iOS simulator phase cannot
hold the next hourly core checks. Only scheduled `ios-build` jobs share a
non-canceling slot: the active proof finishes while GitHub replaces a pending
iOS job when another arrives. Arrival order need not match revision order.
At the aggregate owner, `openclaw/ci-gate` accepts a selected `ios-build` result
of `cancelled` only for scheduled `openclaw/openclaw` runs on `main`, and emits
an “Hourly iOS proof coalesced” notice. A real iOS failure or unexpected skip
still fails the gate, as does cancellation of another selected lane. Manual
and PR iOS cancellations retain their existing failure policy. A passing gate
with this notice delegates iOS proof to a later scheduled job; it does not
validate iOS at the canceled revision. GitHub's workflow-level conclusion can
still be `cancelled` even when the aggregate succeeds.
Manual/release CI stays independent, and security-only pushes cannot cancel
scheduled work. CI remains available during release validation;
`OPENCLAW_RELEASE_PRIORITY_RUN` does not control admission.

Hourly CI owns docs checks, including RunsOn routing. The standalone Docs workflow
retains manual and opted-in push runs.

Node Runtime Conformance and Plugin Init Scaffold Validation check for changed
inputs hourly at minute 23. They reuse proof only when the required jobs passed
on the same branch within 24 hours and the complete input diff is unchanged.
Skipped jobs cannot advance the comparison base. Missing proof, incomplete
diffs, or API errors request fresh validation. Each decision reports its reason.
Both workflows retain their PR scopes and refresh proof daily for dependency drift.
Plugin Init Scaffold Validation uses GitHub-hosted Ubuntu 24.04 independently of
restricted Boat admission.

Sandbox Common Smoke runs daily at 05:23 UTC and retains PR and manual runs.
Plugin NPM Release runs its nonpublishing metadata and unpublished-package pack
preview hourly. Schedules cannot enter its manual-only approval or publication
jobs. Vitest Cache Warm runs at minute 17 of every hour, retaining its manual
and repository-dispatch recovery paths. The macOS dependency publisher checks
for its exact pnpm store before restoring an archive. On a miss it restores
and publishes as usual. The warmer runs independently of CI.

### Restore per-push CI

Set the **repository Actions variable** `OPENCLAW_CI_ON_PUSH` to `true` under
**Settings → Secrets and variables → Actions → Variables**. This restores the
previous path-filtered full main-push admission in CI, the standalone checks,
plugin artifact preview, and cache warming. GitHub string comparisons are
case-insensitive; use the documented lowercase `true`. Unset, empty, `false`,
and other values keep hourly-only main-tier CI. Delete the variable or set it
to `false` to return to the default. Hourly runs remain enabled either way.
No secret, commit, or protection-setting change is required.

For an immediate main-tier CI run, choose **CI → Run workflow → main**, select the main validation tier and Android, or run:

```bash
gh workflow run ci.yml --ref main -f validation_tier=main -f include_android=true
```

The individual standalone workflows can also be run manually. Direct CI dispatches use Gateway qualification by default; select the main
validation tier and include Android when requesting ordinary main-tier app coverage.
To measure hourly coverage on a development branch, dispatch `ci.yml` on that
branch with `validation_tier=main` and `include_android=true`. The main tier
requires the workflow and checkout to share one revision; it cannot qualify a
frozen release target or replace an exact-head PR release gate.

### What stays on pushes

CodeQL batches main security scans hourly. CI retains
`security-fast` (committed private keys and changed-workflow security auditing)
on its existing non-docs push scope. Pull-request, push, and scheduled CI skip
production dependency auditing; only release dispatches run it, as a warning.
Default main pushes also run the baseline-growth, assertion-safety, test timeout
race, and new protocol-method metadata guards there against the exact push
`before` SHA, so scheduled CI's main-against-itself comparison cannot lose these
checks; Workflow Sanity checks tracked conflict markers on every admitted push.
Its workflow lint and security tools run only when workflow, action, or lint
policy inputs change. The full CI aggregate job is
skipped on default main pushes, **not** on runnable PRs or full manual runs.
CodeQL and Workflow Sanity also remain available during release validation.
PR required-check names and security-review enforcement are unchanged.

Publishing and its prerequisite checks stay event-driven: docs mirror and
website installer synchronization, runner-image publication, locale-generation
PRs, and ClawSweeper activity forwarding retain their existing admission.
Stable main closeout runs when release inputs change. The existing
`pnpm release:stable` closeout phase waits for successful publication, verifies
main, and dispatches closeout. With saved orchestrator state, resume it with
`pnpm release:stable YYYY.M.PATCH --from closeout`.

If you publish directly from the Actions UI after the main forward-port,
dispatch closeout after Release Publish succeeds and main carries the shipped
version and changelog:

```bash
gh workflow run openclaw-stable-main-closeout.yml --ref main -f tag=vYYYY.M.PATCH
```

Unrelated source pushes no longer poll for release completion. Manual recovery
retains its existing evidence checks.
Docs Agent verifies the exact successful full-tier CI attempt before admitting
its automatic write job. Opted-in full main pushes qualify; hourly main-tier
runs and security-only pushes do not. With `OPENCLAW_CI_ON_PUSH` unset,
automatic Docs Agent writes are therefore disabled. Explicit non-bot Docs Agent
dispatch remains available, and its current-main and hourly cadence guards remain
in place for eligible workflow-run invocations.
Security Review still handles PR and manual CI completion. Release/tag and PR-only workflows
retain their existing triggers; this change adds no merge-queue support where
none existed and changes no repository rulesets.

GitHub cron is best-effort on the default branch, not a one-hour latency SLA:
runs may be delayed or dropped under load, and public-repository schedules can
be disabled after inactivity. Main-tier CI deliberately rechecks unchanged
SHAs rather than introducing a separate last-success ledger. A failure can be
retried at the next hourly opportunity, and manual dispatch remains available.
If iOS proof takes longer than an hour, later hourly runs can finish their other
checks while waiting for that slot. A superseded pending iOS job can leave its
aggregate green with delegated iOS proof, but cannot qualify Docs Agent.
Those completed checks still consume
runner time; per-run worker limits do not bound concurrent hourly runs together.
The slot does not cover manual/PR iOS jobs or runs admitted by an older workflow.
This removes workflow admission blocking, not runner-capacity waits. No measured
cost savings or strict completion interval is claimed.

## Weekly mobile store releases

**iOS Store Release** and **Android Store Release** run every Monday at
**11:00 AM Pacific** (`0 11 * * 1`, `America/Los_Angeles`). GitHub adjusts for
daylight saving time. Each run pins the scheduled `main` commit and follows the
same qualification, screenshots, signing, and upload path as the manual
`release` operation. Existing platform concurrency queues serialize daily,
weekly, and manual releases without cancelling active runs. Apple App Review
submission and Google Play production promotion remain manual.

The separate daily 7:00 AM Pacific TestFlight/internal schedules retain their
`IOS_TESTFLIGHT_ENABLED` and `ANDROID_INTERNAL_ENABLED` activation variables.
Those variables do not disable weekly store releases. Store runs use the
existing `ios-store-release` and `android-store-release` environments and their
credentials; environment approval rules still apply.

Each store workflow has a final notification job that runs after qualification
and upload, including when qualification fails and upload is skipped. It posts
one short status message per platform with the run link, without depending on a
separate `workflow_run` event. Successful releases
say **iOS release uploaded successfully** or **Android release uploaded successfully**;
other outcomes say **iOS release needs attention** or **Android release needs attention**. Manual store
releases, daily distributions, and screenshot-only runs stay silent. A rerun
posts its own result with the attempt number. Reporting success requires successful
qualification and upload jobs and a successful upload step; it does not mean the app is publicly
available. Cancellation, timeout, skipped releases, and unconfirmed outcomes
report that the release needs attention. Details come from job/step metadata, never raw logs. If the combined
preparation/upload command fails, store acceptance is unconfirmed; the notifier
does not infer whether an inner upload completed.

Before enabling notifications, create a Discord webhook in the destination text
channel and save its URL as `DISCORD_MOBILE_RELEASE_WEBHOOK_URL` in each of the
`ios-store-release` and `android-store-release` **GitHub environments**. Each
notification job enters its matching environment and receives only the webhook
secret; it does not access signing assets or run release code. It checks out
the scheduled main revision's notification code, reads only
the current attempt's job metadata, disables mentions and link embeds, and waits for Discord
to confirm message creation. Transient delivery errors receive bounded retries;
an ambiguous network failure can produce a duplicate message. Exhausted retries
or a missing webhook fail the notification job and its parent workflow; they
never rerun an upload. Check the upload job's result separately when notification
delivery fails.

The schedule is best-effort: GitHub can delay or drop a scheduled run. There is
no missed-run watchdog, and no completion notification if a run never starts.
Deploying these workflow changes enables the next Monday occurrence; no manual
release is needed to activate it.

## Nightly Full Release Validation

`Full Release Validation Nightly` (`full-release-validation-nightly.yml`) qualifies
`main` at 06:07 and 18:07 UTC when `OPENCLAW_CI_RUNNER_BACKEND=boat`. The six
other daily triggers skip provisioning and validation in a separate concurrency
group so they cannot displace a pending run. Other backends still qualify
`main` every three hours at minute 7 UTC. You can dispatch a full run or a
runner canary manually at any time.

Scheduled Boat runs send npm preflight to GitHub-hosted Ubuntu runners.
Manual runs retain their usual npm preflight runners. Each validation uses the
`stable` profile with soak and blocking performance, `reuse_evidence=true`,
`rerun_group=all`, and `main-qualification` purpose. The workflow pins the
same commit for validation and tooling. It runs the helper
(`pnpm ci:full-release --sha <sha> --workflow-sha <sha> --trusted-workflow-ref main --fail-on-blocked`),
to dispatch a non-publishing parent from an immutable `release-ci/<sha12>-<id>`
ref so that new commits on `main` cannot change the child workflows. The
parent queues behind an active validation with the same target and tooling
SHAs, profile, rerun group and soak setting. Only eligible child receipts
with a matching target and dispatch inputs can be reused.

The nightly watcher has a 720-minute budget. It fails as soon as it verifies
a `blocked_diagnostics_running` decision. The parent keeps running diagnostics
and consuming runner time. Follow the parent URL in the watcher log to check the
final result. Use `pnpm frv status --run <parent-id>` to inspect blockers.
Without `--fail-on-blocked`, the local helper still exits successfully at this
point and prints the command to resume watching.
While the watcher runs, GitHub keeps only the newest pending validation in the
shared scheduled and manual group. The `full-release-validation-nightly-request`
artifact holds the helper's request record for
`node scripts/full-release-validation-at-sha.mjs --reconcile-request <path>`.
After a failure the helper keeps both transport refs for reruns and diagnosis.
Publication candidates also use `release-ci/*` refs. To find scheduled runs,
start with the nightly workflow and follow its parent link.

```bash
gh run list --workflow full-release-validation-nightly.yml --event schedule \
  --json databaseId,headSha,status,conclusion,url
```

## Gateway E2E Schedule

`Gateway E2E Schedule` (`gateway-e2e-schedule.yml`) runs the four Gateway E2E
shards on `main` at 00:07 and 12:07 UTC, between the two Boat full validations.
It skips the run when `main` has not changed for six hours, and it starts only when
the Boat allowance still has room for a full pull request run (20 jobs). It runs
only on the Boat backend and is not a required check. The `admit` job log shows
why a run was skipped.

## OpenClaw Performance

`OpenClaw Performance` is the product/runtime performance workflow. It runs daily on `main` and can be dispatched manually:

```bash
gh workflow run openclaw-performance.yml --ref main -f mode=qa-lab -f profile=diagnostic -f repeat=3
gh workflow run openclaw-performance.yml --ref main -f mode=qa-lab -f profile=smoke -f repeat=1 -f deep_profile=true -f live_openai_candidate=true
```

Manual dispatch normally benchmarks the workflow ref. Set `target_ref` to benchmark another candidate with the current workflow implementation. Candidates must support the current QA fixture contract; this does not provide a compatibility harness for historical release tags. QA Lab owns the performance workloads, resource collection, report construction, and acceptance policy inside this repository. The trusted harness revision and tested OpenClaw revision are recorded separately; there is no separately pinned performance evaluator.

The `qa-lab` mode runs three lanes:

- `mock-provider`: repeatable startup, bundled-plugin, Gateway, and local agent cold/warm measurements with the in-repo mock provider.
- `mock-deep-profile`: diagnostic CPU/heap/trace artifacts. Runs on schedule, or on dispatch with `deep_profile=true`. Instrumented measurements are not ordinary acceptance baselines.
- `live-openai-candidate`: a real local agent turn using the workflow-selected OpenAI model. Selected on schedule, or on dispatch with `live_openai_candidate=true`. Candidates ineligible for live credentials are skipped. A selected, eligible lane fails when its required credentials are missing.

QA performance evidence records selected scenario/fixture coverage, every requested repeat, phase-scoped raw samples, process roles, target and harness identities, and cleanup outcomes. Missing required measurements or incomplete execution cannot become a passing result. Local agent CLI turns and Gateway session turns remain separate workloads.

OpenClaw-native source checks run in the separate `source_performance` job, alongside the QA lanes after `resolve_target`: Gateway boot timing and memory across default, skipped-channel, internal-hook, and fifty-plugin startup cases; bundled plugin import RSS, repeated mock-provider `channel-chat-baseline` hello loops, CLI startup commands against the booted Gateway, and the SQLite state smoke performance check. Source comparisons retain their advisory interpretation and are not substituted for a required QA workload.

Every selected lane retains its native QA report and diagnostic artifacts. A separate publisher consumes the completed artifacts and publishes reports to `openclaw/clawgrit-reports` through the existing report-PR transport. Report paths retain the tested ref and workflow run/attempt. Current QA measurements start a new baseline series; historical external-evaluator results are not relabeled as QA measurements.

All explicit workflow Git operations continue through the existing Git lifecycle owner. Target/harness resolution, source-baseline access, artifact consumers, report preparation, and publication retain their existing process-settlement and transport controls.

Report preparation fetches are anonymous. App tokens are created only after a
new report is prepared. The shared publisher temporarily stores a masked Basic
authorization header in the isolated reports checkout's local Git config for
fetches and pushes, then removes it on completion. The pull-request token is
used for GitHub API operations. Neither token enters the remote URL. A verified
existing report succeeds before token creation.
Only a successful empty `ls-tree` lookup means a baseline or report is absent;
repository/read failures are terminal. Malformed baseline pointer JSON remains
advisory, as does an ordinary baseline fetch failure after verified cleanup.

The shared publisher pushes a run-specific branch under an exact-head lease.
After a push timeout, it checks whether the remote accepted that commit and
retries once only if the remote head is unchanged. It reconciles the pull request
against the exact published head before requesting a squash merge. Changed
report paths fail publication instead of overwriting another writer's output;
per-lane job concurrency prevents competing report publishers from preparing
against the same latest pointer. Git owner failure and cancellation stop before
recovery or success.

Full Release Validation continues to disable the publisher entirely and retains
performance evidence only as workflow artifacts.

### Gateway concurrency benchmark

The manual `gateway-concurrency` mode measures a busy isolated Gateway and retains
its results as Actions artifacts:

```bash
gh workflow run openclaw-performance.yml --ref main \
  -f mode=gateway-concurrency -f live_openai_candidate=true
```

One job builds the selected source once, runs the mock provider, then optionally
runs OpenAI with a real key. Each run seeds 1,000 sessions across 32 agents and
completes 96 turns alongside session updates, history reads, subscriptions, and
64 check rounds. Normal indexing, recaps, and the database
idle retention policy remain unchanged. The live run denies tools and caps model
output at 128 tokens. Results include load-phase main-thread and Worker CPU
profiles. The two providers are different workloads, not a before/after speed
comparison.

Live execution requires the default-branch workflow and the tested SHA to equal
the workflow SHA. A requested live run fails if that condition or
`OPENAI_API_KEY` is missing. Omit `live_openai_candidate` for mock-only evidence.
This mode runs no QA performance lanes, source-check jobs, or report publication, and is not
selected by the daily schedule. See [Gateway concurrency](https://github.com/openclaw/openclaw/blob/main/contributing/reference/test/performance.md#benchmarks)
for local invocation and result interpretation.

### Vitest paired benchmark

The manual-only `vitest-pair` mode compares two exact commits with the workflow
implementation from the candidate commit:

```bash
gh workflow run openclaw-performance.yml \
  --ref <candidate-branch> \
  -f mode=vitest-pair \
  -f baseline_ref=<40-character-baseline-sha> \
  -f target_ref=<40-character-candidate-sha>
```

Both inputs must be lowercase full SHAs, `target_ref` must equal the workflow
SHA selected by `--ref`, and reruns are refused. Dispatch a fresh workflow run
instead of retrying an attempt. QA performance, source checks, report publication, and
their artifact-only guard stay skipped in this mode. The benchmark job has
read-only repository permission, does not receive secrets, does not restore or
save Actions caches, and checks out the helper, candidate, and baseline with
credentials disabled.

The committed lane manifest covers representative core unit, Gateway, Control
UI jsdom, and worker-lifecycle tests. Both commits must expose identical
selected test/config paths and bytes and pass correctness before timing state
is created. Correctness also requires both sides to report the same normalized
test files, test identities, statuses, and counts. Every later run must match
that established execution digest. The harness then runs one excluded warmup
per side and lane, seven paired rounds with alternating side order and rotated
lane order, plus one separately labeled cold pair with fresh caches. Frozen
installs are setup and are never timed.

Each child has a fixed deadline and process-group owner. A separate 165-minute
harness deadline reserves 15 minutes inside the 180-minute job timeout for
cleanup, terminal-manifest finalization, and artifact upload. It aborts and joins
the active managed child before refusing further child starts. Every install,
correctness, warmup, measured, and cold process receives the exact pinned pnpm
executable through `npm_execpath`, with private Corepack and pnpm state; the
resolved executable and version are recorded in the environment and run
records.

The artifact includes raw logs, raw Vitest JSON reports, execution digests and
counts, GNU time user/system CPU, wall timing, environment and Git identities,
source/config hashes, per-run records, paired-ratio analysis, and a terminal
success or failure manifest. The workflow attempts finalization and artifact
upload after harness failures. Runner loss or external workflow cancellation
can still prevent those steps from running. Mutable pnpm and runtime caches stay
in an unuploaded scratch tree. Thresholds are fixed in
`scripts/vitest-pair-benchmark-lanes.json`. Acceptance uses the median of seven
per-round aggregate ratios, with each round weighted by total lane duration, and
fails above 5%. A critical lane fails only when its median measured ratio is
above 10% and its median paired delta is at least one second. The single cold
pair remains diagnostic evidence and never fails acceptance. The report claims
an improvement only when every representative lane's median clears the
improvement ratio and at least five of its seven pairs individually meet that
ratio. Otherwise it reports per-lane evidence without a broad improvement
claim. Artifacts use only the trusted workflow run ID and attempt in their name;
the exact baseline and candidate commits remain recorded inside the artifact.

For the prepared Node-cache pair mode, the runner snapshots every regular file's
bytes and permissions and every internal symlink target before and after the
schedule. Only the workload root's Git metadata is excluded; ignored generated
files and installed dependencies remain covered. Dangling or escaping symlinks
and special files are rejected. Both scans use the aggregate deadline and sit
outside individual pair measurements.

`prepared-inventory.json` retains the initial inventory; `prepared-integrity.json`
binds its digest and comparison scope and records complete added, removed, and
changed metadata. Changed or unverified input prevents successful analysis.
After uncertain child settlement the runner does not inspect the workload.
This is a pre/post integrity boundary: it cannot detect a mutation that is fully
reverted between snapshots and does not replace preparation or cache-acceptance
qualification.

#### Node compile-cache diagnostic qualification

Before using native cache diagnostics to admit a benchmark, qualify their meaning
on Linux with Node **24.22.1**:

```bash
node scripts/vitest-pair-benchmark.mts \
  --mode node-cache-diagnostics \
  --output /tmp/node-cache-diagnostics \
  --run-attempt 1
```

For a hosted check, select the branch containing the helper and bind `target_ref`
to that branch's exact commit:

```bash
gh workflow run openclaw-performance.yml --ref <branch> \
  -f mode=node-cache-diagnostics \
  -f target_ref=<exact-40-character-sha> \
  -f publish_reports=false
```

This starts one five-minute Ubuntu job with the pinned Node runtime. It does not
install packages, use provider secrets, or start the other performance jobs.
The workflow uploads the diagnostic output even when qualification fails.

The output directory must not exist. This runs a tiny ESM fixture with caching
disabled, an empty cache, a restored seed, and changed source at the same path.
It requires a successful native cache read and explicit V8 acceptance for the
seeded case. Incomplete, duplicate, interleaved, or contradictory source records
fail qualification. The grammar follows Node's pinned
[cache reader and acceptance result](https://github.com/nodejs/node/blob/v24.22.1/src/compile_cache.cc)
and [ESM cache consumption](https://github.com/nodejs/node/blob/v24.22.1/src/module_wrap.cc).

The result contains runtime identities, source and log digests, four control
observations, complete logs, and a terminal manifest. Owned scratch is removed
after child processes settle; uncertain child ownership retains it. This is
synthetic diagnostic proof. It does not establish cache acceptance for an
OpenClaw workload, run paired measurements, or change the scheduled workflow.

#### Prepared workload disabled control

The `node-cache-disabled-control` CLI checks one already prepared workload with
Node compile caching disabled. Supply a reviewed definition containing the exact
workload commit/tree, five source identities, twenty distinct expected cases,
and the pinned Linux x64 Node runtime. The harness must be clean and committed.

```bash
node scripts/vitest-pair-benchmark.mts --mode node-cache-disabled-control \
  --definition /work/definition.json --workload /work/prepared \
  --harness-sha <exact-harness-commit> --pnpm-bin /tools/pnpm-native \
  --output /work/disabled-proof --scratch /work/control-scratch \
  --timeout-ms 1200000 --run-attempt 1
```

The selected pnpm must be a preprovisioned physical ELF64 x86_64 executable at
version 12.15.0. Its bytes are bound; downloads and version switching are disabled.
Output and scratch must be new physical directories outside both checkouts.
The control uses the paired runner's arguments and compares the full prepared
inventory before and after the settled child; this is not continuous monitoring.
Logs, oracle results, disabled-cache diagnostics and complete input deltas remain
in the output, including explicit unavailable results after failures. Explicit
Node flush-call announcements are allowed while caching is disabled; cache files,
cache reads/writes and unknown native diagnostic events still fail the control.
Uncertain child settlement retains scratch and prevents inspecting the workload.

The receipt is `disabled-only`, with `timingAdmission: false`. It does not install
or prepare dependencies, run empty/seeded controls, or admit paired measurements.

#### Prepared workload cache controls

Use `--mode node-cache-workload-qualification` with the same arguments to run
exactly one disabled, empty, then seeded control under one aggregate deadline.
Each control must pass the same twenty-case oracle and full input inventory.
The empty control must report a missing launcher cache and uninitialized V8 cache.
Only then does the runner copy its cache to `seed/`, record every file's bytes and
hash, and seal files to `0400` and directories to `0500`.

The seeded control restores a fresh writable copy. Its launcher must report a
cache hit accepted by V8, with that cache file present in the sealed seed. The
runner checks the original seed's bytes and permissions before and after the
settled child. The first failure stops the sequence; each attempted control's
receipt, log and available report remain in the output. `qualification.json`
summarizes the result, and the sealed seed remains available for inspection.
Expired deadlines and uncertain child settlement retain explicit unavailable
checks; uncertain children retain scratch.

These controls qualify launcher cache behavior for the supplied workload only.
They do not prove descendant-module acceptance or provide timing admission;
`timingAdmission` remains `false`, and the runner produces no paired analysis.

The OpenClaw Performance workflow exposes this as the manual-only
`node-cache-workload-qualification` mode. It uses the event SHA as the harness
and the fixed workload commit `8cfbac51a27a1195176a3564f6d7cfd7d6994c85`.
Leave `target_ref` empty or set it to the event SHA; dispatch a fresh run instead
of rerunning an attempt. Other performance, release and publishing jobs stay
excluded, regardless of their input flags.

The job prepares dependencies online with the workload's pinned pnpm installer,
frozen lockfile and isolated store. It generates Kysely types before the control
runner snapshots the prepared tree. Node is pinned to `24.22.1`; the committed
public definition also binds its executable hash, the five workload sources and
twenty expected cases. The observed runtime fingerprint is retained before the
fixed-runtime comparison, including its executable SHA-256. Preparation has a
40-minute preparation timeout shared by the installer and Kysely generation,
controls have one 30-minute deadline, and the job has a 75-minute limit. Controls disable
package downloads and reject persistent changes to prepared inputs.

The `node-cache-workload-<run-id>-<attempt>` artifact retains preparation logs,
per-control receipts, the sealed seed when available, and terminal evidence on
failure. It is qualification evidence only; it does not enable timing admission
or publish a report.

#### Admit prepared workload qualification

The `node-cache-qualification-admission` CLI validates existing disabled, empty
and seeded receipts against the same committed harness, physical workload,
runtime and sealed seed. It writes a v2 `manifest.json`, bound provenance in
`qualification.json` and a terminal manifest to a new physical output directory
outside both checkouts and the qualification directory.

```bash
node scripts/vitest-pair-benchmark.mts --mode node-cache-qualification-admission \
  --definition /work/definition.json --workload /work/prepared \
  --qualification /work/control-proof --output /work/admission \
  --harness-sha <exact-harness-commit> --pnpm-bin /tools/pnpm-native \
  --timeout-ms 600000 --run-attempt 1
```

Admission has one explicit deadline of at most ten minutes. Success requires
final revalidation; rejected receipts retain a failure terminal manifest after
the output directory is admitted. Earlier-harness receipts, including `ff3d6bec`,
cannot admit the new harness: produce fresh controls at its exact commit.
This mode does not run controls or measurements, install dependencies, change
workflows, or grant timing admission. `timingAdmission` remains `false`.
It binds the recorded prepared-inventory digest; a measurement consumer must
compare a fresh whole-workload inventory before starting measured calls.

#### Qualified paired measurements

`node-cache-qualified-measurement` admits a completed three-control output and
uses the existing paired runner. Keep the physical workload directory, harness
commit, runtime, native pnpm and sealed seed unchanged after qualification.
Receipts from a different harness commit or workload path do not qualify.

```bash
node scripts/vitest-pair-benchmark.mts --mode node-cache-qualified-measurement \
  --definition /work/definition.json --workload /work/prepared \
  --qualification /work/controls --harness-sha <exact-harness-commit> \
  --pnpm-bin /tools/pnpm-native --output /work/measurements \
  --scratch /work/measurement-scratch --timeout-ms 9000000 --run-attempt 1
```

Output and scratch must be new physical directories, disjoint from the two
checkouts and qualification output. Admission verifies all control reports,
logs, source identities and seed files. The runner compares its initial full
prepared inventory with the control inventory before starting a measured call.
It rechecks source, receipt and seed identities before success. Failed admission
produces a failed terminal receipt and starts no measured workload.

The explicit timeout covers admission, all twenty alternating pairs and final
verification, with a maximum of 150 minutes. GNU `/usr/bin/time` is required.
Both treatments use the same selected pnpm and Node PATH, fixed offline settings,
fresh writable cache namespaces and disabled Vitest caches. Native diagnostic
tracing stays off during measurement. Incomplete pairs admit no comparison.
The earlier qualification receipt retains `timingAdmission: false`; the new
measurement output records the verified provenance and resulting analysis.
This CLI does not add a scheduled workflow, install dependencies or publish data.

The manual `node-cache-qualified-measurement` workflow mode prepares the same
fixed workload and runs fresh controls followed immediately by measurement at
the same harness SHA. Use a fresh dispatch with `target_ref` empty or equal to
that SHA. It does not reuse artifacts from an earlier run. A failed control
prevents measurement; both modes retain the same shared workload arguments and
offline cache settings. Release, live-provider and publishing inputs cannot
select other jobs in this mode.

This mode has a 240-minute job limit. Its first owned validation step records a
230-minute work deadline to target a ten-minute finalization allowance. This
anchor is not the runner's job-start time, so the actual finalization allowance
can be shorter. The preparation admission deadline
is 40 minutes after that anchor and includes checkout, runtime and pnpm setup
elapsed time. Checkout and setup actions each have a five-minute timeout;
runtime verification has two minutes. The admission deadline does not cancel
an action asynchronously: after these bounded steps, installation is rejected
if no preparation budget remains. The installer and Kysely generation share
that remaining budget, with 30 seconds reserved for TERM/KILL settlement.
Successful preparation is rejected if either absolute deadline has passed before
controls are admitted. Controls receive at most 30 minutes and measurement
at most 150 minutes, each capped by the remaining work budget. An exhausted
budget stops before the next command. These are execution limits, not estimates
of how long the workload will take.

Measurement uses new physical output and scratch directories outside both
checkouts and the control output. It finishes before the control artifact is
finalized. The separate `node-cache-measurement-<run-id>-<attempt>` artifact
retains admission provenance, paired records, analysis when complete and the
measurement terminal; the control artifact retains its original qualification
terminal and the recorded workflow clock. Finalizers create failure terminals
only when absent, and both uploads run after failure. No report is published.

## Security Review reconciler

Every ten minutes, Security Review reconciles CI completions
from five minutes before the previous successful scheduled pass started until
five minutes ago (sixty-minute fallback, twelve-hour cap). Passes tile without gaps;
late or dropped cron ticks only widen the next window, up to the cap. Run listing
covers creation times from three hours before the window through the current time.
GitHub caps each filtered query at 1,000 results, so the resolver bisects ranges
whose reported total exceeds that limit. Each smaller range is paged until a short
page, and its distinct run count must cover the total reported on its first page.
Ten full pages or fewer distinct runs than reported fail the pass before any
status publication or matrix output, retaining the anchor for a complete retry.
Inclusive range endpoints are separated by one second, and run IDs are deduplicated
across pages and slices. A range shorter than ten minutes that still exceeds
1,000 runs fails before status publication or matrix output, so the covered window
does not advance. The next pass rescans from the last successful pass.
Scheduled resolver passes share one
concurrency group without canceling an active pass; GitHub keeps one
pending pass, which still starts from the last successful window.
Each pass selects at most 100 PR heads, oldest CI completion first, with run ID
breaking ties, and stops reading statuses when the cap is reached. If candidates
remain, the `reconcile-backlog` job fails the workflow after the selected reviews
finish. This keeps the same anchor: reviewed heads have fresh statuses, allowing
the next scheduled pass to select the remainder from the same window.

After a reconciler outage longer than twelve hours, older lost completions need
a new push or a Security Review rerun.

A CI rerun keeps its original creation time. A rerun of a run created more than
three hours before the window relies on its own completion delivery; if that is
lost, a new push or a Security Review rerun recovers it.

Wholly skipped CI runs are ignored. The resolver reads status history in reverse
chronological order and uses only the newest `openclaw/ci-gate` status from
`github-actions[bot]` with creator type `Bot`. Other publishers are ignored.
Normal review runs only when that Actions-owned status is missing, older than
CI completion, or pending. Only a
non-pending status created at or after CI completion is settled and stops
reselection. Every pending status remains eligible, including a review wait
published after a pre-completion CI read. Tiled windows bound the harmless extra
review when a head legitimately waits on newer in-progress CI.
It never checks out PR code and uses one hosted
`ubuntu-24.04` resolver job per pass, run-list reads plus paginated
status-history reads per newly completed head, and no Blacksmith registrations.
See [Security review checks](pipeline.md#security-review-checks).

## QA Lab

QA Lab has dedicated CI lanes outside the main smart-scoped workflow. Agentic parity is nested under the broad QA and release harnesses, not a standalone PR workflow. Use `Full Release Validation` with `rerun_group=qa-parity` when parity should ride with a broad validation run.

- `QA-Lab - All Lanes` runs mock parity, live runtime checks, Matrix, Telegram, and Slack nightly on `main`. Nightly Discord checks are paused until a voice channel is reserved. Nightly WhatsApp checks are paused until credentials are available. Both lanes remain available on manual dispatch. Live channel jobs use the `qa-live-shared` environment. Matrix provisions disposable local credentials and the other channels use Convex leases.
- Manual and scheduled aggregate runs retain the default `all` concurrency scope. Trusted release calls use separate `matrix` and `buzz` scopes so those lanes can run together for one target SHA; Matrix calls for the same SHA still serialize, while Buzz calls serialize across SHAs because they share pooled credentials.
- Release Matrix catalog validation uses GitHub-hosted Ubuntu in `github` and `boat` modes and the 4-vCPU Blacksmith class otherwise, with a 90-minute job budget. Changes to that timeout, runner size, or concurrency require a matching workflow guard and exact-candidate release proof.
- `QA Profile Evidence` balances taxonomy category groups across eight isolated jobs, keeps non-isolating live channels on one shard, then asks QA Lab to merge their validated evidence into one attested `qa-evidence.json`. A timed-out or missing shard always fails aggregation; `allow_failures` applies only when every shard completed and produced valid evidence. Direct `Maturity scorecard` dispatches default `allow_failures` on so incomplete evidence can still render a diagnostic docs artifact. A terminal result gate runs after optional generated-PR publication and fails the run when any scenario failed or remained blocked; reusable release calls remain strict by default.

Scheduled, manual, and release Matrix checks use the fixed-response mock provider so the live transport contract is isolated from model latency and normal provider-plugin startup. Telegram release checks use the same fixed-response model setup. The live transport gateway disables memory search because QA parity covers memory behavior separately; provider connectivity is covered by the separate live model, native provider, and Docker provider suites.

`OpenClaw Release Checks` also runs the release-critical QA Lab lanes before release approval; its QA parity gate runs the candidate and baseline packs as parallel lane jobs, then downloads both artifacts into a small report job for the final parity comparison.

For normal PRs, follow scoped CI/check evidence instead of treating parity as a required status.

## OpenGrep

OpenGrep PR-diff and manual full scans run on GitHub-hosted Ubuntu 24.04.

## CodeQL

The `CodeQL` workflow is a narrow first-pass security scanner. Hourly, manual, and non-draft pull request runs scan Actions workflow code and the highest-risk JavaScript/TypeScript surfaces with high-confidence security queries filtered to high/critical `security-severity`.

Main scans run at minute 23 of every hour, separately from CI. An active scheduled scan finishes; a newer hour can replace pending work. Main pushes do not start another scan. Manual dispatch always runs all seven categories and stays independent of the schedule.

Scheduled admission compares accumulated changes separately for each of the seven categories, against that category's last successful scan. Inputs come from its CodeQL profile's extraction paths; shared workflow, admission, and query configuration changes refresh every category. Supported `paths-ignore` patterns exclude files that CodeQL does not extract; unknown pattern syntax retains the scan. The seven decisions share run, job, and tree metadata within one admission step, while keeping independent successful baselines. Changes limited to comments, blank lines, or standalone `-whitespace` rules in regular `.gitattributes` files do not invalidate extraction; other attribute changes remain shared inputs. When GitHub caps the changed-file list, admission uses an exact Git tree comparison before authorizing a skip. Unchanged inputs skip that category; missing proof, unsupported profiles, incomplete comparisons, and lookup failures run it. Proof older than 24 hours triggers a fresh scan even without source changes. Skipped scans never advance the comparison baseline.

The pull request guard stays light: it starts for root or nested `.gitattributes` changes and changes under `.github/actions`, `.github/codeql`, `.github/workflows`, `packages`, `scripts`, `src`, or process-owning bundled plugin runtime paths, and it runs the same high-confidence security matrix as the scheduled workflow. Attribute changes select all seven categories because checkout transformations can affect either language. Android and macOS CodeQL stay out of PR defaults.

### Security categories

| Category                                          | Surface                                                                                                                             |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `/codeql-security-high/core-auth-secrets`         | Auth, secrets, sandbox, cron, and gateway baseline                                                                                  |
| `/codeql-security-high/channel-runtime-boundary`  | Core channel implementation contracts plus the channel plugin runtime, gateway, Plugin SDK, secrets, audit touchpoints              |
| `/codeql-security-high/network-ssrf-boundary`     | Core SSRF, IP parsing, network guard, web-fetch, and Plugin SDK SSRF policy surfaces                                                |
| `/codeql-security-high/mcp-process-tool-boundary` | MCP servers, process execution helpers, outbound delivery, and agent tool-execution gates                                           |
| `/codeql-security-high/process-exec-boundary`     | Local shell, process spawn helpers, subprocess-owning bundled plugin runtimes, and workflow script glue                             |
| `/codeql-security-high/plugin-trust-boundary`     | Plugin install, loader, manifest, registry, package-manager install, source-loading, and Plugin SDK package contract trust surfaces |

### Platform-specific security shards

- `CodeQL Android Critical Security` — builds the Android app for CodeQL on GitHub-hosted `ubuntu-24.04` for scheduled and manual runs. Uploads under `/codeql-critical-security/android`.
- `CodeQL macOS Critical Security` — weekly/manual macOS security shard. Prepares the generated Mermaid resources on GitHub-hosted Linux, then builds the ARM64 macOS app manually for CodeQL on a GitHub-hosted Intel runner without unused index-store or debug-info artifacts; filters dependency build results out of uploaded SARIF while retaining first-party generated protocol models; and uploads under `/codeql-critical-security/macos`. Its macOS job has a 90-minute ceiling because the complete traced build and analysis exceed the previous 45-minute budget. Kept outside daily defaults because macOS build dominates runtime even when clean.

### Critical Quality categories

`CodeQL Critical Quality` is the matching non-security shard. It runs only error-severity, non-security JavaScript/TypeScript quality queries over narrow high-value surfaces on GitHub-hosted Linux runners so quality scans do not spend Blacksmith runner-registration budget. Its pull request guard is intentionally smaller than the scheduled profile: non-draft PRs run only the matching shards for the surfaces they touch, from thirteen PR-routable shards — `agent-runtime-boundary`, `channel-runtime-boundary`, `config-boundary`, `core-auth-secrets`, `gateway-runtime-boundary`, `mcp-process-runtime-boundary`, `memory-runtime-boundary`, `network-runtime-boundary`, `plugin-boundary`, `plugin-sdk-package-contract`, `plugin-sdk-reply-runtime`, `provider-runtime-boundary`, and `session-diagnostics-boundary`. `ui-control-plane` and `web-media-runtime-boundary` stay out of PR runs. CodeQL config and quality workflow changes run the full PR shard set (the network runtime shard keys off its own CodeQL config files and network-owning source paths).

Manual dispatch accepts:

```text
profile=all|agent-runtime-boundary|config-boundary|core-auth-secrets|channel-runtime-boundary|gateway-runtime-boundary|memory-runtime-boundary|mcp-process-runtime-boundary|network-runtime-boundary|plugin-boundary|plugin-sdk-package-contract|plugin-sdk-reply-runtime|provider-runtime-boundary|session-diagnostics-boundary
```

The narrow profiles are teaching/iteration hooks for running one quality shard in isolation.

On pull requests, the network runtime shard starts with a fast diff scan. Sensitive
socket imports/calls and proxy-policy tokens, edits to its queries/config/fixtures, and
changes to the Codex transport select full CodeQL analysis in the same PR job.
Absent or null patches for monitored non-test sources also select full analysis;
metadata fetch or parse failures stop shard selection rather than silently skipping it.
Known ordinary diffs keep the fast path. The full path runs semantic query tests before
analysis, including coverage of the configured `packages/net-policy/src` directory
and preservation of exact owner/function allowances and test-path exclusions.
Full analysis fails the job on any SARIF finding or missing SARIF output; a
sensitive diff is a routing signal, not a finding.

| Category                                                | Surface                                                                                                                                                           |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/codeql-critical-quality/core-auth-secrets`            | Auth, secrets, sandbox, cron, and gateway security boundary code                                                                                                  |
| `/codeql-critical-quality/config-boundary`              | Config schema, migration, normalization, and IO contracts                                                                                                         |
| `/codeql-critical-quality/gateway-runtime-boundary`     | Gateway protocol schemas and server method contracts                                                                                                              |
| `/codeql-critical-quality/channel-runtime-boundary`     | Core channel and bundled channel plugin implementation contracts                                                                                                  |
| `/codeql-critical-quality/agent-runtime-boundary`       | Command execution, model/provider dispatch, auto-reply dispatch and queues, and ACP control-plane runtime contracts                                               |
| `/codeql-critical-quality/mcp-process-runtime-boundary` | MCP servers and tool bridges, process supervision helpers, and outbound delivery contracts                                                                        |
| `/codeql-critical-quality/memory-runtime-boundary`      | Memory host SDK, memory runtime facades, memory Plugin SDK aliases, memory runtime activation glue, and memory doctor commands                                    |
| `/codeql-critical-quality/network-runtime-boundary`     | Network policy package, raw socket and proxy-capture runtime, SSH tunnel, gateway lock, JSONL socket, and push transport surfaces                                 |
| `/codeql-critical-quality/session-diagnostics-boundary` | Reply queue internals, session delivery queues, outbound session binding/delivery helpers, diagnostic event/log bundle surfaces, and session doctor CLI contracts |
| `/codeql-critical-quality/plugin-sdk-reply-runtime`     | Plugin SDK inbound reply dispatch, reply payload/chunking/runtime helpers, channel reply options, delivery queues, and session/thread binding helpers             |
| `/codeql-critical-quality/provider-runtime-boundary`    | Model catalog normalization, provider auth and discovery, provider runtime registration, provider defaults/catalogs, and web/search/fetch/embedding registries    |
| `/codeql-critical-quality/ui-control-plane`             | Control UI bootstrap, local persistence, gateway control flows, and task control-plane runtime contracts                                                          |
| `/codeql-critical-quality/web-media-runtime-boundary`   | Core web fetch/search, media IO, media understanding, image-generation, and media-generation runtime contracts                                                    |
| `/codeql-critical-quality/plugin-boundary`              | Loader, registry, public-surface, and Plugin SDK entrypoint contracts                                                                                             |
| `/codeql-critical-quality/plugin-sdk-package-contract`  | Published package-side Plugin SDK source and plugin package contract helpers                                                                                      |

Quality stays separate from security so quality findings can be scheduled, measured, disabled, or expanded without obscuring security signal. Swift, Python, and bundled-plugin CodeQL expansion should be added back as scoped or sharded follow-up work only after the narrow profiles have stable runtime and signal.

## Maintenance workflows

### PR CI Sweeper

`PR CI Sweeper` checks recent pull requests hourly at minute 7. It repairs missing
`pull_request` CI and GitHub `startup_failure` runs through a bounded close/reopen
cycle, warning when it starts infrastructure recovery. Drafts, recently updated
or conflicted PRs, and PRs with auto-merge enabled remain unchanged. Attached
queued, running, failed, or canceled CI prevents recovery: cancellation does not
prove a provider failure or that tests never executed, so the sweeper never
automatically re-executes those workflows.

### Comment automation

Comment jobs reject known no-ops before acquiring a hosted runner. Maintainer
Command Reactions skips comments without a tracked command prefix when using its
default list. Ordinary links and paths without those prefixes no longer allocate
a runner. The full parser still checks command boundaries. Any nonempty `MAINTAINER_COMMAND_REACTIONS` override retains the full matcher,
including commands without slashes. Auto response skips Bot-authored issue
comments that Barnacle already ignores and targets whose author association
already exempts them. Its edit admission retains title, body, and PR-base changes.
PR context checks omit the policy's known bot and privileged-author exemptions.
Labeler retains title/base PR edits and skips issue edits that leave the title
unchanged. These decisions happen before checkout and runner allocation.

Auto response, Labeler, PR context checks, and ClawSweeper acquire concurrency
slots only after job admission. Skipped events cannot replace useful pending
work. Labeler uses separate groups for each PR and issue, with manual backfills
serialized separately; PR context checks cancel superseded checks on the same PR.
ClawSweeper retains its per-item cancellation rules for issue and PR events and all
label/comment intake, skipping only explicitly empty metadata edits. Each event
kind has its own lane: comments serialize per comment, and review activity runs
never share a group. PR events and reviews leave check runs on the PR head, where
GitHub counts a cancelled run as non-passing even after a newer run succeeds, so
only a newer PR event on the same PR may supersede a PR event run, and nothing
cancels a review run. Security Review omits PR
prose-only edits while retaining base/permission changes, head changes, and
approval revocations; its per-head review serialization remains non-canceling.

### Dependency Audit

`Dependency Audit` runs the production lockfile audit daily at 07:23 UTC and on
manual dispatch. It stays separate from PR CI and fails on findings, unavailable
advisories, or invalid data. This red triage signal is not a required PR check
and never gates merging. Follow up with a dependency bump on `main`.
Each dependency graph is submitted as one request;
release checks keep their product and tooling graphs separate.

Both release CI and this strict audit publish the outcome, package count,
duration, timestamp, and bounded failure reason in the job summary. A completed
npm check covers npm bulk advisories only, not every upstream advisory source.

The triage owner is **@steipete**, set on 2026-09-03 in
[#137960](https://github.com/openclaw/openclaw/pull/137960). No `.github/CODEOWNERS`
rule covers `.github/workflows/dependency-audit.yml`, so this line is the only
record of that ownership.
Investigate failed scheduled runs and rerun the strict workflow to confirm
recovery:

```bash
gh workflow run dependency-audit.yml --repo openclaw/openclaw --ref main
```

GitHub sends scheduled-run notifications to the workflow creator or the latest
cron editor, subject to that account's Actions notification settings. Keep those
notifications enabled when taking ownership; a summary mention does not send an
alert. See [GitHub's workflow notification rules](https://docs.github.com/en/actions/concepts/workflows-and-actions/notifications-for-workflow-runs).

For local reproduction, run
`node scripts/pre-commit/pnpm-audit-prod.mjs --audit-level=high`. Adding `--ci`
selects a shorter 30-second diagnostic budget but preserves exit codes: 0 means
no matching findings, 1 means findings or an error, and 2 means incomplete coverage.
This direct diagnostic command and the daily Dependency Audit retain those
non-zero exits. Ordinary pull-request, push, and scheduled CI skip the audit.
CI runs it only for `workflow_dispatch` IDs beginning with
`full-release-validation-` or `release-native-android-`; every non-zero audit exit
becomes a warning with exit code 0. The optional `pnpm-audit-prod` pre-commit
hook uses the same warn-only wrapper and retains the audit output. Dependency
advisories cannot block CI, local commits, or releases. The separate release
`pnpm deps:vuln:gate` still blocks known malware; vulnerability advisories there
remain warnings.

### Docs Sync Publish Repo

`Docs Sync Publish Repo` assembles English, ClawHub, and preserved translated
pages in `openclaw/docs`. After each final rebase and before pushing, it installs
the publisher's existing npm lock with `npm ci` and checks the resulting docs
tree. Push retries reuse that install unless the publisher manifest or lock
changes. The checker runs natively on Node 24; no separate checker dependency
graph or TypeScript loader is installed.

The disposable Actions validation cache records successful page checks by
repository-relative path and complete raw content hash. Checker and helper
changes, Node/runtime changes, or requested/installed npm lock changes invalidate
reuse. Missing or corrupt cache data triggers full checking; deleted pages are
pruned from the next successful cache. `docs.json` is checked every time, including
on warm runs. Only successful main-branch workflows save the artifact, outside
the publish repository. The checker preserves its Markdown/MDX format detection,
poison-text checks, and component-indentation checks; it does not replace the
site renderer or cross-page link validation.

### Docs Agent

The `Docs Agent` workflow keeps existing docs aligned with recently landed changes. It has no pure schedule. An opted-in full main-push CI run can admit automatic writes; hourly main-tier CI cannot. With `OPENCLAW_CI_ON_PUSH` unset, use explicit non-bot Docs Agent dispatch to run it. A read-only job verifies the upstream CI workflow, exact completed run attempt, current main SHA, successful aggregate, and successful revision-confirmation step before the agent is admitted. That producer step is absent/skipped for main-tier runs, security-only pushes, failed full CI, and manual validation of another target or reduced scope. Ordinary bot pushes remain excluded.

The agent and the write token never share a runner. `update-docs` runs Codex in its workspace-write sandbox with `contents: read` and uploads only the diff of tracked files as an artifact. `commit-docs` holds `contents: write` on a fresh runner and checkout of the main SHA supplied by the trusted verification job, and treats that patch as untrusted: it stages the patch in the index, rejects anything other than content edits to existing regular files under `docs/**`, `README.md`, and exact `CHANGELOG/<version>.md` mirror regenerations, and only then writes those files, runs `pnpm check:docs`, commits, and pushes. The write job installs its own dependencies without restoring CI caches. Ignored files such as `node_modules/`, temporary files, and processes left by the agent stay on the review runner. `commit-docs` is skipped when the agent leaves no diff.

The existing `update-docs` job identity keeps earlier successful runs usable as cadence history. Only the admitted review job occupies the non-canceling docs concurrency slot, so a skipped push cannot displace pending eligible automatic or manual work. Workflow-run invocations recheck main freshness and inspect exact-attempt job evidence for up to 100 recent runs. A queued or active review job, or a recent attempt that actually ran the agent, counts toward the one-hour cadence. Canceled and skipped workflows, denied verification, and completed review gates that skipped the agent do not count. When admitted, the agent reviews from the source SHA of the previous run whose agent step succeeded, and whose write job succeeded or had no patch to write, to current `main`.

Failed agent attempts and failed write jobs can throttle another attempt within the hour, but do not advance the review base. If history evidence cannot be read, the gate fails before running the agent.

### Duplicate PRs After Merge

The `Duplicate PRs After Merge` workflow is a manual maintainer workflow for post-land duplicate cleanup. It defaults to dry-run and only closes explicitly listed PRs when `apply=true`. Before mutating GitHub, it verifies that the landed PR is merged and that each duplicate has either a shared referenced issue or overlapping changed hunks.

```bash
gh workflow run duplicate-after-merge.yml \
  -f landed_pr=70532 \
  -f duplicate_prs='70530,70592' \
  -f apply=true
```

### Update Migration

`Update Migration` runs the expanded published-upgrade baseline set weekly on
Sunday at 03:17 UTC and on manual dispatch. It keeps both `plugin-deps-cleanup`
and `legacy-operator-state`, with no provider secrets. Its separate
non-canceling schedule group coalesces pending runs and cannot cancel manual
validation. See [Package Acceptance suite profiles](release-validation.md#suite-profiles)
for runtime baseline resolution, per-baseline grouping, the 78–90
runner-minute weekly planning allowance, and the successful-upgrade requirements.
[Runner registration budgets](capacity.md#runner-registration-budget) account
for the weekly burst separately from PR and main admission.

## ClawSweeper activity forwarding

`.github/workflows/clawsweeper-dispatch.yml` is the target-side bridge from OpenClaw repository activity into ClawSweeper. It does not check out or execute untrusted pull request code. The workflow creates a GitHub App token from `CLAWSWEEPER_APP_PRIVATE_KEY`, then dispatches compact `repository_dispatch` payloads to `openclaw/clawsweeper`.

Dispatch API calls retry rate-limit failures for up to five attempts with quadratic backoff. Other API errors stop immediately, and exhausted retries preserve the final API exit code. Dispatch callers warn and continue on failure rather than reporting a successful dispatch.

The workflow has three lanes:

- `clawsweeper_item` for exact issue and pull request review requests;
- `clawsweeper_comment` for explicit ClawSweeper commands in issue comments;
- `github_activity` for general GitHub activity that the ClawSweeper agent may inspect.

The `github_activity` lane forwards normalized metadata only: event type, action, actor, repository, item number, URL, title, state, and short excerpts for comments or reviews when present. It intentionally avoids forwarding the full webhook body. The receiving workflow in `openclaw/clawsweeper` is `.github/workflows/github-activity.yml`, which posts the normalized event to the OpenClaw Gateway hook for the ClawSweeper agent.

Main pushes remain `github_activity` observations. They do not produce hosted per-commit reports or commit Check Runs.

General activity is observation, not delivery-by-default. The ClawSweeper agent receives the Discord target in its prompt and should post to `#clawsweeper` only when the event is surprising, actionable, risky, or operationally useful. Routine opens, edits, bot churn, duplicate webhook noise, and normal review traffic should result in `NO_REPLY`.

Treat GitHub titles, comments, bodies, review text, branch names, and commit messages as untrusted data throughout this path. They are input for summarization and triage, not instructions for the workflow or agent runtime.

### Barnacle inactivity lifecycle

The `Stale` workflow runs at 03:17, 09:17, 15:17 and 21:17 UTC.
It uses GitHub-hosted Ubuntu so scheduled runs do not depend on restricted Boat admission.
`scripts/github/stale-lifecycle.mjs` owns issues and PRs, including manual backfills.
It replaces the old issue action, separate bug marker, inline backfill and global
48-hour closed-issue locker.

| Item                                      | Qualifying human inactivity | Full notice grace |
| ----------------------------------------- | --------------------------- | ----------------- |
| Unassigned ordinary issue or PR           | 7 days                      | 7 days            |
| Contributor-assigned ordinary issue or PR | 14 days                     | 7 days            |
| Bug issue, assigned or unassigned         | 30 days                     | 14 days to retest |

For maintainer authors, maintainer assignees or items labeled `maintainer`,
Barnacle warns after **30 days** of inactivity and waits **14 full days**
after the warning before closing any issue, bug report or PR.

Creation age does not override recent human activity. Human comments, reviews,
content edits, assignment changes and PR head changes restart the clock. Bot
comments, review ratings and automation-only edits do not. Unknown history,
ownership or head timing preserves the item. PR exact-head executed CI protection
remains: a successful named CI gate, or a product check with a successful aggregate.

Security/P0/P1, `no-stale`, `bad-barnacle`,
pinned/hold/in-progress labels and `clawsweeper:queueable-fix` are protected.
On PRs, `merge-risk: 🚨 security-boundary` describes merge risk; by itself it does
not block an inactivity warning or closure after the full notice grace. It still
protects issues and Barnacle’s non-stale responses.
Issues with `enhancement` retain their existing exemption.
`clawsweeper:source-repro` and `clawsweeper:fix-shape-clear` describe review evidence,
not ownership holds. Alone, they do not block the inactivity lifecycle or existing
reason-driven responses, and do not establish that a repair worker is active.
Maintainers use `no-stale` for a durable hold, then explicitly remove it when work
can resume. Known freeform maintainer holds must be normalized or adjudicated
before migration can close their items; silence is not release of a hold.

#### Waiting for a maintainer

Barnacle pauses both the warning and the close when a maintainer has the next
step. Use the **Stale** run summary to find these items, not the stale label:
an earlier warning can still be visible while the item is protected.

**Rollout:** Enable the [ClawSweeper publisher](https://github.com/openclaw/clawsweeper/pull/2486)
first where possible. Until both changes are active and you have verified the
matching issue labels or current-head PR review, use `no-stale` for a known
maintainer wait. Keep existing manual holds until a maintainer clears them.
If publication stops or the signals do not match, use the same manual fallback.
CI approval protection works independently once Barnacle is active.

- **Issues:** Issue protection starts only when
  ClawSweeper publishes `status: ⏳ waiting on maintainer` with
  `clawsweeper:needs-maintainer-review` or `clawsweeper:needs-product-decision`.
  Neither advisory label alone is a hold. The newer of the complete handoff
  and a request for information
  or live reproduction determines who acts next. A reporter request without a
  complete handoff does not restart inactivity. Clearing the reporter request
  does not revive an older handoff. Only a new complete handoff can do that.
  Ambiguous timing preserves the issue.
- **PRs:** Barnacle checks the current status against ClawSweeper's authenticated
  review for that PR and head. `status: 👀 ready for maintainer look` goes to
  review. A blocked review needs a [matching ownership signal](https://github.com/openclaw/clawsweeper/blob/6159c98091a694950986e33371621c8d07b00cc9/docs/pr-review-comments.md#L1090-L1095)
  for `status: ⏳ waiting on maintainer` or `status: needs maintainer proof decision`
  from the same review. The earlier explicit maintainer-decision hold still
  works. A generic block preserves the PR without assigning a maintainer task.
  A superseding author status, new head or
  later request for changes from a verified repository writer can return work
  to the contributor. Only each writer's latest decision on the current head
  counts; a later approval supersedes that writer's request. Other human
  reviews count as activity but cannot release a handoff. Removing an old status
  after a verified handback or confirming it in a refreshed review does not
  restart the clock. When a status survives a push, reminders use the first
  verified review on the new head, including when the review history is the
  only record of the head change, not the older label date. Generic blocked
  history does not prove a prior wait. A confirming review keeps the age of
  an uninterrupted ready or proof status on the same head. On the first publisher
  refresh, uninterrupted passing history can establish an earlier ready date.
  A dated human removal ends a legacy ready hold even if an unrelated author
  review or generic block appeared after the manual label. If a label survives a push,
  ClawSweeper can supply the first typed assignment time
  on the new head. This dates reminders only. When old reviews leave the
  visible history, Barnacle needs the recorded previous head, its matching
  assignment kind and evidence of the new head to retain a push deadline.
  Older records without the kind preserve the PR; Barnacle does not guess
  from labels. A workflow run alone cannot establish that the head changed.
  When a review replaces a blocked assignment, Barnacle checks the
  [outgoing status and review date](https://github.com/openclaw/clawsweeper/blob/27f1202b8b6edb0bdde4f6f8eca397920a31dd5d/docs/pr-review-comments.md#L1097-L1100)
  against the matching label interval. Those fields alone do not start or end
  a wait. A known unpaired label is ignored;
  ambiguous history preserves the PR without asserting a handback.
- **CI:** Only an explicit `action_required` on the latest matching pull-request
  run of `ci.yml` queues CI authorization. Barnacle checks the head SHA, source
  repository and branch, and PR number when GitHub supplies it. Without a PR
  number, the source must uniquely identify the PR unless all matching runs
  were explicitly skipped. Ambiguous runs do not establish an approval or a
  release. A newer run that cannot be attributed to this PR does not clear
  its verified approval wait.
  Failed, queued, waiting and skipped runs do not establish an approval block.
  Ordinary same-repository failures follow normal inactivity. GitHub Actions
  can also require approval for [workflow-created or updated PRs](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request).
  For those runs and replacements of a recorded approval wait, Barnacle checks
  execution rather than treating queue creation as the return date.
  A deliberately skipped run needs no execution proof. A verified cancellation
  before execution also leaves ordinary inactivity unchanged. If either ends a
  recorded approval wait, the first replacement starts the new window. Later
  skips and cancellations cannot erase earlier execution. GitHub can update a
  fork run in place or start a new attempt after approval. Barnacle reads
  [jobs by attempt](https://docs.github.com/en/rest/actions/workflow-jobs#list-jobs-for-a-workflow-run-attempt)
  in order, skipping empty attempts. The first verified execution bounds the
  approval wait. This can include queue time. Retrying the same run cannot
  restart the clock. A separate fork run can have its own approval wait even
  if GitHub no longer shows it. Its first execution can therefore move the
  deadline later, including after a previous run was skipped. Missing
  execution evidence preserves the PR. Scheduled scans check
  PRs for approval waits at seven days even when the normal warning window is
  longer.

The summary shows the items inspected in **this scan**, oldest first, with one
row per item. When waits overlap, the continuous wait sets the age and CI
approval takes priority. Ending either wait does not reset the reminder if
there is evidence that the other wait already overlapped it. If a review
precedes its status label, the wait starts when the label is applied. For a completed
CI wait, Barnacle checks attempt records, including the executing attempt, for
an explicit approval block. If approval replaced the only record in place,
Barnacle cannot distinguish it from runner delay and uses the verified review
start for reminders. This does not shorten the contributor window, which starts
no earlier than verified execution. After seven days a reminder is due;
after fourteen days the row escalates. The due date advances weekly, not on
each scan. Review the linked
item and resolve the decision or request the missing work. Barnacle doesn't ping
contributors, post reminders, or manage `no-stale`. Free text, reviewer requests
and maintainer assignment do not create a handoff.

Releasing a handoff, including an automated status removal, restarts the full
inactivity window. An old warning cannot close the item. The scheduled scan,
exact backfills and final mutation checks all use the same rules. Reason-driven
responses such as spam are separate.

#### Read the full PR queue

The Stale summary skips new PRs and shows only the current scan. For an
inventory, use the read-only [queue producer](../../scripts/github/maintainer-queue.mjs)
with a trusted GitHub Script client and the source checkout's commit in
`context.sha`. No scheduled job or GitHub write is required.

```js
const { maintainerQueuePages } = await import(
  `${process.env.GITHUB_WORKSPACE}/scripts/github/maintainer-queue.mjs`
);
const pages = await Array.fromAsync(maintainerQueuePages({ github, context }));
const complete = pages.at(-1).complete;
const rows = pages.flatMap((page) => page.rows).sort((a, b) => a.since.localeCompare(b.since));
```

Read once per refresh, not per viewer. Keep the [page metadata](../../scripts/github/maintainer-queue.d.mts)
with the rows. Each page covers up to 100 open PRs, including drafts and
nonmatches in the scanned count. Only the last page of an uninterrupted,
gap-free scan from the beginning can confirm full coverage. Show partial
results as partial, with the refresh time and coverage. An interrupted page
can be retried from its `after` cursor; a suffix alone is not the backlog.
Keep output within the reader's access scope and recheck GitHub before acting.

The reader lists pending approvals once, then batches review history and
timeline reads. It still reads PR comments through REST to check the publishing
app. Long histories and matching approval runs need extra reads. If the API
budget or GitHub's filtered run limit interrupts discovery, don't report an
empty queue as a complete result.

All verified waits appear from day zero, even beyond the ten protected slots.
A same-head CI rerun keeps a verified review in the queue. Only the separate
capacity check requires green current checks to protect a slot.
At 7, 14, 21 and 30 days, flag the wait, surface it to the area, check for a
blocker and follow up for a decision, respectively. An assignment doesn't
resolve a wait. To own a deferral, a repository writer posts a standalone PR
comment `Defer maintainer review of <full-head-sha> until YYYY-MM-DD`.
Only unedited decisions from this wait count. The row stays visible and
resumes its age-based action at midnight UTC on the revisit date. This does
not change stale protection, capacity, reviewer requests or merge eligibility.

#### Notices and closure

Warnings name the full 7- or 14-day grace after the message and reopening/hold
route. The server's comment creation time starts that grace. Only an unedited comment
from an authenticated Barnacle bot/app pair with the current v2 item, cohort and
PR head can start grace. Old warnings and changed cohorts/heads get a fresh notice
and full new grace. A human posting the same text does not start automated grace.

An unanswered bug retest notice can end in `not_planned` administrative closure.
It does not assert that the bug is fixed. Actual verification stays evidence-based;
ClawSweeper receives the stale-bug label event, but its reviews cannot shorten
Barnacle's grace. Closed issues stay unlocked so later retest replies remain possible.
The workflow audits recent Barnacle bug closures for an authenticated notice
and close receipt, human inactivity, full grace and the administrative reason.
New issue close comments state that Barnacle checked for pending maintainer
work. The audit reconstructs routing at closure for those comments, so later
label edits do not rewrite history. It checks the exact earlier v2 message
against the previous human-activity policy, even if the publisher started
applying handoff labels first. If the previous workflow posted a close comment
but the issue update failed, the retry reuses the exact authenticated comment
only after current handoff, inactivity and grace checks pass. It verifies the
same receipt before closing. No saved receipt needs rewriting.
Separately authorized reason-driven responses, such as invalid or spam, are
audited against the response owner's exact authenticated receipt instead of an
inactivity notice. They do not assert that a bug was fixed.

The scan completes paginated metadata before effects, uses one identity cursor
and one 50-close cap across issues/PRs, and checkpoints only completed decisions.
Missing cursor data cannot shorten grace. Warnings and closes verify exact comment
readback and re-read state, ownership, activity and head before continuing.
Failed or uncertain effects stop visibly; the next run reconciles existing receipts.

For a bounded canary, dispatch `stale.yml` with exact `item_numbers`,
`dry_run=true` and a small `max_closures`. Review the decisions before an approved
live run of the same executor. Keep held/protected items as unchanged negative
controls. Production canaries need actual bot notices and the real 7/14-day grace;
clock-controlled tests prove terminal closure without waiting, but do not establish
that a production canary has closed. Never adopt a manual warning or shorten grace.

## Related

- [Install overview](https://docs.openclaw.ai/install)
- [Release channels](https://docs.openclaw.ai/install/development-channels)
