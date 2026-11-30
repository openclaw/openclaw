# Porting ledger — `upgrade-v2026.8.1`

Fork: `amittell/openclaw`. Upstream: `openclaw/openclaw`.
Base: tag **`v2026.8.1`** = `ea806575e64`.

This is the successor to the `upgrade-v8.1-beta.3` ledger. It records how the
fork's work was carried onto the production tag, what was **not** carried and
why, and which claims are measured versus assumed. Read the "Not established"
section before relying on anything here.

## The base is not on `main`, and that shapes everything

    merge-base(v2026.8.1, upstream/main)   0a6c013be5f5
    commits on the tag, not on main         19
    commits on main, not on the tag        472
    refs containing the tag                upstream/release/2026.8.1

`v2026.8.1` sits on a **release branch**, not on `main`. So "upstream has this
now" is two different claims — present on `main` and present at the tag — and
only the second one matters for this branch. Several carry decisions turned on
exactly that distinction, and at least one lane's brief was wrong because a
symbol existed on `main` but not at the tag.

## Method

Fork ports are **semantic re-anchors, not textual merges**. Upstream moved,
renamed, extracted and deleted the code the fork had patched, so:

- `git cherry` and patch-id are useless here — they report "unapplied" for work
  upstream absorbed under a different shape, and "applied" for nothing.
- Carry detection was done by **identifier**: does the fork's symbol exist at
  the tag, and does it mean the same thing? Every absence claim was run with a
  **positive control** (a symbol known to be present) so that a broken search
  could not read as a clean zero.
- Each fork delta was diffed against **its own base** (beta.2 ← `7160c4de0bf`,
  beta.3 ← `8578b8f55cf`), then 3-way merged onto the tag with
  `git merge-file -p tag base fork`. Absorption was measured as
  _merged result == tag_, never inferred from a conflict verdict.

**A conflict verdict is not evidence of non-absorption.** At least one file
reported CONFLICT and was byte-identical to the tag — a purely positional
collision. Every conflict was re-checked against content.

## Carry lanes

| lane                                  | scope                 | outcome |
| ------------------------------------- | --------------------- | ------- |
| ui / packages / scripts / docs        | merged                | landed  |
| gateway + `src/config/sessions`       | merged                | landed  |
| `/temperature` directive              | rescued from mac-mini | landed  |
| commands / infra / plugins / channels | merged                | landed  |
| `src/agents`                          | 53 files              | landed  |
| `extensions`                          | 21 files              | landed  |

## Corrections found during the carry

These were briefs that measurement refuted. Recorded because each would have
shipped a defect or lost real work.

- **`state-migrations.doctor.ts` — take beta.2, not beta.3.** The
  `hasExplicitSessionStoreOwner` disjunct exists only on beta.2; taking beta.3
  would have shipped the live defect the fork already fixed.
- **`isSystemChannelTurn` was a trap in the dangerous direction.** Upstream
  deleted it and `normalizeInternalTurnContext` now _deletes_ `Provider` for
  those values, so carrying the fork's predicate verbatim yields a silently
  always-false opt-out that double-sends on system turns. Re-expressed as
  `InternalTurnSource === undefined`.
- **`telegram/src/bot-core.ts` is NOT absorbed.** Its delta is a one-line
  `completed: true -> false` on the retryable-error path. Dropping it would have
  silently lost a durable-retry fix.
- **`memory-lancedb` anchors closer to beta.3, not beta.2.** beta.3's base
  already carries upstream's `auto-recall.ts` extraction and the
  `numDeletedRows` delete, so beta.3's mocks are already correct where beta.2's
  are broken. Taking beta.3 merged clean where beta.2 conflicted six times.
- **`embed()` changed arity at the tag** — it now requires a third
  `embedding: EmbeddingConfig`. beta.2's two-argument call sites would not have
  compiled.
- **`subagent-spawn-gateway.ts` is a strict superset upstream**, adding a third
  `getPluginRuntimeGatewayRequestScope()` fallback the fork lacks. Absorbed.

## Deliberate losses

Recorded so they do not disappear into a merge. Nothing fails without these.

- **`sessions-list-tool.ts` "paused" status.** Upstream replaced the check with
  `Value.Check(SessionRunStatusSchema, …)` and the schema has no `"paused"`, so
  carrying it is a type error. beta.3 dropped it too. Restoring it needs a
  protocol-schema change, which is a separate decision.
- **`external-cli-sync.email-backfill.test.ts`.** Upstream deleted the file in
  `750a64e7cd4`; its mocked symbol `readClaudeCliCredentialsCached` has moved to
  `src/plugin-sdk/` and the guarded path no longer exists.
- **`compaction-safeguard.test.ts` fork edits.** All five conflicts are
  mis-anchored: both fork-modified tests were deleted in upstream's restructure,
  so each conflict pairs the fork's edit against an unrelated upstream test.
  Taking either side destroys upstream tests, so the file was left byte-identical
  to the tag. **The behaviour itself is now covered fresh** — see below.
- **Telegram pair-loop wiring** (`bot-handlers.bot-pair-loop.{ts,test.ts}`).
  Both are the empty blob `e69de29bb2d1`, and `inbound-pipeline.ts`'s entire
  delta wires to that missing module — carrying it reproduces beta.2's
  non-building tip. Deferred as a unit. The guard core _is_ upstream at
  `src/plugin-sdk/pair-loop-guard-runtime.ts`, so the wiring is viable but is
  genuinely new code. `clickclack/src/accounts.ts` is the assertion-free
  precedent to copy.

## Fresh coverage: the compaction-safeguard degrade path

The fork narrows exactly one branch of the quality guard. At the terminal
branch (`!canRegenerate || attempt >= totalAttempts - 1`), when the last
permitted attempt still fails `auditSummaryQuality`:

|        | upstream `ea806575e64`                                               | fork                                                                           |
| ------ | -------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| action | `setCompactionSafeguardCancellation(...)`, `return { cancel: true }` | `finalizeSummaryText(buildStructuredFallbackSummary(...))`, return the summary |

Every adjacent unrecoverable path (LLM throw, corrective-generation failure,
`qualityRetentionInfeasible`, no model/API key) **still cancels** — the fork
did not broaden the degrade.

It shipped with **no coverage**, and none existed upstream either (verified
against the tag's tree, not just the working tree: the upstream cancellation
log line has exactly one hit, in the source file). Coverage now lives in
`src/agents/agent-hooks/compaction-safeguard.degrade-fallback.test.ts`
(273 lines, 6 tests), deliberately a **sibling** rather than an extension of
`compaction-safeguard.test.ts` — that file is 5,129 lines behind an
`oxlint-disable max-lines` suppression, so a test added there would hide behind
an existing suppression instead of passing a real gate, and it is the same file
whose conflicts mis-anchor at every tag.

Mutation oracle, run twice, start-to-finish in one invocation with a restore trap:

    fork code           EXIT=0   6 passed
    tag block restored  EXIT=1   4 failed | 2 passed
    fork code restored  EXIT=0   6 passed, byte-identical to backup

The 2 that stay green are predicted controls — one is structural (same call
counts either way), one runs with the guard disabled and never reaches the
branch. A mutation reddening _everything_ would have meant a broken harness,
not a good test.

## Gate state

- **Assertion-safety ratchet: passing.** 4147 files / 12786 grandfathered.
  ~122 inherited sites were annotated across the carry lanes; the baseline was
  then pruned. The prune was verified **shrink-only** — 4169 → 4147 entries,
  zero counts grew, zero rows added.
- **max-lines ratchet: passing** (881 grandfathered suppressions).
- **Env-var count budget: raised 500 → 501**, owner-approved, for
  `OPENCLAW_GATEWAY_POST_SHUTDOWN_EXIT_TIMEOUT_MS` in `src/gateway/server-close.ts`
  — the fork's post-shutdown zombie-process guard. The carry added four
  `OPENCLAW_*` names but only this one counts: one is in a test file (the
  counter excludes tests) and two are in gitignored `packages/plugin-sdk/dist/`
  build output (the counter uses `git ls-files --exclude-standard`).
- **Direct `oxlint` over `src`: 5 errors, ALL pre-existing at the tag** (which
  itself reports 6). The carry introduces none.
- **A grep line-counter over-counts by ~10** against real oxlint (771 vs 761).
  Every budget claim here is from `npx oxlint`, never from grep.
- **`oxfmt` relocates a standalone `// SAFETY:` comment onto a ternary's `?`
  line**, silently un-annotating the assertion. Re-check the ratchet _after_
  formatting, not before.
- **`oxfmt` rewrites a prose `-` to an em-dash in markdown**, which makes
  patch anchors fail silently.
- **A mutation left applied by a timed-out command.** A `commit` chained after
  a mutate/restore sequence hit the tool's two-minute ceiling _between_ the two,
  leaving the neutralized file staged for commit. Do the mutate → run → restore
  inside one invocation, and re-verify the restore afterwards.
- **`$?` after a pipeline reports the last command, not the interesting one.**
  A `... | tail` made a failing gate read as `rc=0`.

## Over-budget files and how they were split

Seven files carried fork additions past `max-lines`. The baseline is shrink-only
and its header says "Split files", so each was split by **pure code motion**
into a cohesive sibling — no baseline rows, no `oxlint-disable`.

> **SCOPE, measured 2026-09-15 on `upgrade-v2026.9.4`.** This table describes the
> **8.1** tree it was written for. It is NOT a description of this branch, and the
> later carries did not preserve it: of the eight sibling files it names, four are
> absent here (`ack-parts.ts`, `cooldown-probe.ts`, `run-loop.exhaustion.ts`,
> `settled-turn.ts`) and none of those four exists on the 9.3 line either, so they
> were dropped when 9.3 and 9.4 took upstream's file layout rather than lost in one
> carry. One survives renamed: `auth-controller.cooldown-probe.ts`. The splits'
> PURPOSE is also undone — `oxlint` reports **9** `max-lines` errors across
> `src ui packages extensions` on this branch, including `server-close.ts` 724,
> `terminal-resolution.ts` 725 and `message-tool-execution.ts` 721, all against a
> cap of 700. (An earlier revision of this note said 2: that count came from
> linting only the two files being edited at the time and was a property of the
> command, not of the repo. The 9 and their provenance were measured by
> `claude-air-opus5-f8e98e`, who also established that all nine were UNDER cap at
> `v2026.9.2` and the fork's own diff tipped every one — `get-reply-inline-actions.ts`
> crossed on a single added line.) Note `scripts/check-max-lines-ratchet.mts` exits
> 0 on all nine: it enforces shrink-only on `config/max-lines-baseline.txt` and
> never asks whether an unledgered file is under budget. Treat every row below as
> history, not as a claim about files you can open.
>
> **CORRECTED 2026-09-16.** The sentence above is true and was read as more than it
> says. The ratchet is **not** the cap check and never was: `scripts/check-changed.mts`
> schedules a targeted oxlint run for changed `src/` paths
> (`createTargetedCoreLintCommands`, with a `lint:core` fallback), and oxlint enforces
> the 700-line cap, so the changed-files lane **fails** an over-cap commit. A green
> ratchet is not a green cap; neither is it evidence that nothing checks the cap. The
> open question is why over-cap files landed past a lane that would reject them - a
> candidate, unconfirmed, is that nothing currently runs that lane on this branch.
>
> **The count above is also stale.** Whole-repo scan at `1d541021b78`
> (`node scripts/run-oxlint.mjs src ui packages extensions`, 31,434 files): **12
> production files** over the 700 cap plus `src/media/store.test.ts` over the 1000
> test cap, none in the baseline, all with fork deltas against `v2026.9.4`. Largest:
> `server-close.ts` 777, `session-accessor.sqlite-history-events.ts` 746,
> `chat-history-handler.ts` 720. Tracked in issue #9.

| file                                     | before | after   | sibling                                                |
| ---------------------------------------- | ------ | ------- | ------------------------------------------------------ |
| `directive-handling.impl.ts`             | 717    | **613** | `ack-parts.ts` 158                                     |
| `auth-controller.ts`                     | 718    | **678** | `cooldown-probe.ts` 48                                 |
| `auth-controller.test.ts`                | 1077   | **728** | `refresh-deadline.test.ts` 272 + `test-support.ts` 122 |
| `run-loop.ts`                            | 728    | **689** | `run-loop.exhaustion.ts` 106                           |
| `terminal-resolution.ts`                 | 718    | **640** | `settled-turn.ts` 93                                   |
| `message-tool-execution.ts`              | 741    | **696** | `send-suppression.ts` 57                               |
| `heartbeat-runner.tool-response.test.ts` | 1004   | **997** | `previews.test.ts` 8                                   |

Every number is from real oxlint. Test totals were identical across each split
(252, 25, 47, 240, 40). Where a moved symbol had external importers it is
re-exported from the original, so no importer path changed.

**Two files have thin headroom** — `message-tool-execution.ts` at 696/700 and
`heartbeat-runner.tool-response.test.ts` at 997/1000. Any further addition
re-breaks them. The next clean seam on the first is the file-local
`type MessageToolOptions` (39 effective lines, no external importers).

**One split has a real side effect**: `heartbeat-runner.tool-response.previews.test.ts`
is auto-classified as a _unit-fast_ test by the repo's own content-based
`getUnitFastTestFilesForIncludePatterns`, so `vitest.infra.config.ts` now
excludes it and it runs under `vitest.unit-fast.config.ts`. Running the infra
config no longer covers that test.

## The formatter and the assertion ratchet can disagree

Two `memory-lancedb` SAFETY comments sat above an assertion inside a ternary.
`oxfmt` rewrites that onto the `?` line:

    // SAFETY: ...                    ->    ? // SAFETY: ...
    ? (cfg.dreaming as Record<...>)         (cfg.dreaming as Record<...>)

which the ratchet no longer detects — `config.ts: 1 > 0`. So the two gates could
not both pass. **A trailing comment on the `as` line survives both** and is the
form to use inside a ternary.

## The build needs a dependency sync, and the failure blames the wrong thing

A first `npm run build` on this branch failed with:

    [MISSING_EXPORT] "TuiMainScreen" is not exported by
      "node_modules/@earendil-works/pi-tui/dist/index.js"
      ╭─[ src/tui/tui.ts:10:3 ]

That reads as a carry defect in `src/tui`, and it is not one:

    the TAG itself imports TuiMainScreen        tui.ts:10, used at :932
    the carry's diff for that file              empty
    package.json wants @earendil-works/pi-tui   0.84.2
    installed                                   0.82.1

**Stale `node_modules`.** `pnpm install --frozen-lockfile` brings it to 0.84.2,
which exports the symbol. Sync dependencies before reading any build failure on
this branch — the tag moved several package versions and an out-of-date tree
reports the mismatch as a missing export in _our_ source.

**This applies to the hosts too, and it changes the deploy procedure.** Measured
on both:

    rh-bot.lan      @earendil-works/pi-tui  0.82.1
    mac-mini.lan    @earendil-works/pi-tui  0.82.1
    this branch needs                       0.84.2

The usual deploy is `git fetch && git checkout <sha> && pnpm build && restart`.
On this branch that **fails on both hosts**, with the same misleading
MISSING_EXPORT pointing at `src/tui/tui.ts`. The deploy must run
`pnpm install` between the checkout and the build.

Note also that the build's exit code is not what a wrapping harness may report.
The first run's harness line said `exit code 0` while the real status was **1**;
the failure was only visible because the log carried an explicit
`BUILD_RC=$?`. Capture the status yourself rather than reading a runner's
summary line.

## Deploying 8.1 needs THREE prerequisites, and they only surface at runtime

Measured the hard way on rh-bot, which I took down for ~35 minutes doing it.
A clean build proves the code compiles. It says nothing about whether the
gateway can START. All three of these failed after a green build:

1. **pnpm major upgrade.** beta.3 pinned `pnpm@11.15.1`; the tag pins
   `pnpm@12.1.0`. Hosts cannot self-provision it — pnpm v12 ships a native
   binary that replaces a placeholder in `~/Library/pnpm/.tools/pnpm/12.1.0/bin`,
   and on an older pnpm that replacement never happens (`ENOEXEC`). Clearing the
   directory and retrying reproduces it exactly. Fix: `npm i -g pnpm@12.1.0`.
   rh-bot was on a non-brew pnpm (brew only offers 11.24.0); mac-mini is on
   10.30.1.

2. **Agent identity migration.** 8.1 adds a migration that requires stopped
   writers. The gateway refuses to start until it is done:

       OpenClaw startup migrations did not complete cleanly; refusing to report
       the gateway ready. ... Agent identity migration requires stopped-writer
       maintenance; stop active agents and run openclaw doctor --fix.

   Procedure: `launchctl bootout` the scheduler and inbox-watcher, run
   `doctor --fix` (rc=0), restart, then bootstrap them back. **Back up the agent
   sqlite DBs first** — 1.9G on rh-bot — because the migration may be one-way and
   a rollback to beta.3 would otherwise have nowhere to go.

3. **LanceDB native binding.** `pnpm install --frozen-lockfile` left
   `@lancedb/lancedb` installed WITHOUT `@lancedb/lancedb-darwin-arm64`, and the
   gateway fails with `Cannot find native binding`. `rm -rf node_modules` plus a
   fresh install fixes it. The binding is a proper optionalDependency of
   `@lancedb/lancedb@0.37.1` and is in the lockfile, so this is the known
   optional-dependency resolution problem, not a manifest defect.

**So the procedure is: upgrade pnpm -> checkout -> rm -rf node_modules ->
pnpm install -> pnpm build -> back up agent DBs -> stop writers ->
doctor --fix -> start gateway -> bootstrap writers.**

**And validate on a spare port BEFORE touching the live service.** Running
`dist/index.js gateway --port 18790` surfaces every one of these with zero
downtime; it is how each was finally diagnosed, and doing it first would have
avoided the outage entirely. Note it refuses to run if a gateway already owns
the state directory, which is itself a useful liveness check.

## Instrument failures during that deploy, each of which gave a confident wrong answer

- **`cmd | tail && echo RC=$?` reports `tail`'s status.** This produced
  `INSTALL_RC=0 BUILD_RC=0` on a host where neither had run — pi-tui was still
  0.82.1 and `dist` was four days old. Capture the status of the command itself.
- **Two PID samples of `-` compare equal.** A stability check that reads
  `launchctl list` twice and compares reported STABLE while the service was
  absent. Require both samples to be live PIDs before comparing them.
- **`launchctl list`'s status column is the LAST exit, not current health.** A
  healthy, serving gateway shows `last=1` from an earlier failed start forever.
  Read the PID and probe the port.
- **`rh-bot.lan` stopped resolving mid-deploy** while the host was fine — ssh to
  `192.168.210.168` worked throughout. A _control_ is what caught it: mac-mini
  was also unreachable at that moment, and I had not touched its services. But
  the control was itself a transient false negative — mac-mini answered on the
  next retry. Retry before concluding anything from a ping.
- **A path guess produced a clean zero.** `ls node_modules/@lancedb` read empty
  while an install was mid-flight, which looked like "the fix failed". It was a
  race. Check whether the writer is still running before reading its output.

## Coverage audit against beta.1 and beta.2, and what it found

The carry used beta.2 and beta.3 as sources. **beta.1 was never consulted.** An
audit compared fork-authored _added declarations_ (not test titles) from beta.1
and beta.2 against this branch, using the source branch as a positive control:

    beta.1   80 fork commits, 270 declarations   -> 2 candidate gaps
    beta.2  103 fork commits, 329 declarations   -> 17 raw gaps

Of the 17: **4 were false positives** (`buildSessionSummary` is only an import
alias; `sessionCache`/`sessionCacheKey`/`cappedTimeout` are upstream-era
`collector.ts` code the tag superseded -- the fork never modified that file),
**6 were already-documented deliberate decisions**, and 7 were real. With
beta.1's 2, nine items were investigated individually.

| item                                       | verdict     | basis                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------ | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| auto-reply durable-fallback probe evidence | **CARRIED** | `agent-runner-auto-fallback.ts` blob is byte-identical tag<->HEAD and differs on beta.2 -- upstream never absorbed it                                                                                                                                                                                           |
| `zombieWarnCount` dedup-latch coverage     | **CARRIED** | added 16:50:41, deleted 16:53:44 inside an unresolved conflict block; collateral of a marker-clearing pass                                                                                                                                                                                                      |
| auto-recall embed timeout 15s -> 5s        | **CARRIED** | beta.3 _intended_ to carry it (`3e0d2d31d62`, "Lower auto-recall embed timeout 15s->5s") but the hunk failed silently because the code had moved to `auto-recall.ts`                                                                                                                                            |
| `buildMessageToolOnlyDelivery`             | **CARRIED** | beta.1's tip committed 12.9 min AFTER beta.2's final commit, so beta.2 could not have carried it                                                                                                                                                                                                                |
| `getShuttingDown`                          | DROP        | deliberate, argued in `1e9289f9635`; a test-only injection seam beta.3 replaced with tests that drive the real `markGatewayShuttingDown()`                                                                                                                                                                      |
| `sessionRunActive`                         | DROP        | deliberate, argued in `ddad4595279`; `paused` is not in 8.1's `SessionRunStatus` union, so the premise cannot occur                                                                                                                                                                                             |
| pending-final-delivery attempt cap         | DROP        | upstream absorbed it as a recovery state machine that tombstones with an operator notice. Carrying it would be HARMFUL: `projectCanonicalSessionEntryShape` strips `pendingFinalDeliveryAttemptCount` before persistence, so the cap would read 0 forever -- a safeguard that can never fire but looks like one |

**The structural lesson: beta.3's own ledger audited its drops using fork-added
TEST TITLES.** Two of the four carried items added no tests, so they were
invisible to that instrument by construction. An audit keyed on declarations
found them. Whatever key you choose, state it -- it defines what the audit
cannot see.

## The `oxlint` figures in this ledger were measured on a stale linter

Earlier revisions reported "5-6 pre-existing errors at the tag"
(`preserve-caught-error`, `no-control-regex`). That was **oxlint 1.75.0 from
stale `node_modules`**. The repo pins **1.79.0** at the tag and on this branch,
and under the pinned version `oxlint src extensions` is **clean, rc=0** --
controlled with a probe file that correctly reported 3 errors. Sync
dependencies before quoting any lint figure.

## Known red, pre-existing, not from the carries

`src/agents/embedded-agent-runner/run.prepared-harness-source-delivery.integration.test.ts`
fails **3 of 11** on a `modeTransitions` mismatch. Measured at clean HEAD with
the whole working tree stashed, so it predates the coverage-audit carries. Note
it lives in the `agents` project, NOT `agents-embedded-agent-run` -- pointing the
wrong config at it prints "No test files found" and exits 1, which reads exactly
like a test failure.

## Grep upstream's BASE before filing anything against it

A fork pinned to a TAG ages exactly like a frozen deployment: `main` keeps
moving, so with every day the odds rise that any defect you find is already
fixed upstream. Treat "this may already be fixed" as the DEFAULT for fork work.

    git fetch upstream
    git show upstream/main:<path> | grep -n '<the defective token>'
    git log --oneline -5 upstream/main -- <path>
    git rev-list --count <your-base>..upstream/main     # how stale you are

**Measured cost of skipping it, 2026-09-02.** The hardcoded `/tmp` store path in
`bot.create-telegram-bot.test.ts` was diagnosed, fixed, and proven
two-directionally with the real stale artifact planted -- then found to be
already fixed on `upstream/main`, **character-for-character the same line**. The
only reason it surfaced is that opening a PR requires naming a base branch.

**The trigger is a MOMENT, not a state: the moment you decide to file, before
writing any PR body.** "When in doubt" never fires, because a finished
investigation -- reproduction, fix, oracle -- feels certain, and that is exactly
when the question stops being asked.

Note this is a different axis from searching the issue tracker. The tracker
answers _has someone reported it_; the base answers _has someone already fixed
it_. A clean tracker says nothing about the code.

**And when it IS already fixed, the right action is the inverse of a PR: adopt
upstream's exact line.** Carrying their wording verbatim makes the next rebase a
no-op on that file; landing your own equivalent fix manufactures a divergence to
reconcile later. That is what commit `63123709fef` does.

## Not established

- **No full test-suite run.** Individual files were run; the suite as a whole
  has not been, and several lanes reported that their carried files had never
  been executed at all.
- **The branch BUILDS** — `npm run build` rc=0 in 5m11s, after the dependency
  sync above. No typecheck beyond tsgo:core.
- **SAFETY invariants on inherited assertions are readings, not proofs.** The
  ratchet counts comments; it never validates the claim. They assert properties
  of code the annotator did not author.
- **The `fallbackBaseUrl` embedding failover is the highest-risk carry.** It
  merged cleanly with correct symbols, but its timeout-splitting and cooldown
  semantics are untested here. `embeddings.failover.test.ts` is the instrument.
- **`compaction-safeguard.ts` heartbeat/`isHeartbeatPrompt` re-anchor.** One
  proposed re-anchor was proven _wrong_ and reverted; the correct one was not
  established, so beta.3's heartbeat test remains unsatisfied.
- **Deployment.** Nothing from this branch has been deployed. The two hosts are
  NOT on the same thing, which an earlier reading of this ledger got wrong:

      rh-bot.lan      77549fa3889   beta.3
      mac-mini.lan    8f120b77a7f   the WIP /temperature rescue commit

  Neither is an ancestor of this branch, so both are switches, not fast-forwards.

  **rh-bot is now DEPLOYED** on `2801f5f4337` (build id
  `2026.8.1-2801f5f43371-2026-09-01T00-25-36.127Z`), serving HTTP 200, stable
  PID across 45s, scheduler and inbox-watcher bootstrapped back. mac-mini is
  untouched. Its agent-DB backup is at
  `~/.openclaw/agent-db-backup-20260831-203148` (1.9G) and beta.3
  (`77549fa3889`) is still present in its object store, so rollback remains
  available.

  **Superseded 2026-09-01 evening (measured 2026-09-02 20:14 EDT):** both hosts
  are on `2644b2b5d00` (`git -C ~/.openclaw/openclaw log -1`, detached HEAD),
  dist built 20:45 (rh-bot) and 20:50 (mac-mini) on 2026-09-01. Neither is on
  the branch head. The four commits since (`52c01cf1023`..`bae9961f430`) plus
  the fixes below are the pending deploy.

  **DEPLOYED 2026-09-02 22:22 (rh-bot) and 22:35 (mac-mini): both hosts on
  `2be4112e856`** (`git -C ~/.openclaw/openclaw log -1`), each via stop ->
  checkout -> `pnpm build` (3m02s on the M4) -> smoke on port 18790 (healthz
  200, `[gateway] ready`) -> launchd bootstrap -> healthz 200. No dependency
  change since `2644b2b5d00`, so no install and no doctor run. Both gateways
  run `/opt/homebrew/opt/node/bin/node` (26.x), the binary macOS has granted
  Local Network access. On mac-mini the smoke run itself performed the
  `api-root-changed` rotation of the two pre-root offset rows.

## Next port item: the compaction-safeguard workstream

Alex, 2026-09-02 22:30: land the fork's compaction-safeguard set (#721-#723,
`amittell/openclaw#5`, base beta.2, "137/137 tests pass, mergeStateStatus
DIRTY") as the next carry onto this branch. Evidence for why: rh-bot's group
session `agent:main:telegram:group:-5268075089` reached 3,595 events / 16 MB /
~656 K estimated tokens with exactly one compaction since 2026-08-25, every
turn routing `compact_only`, about an hour per turn. The session was reset the
same night (transcript preserved in SQLite) so the bot answers; the defect
that let it grow is the workstream.

## 2026-09-02: both bots silent, two unrelated causes, both outside this branch

Measured on the hosts, not inferred from this ledger. Each had a different
root cause, and neither was the port.

**mac-mini: a Telegram polling hot loop, 4.9 M polls in 3 h.** At 17:43:58 a
config reload switched `channels.telegram.apiRoot` to a local Bot API server
(`http://localhost:8081`, `ai.openclaw.telegram-bot-api` under launchd, built
16:12-16:23 the same day). The persisted update offset (`760546622`) was a
cloud-API id. `update_id` sequences are per server: the local server's queue
began at `592426180`. The worker asked for offset `760546623`, the local
server treated it as invalid and answered from its queue head (tdlib
`Client::do_get_updates` falls back to `tqueue->get_head` when
`TQueue::get(from)` errors, "Specified from_id is in the future"), the worker
only ever raises `lastUpdateId`, so the next poll asked for the same offset.
1000 polls/s, `gateway.log` grew to 2.1 GB, gateway at 85 % CPU, and the 214
real updates behind the head were unreachable. Fixed live by stopping the
gateway, discarding the local backlog (`getUpdates offset=-1` then confirm),
rewriting the two `plugin_state_entries` rows (`telegram.update-offsets`) to
the local id space, rotating the log, restarting. Backup of the rows:
`~/.openclaw/backups/telegram-update-offsets-20260902.json`; rollback script
left by the migration author: `~/.openclaw/tba-build/rollback-to-cloud.sh`.
The bot was never logged out of the cloud API (the documented migration
step), so Telegram still queues a copy of every update there; unresolved,
Alex's call.

The code fix on this branch: the offset store records the Bot API root it was
confirmed against and rotates on a change (`api-root-changed`, alongside
bot-id and token rotation), and the ingress worker adopts the server's id
space when a poll answers below the requested offset instead of re-asking
forever, telling the session to drop the persisted watermark. Neither exists
on `upstream/main` (checked 2026-09-02, `git grep` on the offset store).

**rh-bot: macOS Local Network privacy denied the new node binary.** At 17:36
another session repointed both gateways from `/opt/homebrew/opt/node`
(26.x) to `/opt/homebrew/opt/node@24` "to match CI". node@24's code identity
has no Local Network grant on either host (`/Library/Preferences/com.apple.networkextension.plist`,
read-only), node 26's does. Under launchd, a node@24 probe resolved
`gpufarm.lan` but `fetch` failed in 24 ms; node 26 got 200 in 29 ms. SSH
shells are exempt, which is why every "works for me" probe passed. Every
model request from the gateway had hung since 17:37:52 with no error line.
Fixed by restoring the pre-node24 plist on both hosts (`engines` allows
`>=25.9.0`; native modules load under 26). Re-aligning to node 24 needs the
Local Network toggle flipped on each host's own GUI first.

**Still open on rh-bot:** the group session `agent:main:telegram:group:-5268075089`
is 3,595 events / 16 MB / ~656 K estimated tokens against a 280 K budget, one
compaction event since 2026-08-25, every turn routes `compact_only`, and a
turn takes about an hour. That is the fork's compaction-safeguard workstream
(#721-#723, `amittell/openclaw#5`), not this port.

**Follow-up noted 2026-09-03 15:48 EDT (loop monitor, measured, not fixed):**
`~/.openclaw/scheduler/scheduler.db` is 158 MB on rh-bot (`message_receipts`
261,375 rows, `job_dispatch_queue` 18,204, `idempotency_ledger` 8,215) and
114 MB on mac-mini. Neither table appears to have retention. Not a disk threat
today (rh-bot 14.3 GiB free at 93% used; that hour's drop was a Chrome 152
update plus Spotlight reindexing, measured at 0 MB/20 s afterwards), but it is
unbounded growth in an OpenClaw-owned store and belongs with the scheduler's
owner, not this port.

## 2026-09-04 00:10-02:20 EDT: rh-bot swallowed a group message for 3.5 h; disk cleanup on both hosts

**The wedge (measured on rh-bot, fixed in this branch, deployed only after the
morning restart).** Spooled event `735976357` (Alex in the RequestHub group,
2026-09-03 21:10:39) was released 106 times, backoff capped at 3 min, every
attempt ending in `Session "agent:main:telegram:group:-5268075089" changed
while starting work. Retry.` The gateway log showed only the 106 "Inbound
message" lines: the drain's `spooled update N failed; keeping for retry` notice
goes through the Telegram monitor's log router, which sends every non-`[diag]`
line to stderr, and both hosts' `ai.openclaw.gateway.plist` set
`StandardErrorPath` to `/dev/null`. The dead-letter rule needs 8 attempts AND
24 h of age, so nothing would have surfaced before 21:10 tonight.

Owner: main-session restart recovery. The entry carried
`mainRestartRecovery{revision 7, no claims/reservation/tombstone}` plus one
fence run `af0e7718` from lifecycle generation `8a53f162` (a Gateway process
that died in the 2026-09-02 17:36-22:22 restarts) with no terminal fact.
`claim_foreground` only retires fences when every run has a terminal fact
(#118873), a run from a dead generation can never record one, and with
`abortedLastRun=false` the transition falls through to `no_change`, which
`claimMainSessionRecoveryOwner` maps to `invalidated`. Fix (this branch):
`isMainRestartRecoveryAggregateTerminalOnly(entry, currentLifecycleGeneration?)`
treats a fence from another generation as settled when the caller is the
Gateway (`claim_foreground`, `observe`, and the startup-scan gate pass their
generation; `inspect` stays generation-blind so standalone callers cannot
retire a live fence). Regression: three tests in
`main-session-recovery-state.terminal-residue.test.ts`; the two Gateway-path
tests fail on the pre-fix code, the standalone control passes on both.

Live remediation (Alex, 02:05: "delete session, let the message deliver"):
`openclaw sessions delete` on the group session at 02:08 (transcript archived
to `sessions/eee12d95-….jsonl.deleted.2026-09-04T06-08-00.903Z.….zst`), the
event admitted at 02:09:45 into fresh session `a3dfb22c`, reply sent 02:13:12
(`messageId=15864`). That session was also the 670 K-token one, so the reset
Alex ordered on 2026-09-02 is now real.

**Morning deploy list:** (1) this fix; (2) both plists:
`StandardErrorPath` -> `~/Library/Logs/openclaw/gateway.err.log` so drain
notices and real errors stop vanishing (needs the same bootout/bootstrap as the
deploy); (3) the loop monitor must read stderr too.

**Disk cleanup (Alex approved tiers 1+2 at 00:05).** Both are 228 GB disks
with `nodeLinker: hoisted`, so the pnpm store never hardlinks into
`node_modules` and is a pure download cache; `pnpm store prune` removed
nothing on either host, `rm -rf` of the store did.

| host     | before               | after                | what moved                                                                                                                                                                                                            |
| -------- | -------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| rh-bot   | 14.3 GiB free (93 %) | 80.0 GiB free (59 %) | pnpm store 56.9 GiB, npm cache 1.8, Chrome update clones 2.7, OpenClaw tmp 0.9, Warp 0.55; archived+removed: agent-db-backup-20260831 1.9, backups quarantines 2.0, April openclaw-backups 1.3, Aug 10 agent .bak 0.7 |
| mac-mini | 16.3 GiB free (92 %) | 46.6 GiB free (76 %) | 12 TM local snapshots (+8.7), pnpm store 21.5, Warp 1.1, npm/tmp 0.4; archived+removed: agent-db-backup-20260901 1.4, backups 1.3, backup/ 0.3                                                                        |

Archives: `/Volumes/Storage/{mac-mini,rh-bot}-archive-20260904/*.tar.gz` with
`.sha256` and `.contents.txt` beside each; sources were removed only after the
hash matched, `gzip -t` passed, and `tar -tzf` listed. Not touched: Messages
(10.7 / 28.5 GiB), Mail (8.7 / 9.8), Photos, iCloud, the stale `~/openclaw`
and `~/openclaw-scheduler` checkouts on mac-mini (tier 3, not approved), the
live checkouts' `.git` (tier 4, not approved).

## 2026-09-04 03:38-03:46 EDT: both hosts on 556e25210b4; stderr no longer discarded

Alex, 03:36: "Now, both hosts." rh-bot 03:38:17 bootout -> 03:41:40 ready
(pid 96945), mac-mini 03:42:56 -> 03:45:58 (pid 85483). Same procedure as
2026-09-02 (`deploy_host.sh`: stop, checkout, build, smoke on 18790, bootstrap);
lockfile unchanged so no install. Before each bootout the LaunchAgent plist's
`StandardErrorPath` was changed from `/dev/null` to
`~/Library/Logs/openclaw/gateway.err.log` (backup beside it,
`.bak-stderr-20260904-*`); `launchctl print` confirms the new path on both.
First hour of stderr on rh-bot: skill manifests rejected for a missing
description, AGENTS.md truncated at 20,000 chars, orphaned-user-message merges,
none of which stdout ever showed. The startup scan resumed the sessions the
bootout interrupted (rh-bot started=3, mac-mini started=2); no "changed while
starting work" on either host since.

## Carried: #721 and #723 (commit after 556e25210b4)

The fork's compaction-safeguard set is now fully on this branch: #722 was
already here (degrade fallback, fresh coverage), #721 and #723 are re-derived
by hand in `cfa10b2`'s successor commit (see `git log -- src/agents/agent-hooks/compaction-safeguard.quality-feedback-and-budget.test.ts`).
Two things learned porting them: (1) the fork's `1e6f82266c2` window-based
budget (1.25 % of the context window) was superseded three commits later by
`d71d1ee1720`'s output-bound formula, and the fork's regression suite pins the
later one, so that is what was carried; (2) this branch's
`createSummaryQualityRetentionPlan` injects audited identifiers during
finalization, so the fork's #721 scenario had to omit a section as well to
reach the corrective pass. Upstream: #722 is Alex's open PR #130393; nothing
covers #721/#723, adjacent issues are #75336, #124911, #127239, #127987. PRs
are to be prepared but not opened until Alex reviews (ruling 2026-09-04 03:30).

**Rulings 2026-09-04 03:30-04:20 (Alex):** everything in the DSH section-compaction
study gets built on this branch (increments in the session scratchpad
`dsh-increments.md`: I1 cut-point pairing + shrink invariant + leaf re-check,
I2 prune-then-remeasure, I3 recall of the shadowed span through
`sessions_history`, I4 prefix-aligned single-shot summarization, I5
exact-count admission on by default where the provider exposes a counter, I6
durable compaction-in-progress marker); compaction summaries stay on
qwen3.8-27b; upstream PRs for #721/#723 are prepared but opened only after Alex
reviews the bodies (written with the myvoice skill). Codex hit its usage limit
until 2026-09-08 21:53, so pre-land autoreview runs on the Claude engine until
then (Alex, 04:18), recorded here per commit.

## 2026-09-04 04:25-04:35 EDT: the stderr repair paid for itself in under an hour

mac-mini's gateway logged six `ENOTFOUND gpufarm.lan` model-call failures in 25
minutes, every one of them on stderr. Under the old plist they would have gone
to `/dev/null` and the only symptom would have been a `skill-workshop-review`
lane that produced nothing. Cause was not the network: the router answered
`dig @192.168.210.1 gpufarm.lan -> 192.168.210.123` while the host's own
`getaddrinfo` refused that one name three times in a row and resolved
`rh-bot.lan` normally through the same cache, so mDNSResponder held a poisoned
negative entry. `sudo dscacheutil -flushcache && sudo killall -HUP
mDNSResponder` restored it (three consecutive lookups to `.123`, `curl` 401 from
the endpoint, rh-bot agreeing on the address). Durable follow-up left for Alex:
`/etc/hosts` there already pins four gpufarm _inference_ hosts (block added
2026-07-21 "prevent coordinator DNS-flake outages") but not `gpufarm.lan`
itself, which every model call uses.

**#721/#723 review and push.** Codex is out of credits until 2026-09-08, so the
pre-land review ran on the Claude engine per Alex's 04:18 ruling: `scoped-clean`,
`patch is correct`, confidence 0.72, zero findings at any priority. It had to run
from a detached worktree pinned at `01f1fc34b42`, because autoreview verifies the
source tree after the engine returns and sibling agents were editing the main
checkout ("source changed after the review bundle was created"). Sub-P0
observations it declined to file, recorded here so they are not rediscovered: a
single pathological identifier can still overflow the 8000-char defect-list
budget across 12 items (a partial-fix limit, not a regression), and the scaled
ceiling admits summaries up to about 4x max output tokens. Branch pushed:
`github/upgrade-v2026.8.1` at `b82bde7fd9b`, verified by `ls-remote`.

Alex, 04:44: pin it on both hosts, and re-enable the 5-minute health loop after
the next deploy. `192.168.210.123 gpufarm.lan gpufarm` is now in `/etc/hosts` on
rh-bot and mac-mini with an `/etc/hosts.bak-gpufarm-pin-*` beside each; both
hosts and the router agreed on that address before the edit and three lookups
plus a 401 from the endpoint confirmed it after. rh-bot had no gpufarm pin block
at all before today.

## 2026-09-04 05:30-06:15 EDT: the DSH increments land, and the upstream branches are ready

**On this branch** (`29a818cf692`, pushed and verified by ref):

- `a74258b30ba` I1: the compaction cut point never lands inside an open tool-call
  frame; a summary that stops at the output budget is classified like empty output
  so the existing retry-once policy covers it; a commit is refused when the session
  leaf moved during summarization. 47 production lines, 197 test lines, three
  named red tests in the neutralize check.
- `de6484af41b` I3: recallable checkpoints. The compaction summary the model sees
  carries one hard-capped 160-char handle line naming the boundary and how many
  entries it shadows, derived at read time so persisted bytes are untouched, and
  `sessions_history` gains a `compactionId` mode that returns that shadowed span
  through the existing redaction, byte cap and paging. The wording that names
  `sessions_history` is injected only when that run registers the tool. Net +298
  production after a compression pass that deleted a parallel paging path, reverted
  a handler restructure, and dropped a field the page total already provided.
- `29a818cf692` a defect the review surfaced as sub-P0 and doctrine ranks higher:
  a `compactionId` read shared the anchored branch with `offset`/`messageId`, which
  deliberately falls through to the CLI-import merge, so a span request on a
  CLI-bound session silently returned the live tail and reported success. The
  decision is now `shouldReadAnchoredWindow`, which never lets a span fall through.

**Not landed: the shrink invariant (study item 5).** Implemented three ways,
including DSH's own formulation; each correctly refuses 13-14 of 27 session
fixtures, because those fixtures compact two- and three-message transcripts into
canned summaries ("condensed history") genuinely larger than the history they
replace. Making them pass by inflating fixture token counts only worked by
comparing provider-anchored "before" against heuristic "after", reintroducing the
mixed units the invariant exists to remove. It needs the fixtures rebuilt with
realistic history first. Fixture debt, not a defect in the fix.

**Upstream branches ready, no PRs opened** (Alex reviews the bodies first):
`fix/compaction-quality-feedback-defect-list` at `5ca3c72f645` and
`fix/compaction-summary-budget-output-bound` at `024b1e8f729`, both exactly one
commit on `upstream/main` at `ed79b95f44b`, verified independent of each other.
Evidence in the session scratchpad (`pr-evidence-721.md`, `pr-evidence-723.md`):
all 29 gate lanes ok on both (including plugin boundaries, which fails on THIS
branch but not on upstream), tsgo clean, autoreview scoped-clean, and neutralize
checks naming 3 and 2 red tests with an anchor control staying green in each.
Named residual: per-identifier length is unbounded in `extractOpaqueIdentifiers`,
so twelve pathological identifiers could still exceed the new 8000-char wrapper.
Neither branch has live-gateway proof; both are proved at the
`session_before_compact` boundary through the real audit, retention plan and
finalizer with a mocked summarizer.

## 2026-09-04 09:06 EDT: both hosts on 1b6e6e8b33b, health loop back, four increments in flight

**Deploy.** rh-bot and mac-mini are both on `1b6e6e8b33b` (ten commits: the
dead-generation fence fix, the #721/#723 carry, I1, I3, the compaction-span
fallthrough fix, ledger docs). mac-mini: preflight 09:01 at `556e25210b4` with
46 GiB free, lockfile unchanged, bootout rc=0, build rc=0 with zero
`[INEFFECTIVE_DYNAMIC_IMPORT]` warnings, smoke healthz 200 on 18790, bootstrap
rc=0, pid 23786, healthz 200 at 09:06:27. Both Telegram providers restarted on
their existing offsets (`373259813` default, `592427445` ratbot), so nothing was
re-fetched or dropped across the restart.

The five increment markers are present in the built chunks on both hosts, which
is the check that matters because the build splits and grepping `dist/index.js`
alone finds zero:

| marker                        | rh-bot | mac-mini |
| ----------------------------- | ------ | -------- |
| `compactionId`                | 9      | 12       |
| `shouldReadAnchoredWindow`    | 2      | 2        |
| `compaction checkpoint`       | 10     | 15       |
| `summary exceeded max tokens` | 2      | 2        |
| `changed while starting work` | 12     | 12       |

**Ingress spool, both hosts, post-deploy.** rh-bot 1000 completed / 46 failed,
mac-mini 1013 completed / 22 failed, and zero rows in any non-terminal state on
either. Every failure is `handler-timeout` dated 2026-08-24 or 2026-08-25,
predating the retry-policy change; nothing has failed since. Read off `status`,
not a guessed `deliveredAt` column - the first query I wrote used column names
that do not exist and SQLite said so, which is the good failure mode.

**Health loop re-enabled** per Alex's ruling ("1 but re-enabled after deploy"):
job `9ab3bc70`, `2-59/5 * * * *`, so it fires at :02 and every five minutes off
the :00 mark. The 10-minute fleet job `58ac593d` continues alongside it.

**Increments.** I1 and I3 are landed and deployed. I2 (prune-then-remeasure) and
I4 (prefix-aligned single-shot summarization) are in flight in their own
worktrees. I5 (exact-count admission) and I6 (durable compaction-in-progress
marker) started 09:0x. I6 carries Alex's explicit approval for a persistent-store
change and is constrained to the additive same-schema-version path in
`docs/reference/database-schemas.md` - new table or bare nullable STRICT columns,
no version bump, older-reader proof required.

**gpufarm exact tokenization** (Alex: "also add the exact_tokenize_disabled to
gpufarm / vllm"). Not yet changed. `POST /v1/tokenize` still answers 503
`exact_tokenize_disabled` for `qwen3.8-27b`. The capability is a real subsystem
in `gpufarm/exact_tokenize_proxy.py` with an authorities file, a freshness
requirement on the authority, per-request nonces, worker binding, a generation
check and a scope check, and it is default-off by design. A read-only mapping
lane is enumerating the refusal ladder and the exact enablement path before
anything is touched; this is a live shared inference gateway and the change is
GitOps, so it gets read first and edited second.

**Live proof of the compaction-span read** is running against a dev gateway on
mac-mini with an isolated state dir and its own port, never 18789 and never the
operator's state. Neither I1 nor I3 carries that proof; the fallthrough fix is
the one behavior on this branch that a unit test cannot fully settle, because the
defect only appears when a session carries a Claude CLI import binding.

**Upstream PR bodies drafted** with the `myvoice` skill, in the scratchpad as
`pr-body-721.md` and `pr-body-723.md`, following the repo template's four
required sections. Both carry the neutralize-check red test names with the reason
each went red, the anchor control that stays green, the full gate table result,
the autoreview verdict, and an explicit statement that neither has live-gateway
proof. 721's body also records the gate invocation that failed first
(`ENOBUFS` from a `--base`-less classifier diffing a 70k-commit-divergent
remote) so the green cannot be mistaken for retry-until-green. No PR is opened
and nothing is posted on GitHub until Alex signs off.

## 2026-09-04 12:40 EDT: four increments committed, and the gpufarm premise corrected

**All four remaining increments are committed on their own branches**, each in
its own worktree, none pushed, none landed. Every one reports a neutralize check
with named red tests and an anchor control that stays green, and every one
reproduced the `plugin boundaries` lane failure on a clean tree before calling
it pre-existing.

| inc                             | branch                        | commit        | production LOC | red on neutralize                |
| ------------------------------- | ----------------------------- | ------------- | -------------- | -------------------------------- |
| I2 prune-then-remeasure         | `inc/prune-remeasure`         | `0da3af82ce4` | +149 / -12     | 2 named, 3 anchor controls green |
| I4 prefix-aligned summarization | `inc/prefix-aligned-summary`  | `a571fd8dc77` | +123 / -18     | 7 named, 5 anchor controls green |
| I5 exact-count admission        | `inc/exact-count-admission`   | `421be5a1c79` | +335 / -16     | 9 of 24, plus a whole suite      |
| I6 durable start marker         | `inc/compaction-start-marker` | `9e070aee475` | +360 / -4      | 4 named, two-stage               |

Three of the four flagged something worth more than the code:

- **I2 deviated from its brief, correctly.** It was told to truncate, then
  re-measure, then decide. It measures a projection first and commits the
  persisted rewrite only once the result is known to fit, because committing
  first destroys tool output the summary was about to cover when the re-measure
  says "still over budget". It also bounded its own value: the skip can only
  fire through the per-result oversize path, never the aggregate one, so this
  helps the "a few huge tool results" case and not the general one.
- **I5 caught two of its own tests being spuriously green.** Its first
  neutralize pass showed 7 red; two more passed only because nothing called the
  counter at all. It added a call assertion and a positive control, re-ran, and
  reported 9. It also states plainly that its overflow-recovery test does _not_
  fail on pre-fix code and explains what that test is for instead.
- **I6 refused to take my word for its own approval.** Alex's approval for the
  persistent-store change reached it through me, and it recorded that it has no
  independent evidence of it and that the commit body links no decision record.
  That is the correct posture and the link needs adding before it becomes a PR.

**Live-gateway proof of the compaction-span read: done, with a premise
correction that matters more than the result.** The fix behaves as described -
a `compactionId` read returns the 135 shadowed messages, disjoint from both the
live tail and the CLI-imported rows, while `messageId` and `offset` on the same
session with the same binding return all 192 rows with `completeSnapshot`. An
unknown `compactionId` returns `ok:false`, not a silent tail. But the census
found **zero real compactions anywhere on mac-mini** across seven agent
databases and 357 session rows, so the boundary was seeded. What is real is the
175-message transcript and the entire read path in the shipped dist. The
"ten sessions with compaction checkpoints" I reported earlier were ten
`compactionCount: 0` counters. Worth knowing before anyone cites that number.

The proof also turned up why the defect needed a real CLI import to appear at
all: with a binding whose import yields nothing, `chat-history-pages.ts:431`
retries with `ignoreCliSessionImports` and answers correctly even pre-fix. The
silent wrong answer exists only when the merge actually merges.

## The gpufarm premise was wrong, and Alex caught it

I wrote that the exact-tokenize env var could be set "on the mac-mini". Alex:
"mac-mini isnt the gateway anymore, so make sure you have verified every fact
first". He is right, and here is what verification found.

`gpufarm.lan` is **192.168.210.123**, OS hostname `gpufarm`, Ubuntu 26.04.1,
Caddy on :80 fronting uvicorn. Supervised by **`systemd --user` (pid 3204)**,
not launchd and not the install-slots wrapper I cited. Gateway is pid 16815 on
127.0.0.1:8788; coordinator :8765; tierd :8766. mac-mini answers nothing.

The gateway imports **`/home/alexm/git/gpufarm-prod`** as an editable install,
`gpufarm 0.7.6`, branch `main`, head `eaf576aa703`, clean, remote
`writhub.io/alexm/gpufarm`. The exact-tokenize subsystem **is** deployed and
`@app.post("/v1/tokenize")` is live at `openai_gateway.py:5364`. All four
relevant files are byte-identical by sha256 to my local checkout, so the source
analysis holds against production.

`GPUFARM_EXACT_TOKENIZE_AUTHORITIES_FILE` is **not set in the running process**,
read from `/proc/16815/environ`. That is the entire reason for the 503, and it
is now measured rather than inferred.

Two traps on the way: reaching the host needed a known_hosts repair, and the
changed key was verified benign by hashing the entry I already trusted for
`gpufarm-new.lan` and `192.168.210.123` - byte-identical, so it is the
documented 2026-09-03 repointing and not an interception. And probing
`site-packages` for a module under an editable install is a false-negative
oracle; a positive control at the same path overturned my first answer. Recorded
in the measurement skill, dotfiles `e18688f`.

**Filed upstream** (Alex: "file these upstream in gpufarm... fully implemented
changes... test coverage and test locally before CI"): the ASGI shim's missing
source-IP gate (`client_allowed` called 0 times there against 2 in the stdlib
shim) and the coupled `exact_completion` activation
(`exact_tokenize_authority.py:486-487`). Both were confirmed unfiled against
`--state all`, which matters because `wh issue list` defaults to open and this
board is 9 open of 106.

**Blocked on Alex, DMed:** `alexm/gpufarm` is owners-only, so no distinct key
can review any row there. Already filed as gpufarm #231 with a reproduction; it
blocks four existing rows and both of mine. The remedy is an interactive
admin-scoped login only he can run.

## Decision record: I6 durable compaction-in-progress marker (persistent-store change)

`docs/reference/database-schemas.md:102` requires that a material persistent-store
change link an accepted decision, and that a new table counts as material even
when the schema version does not move. The I6 lane correctly refused to treat my
relayed approval as that record. This is the record. **Alex's acceptance so far
was given on a one-line summary, not on the design below, so the honest status is
"accepted in principle, full record pending his read".** I am not landing I6
until he confirms against this text.

**Owning store and lifecycle.** The per-agent database
(`agents/<agentId>/agent/openclaw-agent.sqlite`), which already owns
agent-scoped session state. The producer is
`AgentSessionCompaction.runCompactionWork`; both compaction entry points
converge there, so one write covers both. Rows are cascade-deleted with the
session.

**Problem.** Compaction is multi-step and only its last step is durable. A
crash, OOM kill, or Gateway restart between the summarizer call and the append
leaves no record that an attempt happened. "Never compacted" and "died
mid-compaction" are indistinguishable, so recovery cannot tell whether to
retry, whether a previous attempt already spent the summarizer budget, or
whether attempts are looping. That is the silent-failure class this repo ranks
above crashes.

**Alternatives that avoid new persistence, and why they were rejected.**
Inferring from transcript shape cannot distinguish an interrupted attempt from
a session that was never eligible. Reusing the existing `compactionCount`
counter records completions only. An in-memory marker dies with the process,
which is exactly the failure being detected. The repo's own doctrine argues for
this shape directly: "Record facts where they happen... Answering 'did X
happen?' by combining several indirect signals rots as sibling paths evolve;
prefer a recorded fact at the boundary that owns it."

**Canonical versus derived.** The row is canonical for "an attempt opened and
has not settled". Nothing else derives from it and no projection reads it. It
is not a cache and must not be rebuilt from anything.

**Schema, upgrade and downgrade.** One new table,
`session_compaction_attempts`, no column added to any existing table,
`OPENCLAW_AGENT_SCHEMA_VERSION` unchanged at 19. Qualifies as additive at the
same version per `database-schemas.md:33` ("New tables qualify because older
builds ignore them"). Declared in the canonical schema plus a one-time
idempotent lazy ensure on first feature use, mirroring
`ensureSessionGoalOperationsSchema`, and registered in
`AGENT_SCHEMA_COMPATIBILITY.allowedMissingTables`. Downgrade proof is in the
lane's test: an older reader opens the database, uses it, and writes, with
`PRAGMA user_version` and the `schema_meta` row unchanged, and a candidate
reopen sees the same state.

**Retention and deletion.** One row per session, replaced by each new attempt,
removed with the session by foreign-key cascade. No growth term, no sweeper.

**Concurrency and recovery invariants.** The ensure runs outside the write
transaction; no `await` occurs inside any transaction callback
(`check-sqlite-transaction-boundary.mts` passes). The mark carries its own
scope so a settlement lands on the session the attempt opened against. All row
access is Kysely, not raw SQL.

**Visibility.** The next compaction decision after a restart claims the
unsettled row once per session and emits the existing `compaction_end` with
`{status:"failed"}` - the shipped WARN log and agent event, no new event type.
The lane checked that a `failed` outcome with no preceding `compaction_start`
has no harmful side effects.

**Rollback.** Revert the commit. The table is then unread and inert; older
readers already tolerate its presence, so no migration is needed to back out.

**Validation limits, stated rather than hidden.** No live Gateway or Control UI
proof: the `compaction_end` path is proven at the session-event boundary only,
so whether an operator actually notices the WARN line is untested against a
real surface. `interrupted_attempts` records a streak but drives no policy;
nothing yet refuses to retry after N interruptions. `pnpm lint:core` did not
complete - its runner timed out at 900s, which is an infrastructure timeout and
not a reported violation - so the substitute was the targeted oxlint command
`check-changed` builds for the same files, which passes.

## 2026-09-04 13:0x EDT: both upstream PRs opened after a validity re-check

Alex signed off on the bodies and asked for them to be pushed "if they are still
valid". They are, and the check is worth recording because the first attempt at
it produced a false clean.

**Validity, measured against every current upstream ref.** Both defects are live
on `upstream/main` (`6a97159ecec`), on `v2026.8.2`, on `v2026.9.1`, and on the
untagged in-flight `upstream/release/2026.9.2`:

- #721: `missingIdentifiers.slice(0, 3)` is still present in
  `compaction-safeguard-quality.ts` on all four refs, and
  `wrapUntrustedQualityFeedbackBlock` exists on none of them.
- #723: `MAX_SPLIT_TURN_CONTEXT_CHARS = Math.floor(MAX_COMPACTION_SUMMARY_CHARS / 2)`
  is still the fixed derivation at `compaction-safeguard.ts:87`, the constant is
  still used directly as the finalization budget at `:1043`, and
  `resolveCompactionSummaryBudgetChars` exists on none of them.

Both branches still merge clean onto current `upstream/main` by
`git merge-tree --write-tree`, rc=0 each.

**The false clean, recorded because it nearly settled the question the wrong
way.** My first sweep reported `slice(0,3)=0` on every ref, which reads as
"upstream already fixed it". The positive control in the same output said
`auditSummaryQuality=0`, which is impossible for that file, and that is what
exposed it. Cause: `git show "$ref:src/agents/..."` in zsh, where `:s` is the
substitute history modifier, so the pathspec was mangled before git saw it.
Braced as `"${ref}:src/agents/..."` the control returns 1 and the real answer
appears. Alex's `CLAUDE.md` already carries "Git object paths: `${sha}:path`;
`$sha:path` invokes parameter modifiers", and having the rule written down did
not stop me - only the control did. A second seat hit the identical trap on the
same day with `"$H:crates/..."`.

**Upstream issue search.** No open issue covers either defect. The nearest is
`#119272` (closed, completed), a different failure in the same file: the
appended suffix filling the 16,000-char budget and silently replacing the
summary body, fixed on main by `#123827`. Ours is the adjacent defect - the
budget itself being fixed at 16k regardless of session size - so `#119272` is
referenced as `Related:` on the budget PR rather than claimed as closed by it.
`gh search issues` rejects `--state all`; it takes open or closed only, and
omitting the flag searches both.

**Opened, following the merge-ref race procedure in `CLAUDE.md`:** created as
drafts, polled until `mergeable` went non-null (True on both, `mergeable_state`
unstable while CI runs), marked ready, then confirmed check runs attached to
each head SHA.

| PR                                                          | branch                                        | head          | files | diff     |
| ----------------------------------------------------------- | --------------------------------------------- | ------------- | ----- | -------- |
| [#138415](https://github.com/openclaw/openclaw/pull/138415) | `fix/compaction-quality-feedback-defect-list` | `5ca3c72f645` | 3     | +244/-2  |
| [#138416](https://github.com/openclaw/openclaw/pull/138416) | `fix/compaction-summary-budget-output-bound`  | `024b1e8f729` | 3     | +339/-21 |

`maintainer_can_modify` is true on both, so maintainers can push to the
branches. Both bodies state plainly that neither carries live-gateway proof and
that the boundary proof is a mocked-summarizer run through the real
`session_before_compact` handler.

Stale branches on the fork that must NOT be opened as PRs, since they are
superseded shapes of the same work: `fix/compaction-quality-feedback-truncation`
(`1e6f82266c2`, the window-based budget that `d71d1ee1720` replaced) and
`fix/compaction-safeguards-721-722-723` (`df808efca37`).

## 2026-09-04 13:30 EDT: two gpufarm findings filed, and two corrections to my own claims

**Both design findings are filed upstream in `alexm/gpufarm` with implemented
fixes, tests and green CI**, per Alex's ruling "fully and foundationally fix it
... make sure there is test coverage and test locally before CI".

| finding                                        | issue                                               | change                                               | production LOC     | neutralize                       |
| ---------------------------------------------- | --------------------------------------------------- | ---------------------------------------------------- | ------------------ | -------------------------------- |
| ASGI shim has no source-IP gate                | [#329](https://writhub.io/alexm/gpufarm/issues/329) | [#331](https://writhub.io/alexm/gpufarm/changes/331) | +98/-33, code +30  | 6 red, 9 anchor controls green   |
| `exact_completion` coupled to `exact_tokenize` | [#328](https://writhub.io/alexm/gpufarm/issues/328) | [#330](https://writhub.io/alexm/gpufarm/changes/330) | +125/-63, code +33 | 10 red, 19 anchor controls green |

Both were confirmed unfiled against all 107 issues and 220 Changes read with
`--state all` plus per-issue GETs, since the list endpoint carries neither body
nor thread. `wh issue list` defaults to open-only, which is 10 of 107 here.

**Correction 1, severity of the ASGI gap.** I recorded it as the shim lacking
the source-IP gate, which reads as an open port. It is a **latent cutover
regression**: no live deployment runs `shim_asgi` today (`runner.py:284` serves
the stdlib shim, no production caller of `make_app` exists in-tree, and
`kebab-rtx6000` runs its own FastAPI router which enforces
`KEBAB_RTX_RESTRICT_MODEL_API_CLIENTS=1` right now, read from the live
`/proc/<pid>/environ`). It still matters because `shim_asgi` is the transport
that router is meant to migrate onto, and because `runner.py` wires neither
`GPUFARM_API_KEYS` nor `GPUFARM_AUTH_REQUIRED`, so `client_allowed` is the only
admission control the shipped entrypoint can enable. Brain corrected.

**Correction 2, the coupling is bidirectional and worse than I briefed.**
`_parse_authority` required the four `completion_*` fields, so a tokenize-only
authority could not be expressed at all, and a missing completion key silently
withdrew the tokenize advertisement too. The "deliberate" hypothesis is refuted
rather than merely unsupported: `same_worker_binding_sha256` never references
the tokenize path, and the gateway-side authority carries no completion fields,
so tokenize already stands alone there.

**Correction 3, my own scoping of the maxTokens finding.** I wrote "this fleet"
and "the deployed config". Wrong denominator. The values live in
`~/.openclaw/openclaw.json` at `models.providers.gpufarm.models[0]` on the two
OpenClaw bot hosts ONLY - 265000 appears nowhere in `src/` or `packages/`. DSH
declares `maxTokens: 32768` against a 262144 window, a real output cap, so a
seat reading my claim would have wrongly distrusted a correct config. Caught by
another seat that could check DSH and I could not.

The two bots also differ from each other, which I had flattened:

    rh-bot     maxTokens=265000  contextTokens=300000  contextWindow=1010000
    mac-mini   maxTokens=265000  contextTokens=none    contextWindow=262144

So the ceiling our #723 formula produces (1,059,616 chars) is about 88% of
rh-bot's declared window and about **101% of mac-mini's** - it exceeds the whole
context there. I had reported 88% for both.

Unresolved and not touched: rh-bot's `contextWindow: 1010000` matches the vLLM
`--max-model-len 1010000` in gpufarm-manifests for `qwen38-27b-nvfp4`, while
mac-mini's 262144 does not. Same model id, same endpoint, two declared windows,
one of them under-declared relative to what the server serves. The dsh-ops skill
records that an under-declared window wedges every large session.

## 2026-09-04 14:15 EDT: the truncated-summary guard was one-sided, and now is not

`a74258b30ba` taught `runSummarizationCompletion` to reject a summary whose
`stopReason` is `length`, because a body cut off at the output budget is
structurally incomplete. It did not touch the sibling. `generateBranchSummary`
handled only `aborted` and `error`, so a truncated branch summary fell through
to `extractSummaryText`, came back non-undefined, and was committed. Same
defect, same consequence, shipped to both bots in the same deploy.

`CLAUDE.md` names this exact case: "One-sided fixes need sibling-surface proof,
an explanation for why siblings are unaffected, or explicit follow-up work." I
provided none of the three at the time. The upstream sweep found it, not me.

**Reproduced rather than argued.** Pre-fix, `navigateTree` resolved and
committed a summary ending mid-heading:
`## Goal\nRewrite the parser\n\n## Progress\n### Do`.

**"Deliberate?" was settled by the path's own contract, not the sibling's.**
`sdk.test.ts:406` already pins that a branch summary with no usable text
REJECTS `navigateTree` and commits nothing. The path had already chosen
fail-closed for unusable output; it simply did not count truncation as unusable.
The branch output cap is a hard 2048 tokens, so `length` is reachable in
ordinary use, and the `## Next Steps` / `## Key Decisions` sections the template
promises come last, so they are what a truncation removes.

**Fixed by absorbing, not by branching.** Both handlers now call
`readSummaryCompletion` in `compaction/utils.ts`, which returns the text or a
closed failure kind; each caller maps to its own error vocabulary, so every
existing code and message string is byte-identical. Both shapes were measured
rather than assumed: the shared owner is **+62/-49 = net +13** production, the
branch-only guard would have been **+11** and kept the duplicate that had
already drifted once. Three lines for an ownership boundary.

`src/agents/sessions/compaction/branch-summarization.ts` needs nothing: it is a
host bridge that flattens the `Result`, so a truncated summary now reaches it as
the same `{error}` shape it already returned for empty output.

Commit `3ef37bc19c5` on `fix/branch-summary-length`, not pushed, not landed.
Red tests, both named with their assertions: agent-core `rejects a summary cut
off at the output budget` (`expected true to be false`), and host
`refuses to commit a branch summary stopped at its output budget` (expected a
rejection, got a resolved entry ending `### Do`). Anchor control
`commits a branch summary that finished within its output budget` green on both
sides. Gates ran on the M4 with the host stamped on every run; `plugin
boundaries` output compared byte-identical against a clean-tree control.

**Named follow-up, not fixed:** the host bridge is reachable only through the
`sessions/index.ts` and `extension-sdk.ts` barrels, while the real consumer
`agent-session-tree.ts` calls agent-core directly via
`normalizeBranchSummaryResult` - two parallel adapters for the same mapping.
Consolidating touches an extension-facing barrel export, which is a public
surface decision outside this invariant.

**Landing queue, all unlanded pending validation:** `inc/prune-remeasure`,
`inc/prefix-aligned-summary`, `inc/exact-count-admission`,
`inc/compaction-start-marker`, `fix/branch-summary-length`. Each needs a fresh
`autoreview` before landing per `CLAUDE.md`, and gate capacity is the current
constraint: the Air is barred for suites and the M4 is at 98% container use.

## Rebase hazard: our span fix and upstream's anchor fix are complementary, and a careless merge drops ours silently

Measured 2026-09-04 against `upstream/main`.

Upstream landed `f3652df7492` ("fix: return empty history for missing CLI-import
anchors", #136720, steipete, 2026-09-02). It is **not in our fork** and it
converges on the SAME invariant as our `29a818cf692`: an anchored read must not
be answered with the live tail. But it is `messageId`-scoped only.

    upstream/main  chat-history-pages.ts   occurrences of `compactionId`:  0

So upstream cannot guard a compaction span, because the feature does not exist
there. **Both fixes are needed; neither subsumes the other.**

The mechanical trap. `f3652df7492` also **un-exported**
`capOffsetChatHistoryProjectedMessages` and deleted its use as a fallback:

    ours       session-history-tail.ts:27   `export function capOffset...`
    upstream   session-history-tail.ts:27   `function capOffset...`      (no export)

    ours       chat-history-pages.ts:16     imports it
    ours       chat-history-pages.ts:378    `?? capOffsetChatHistoryProjectedMessages(projected, max)`
    upstream   removed both

Two ways this goes wrong on rebase, and only one of them is loud:

1. Upstream's `session-history-tail.ts` wins while our `chat-history-pages.ts`
   survives -> the import has no export to bind and the build fails. Loud, fine.
2. Upstream's `chat-history-pages.ts` hunk wins -> the import and the fallback
   both vanish, the tree compiles, **and our `shouldReadAnchoredWindow` extraction
   can go with it**. Silent, and it restores the exact defect `29a818cf692` was
   written to remove: a span request answered with the live tail while reporting
   success.

**Resolution instruction for whoever rebases.** Take upstream's removal of the
`capOffset...` fallback and its un-export - that is their deliberate design.
Keep OUR `shouldReadAnchoredWindow`, and re-apply the span term on top of
upstream's `messageId` guard rather than instead of it. After resolving, assert
both by grep before trusting the build:

    grep -c 'compactionId' src/gateway/server-methods/chat-history-pages.ts   # must be > 0
    grep -c 'shouldReadAnchoredWindow' src/gateway/server-methods/chat-history-pages.ts

A clean `merge-tree` on these files is not evidence the span guard survived.

## Undeclared: our cut-point fix changes shipped plugin-SDK behaviour

Measured 2026-09-04. Not a defect in the fix, but a fact that must be declared
if I1 is ever offered upstream, and one neither the commit nor the ledger stated.

`a74258b30ba` changed `findValidCutPoints` so a cut point strictly inside an open
tool-call frame is skipped. That function has one caller inside agent-core:

    packages/agent-core/src/harness/compaction/compaction.ts:448  export function findCutPoint(...)
    :454                                                          const cutPoints = findValidCutPoints(...)

and `findCutPoint` is re-exported on the plugin SDK barrel:

    src/plugin-sdk/agent-core.ts:39   findCutPoint,

It is present on that barrel at **both `v2026.8.1` and `v2026.9.1`**, so by this
repo's own definition - "Shipped means reachable from a stable release Git tag" -
it is shipped public API.

**The observable change for an SDK consumer.** No signature change; the returned
`firstKeptEntryIndex` moves. Before, a transcript whose candidate cut sat between
an assistant's tool call and its `toolResult` could be cut there, splitting the
pair across the summary boundary. Now the scan tracks open calls with
`createToolCallOccurrenceQueue`, clears them at each assistant, claims them at
each `toolResult`, and skips any candidate while calls remain open - so the cut
lands at a pair boundary instead.

**My reading, not a ruling:** this is a bug fix rather than a compat break,
because the old value was an invalid cut point and a plugin depending on it was
depending on a defect. But `CLAUDE.md` treats plugin SDK surface as
compatibility-sensitive and asks for the count and direction of such changes in
review. We declared neither. Whoever offers I1 upstream - the sweep names
`#127987` (OPEN, P1, `no-new-fix-pr`, review already describing this exact fix,
no PR yet) as the target - must state in the PR body that `findCutPoint`'s
returned index changes for tool-pair transcripts, and should carry a test at the
SDK boundary rather than only at the internal one.

Neither open PR is affected: `#138415` and `#138416` touch the safeguard, not
agent-core's cut-point scan.

## Upstream's regression test for the fence defect does not cover the defect

Verified 2026-09-04 against `upstream/main`. This is the argument to lead with
if `cfa10b22ee3` is ever offered upstream, and it is unusually clean.

Upstream's `main-session-recovery-state.terminal-residue.test.ts` is the
regression coverage for #118873 (fixed by #126671). Its fixtures are labelled
with dead generations, which makes the case look covered:

    restartRecoveryRuns: [{ runId: "settled-run", lifecycleGeneration: "dead-generation" }]

**But the same fixture also writes:**

    restartRecoveryTerminalRunIds: ["settled-run"]

So the run carries a terminal fact, and upstream's predicate retires the
aggregate on THAT, not on the generation. The `dead-generation` string does no
work in any assertion; swap it for `generation-1` and every test still passes.
The label reads as coverage and is decoration.

**The case that still wedges a session is the one the fixture never builds:** a
run whose `lifecycleGeneration` belongs to a Gateway process that is gone AND
which has no terminal fact - because it cannot record one, the process that
would have written it died. `#126671` shipped only the all-runs-terminal half of
the criterion that `#118873`'s own body proposed. Ours adds the generation arm:

    runs.every((run) =>
      hasRestartRecoveryTerminalRun(entry, run.runId) ||
      (currentLifecycleGeneration !== undefined &&
        run.lifecycleGeneration !== currentLifecycleGeneration))

That is the wedge rh-bot hit on 2026-09-04, which swallowed a group message for
three and a half hours behind "changed while starting work" - the exact string
upstream's own test comment names as the symptom it is preventing.

**Offer target**, per the sweep: `#118839` (OPEN, `needs-live-repro`, and we have
the repro) or `#117096` (closed `not_planned`, whose closing comment concedes
"the central bug remains on current main"). Any such PR must carry a fixture
with a dead generation and NO terminal run id, since that is the case the
existing suite cannot express.

## Both upstream PRs are P1-blocked, and the two fixes are specified

Reviewed 2026-09-04. Both findings are correct and both are the same error:
I asserted a bound after reasoning about typical content, never worst-case.

### #138415 - the 8,000-char feedback cap can still truncate

Measured at `compaction-safeguard-quality.ts:395-407`. The extractor caps the
COUNT (`.slice(0, MAX_EXTRACTED_IDENTIFIERS)`, 12) and filters a MINIMUM
(`value.length >= 4`). There is no maximum, and the first alternation branch is
`https?:\/\/\S+` - greedy across all non-whitespace. Twelve long URLs overflow
8,000 chars and the block is cut mid-item, which is exactly the defect the PR
removes.

**Specified fix, and the shape matters.** Do NOT truncate an identifier: a
partial identifier is a wrong identifier, and the corrective pass needs the exact
string to restore it. Instead emit only WHOLE identifiers that fit the budget and
state how many were omitted. That converts a silent mid-item cut into a recorded,
visible non-outcome, which is what the product doctrine asks for
("every action ends in a visible outcome or a recorded, intentional
non-outcome"). With unbounded identifier length no fixed budget can show all
twelve, so the honest contract is "these N complete, M omitted" rather than a
pretence of completeness.

### #138416 - the character ceiling is not a token ceiling

`CHARS_PER_TOKEN_ESTIMATE` (4) and the CJK-aware `estimateStringChars` live ten
lines apart in `packages/normalization-core/src/cjk-chars.ts`. The estimator adds
`CHARS_PER_TOKEN_ESTIMATE - 1` per common CJK character, so replay charges CJK at
roughly one token per character. Our 120,000-char ceiling is ~30,000 tokens of
English and ~120,000 of Chinese: 40% of a 300k window, not the 10% the PR body
claims.

**Specified fix.** Stop approximating. The budget is applied at finalization
where the summary text exists, so bound it in TOKENS using the same estimator the
replay uses, rather than converting through a constant that matches only for
ASCII. Simpler than what is there now, and it makes the asserted invariant true
by construction instead of by assumption.

### Second blocker on both: real behavior proof

Both were declared without live-gateway proof and the reviewer treats that as
blocking. The repo defines a satisfying form - a mock-gateway harness run with
the verdict JSON in the PR body - so this does not need a live channel.

**Neither fix can proceed until a gate host is available.** The Air is barred for
suites, the M1 measured load 62 on 10 cores, and the M4 is at 2.0% container free
partly because my own lanes added ~1 GB to its pnpm store. `pnpm store prune` is
the reversible remedy and is with Alex.

## Carry-forward audit for the 9.x rebase (Alex, 2026-09-04: "all the pi and DSH enhancements... and all our PRs that aren't covered upstream both open and closed... once validated with evidence they are needed")

Two read-only lanes plus my own checks. Target confirmed as the 9.x line.

### The PR population

75 PRs authored by `amittell` on `openclaw/openclaw`, cross-checked three ways
(GraphQL `author:`, `gh pr list --state all`, and `involves:` minus four he only
commented on). **8 merged, 57 closed unmerged, 10 open.** All 8 merged are
already ancestors of both `upstream/main` and our branch, so they need nothing.

**The finding that matters: 21 of the 57 closed PRs carry only the bot's
queue-cap message** ("more than 10 active PRs") and no technical verdict at all.
That is where the live work is - not in the ones a maintainer actually refused.

### Rebase surface, measured

- 143 fork production files changed vs the base tag (+5,412/-928), plus 93 test
  and 10 docs files.
- **86 of those 143 were also changed upstream** - the real conflict surface.
  57 should apply cleanly.
- **0 add/add collisions.** Exactly one fork-modified file upstream deleted:
  `src/auto-reply/reply/commands-subagents.test-helpers.ts`.
- Only **2** genuinely fork-added `OPENCLAW_*` env names. The other 14
  "fork-only" names are ones upstream DELETED and the fork inherited - check
  those references survive.
- **`v2026.9.1` is a release branch too**, 41 commits main lacks and 961 behind
  main, so "upstream has this" remains two claims at the new target as well.
  One verdict differs between them: `capOffsetChatHistoryProjectedMessages` is
  still exported at `v2026.9.1` and un-exported on `main`.

### Strongest to offer upstream, in order

1. **`ee97d524e50` cron fallback pin.** Provably live upstream:
   `run-finalize.ts:152-163` writes the fallback tuple back unconditionally and
   `isFromFallback|usedFallback` returns zero across `upstream/main:src/cron/`
   (control: `setCronSessionRuntimeModel` 8 hits / 3 files). Needs reshaping -
   upstream's `CronExecutionResult` lacks the fields the fork compares against.
2. **`cfa10b22ee3` dead-generation fence**, with the vacuous-coverage argument
   already recorded above. Targets `#118839` (open, `needs-live-repro`, and we
   have the repro) or `#117096`.
3. **`2276250b531` Bot API root offset scoping.** Absent upstream, fixes a
   measured incident, but bumps `STORE_VERSION` 3->4 so it goes through the
   persistent-store gate first.
4. **`#101866`** - and offer the PR head `6876d240238`, which is AHEAD of what
   the fork carries, not the fork's narrower `redactUngroundedMediaRefs`.

### Must NOT be re-offered

- **`#100493`** - its cap reads `pendingFinalDeliveryAttemptCount`, which
  `projectCanonicalSessionEntryShape` destructures out at
  `store-entry-shape.ts:61` and never re-adds, and which sits in
  `RETIRED_SESSION_SLOT_KEYS`. Nothing writes it, so the cap reads 0 forever: a
  safeguard that can never fire but looks like one.
- **`#66912` and the self-authored half of `#126789`** - he withdrew #66912
  citing a test that pins the opposite, and **that test still exists**, renamed
  into an `it.each` at `bot.test.ts:4577`. #126789's diff inverts that assertion
  under a title describing only the dedupe. Split it: the `fileUniqueId` dedupe
  is a genuinely different defect and is fine.
- **`#56517`/`#56532`** - steipete: "We are intentionally not adding new public
  timeout or retry config knobs here." **Our `embedding.fallbackBaseUrl` falls
  inside that ruling.** Keep it locally; do not upstream it as config.
- **`#130400`** - a maintainer ran the real flow and found the opposite symptom.
  Re-offering the identical patch-id spends credibility.

### Cleanup the rebase should carry

- Delete the dead `isFromFallback` residue in `session-store.ts` (89, 143-145,
  152, 180, 198) - upstream's `post-run.ts:177-182` forces it false, so it is
  unreachable.
- Relax the fork's own `validateProfileId` (the pre-relaxation 128-char
  allowlist at `sanitize.ts:37-38`) before shipping `models auth clean`.

### Two hazards beyond the PR list

- **The Codex turn watchdog is an architecture upstream deleted.**
  `isReasoningProgressNotification`, `postToolProgressNeedsTerminalGuard` and the
  `CODEX_*_IDLE_TIMEOUT_MS` family are all 0 at `upstream/main`, replaced by
  terminal settlement. Expect a large conflict; do not carry the old model
  forward by default.
- **`#75336` (SebTardif, open, +1097/-21) touches exactly our two compaction
  files.** It does not duplicate ours semantically but heavily rewrites
  `extractOpaqueIdentifiers`. Whichever lands second rebases.

### DSH

DSH upstream accepts no external PRs at all - `CONTRIBUTING.md`, issues
disabled, zero PRs ever. So for every DSH-fork item "has upstream absorbed it"
is structurally **no**, and the only real question is supersession.

### A numbering trap

Two independent schemes exist and they disagree. The scratchpad calls
prune-then-remeasure "#4"; the original study's ranked table lists it **#3** and
gives #4 to the shrink invariant. Use the descriptions and owner files as the
key, never the numbers.

## The summary budget is overridden downstream, so #138416 cannot change shipped behaviour as written

Found 2026-09-04 while fixing the CJK finding, verified by reading the call site
rather than taking the lane's word.

`src/agents/sessions/agent-session-compaction.ts:276`:

    compactionResult = {
      ...compactionResult,
      summary: capCompactionSummary(compactionResult.summary),
    };

That call passes **no explicit limit**, so it takes
`maxChars = MAX_COMPACTION_SUMMARY_CHARS` (16,000 raw chars) from the signature
default at `packages/agent-core/src/harness/compaction/compaction.ts:118-122`.
It sits **outside** the extension branch, so it applies to the safeguard
extension's output exactly as it applies to core's.

So the whole #723/#138416 line of work raises a budget upstream of a fixed
16,000-char cap that then truncates the artifact anyway. **The PR's tests pass
because they assert on the hook's return value, which is upstream of this cap.**
They are honest about what they measure and simply never reach the persisted
artifact. That is also why every one of our neutralize checks was green on the
fix and told us nothing about production.

**It sharpens the original problem statement.** The order is AUDIT, then
TRUNCATE. `auditSummaryQuality` runs inside the safeguard and passes on the full
text; the cut happens after the hook returns. So the artifact a session replays
is not the artifact that passed the audit, and a corrective retry cannot help -
regenerating produces another summary that passes and is cut in the same place.
Our PR body described the truncation as happening _before_ validation, which is
the wrong way round.

Two mitigations, recorded so the finding is not read as worse than it is:
`capCompactionSummary` appends `SUMMARY_TRUNCATED_MARKER`, so the truncation is
visible rather than silent; and nothing on either bot reaches this path at all,
because compaction has never run on either (zero `compaction_start` and zero
`compaction_end` across 5,000 log lines per host).

**Not changed, and deliberately.** Aligning that cap to the resolved budget
changes what is persisted for every session on every host. That is a persistence
decision under this repo's rules, not something a budget fix should carry
unannounced. Disclosed in the PR body and put to Alex. If the cap should take the
resolved budget, it is a small change; if the cap is deliberate, #138416's
premise needs rethinking rather than merging.

Also fixed and pushed today on that branch: the CJK ceiling, at `6f06c1d3f06`.
A 60,000-char Chinese body went from 63,910 replay tokens (21.3% of the window)
to 29,565 (9.86%), with the Latin twin unchanged as an anchor control.

## Post-carry validation: full suite, and the one defect it found

Full suite on `upgrade-v2026.9.2`, 297 shards, ~3h20m on the Air (Node v22.23.1).
15 distinct test files failed. Final classification, every verdict measured:

| files | verdict          | how it was established                                                      |
| ----- | ---------------- | --------------------------------------------------------------------------- |
| 1     | **carry defect** | fails ALONE on the branch, passes ALONE at the tag                          |
| 11    | inherited        | fails identically on a clean `v2026.9.2` worktree, zero carry               |
| 3     | load artifact    | passes ALONE on the branch AND at the tag; only fails inside the full suite |

### The defect: trap 5, an upstream extraction kept twice

`src/skills/runtime/refresh.test.ts`. 9.2 moved four Windows watcher tests into a
new `src/skills/runtime/refresh.windows.test.ts` and deleted them from the
original; the carry re-added the 8.1 inline copy alongside upstream's new file.

    v2026.8.1          refresh.test.ts: 4 tests    refresh.windows.test.ts ABSENT
    v2026.9.2          refresh.test.ts: 0          refresh.windows.test.ts PRESENT
    upgrade-v2026.9.2  refresh.test.ts: 4 <- ours  refresh.windows.test.ts PRESENT

The fork copy failed with `expected undefined to match object`: it creates its
fixture dirs only at the SHORT path and relies on a realpath mock, while 9.2's
extracted version also creates them at the expanded path and asserts `watchRoot`
exactly. Upstream's file is a strict superset - the same four scenarios plus
`it.runIf(process.platform === "win32")("keeps a missing drive-child root
anchored absolutely")`, which the fork never had.

**Fix: delete the fork's inline block and the `MockInstance` type import it alone
used.** `refresh.test.ts` is then byte-identical to upstream 9.2, which is correct
because the fork had no other delta in it. Production LOC 0, test LOC -69, zero
coverage lost. Verified: 42 ran / 0 failed, plus 5 / 0 in the extracted file.

Swept the whole carry for the same class rather than assuming it was unique:
**71 carry-modified test files, 137 added test names, exactly 1 duplicate.**

### Two instrument failures worth carrying forward

**The naive control changes two variables.** A tag-worktree control runs each file
ALONE on a quiet machine; the branch result came from a 297-shard suite under
contention. Three `test/scripts` files passed the control and failed the suite,
which reads as "the carry broke them". It did not - all three pass ALONE on the
branch too. Their failures were 10115 ms, 15923 ms and a 396 ms race, i.e. all
timing-shaped. **The discriminator is running the suspects alone on your own
branch**, so only the tree differs.

**The duplicate detector had a systematic blind spot.** Matching `it(` and
`it.each(...)(` misses `it.runIf(...)`, `it.skipIf(...)` and multiline
`it.each([...])` - measured at 590 of 45,491 names (1.3%) over 4,000 tag files,
and the misses cluster on exactly the platform-conditional tests a cross-platform
carry is most likely to duplicate. Re-run with a corrected extractor plus
`git grep -F` for the lookup half; the answer held at 1.

### Known-failing at the tag, not ours

`pnpm check:changed` fails one lane, `plugin boundaries`, with
`1 compatibility record(s) are due for removal`. Identical on a clean
`v2026.9.2` worktree (`eligibleForRemoval=1`, exit 1, same counts): a
date-driven deprecation window that came due. Retiring a compat record is a
product decision, not a carry fix. All other lanes pass, format included.

---

# Carrying onto v2026.9.3 — measured plan

Measured 2026-09-10 from `a2cd501130c` (the fork head on the 9.2 base, both bots
deployed and verified). **Every number below is measured, not estimated.** An earlier
figure of "70 files need hand resolution" was published and is WRONG — see the
instrument note at the end.

## Topology: 9.3 is not a patch bump, and not ancestral

    merge-base(9.2, 9.3)        b6a2e5b4eff   2026-09-05
    commits only in v2026.9.3   1899
    commits only in v2026.9.2      5          all release scaffolding
    9.2 -> 9.3                  10681 files, +682k / -376k
    commit mix in 9.3           913 fix, 435 refactor, 201 perf, 148 test, 55 feat
    top areas                   src/agents 1267, ui/src 1188, src/gateway 842, src/infra 456

Neither tag is an ancestor of the other. They are sibling release branches that
diverged 2026-09-05, so this is a re-anchor exactly like 8.1 -> 9.2, not a fast-forward.

## Cost: SMALLER than the carry we just completed

Replaying our delta per file with the ledger's method
(`git merge-file -p --diff3 <9.3> <9.2> <ours>`):

    files with a carry delta vs 9.2 .... 258
    replays CLEAN onto 9.3 ............. 189
    needs HAND resolution ..............  28
    relocated/absent in 9.3 ............   1
    fork-only files (copy over) ........  42

    8.1 -> 9.2   45 files hand-resolved   (what the 2026-09-09 carry actually cost)
    9.2 -> 9.3   28 files hand-resolved   (projected, same method)

**And the true hand count is 23, not 28**, because five of them are not hand work:

    3  test/fixtures/agents/prompt-snapshots/**   regenerate: pnpm prompt:snapshots:gen
    2  config/assertion-safety-baseline.txt       mechanical; --prune is shrink-only
       config/env-var-count-budget.txt            mechanical; owner approval to raise

## The 23 real files, by difficulty (conflict hunks | our added lines)

    6 |  74 | src/agents/embedded-agent-runner/run/auth-controller.ts      <- the only hard one
    3 |  18 | src/agents/embedded-agent-runner/run/failover-retry-controller.ts
    3 |  12 | extensions/telegram/src/monitor.ts
    2 |  40 | src/agents/auth-profiles/store.ts
    2 |  30 | src/agents/embedded-agent-runner/run/helpers.ts
    2 |  13 | src/gateway/local-http-probe.ts
    2 |   7 | src/agents/embedded-agent-runner/run/auth-controller.test.ts
    1 | 145 | src/agents/agent-hooks/compaction-safeguard.ts               <- big delta, ONE hunk
    1 |  50 | src/gateway/local-http-probe.test.ts
    1 |  42 | src/auto-reply/reply/groups.ts
    1 |  35 | packages/agent-core/src/harness/compaction/compaction.ts
    1 |  34 | src/cli/gateway-cli/run.ts
    1 |  32 | src/cli/plugins-cli-test-helpers.ts
    1 |  28 | src/tui/gateway-chat.test.ts
    1 |  27 | src/agents/embedded-agent-runner/run/assistant-failure.ts
    1 |  23 | src/tui/embedded-backend.test.ts
    1 |  16 | src/gateway/server-lifecycle.ts
    1 |  13 | src/agents/sessions/agent-session-compaction.ts
    1 |  13 | extensions/telegram/src/polling-session.ts
    1 |   9 | src/infra/heartbeat-runner.tool-response.test.ts
    1 |   6 | src/commands/doctor-config-flow.ts
    1 |   6 | src/agents/failover-policy.ts
    1 |   1 | src/infra/heartbeat-runner-execution.ts

One file with 6 hunks; everything else is 1-3. `compaction-safeguard.ts` looks alarming
at +145 but is a single hunk — a block insertion, not interleaved edits.

## The one relocation, and it is trap 3 in reverse

`src/agents/embedded-agent-runner/run/attempt-dispatch-preparation.ts` is absent at 9.3.
Upstream **inlined it back** into `run-loop.ts` — `prepareAndDispatchEmbeddedRunAttempt`
lives there now. Our +41/-2 must be re-anchored into the new home and the orphan dropped.
Not a product question: the capability moved, it was not retired.

## What moving to 9.3 costs us

The 5 commits unique to 9.2 are release scaffolding: release notes, release prep, and
two `fix(release)` commits touching only test files, a shell script, and dependency
version bumps from the security qualification. **No product logic is lost.** The
dependency bumps want re-checking against whatever 9.3 pins.

## Method, and the traps that already cost time on 8.1 -> 9.2

Read the trap list before starting. All five were paid for once already:

1. "Keep both sides" on an import collision -> duplicate-identifier PARSE ERROR.
2. Auto-merge keeps the fork's identifier inside upstream's renamed scope; only the
   typecheck catches it. Run all three lanes.
3. A fork-local EXTRACTION where upstream rewrote the original silently discards
   upstream's work.
4. Applying the fork's diff faithfully can land it on the WRONG HELPER — verify the
   PRODUCTION call site, not just that tests pass.
5. Upstream EXTRACTS and the carry keeps both copies -> duplicate test names.

Classify every failure with THREE cells, not two:

    alone on the branch | alone at the new tag | alone at the DEPLOYED sha

The third cell is what separates "we introduced this" from "we have always shipped
this". Without it, two-cell comparison overclaimed three times on 2026-09-09.

## Recommendation

9.3 is roughly half the carry we just finished, from a base that is now clean and fully
classified. It is a day of work, not a week. It is not urgent: both bots are healthy on
the 9.2 base and 9.3 is two days newer.

## Instrument note on the retracted figure

The first projection said 70 hand-resolutions and "many files 9.3 deleted", listing
`PORTING-NOTES.md`, `.qmdignore` and `memory-refresh.ts` among the deletions. That
script counted **fork-only files as deletions** — files absent at the 9.2 base because
WE created them. They have no delta to replay and simply copy over. 42 files were
scored as product decisions and every one was a non-event. Skip a file when it is
absent at the BASE.

---

# Carrying onto v2026.9.6 (9.5 -> 9.6), 2026-09-23

Branch `upgrade-v2026.9.6`, built from `upgrade-v2026.9.5` at `afc498ca1e7`
(the bots run `764e5007023`; `afc498ca1e7` adds only the bot-pair author rule and
a test-only mantis fix). Everything below was measured on this carry, not
carried forward from an earlier one.

## Topology

    v2026.9.5^{commit}          ec9c1a13db8
    v2026.9.6^{commit}          eb377ac59e6
    merge-base                  309e85fe12c   2026-09-17
    commits only in 9.6         2,792
    commits only in 9.5             4   release scaffolding + #151977
    9.5 -> 9.6                  17,431 files, +1,363,916 / -439,135

Sibling release branches again, so the same squash-and-cherry-pick as 9.4 and 9.5:

    SQUASH=$(git commit-tree <reduced-fork>^{tree} -p v2026.9.5^{commit})
    git cherry-pick -n $SQUASH        # onto v2026.9.6

The one 9.5-only product commit, `80ae94528f6` (#151977), is in 9.6 as
`a9fea70fcba` with the same patch-id, so moving to 9.6 loses nothing.

## Revert pass: upstream ports 9.6 already contains

Candidates were every `(#NNNNN)` in fork commit subjects across the 9.2, 9.3,
9.4 and 9.5 lines (16 numbers), plus every PR number named in their bodies
(34 more), matched against subjects in `309e85fe12c..v2026.9.6`.

| fork commit                                                                | PR                                      | 9.6 commit    | decision                                                                                                                                                            |
| -------------------------------------------------------------------------- | --------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `17174e3a88a`                                                              | #151461 (sticker emoji)                 | `f3947b7f934` | **reverted**: identical patch-id, so a landing, not a revert. The revert left all three files byte-identical to the 9.5 tag, so the fork had no other delta in them |
| squashed across `7616f08043c`, `0314b464965`, `745a87c5623`, `764e5007023` | #141843 (untyped 5xx -> `server_error`) | `776f76b4b87` | **not revertable** (spread across three squashes); resolved to upstream's landed lines at conflict time, below                                                      |

The other 14 subject-matched PRs were already in 9.5 and were handled by the
9.5 carry. #144979 and #151924 (the `afc498ca1e7` pair) are NOT in 9.6: the
mantis test blobs are unchanged 9.5 -> 9.6 and `bot-pair-loop-facts.ts` is
fork-only.

    fork delta vs 9.5    352 files -> 349 after the revert
    conflicts            46 -> 46    (the #151461 files merged cleanly either way)

The 46 matched `git merge-tree --write-tree --merge-base v2026.9.5^{commit}`
exactly, before and after.

## #141843 landed upstream: what that means for the standing ruling

Alex's own PR landed in 9.6 as `776f76b4b87` (2026-09-19). The ruling "keep
untyped HTTP 500 -> `server_error`, not the timeout lane" is now upstream
behaviour, so the fork no longer diverges on it.

- Status mapping: upstream maps 499, 504, 522 and 524 to `timeout` and every
  other 5xx to `server_error`. That is the same set as the fork's
  `TIMING_HTTP_STATUSES` (408 is handled earlier by both). Took upstream's
  lines; the fork's `isTimingHttpStatus` helper is gone.
- CDN HTML path: upstream delegates to the shared status classifier. The one
  observable difference: an HTML **529** page is now `overloaded` (upstream)
  where the fork said `server_error`. Both are failover-worthy.
- Kept, fork-only: `server_error` in `shouldUseTransientCooldownProbeSlot`.
  Upstream's PR body says the cooldown-probe policy was left intact, so on
  upstream a reclassified 502 is no longer probe-eligible; on the fork it still
  is (deployed behaviour since 9.2).
- The 9.5 test pin in `result-fallback-classifier.test.ts` is now upstream's own
  test with the same expectation. The pin's divergence comment is obsolete and
  went with the conflict. The other 9.5 pin (compaction checkpoint handle in
  `session-manager-provenance-compaction.test.ts`) carried unchanged.

## Deleted-file decisions

- Files the fork MODIFIES that 9.6 deletes: **0** (297 of 297 present at 9.6;
  control: all 297 present at 9.5). The cherry-pick reported no renames and no
  modify/delete.
- Fork-added files that 9.6 also adds at the same path: **0**.
- One fork-added file deleted by me:
  `src/infra/heartbeat-runner.tool-response.previews.test.ts` (trap 5). It is
  the 8.1 max-lines split of upstream's UTF-16 preview test; the 9.5 carry
  restored upstream's copy in `heartbeat-runner.tool-response.test.ts` and
  left this one too. Two byte-identical tests; upstream's stays (941 lines,
  under the 1000 cap).
- Trap-5 sweep: 139 carry test files, 408 added test/describe names, 6 found
  in another file at 9.6. One real duplicate (above); the other five are
  generic describe names or a name the fork moved out of
  `auth-controller.test.ts` (0 copies left there, measured).

## Per-file rulings (46 conflicts: 40 hand, 6 generated)

Rule throughout: take 9.6's structure, then re-apply the FORK's delta where
9.6 moved the code.

| file                                                                                                                                                                                                                                                          | 9.6 change that collided                                                                                 | ruling                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config/assertion-safety-baseline.txt` + 4 codex prompt snapshots                                                                                                                                                                                             | generated                                                                                                | took 9.6, regenerated                                                                                                                                                                                                      |
| `config/env-var-count-budget.txt`                                                                                                                                                                                                                             | 9.6 lowered 492 -> 491                                                                                   | 491 + the fork's one name = 492                                                                                                                                                                                            |
| `failover/classify-core.ts`, `classification-rules.ts`, `classify.test.ts`, `result-fallback-classifier.test.ts`, `assistant-failure.failover.test.ts`, `run-termination.test.ts`, `worker-turn-launcher-computer.test.ts`, `docs/concepts/model-failover.md` | #141843 landed                                                                                           | took 9.6 whole (see above)                                                                                                                                                                                                 |
| `failover-error.ts`                                                                                                                                                                                                                                           | 9.6 removed the casts (`asOptionalObjectRecord`)                                                         | the fork's delta was only 12 SAFETY comments on those casts -> 9.6                                                                                                                                                         |
| `run/helpers.ts`                                                                                                                                                                                                                                              | 9.6 moved the transient-retry helpers into `failover-retry-controller.ts`                                | kept only the fork's overload backoff policy here                                                                                                                                                                          |
| `run/failover-retry-controller.ts`                                                                                                                                                                                                                            | imports                                                                                                  | 9.6's diagnostics import + the fork's `computeBackoff`                                                                                                                                                                     |
| `run/incomplete-turn-recovery.ts`                                                                                                                                                                                                                             | 9.6 removed the cast                                                                                     | 9.6                                                                                                                                                                                                                        |
| `run/attempt-spawn-workspace.test-support.ts`                                                                                                                                                                                                                 | 9.6 extracted `SessionManagerMocks` into `...session-manager-mock.test-support.ts`                       | the fork's `setCompactionCheckpointHandleFormatter` field moved there                                                                                                                                                      |
| `auth-profiles/constants.ts`                                                                                                                                                                                                                                  | 9.6 rewrote the lock doc ("claiming and settling, not provider I/O")                                     | 9.6's doc + the fork's retries=22 note                                                                                                                                                                                     |
| `auth-profiles/oauth.ts`                                                                                                                                                                                                                                      | `OAuthManagerRefreshError` moved to `oauth-refresh-failure.js`                                           | union with the fork's `classifyOAuthRefreshFailureReason`                                                                                                                                                                  |
| `auth-profiles/store.ts`                                                                                                                                                                                                                                      | options type moved to `runtime-read.ts`; runtime loader moved into `createAuthProfileStoreRuntimeReader` | `skipInheritance` added in `runtime-read.ts`; the fork's `loadAgentLocalAuthProfileStore` kept                                                                                                                             |
| `auth-profiles/external-cli-sync.ts`, `oauth-refresh-failure.test.ts`                                                                                                                                                                                         | imports                                                                                                  | union                                                                                                                                                                                                                      |
| `sessions/agent-session-compaction.ts`                                                                                                                                                                                                                        | 9.6 computes `tokensAfter` inside the write                                                              | the fork's leaf-moved guard first, then 9.6's computation                                                                                                                                                                  |
| `sessions/session-manager-entries.ts`                                                                                                                                                                                                                         | new base class `SessionManagerSuffixPersistence`                                                         | 9.6's base + the fork's checkpoint formatter                                                                                                                                                                               |
| `tools/sessions-history-tool.ts` (+ test)                                                                                                                                                                                                                     | schema now derived from `ChatHistoryParamsSchema`                                                        | `compactionId` as `Type.With(ChatHistoryParamsSchema.properties.compactionId)`; `shadowedCount`/`returnedCount` kept                                                                                                       |
| `tool-description-presets.ts` (+ test)                                                                                                                                                                                                                        | new `sessions_history` wording                                                                           | 9.6's wording + the fork's compactionId sentence                                                                                                                                                                           |
| `sqlite-history-query.ts`, `session-transcript-readers.ts`, `chat-history-handler.ts`, `chat-send-agent-dispatch.ts`, `server-close.ts`, `status.scan.shared.test.ts`                                                                                         | imports                                                                                                  | union                                                                                                                                                                                                                      |
| `server-http.ts`                                                                                                                                                                                                                                              | `PluginHttpRequestHandler` moved to `server/plugins-http.js`                                             | the fork's healthz re-export kept                                                                                                                                                                                          |
| `server-start.ts`                                                                                                                                                                                                                                             | 9.6 dropped a test import                                                                                | the fork's `resetGatewayShuttingDownState`                                                                                                                                                                                 |
| `server-methods/health.ts`                                                                                                                                                                                                                                    | 9.6 no longer revives the cached event loop                                                              | destructure both `eventLoop` and `runtimeConfig`                                                                                                                                                                           |
| `infra/state-migrations.doctor.ts`                                                                                                                                                                                                                            | 9.6 extracted the owner helper into `state-migrations.legacy-owner.ts`                                   | the fork's `hasExplicitSessionStoreOwner` disjunct re-applied there                                                                                                                                                        |
| `cron/isolated-agent/run-executor.ts`                                                                                                                                                                                                                         | `CronCompletedPromptRun` moved to `run.types.ts`                                                         | `requestedProvider`/`requestedModel`/`usedFallback` added there; `run-finalize` still reads `usedFallback`                                                                                                                 |
| `server-methods/cron.validation.test.ts`                                                                                                                                                                                                                      | foreign/operator cases folded into a `describe.each`                                                     | kept only the fork's missing-id test                                                                                                                                                                                       |
| `media/store.ts`                                                                                                                                                                                                                                              | read-scope write path in `writeSavedMediaBuffer`                                                         | 9.6's path + the fork's inbound-save log                                                                                                                                                                                   |
| `channels/turn/lifecycle.ts`                                                                                                                                                                                                                                  | inline `deliver` extracted to `deliverReply()`                                                           | the fork's `durableTerminal` tag + SAFETY re-applied inside `deliverReply`; the helpers the fork moved to `delivery-visibility.ts` are byte-identical at 9.5 and 9.6, so that extraction hides nothing                     |
| `tools/message-tool-execution.ts`                                                                                                                                                                                                                             | 9.6 extracted `resolvePollVoteEchoRoute` into `poll-vote-echo.ts`                                        | trap 3 again, both directions: the fork's `send-suppression.ts` keeps the tracker state (test setup clears it), its resolver copy was deleted, and both guards now key on 9.6's resolver                                   |
| telegram `bot-handlers.message-pipeline.ts`                                                                                                                                                                                                                   | #151911: reply media moved into `hydrateMedia()`, external replies hydrate too                           | the fork's file_unique_id dedupe, own-bot skip and `fileUniqueId` re-applied on 9.6's loop; the chat scope is now a `hydrateMedia` parameter (chain: the node's chat/thread; external reply: the chat the turn arrived in) |

## Pre-existing fork defects found on the way (NOT fixed here; the deployed build has them too)

1. **The overload backoff has no production caller, and has not since 9.2.**
   `maybeBackoffBeforeOverloadFailover` (config
   `agents.defaults.embeddedAgent.overloadBackoffMaxMs`) is defined on the
   failover controller and called only by `failover-overload-backoff.test.ts`.
   Its 8.1 call sites (`assistant-failover.ts`, `prompt-failure.ts`,
   `attempt-recovery.ts`, `run-loop.ts`) are gone on `upgrade-v2026.9.2`,
   `.9.3`, `d99eb39b331` and `upgrade-v2026.9.5`. Trap 4 exactly: tests green,
   production inert. Re-wiring it changes bot behaviour, so it is Alex's call.
2. **`OAUTH_REFRESH_INLOCK_TIMEOUT_MS` is inert too.** At 9.5 it is referenced
   only by tests and a comment; no production code wraps anything in it. 9.6's
   own doc on the lock options now says the lock covers "claiming and settling
   OAuth generations, not provider I/O", so its premise (the network call runs
   inside the lock) no longer describes upstream either. Its only live effect is
   `retries: 22` in the lock options. Kept as-is.

## Typecheck fixes after the carry (commit `fix(v2026.9.6): make the carry typecheck...`)

9 errors, every one fork code meeting a 9.6 API change:

| file                                                     | 9.6 change                                                                                                                                      | fix                                                                                                             |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `session-accessor.pending-inputs.ts`                     | the two-argument hash helper became a private `preparePendingInputMessage`; `preparePendingInputRequest` now needs a run id and idempotency key | export `preparePendingInputMessage` and call it, so the answered-turn marker and stage admission share one hash |
| telegram `bot-handlers.message-pipeline.ts` (2)          | `hydrateMedia` takes a media-only `Pick<Message>` with no chat or thread                                                                        | chat scope passed in as a parameter                                                                             |
| `status.scan.shared.test.ts` (2, fork tests)             | `gatewayProbeDeadlineMs` required                                                                                                               | `createStatusGatewayProbeBudget()`                                                                              |
| `tui-command-handlers.test.ts` (fork test)               | `createHarness` renamed `createTuiCommandHandlersHarness`                                                                                       | trap 2: a free variable, renamed                                                                                |
| `restart-recovery-claim.test.ts` (2, fork tests)         | claim controller requires `agentId`                                                                                                             | `agentId: "main"`                                                                                               |
| telegram `bot-message-context.reply-media-guard.test.ts` | `isTelegramMessageFromCurrentBot` moved to `message-cache-codec.ts`                                                                             | import from there                                                                                               |

Lint found one more carry-caused problem, and it is fixed: the fork's
answered-turn marker helper in `agent-run-execution-phase.ts` shadowed 9.6's
new outer `sessionKey` (`no-shadow`).

## Regenerated artifacts

- `plugins:assets:build`: the workboard control-ui hash in
  `extensions/workboard/openclaw.plugin.json` changes. Control: a clean 9.6
  worktree rebuilds exactly its committed hash (`e7af77ce...`), so the new hash
  (`78432061...`) comes from the carry, most likely the fork's gateway-protocol
  schema delta. `plugins:assets:check` passes after the commit.
- `prompt:snapshots:gen`: the 4 codex fixtures (the sessions_history tool's
  compactionId parameter and description).
- `protocol:gen`, `:swift`, `:kotlin`: no diff. The carried Swift models already
  carry `chat.history` `compactionId`.
- Assertion-safety baseline: pruned with `--base v2026.9.6^{commit}`, going from
  3727 to 3708 files and 10682 to 10607 assertions (20 lowered or removed).
  **One row was raised, and it is inherited:** `src/gateway/server-methods/send.ts`
  0 -> 1 (`request.action as never`). A clean 9.6 worktree fails its own ratchet
  on exactly that file, and `upstream/main` still has the line.
- **Guard base trap:** `check:assertion-safety` and `check:line-cap-ratchet`
  default to `merge-base HEAD origin/main`. In this repo `origin` is the writhub
  mirror, whose `main` is July's `fcdb9321b8a`, so the default base compares
  against a months-old tree. Use `--base v2026.9.6^{commit}` for a carry.

## Validation (2026-09-23, on this Air, node v24.18.0, pnpm 12.4.0)

| check                                                                                | result                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tsgo:core`                                                                          | rc=0, 0 errors                                                                                                                                                                                                                                                                                                                    |
| `tsgo:extensions`                                                                    | rc=0, 0 errors                                                                                                                                                                                                                                                                                                                    |
| `check:test-types` (25 core test shards, extensions test, root test)                 | rc=0, 0 errors; all 25 shards reported passed                                                                                                                                                                                                                                                                                     |
| every core test shard ALONE, before the fixes                                        | 23 of 25 green; `commands` (3) and `messaging` (2) red, both fixed                                                                                                                                                                                                                                                                |
| `check:assertion-safety`, `check:max-lines-ratchet`, `check:env-var-count` (492/492) | rc=0                                                                                                                                                                                                                                                                                                                              |
| 31 other cheap guards from `scripts/check.mts` and `package.json`                    | rc=0                                                                                                                                                                                                                                                                                                                              |
| `plugins:assets:check`, `prompt:snapshots:check`, `protocol:check:swift`             | rc=0                                                                                                                                                                                                                                                                                                                              |
| `check:line-cap-ratchet --base v2026.9.6^{commit}`                                   | rc=1, **48** over-cap files grown by the fork. PRE-EXISTING class: the deployed line (`afc498ca1e7` against v2026.9.5) fails the same check with **50**. New in the carry: `src/commands/health.test.ts` (1026) and `src/media/store.ts` (715), both because 9.6 grew files the fork had already grown. Not split here (issue #9) |
| oxlint over the 318 carried TS files                                                 | 14 errors, the **same 14** that 9.6's oxlint 1.82.0 reports on the deployed-line tree (`afc498ca1e7`, its own deps). None is carry-caused                                                                                                                                                                                         |
| `oxfmt --check` over the 338 carried files                                           | clean                                                                                                                                                                                                                                                                                                                             |

Not run here: the test suite (the verifier lane's job). The trap-5 sweep and
the conflict-marker scan both ran and are recorded above.

## Pull-forwards onto the 9.6 carry (2026-09-24)

Nine of Alex's PRs pulled forward at their current heads, replacing the fork's
older variant of each where the fork carried one. The list and heads come from
the PR census (`oc96/pr-census.md`); every head was re-verified against its
scratch ref. Each PR was applied as its own diff, `git diff <merge-base with
upstream main>..<head>`, never as a merge of its branch, because the branches
sit on upstream `main` and the carry sits on the 9.6 release tag. One commit
per PR.

| PR      | head          | fork variant replaced                                                                                   | apply result                                                                                                                                                      | tests ALONE on the branch                                                                                                                                                                                       |
| ------- | ------------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #151921 | `55ecc3210f4` | earlier dedupe (a prefix plus a punctuation-only tail was always a duplicate)                           | clean after resetting `messaging-dedupe.ts` and its test to 9.6                                                                                                   | sanitize 124/124, lifecycle 26/26, transport-dedupe 9/9, fork `message-tool.test.ts` 286/286, `qa-channel-message-tool-delivery` 23/23                                                                          |
| #156537 | `f5b7646141b` | none (new)                                                                                              | clean                                                                                                                                                             | heartbeat-events-filter 58/58, heartbeat-runner.tool-response 37/37                                                                                                                                             |
| #155000 | `325aa9423db` | none (new; the fork's silent-stop nudge in `terminal-resolution.ts` is untouched)                       | clean                                                                                                                                                             | subagent-reasoning-only 2/2                                                                                                                                                                                     |
| #151099 | `6b2305349c3` | pre-review inline carrier body in `inbound-meta.ts` plus 94 test lines                                  | clean after resetting `inbound-meta.ts` and its test to 9.6                                                                                                       | current-message 6/6, inbound-meta 78/78                                                                                                                                                                         |
| #101866 | `039c25673c7` | 114-line `transcript-grounding.ts` (`redactUngroundedMediaRefs`) and its test                           | clean after deleting the fork's two files and resetting `transcript.ts`                                                                                           | 7 files, 183/183                                                                                                                                                                                                |
| #138416 | `8f9fdab74af` | #723 window-scaled budget, dropped entirely (see below)                                                 | rebuilt from the PR head blob plus the fork's #721, #722 and SAFETY deltas; quality module merged with 0 conflicts                                                | summary-budget 3/3, safeguard-budget 1/1, fork #721 tests 3/3 and 6/6                                                                                                                                           |
| #130393 | `22caaf374fe` | the fork's #722 degrade path                                                                            | one conflict with #138416 at the `fitCompactionSummary` call site, resolved together; 2 test conflicts resolved to the PR                                         | tool-failures 8/8, safeguard 147/147, compact.hooks 196/196, degraded-reload 2/2, provider-boundary 5/5, session-compaction 18/18, fork degrade-fallback 6/6, agent-core compaction 48/48 and tool-pair-cut 2/2 |
| #151923 | `d7b158e8aa2` | `media-upload-size.ts`, the 3660 s client backstop and undici headersTimeout (96fcdcbb4eb, d99eb39b331) | clean after reverting the variant; the known add/add in `request-timeouts.test.ts` resolved as 9.6's tests plus the PR's                                          | request-timeouts 20/20, upload-real-transport 1/1, upload-timeout 4/4; 3 files re-anchored (below)                                                                                                              |
| #89526  | `5d5ad44f5f6` | pre-gate drift health (4 fork-only files, 9 files of fork edits)                                        | one conflict, the known mechanical one in `config-reload.ts`: take the PR's removal of `resolveChokidarUsePolling`, keep 9.6's local `GatewayConfigReloader` type | 12 files, 858/858 after the re-anchor below                                                                                                                                                                     |

Commits: `cf9c279edb1` #151921, `df63314bb9c` #156537, `d1bb7d61de0` #155000,
`f759ee4e478` #151099, `ba32a64e429` #101866, `0a0518c396d` #138416,
`c59c7cb9f56` #130393, `b6a4c2cb003` #151923, `93ad0681e24` #89526, then
`3818db5405b` (the #57137 hyphen fix), `94a5ae017c4` (workboard hash regen) and
`e8ad42c32ea` (test re-anchors).

### What each replacement changes against the deployed fork

- **#151921:** a prior send that prefixes the new text with a punctuation-only
  tail now falls through to the length ratio instead of always counting as a
  duplicate. A tail with any letter or digit is still delivered.
- **#151099:** the CLI inline prompt no longer repeats the Telegram body. It is
  stated in the carrier only.
- **#138416 (drops #723):** the safeguard audits what the owner will actually
  store, the 16,000-char persistence cap. The fork's scaled budget let the audit
  pass a 60,305-char summary that was then cut to 16,000, losing the Pending
  user asks and Exact identifiers sections (the PR's own 81514de9e81 message).
  Removed: `resolveCompactionSummaryBudgetChars`, `SUMMARIZER_*`, the scaled
  split-turn and preserved-turn caps, `fitCompactionSummary`'s `maxSummaryChars`
  parameter in agent-core, and the #723 tests. Kept: #721's feedback block
  (sized per the fork's #138415 variant, which the census says to keep) and the
  fork's I1 open-tool-call cut guard.
- **#130393:** the degrade now also covers infeasible required facts. It sheds
  the longest identifiers before dropping the request context, and reserves the
  generated split-turn summary at the head of the suffix. Fork test code it
  supersedes was removed: the FORK DIVERGENCE reconciliations in
  `agent-session-compaction.test.ts` and `compact.hooks.test.ts`, and a
  byte-identical duplicate test in `compaction-safeguard.test.ts` (trap 5).
- **#151923:** request guards scale with the upload's byte size, and grammY's
  client timer is 1,860 s (30 min + 60 s) rather than the fork's 3,660 s.
- **#89526:** `runtimeConfig` health is sent only to clients that advertise
  `RUNTIME_CONFIG_HEALTH`. The fork variant sent it to every client, with
  fingerprints gated by admin scope. Kept from the fork in `config-reload.ts`:
  the hybrid-mode restart warning (a #89517 remnant, not part of #89526).

### #130393's red CI test, measured here

`src/agents/sessions/agent-session-compaction.degraded-reload.test.ts` failed on
upstream CI in `checks-node-compact-large-44` with "Agent database resources are
closing". ALONE on this branch it passed **5 of 5 runs, 2/2 tests each**, routed
to the `infra` project, and no log contains that string. This is not a verdict
on the CI failure: that ran in a large shard, and its conditions were not
reproduced here. It says the test and its code are sound in isolation on this
tree.

### Re-anchors the ALONE runs found (`e8ad42c32ea`)

- Three 9.6 telegram test files pinned the pre-#151923 client timeout
  (`undefined`): `bot.create-telegram-bot.test.ts` (3 failed), `send.proxy.test.ts`
  (4 failed) and `send.test.ts` (1 failed). The PR never touched them because its
  `main` base had deleted those cases (#155040). They are pinned to 1860 now, the
  same eight expectations the fork's old variant pinned to 3660.
- `config-reload.test.ts` "honors model runtime restart write intent in hot mode"
  (a fork test from the pre-gate #89526 lineage) failed 1 of 486. #89526's head
  carries the same scenario in `config-reload.observation.test.ts`, which awaits
  9.6's async `reloader.ready`, and that version passes. Three cells: pass ALONE
  at the deployed-line `afc498ca1e7` (567/567), fail ALONE at the pre-pull carry
  `3b8d947de6b`, absent at the tag. So it was already a 9.6-carry defect,
  surfaced here, and the fork copy is removed.

### Greptile P1 on the fork's #57137 carry, fixed (`3818db5405b`)

`syncEnvBackedTokenCredentials` replaced only `:` and `.`, so a hyphenated
profile id looked up an env name no shell can export. Every character outside
`[A-Z0-9_]` now maps to `_`. The old name is still read when the portable one is
unset (a launchd plist can carry a hyphen), and the portable name wins when both
are set. Tests: 13/13. Reverting the regex reds exactly the two new cases.

### Held for Alex, left exactly as the carry had them

- #93952: the auth deadline backstop.
- #155273, together with the self-authored reply-media guard (#57280, #66912).
- #111913 / #52030 / #84972: Anthropic long-context routing.
- Fork PR #8.
- The dead `overloadBackoffMaxMs` wiring.
- #151924 was NOT pulled by its head, which is now a copy of #93952; the fork's
  own bot-loop wiring stays.

### Superseded rulings earlier in this section

Several 9.6 carry rows above describe fork variants as they stood on
2026-09-23, before the pull-forwards replaced them:

- `server-methods/health.ts` ("destructure both `eventLoop` and `runtimeConfig`");
- the compaction-safeguard #722 variant;
- the telegram upload-guard files;
- `inbound-meta.ts`.

For those files, the table above describes the current tree, not the earlier
rows.

## Alex's rulings of 2026-09-24, and the parallel carry

### #155273 pulled forward, and the self-authored reply-media guard dropped (`74dcb7a3910`)

Ruling: take #155273 at `0e1bce35c2d` and drop the fork's self-authored
reply-media guard, because prior generated media is load-bearing context. It was
applied as `diff(0ba669ef0bc..0e1bce35c2d)`. The whole #57280 re-derive
(b78d8c253c4 lineage) went with the guard:

- the `isTelegramMessageFromCurrentBot` skip in `resolveReplyMediaForChain`;
- the staged-path double-attach dedupe ("part b"): `mediaPathKeys` in the
  pipeline and `duplicateMediaFact` in `bot-message-context.session.ts`. Source
  identity (`file_unique_id`) now owns duplicate suppression. Part b also dropped
  any reply-chain media fact without a staged path, which is exactly the
  prior-media context the ruling keeps;
- `bot-message-context.reply-media-guard.test.ts`, and the fork's inverted
  `bot.test.ts` expectations, which are back to 9.6's.

Kept, unrelated to the PR: chat-scope stamping of inbound media (now a
`hydrateMedia` parameter) and the replied-before-failing replay guard.

Tests ALONE on the branch: reply-source-identity e2e 4/4, `bot.test.ts` 137/137,
and 12 other telegram media and album files green. Three reds, none caused by the
pull:

| test                                                                                                                | on the branch                       | control                                                    | verdict                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bot.media.downloads-media-file-path-no-file-download.e2e` "uses custom apiRoot for buffered media-group downloads" | 1 failed                            | fails ALONE at the bare 9.6 tag                            | inherited                                                                                                                                                                                                     |
| `bot.media.warning-topics.e2e` "accounts for N failed attachments in an album"                                      | 1-2 failed                          | bare tag: pass, then fail (2 runs); carry: pass, then fail | inherited flake                                                                                                                                                                                               |
| fork `bot-handlers.message-pipeline.replay-guard.test.ts`                                                           | 1 failed, before and after the pull | 2/2 at the deployed `afc498ca1e7`                          | 9.6-carry defect: the test opens the plugin state DB, and 9.6 requires the host broker. Routed to `extension-database-workers` beside upstream's `message-dispatch-dedupe.test.ts` (`6d922fcd250`); 2/2 after |

### The held items: today's bot behaviour kept exactly

The coordinator relayed Alex's ruling, and it was checked against the tree
rather than assumed:

| item                      | kept as                                                                                       | evidence                                                                                                                                                              |
| ------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #93952 auth deadline      | the fork's 360 s `withRuntimeAuthRefreshDeadline` on every auth step, not #93952's 700 s head | `runtime-auth-refresh.ts` byte-identical to `afc498ca1e7`; `auth-controller.ts` wiring unchanged; runtime-auth-refresh 7/7, refresh-deadline 4/4, oauth-manager 20/20 |
| #111913 / #52030 / #84972 | the fork's long-context compact-and-retry                                                     | `context-overflow.ts` byte-identical to `afc498ca1e7`; overflow-context-recovery 45/45, context-overflow 14/14, classify.predicates 42/42                             |
| fork PR #8                | left out                                                                                      | `createSubagentTaskReconciler` and `TasksMaintenanceParamsSchema`: 0 hits on the branch, as at `afc498ca1e7`                                                          |
| `overloadBackoffMaxMs`    | left inert                                                                                    | `maybeBackoffBeforeOverloadFailover` has no production caller, the same as at `afc498ca1e7`; its unit test passes 6/6                                                 |

### Follow-ups

1. **Fork PR #8 (native orphan reconciliation fence).** It was never carried: its
   base is 8.1, it has 13 commits over 50 files, and it adds a `tasks.maintenance`
   gateway method. It needs re-deriving onto 9.6, whose orphan reconciliation was
   reordered upstream in 9.5. Blocked on Alex choosing to take it.
2. **The dead overload backoff.** The `agents.defaults.embeddedAgent.overloadBackoffMaxMs`
   config key is accepted and `maybeBackoffBeforeOverloadFailover` exists, but no
   production path calls it. Its 8.1 call sites (`assistant-failover.ts`,
   `prompt-failure.ts`, `attempt-recovery.ts`, `run-loop.ts`) disappeared in the
   8.1 -> 9.2 carry. The options are to re-wire it into 9.6's failover path or
   delete the key and the controller method. Either one changes what the bots do,
   so it is Alex's call.

### The parallel carry on mac-mini (`73e2cea0429`), file by file

mac-mini built its own `upgrade-v2026.9.6` (`0ed005fd170` carry +
`73e2cea0429` assertion-safety), never pushed. Its objects were already in the
repo and nothing was fetched from the host. Ruling: this branch is canonical, and
we adopt whatever the other carry resolved better. Against this branch's carry
commit `132e8e5c19d` it differs in 30 files. Each was decided on the 9.6 tag's
code, the fork delta's intent (the 9.5 branch and this ledger), and tests run
ALONE where they could discriminate.

| file                                                                                                                                                                                                | verdict                            | reason                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config/assertion-safety-baseline.txt`                                                                                                                                                              | merged                             | took their removal of the `send.ts` row (via the adopted annotation); kept our `lifecycle.ts` annotation, which is the only reason their file has a `lifecycle.ts` row                                                                                    |
| `config/env-var-count-budget.txt`                                                                                                                                                                   | ours                               | same 492; ours states 491 + the fork's one name, measured 492/492, and keeps the trailing newline theirs lacks                                                                                                                                            |
| `extensions/telegram/src/bot-handlers.message-pipeline.ts`                                                                                                                                          | ours, then superseded by #155273   | theirs dropped chat-scope stamping in `hydrateMedia` and `fileUniqueId` on hydrated refs, so hydrated reply media never entered the dedupe set                                                                                                            |
| `extensions/telegram/src/bot-pair-loop-facts.ts`                                                                                                                                                    | ours                               | theirs lacks `afc498ca1e7` (the author rule), which must stay                                                                                                                                                                                             |
| `extensions/telegram/src/bot-pair-loop-facts.test.ts`                                                                                                                                               | ours                               | same; 8/8 ALONE                                                                                                                                                                                                                                           |
| `src/agents/auth-profiles/constants.ts`                                                                                                                                                             | ours                               | theirs restores 9.5's doc comments, which 9.6 rewrote because the lock no longer covers provider I/O; the values are identical                                                                                                                            |
| `src/agents/auth-profiles/oauth-refresh-failure.test.ts`                                                                                                                                            | ours                               | import order only                                                                                                                                                                                                                                         |
| `src/agents/auth-profiles/oauth.ts`                                                                                                                                                                 | ours                               | import order only                                                                                                                                                                                                                                         |
| `src/agents/auth-profiles/store.ts`                                                                                                                                                                 | ours                               | the same hoisted function in a different position; no behaviour difference                                                                                                                                                                                |
| `src/agents/failover/classification-rules.ts`                                                                                                                                                       | ours                               | theirs keeps the fork's `isTimingHttpStatus`; the status set is identical, and ours is upstream's landed #141843 byte for byte, so the next rebase is a no-op                                                                                             |
| `src/agents/tools/message-tool-execution.send-suppression.ts`                                                                                                                                       | ours                               | theirs keeps a second copy of `resolvePollVoteEchoRoute` beside 9.6's owner in `poll-vote-echo.ts` (trap 3); ours has one owner                                                                                                                           |
| `src/agents/tools/message-tool-execution.ts`                                                                                                                                                        | ours                               | follows from the row above (which module the resolver is imported from)                                                                                                                                                                                   |
| `src/agents/tools/sessions-history-tool.ts`                                                                                                                                                         | ours                               | keeps the model-facing `compactionId` description the bots run today (present at `afc498ca1e7`); theirs drops it, because the protocol schema carries none                                                                                                |
| `src/channels/turn/lifecycle.ts`                                                                                                                                                                    | ours                               | keeps the SAFETY annotation on the routed-turn cast; theirs drops it and grandfathers the cast instead                                                                                                                                                    |
| `src/config/sessions/session-accessor.pending-input-request.ts`                                                                                                                                     | converged                          | the same export of `preparePendingInputMessage` as our `0d74a187fd0`; ours adds a doc line                                                                                                                                                                |
| `src/config/sessions/session-accessor.pending-inputs.ts`                                                                                                                                            | converged                          | byte-identical to this branch's head                                                                                                                                                                                                                      |
| `src/gateway/server-close.ts`                                                                                                                                                                       | ours                               | keeps the comment explaining the shutdown-state extraction; the code is identical                                                                                                                                                                         |
| `src/gateway/server-http.ts`                                                                                                                                                                        | ours                               | one blank line                                                                                                                                                                                                                                            |
| `src/gateway/server-methods/cron.validation.test.ts`                                                                                                                                                | ours                               | theirs re-adds two tests that 9.6 folded into its `describe.each` table (trap 5 duplicates)                                                                                                                                                               |
| `src/gateway/server-methods/send.ts`                                                                                                                                                                | **theirs adopted** (`c476d3d7866`) | annotates the tag's own unannotated `request.action as never` instead of grandfathering it; the invariant was verified against this tree; send.test 135/135                                                                                               |
| `src/gateway/worker-environments/worker-turn-launcher-computer.test.ts`                                                                                                                             | ours                               | theirs keeps a FORK DIVERGENCE comment that is false at 9.6 (#141843 landed); the assertion is identical                                                                                                                                                  |
| `src/infra/heartbeat-runner.tool-response.previews.test.ts`                                                                                                                                         | ours (deleted)                     | a byte-identical duplicate of 9.6's test (trap 5)                                                                                                                                                                                                         |
| `src/infra/state-migrations.legacy-owner.ts`                                                                                                                                                        | ours                               | theirs loses the fork's `hasExplicitSessionStoreOwner` disjunct (the live-defect fix in "Corrections found during the carry"). With their file, "migrates the legacy session store for an explicit fixed-store owner" fails (123/124); with ours, 124/124 |
| `src/media/store.ts`                                                                                                                                                                                | ours                               | theirs drops the inbound-save log on the buffer path (fork 56cb4a3b826, the wrong-chat attachment incident). No test covers the line (71/71 either way), so this rests on that commit's stated contract                                                   |
| 4 codex prompt snapshots (`codex-dynamic-tools.telegram-direct.json`, `discord-group-codex-message-tool.md.diff`, `telegram-direct-codex-message-tool.md`, `telegram-heartbeat-codex-tool.md.diff`) | ours                               | generated; they differ only through the `sessions-history-tool.ts` description row; `prompt:snapshots:check` passes on ours                                                                                                                               |
| `test/scripts/mantis-telegram-failure.test.ts`, `test/scripts/mantis-telegram-proof.test.ts`                                                                                                        | ours                               | theirs lacks #144979 from `afc498ca1e7`, which must stay                                                                                                                                                                                                  |

Result: one adoption (`send.ts`), one merge (the baseline), two converged files,
and 26 files where ours is kept.

### Two PR heads moved after the pull (2026-09-24)

Both new heads were fetched from upstream `refs/pull/<n>/head`, and their shas
were asserted before anything was applied.

- **#151923: `d7b158e8aa2` -> `fe89fffb2d4` (`f3d176faeec`).** The PR was rebased
  onto `d9f63649ff0`. `range-diff` shows commits 1 and 2 unchanged; only commit 3
  was re-derived, and only because upstream main's #156842 gave `fetch.ts`'s
  `telegramAgentPoolOptions` a `pipelining` parameter. 9.6 does not carry
  #156842, so:
  - `dispatcher-pool-options.ts` is now the PR head's blob;
  - 9.6's single `fetch.ts` call site passes `TELEGRAM_DISPATCHER_PIPELINING` (1);
  - behaviour is unchanged, and the 1860 s test pins still apply.

  Tests ALONE: 14 telegram timeout and transport files green. `fetch.socks`'s
  first run died compiling ("Boundary configuration or resolution topology
  changed", with `examples/ai-chat/node_modules` appearing under the verifier
  lane) and passed 6/6 on an unloaded rerun.

- **#130393: `22caaf374fe` -> `7805358201f` (`5534851263e`).** This one is test-only:
  the degraded-reload test closes the agent database with
  `closeOpenClawAgentDatabaseByPathAsync`. ALONE, 3 of 3 runs passed, 2/2 each.

## Three additions onto the 9.6 carry (2026-09-25)

Added on top of the deployed `16e061d1176`, in this order, one commit each. None
is deployed.

| commit        | kind                         | source                                                        | apply result                                                                                                                                            |
| ------------- | ---------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `e173e39a3fd` | port                         | upstream #157673, `63944b8a1df` (main, 2026-09-25)            | `cherry-pick -x`, clean: the three files were at the same blobs at the tag, on the branch and at the commit's parent                                    |
| `6e1031f10f0` | fork delta                   | the fork's `c1c8e83bbf4` (#157307 variant)                    | re-expressed on top of the port: the guard's condition removed (`params.ts` +9/-13), 4 upstream tests pinned, 2 of `c1c8e83bbf4`'s tests kept and moved |
| `31f7e210dfe` | fork carry, pending upstream | local `4ca89185cc5` (fix/otel-content-capture-redaction-cost) | `cherry-pick -x`, clean: both production files at the same blobs as its parent; the test file is new                                                    |

### #157673 and the fork's all-modes delta

- **Upstream (`e173e39a3fd`):** on an explicit proxy-like openai-completions
  endpoint, a request whose output budget is clamped below 16 tokens throws
  `context_length_exceeded` before provider I/O, but only for a reasoning model
  with thinking not disabled. Non-reasoning and thinking-off requests are still
  sent, down to `max_completion_tokens=1`, with an `insufficient_output_budget`
  warning. That is also what the deployed `16e061d1176` does in every mode.
- **Fork (`6e1031f10f0`):** Alex chose all-models coverage, because the bots run
  qwen3.8-27b with thinking off often. The guard now throws in every mode;
  the warning went with the only path that reached it. A request that was not
  clamped (a requested budget that fits) is unchanged. Upstream's error text and
  code are kept as they are, so the delta is only the condition.
- **Pinned upstream tests** (FORK DIVERGENCE comments): in
  `openai-completions-params.test.ts`, "preserves non-reasoning short budgets..."
  and "warns when a short non-thinking request proceeds"; in
  `openai-completions-params.reasoning.test.ts`, the thinking-off near-cap lines of
  the qwen `enable_thinking` test. The warning spy went too, and with it the params
  test's `vi` and `getAiTransportHost` imports.
- **From `c1c8e83bbf4`:** its intentionally short case (15 tokens left, 8
  requested, sent as 8) is folded into the pinned non-reasoning test; its other two
  params cases duplicate upstream's. Its transport and recovery tests are kept, and
  moved to thinking off, the mode upstream still sends. With the port's `params.ts`
  the transport test records `max_completion_tokens=1` reaching the server. Six
  tests fail against the port alone and pass with the delta.
- **Found on the way, not changed:** upstream's refusal text ("Context window
  exceeded: ...") is matched only by `isLikelyContextOverflowError`.
  `isContextOverflow` returns false and `classifyFailoverSignal` returns null for
  it, even with `code: "context_length_exceeded"`, and no production code reads that
  code. Recovery works because `attempt-recovery.ts` passes the candidate's
  `errorMessage` as `assistantErrorText`. The recovery test now does the same, and
  builds the candidate with `projectProviderError` as the transport does. Without
  `assistantErrorText` it returns `none`. `c1c8e83bbf4`'s "Context overflow: ..."
  wording matched all three classifiers. If upstream's text path changes, this
  refusal stops compacting silently; that is an upstream follow-up, not a carry
  item.

### The OTel content-capture fix (`31f7e210dfe`)

Pending upstream: no upstream PR carries it (searched 2026-09-25), and upstream
`main` `9fdb24bbccc` has not touched either production file since the commit's
parent `b98500ebcc2`. Drop the commit when an upstream equivalent lands. It only
changes behaviour when `diagnostics.otel.captureContent` is enabled.

### Validation (2026-09-25, on this Air, node v24.18.0, pnpm 12.4.0)

| check                                                                | result                                                                                                                    |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| the four #157673 files ALONE at the tip                              | params 20/20, params.reasoning 20/20, transport.requests 5/5, run.overflow-context-recovery 46/46                         |
| the six fork-behaviour tests against the port's `params.ts`          | all six fail (3 in params, 1 in params.reasoning, 1 transport, 1 recovery); `params.ts` restored, blob sha checked        |
| neighbours: 47 files that drive the completions builder or transport | 47 files, 1,119/1,119 (packages/ai transports and providers, `src/agents/openai-transport-stream*`, proxy, qwen, stepfun) |
| every `extensions/diagnostics-otel/src/*.test.ts` ALONE              | 11 files, 351/351                                                                                                         |
| `tsgo:core`, `tsgo:extensions`, `tsgo:extensions:test`               | rc=0, 0 errors each                                                                                                       |
| `tsgo:core:test`                                                     | rc=0, 25 of 25 shards passed, 0 errors                                                                                    |
| `oxlint` and `oxfmt --check` over the 8 touched files                | clean (oxlint 1.82.0; a probe file with three known violations reported all three)                                        |
| `git diff --check 16e061d1176..HEAD`                                 | clean                                                                                                                     |

No test failed on the final tree, so no failure needed the three-cell
classification. Not run: the full suite, the ratchet guards, `pnpm build`, and
any live proof; the bots' behaviour on a real near-cap qwen3.8-27b session is
inferred from the builder and recovery tests, not observed.

## Owner-only tool stubs onto the 9.6 carry (2026-09-26)

Two commits on top of the deployed `157d6f5f0fb`, then this note. Fork carry,
pending upstream: issue #102175 is open, and its earlier candidate #102189 was
closed unmerged by its author on 2026-07-29. Drop both commits when an upstream
equivalent lands.

| commit        | kind         | what it changes                                                                                                          |
| ------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `b5bf6d52a70` | fork carry   | non-owner turns send the owner turn's tool declarations; each owner-only tool the policy removes becomes a refusing stub |
| `eba8e338ace` | review fixes | a stub refusal is a blocked call that never started; availability skips stubs; a client tool replaces a same-named stub  |

### Why the bots carry it

A non-owner turn, such as a subagent completion dispatched in-process with a
synthetic system client, dropped the owner-only core tools that #102030 denies,
plus memory-core's `intent`. The tool list, and the tool-gated text above the
prompt-cache boundary, then differed from the owner turns of the same session,
so every sender switch missed the provider prompt cache.

Measured with `src/agents/agent-tools.owner-prefix.test.ts` (a telegram session
on the test registry). At `157d6f5f0fb` the non-owner turn lacks 7 tools
(`nodes`, `automations`, `gateway`, `openclaw`, `conversations_list`,
`conversations_send`, `conversations_turn`), and the `exec` and `process`
descriptions lose their `automations` sentences, so both the declarations and the
stable prefix differ. At `eba8e338ace` both are identical, and only the per-turn
suffix (below the boundary) names the refused tools.

### What it does not change

- The #102030 guarantee: the authorized list is still computed with the
  owner-only deny, holds no stub, and feeds process availability, message
  admission, `sessions_spawn` inheritance and cron creator capture;
  `inheritedToolDenylist` still names the owner-only tools.
- A stub carries only the declaration: no `execute`, argument or
  before-tool-call hooks, execution preparer, source edge or availability binding
  of the real tool. MCP loopback, HTTP `tools.invoke` and skill dispatch still
  omit owner-only tools for non-owners.
- No schema change (agent 23, state 18 on both sides), and no change to
  `package.json`, `pnpm-lock.yaml`, `src/config` or `docs/.generated`.

The plugin SDK gains `api.registerTool(factory, { ownerOnly: true })`; only the
bundled memory-core uses it here.

### Review, and what is left

Fixed in `eba8e338ace`: a refused call took the loop's ready-execution path and
was recorded as a started, possibly mutating failure (replay/failover evidence,
`tool_result` handlers, compaction and heartbeat retries, an error-level log of
the raw arguments). The stub now returns the host's blocked result from its own
execution preparer, so the loop reports `executionStarted: false`. Also fixed:
`finalizeAgentToolAvailability` counted a stub as callable, and a client tool
named like an owner-only tool failed the run with a name conflict on non-owner
turns.

Two P3s stay as they are, both latent: a plugin `ownerOnly` stub records its
blocked call without the run id (it is built with the session key only), and a
report-only delegation proxy around a stub keeps the stub mark but not its
preparer, so a call reaches the proxy's own refusal and is recorded as started.
In both the real tool is never called.

Known limits: the per-turn refusal line is added only by the embedded runner;
in sandboxed sessions the elevated-exec lines above the boundary still vary by
sender; plugins that return `null` for non-owners without opting into
`ownerOnly` still vary; the worker-environment tool authority
(`resolveWorkerToolAuthority`) was not examined.

### Validation (2026-09-26, on this Air, node v24.18.0, pnpm 12.4.0)

| check                                                                               | result                                                                                                                                              |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| the 25 test files that drive the stubs and their callers (`pnpm test`, 11 shards)   | 25/25 files, 1,181/1,181 tests                                                                                                                      |
| `tsgo:core`, `tsgo:extensions`, `tsgo:extensions:test`, `tsgo:core:test`            | rc=0, 0 errors each                                                                                                                                 |
| `node scripts/check-changed.mjs --base 157d6f5f0fb` at `eba8e338ace`                | stops at the config docs baseline (it is fail-fast); each of its 36 planned commands was then run on its own: 34 pass                               |
| the two that fail, `config:docs:check` and `check-deadcode-exports`                 | identical output at `157d6f5f0fb`: config counts over budget (core 2455 > 2454, channel 3750 > 3740, plugin 4353 > 4352); unused exports in 9 files |
| prefix identity at `157d6f5f0fb` (a variant of the owner-prefix test without stubs) | 7 tools missing on the non-owner turn, declarations and stable prefix both differ (2026-09-25 and 2026-09-26)                                       |

None of those 9 files is one these commits touch. Not run: the
full suite, `pnpm build`, and any live proof; the prompt-cache effect on the
bots is expected from the prefix test, not observed.

## Two bot fixes onto the 9.6 carry (2026-09-30)

Four commits on top of the deployed `1d5d6c85986`, then this note. Approved by
Alex on 2026-09-30 after rh-bot's RequestHub group looped for 2.5 h on
2026-09-29 and lost two messages at ingress. None is deployed.

| commit        | kind                       | what it changes                                                                                          |
| ------------- | -------------------------- | -------------------------------------------------------------------------------------------------------- |
| `9e0cdd2c129` | fork fix, pending upstream | version-3 session carriers state the Telegram current-message body (`carrierText`)                       |
| `da9b206fc93` | port, pending upstream     | upstream #132409 at `217ef6a3a1f`: a stalled claim is held until its old dispatch quiesces, then retried |
| `72d328e364b` | review fix (test)          | the fix-1 test goes through `buildReplyPromptEnvelope` and its append path                               |
| `45d6c57f661` | ratchet fix (test)         | keeps the carried #132409 tests under the line-cap ratchet without removing any                          |

### Version-3 carriers lost the Telegram body in this carry (`9e0cdd2c129`)

The 9.6 pull-forward of #151099 (`f759ee4e478`) moved the stated body out of
`CurrentInboundPromptContext.text` and into the producer's fragments, because
the CLI inline prompt joins `text` to the body and would repeat it. Only
version-4 sessions read the fragments (`usesEscapedRuntimeContext`); version-3
sessions send `text` as their runtime-context carrier, so a reply-quoted
Telegram turn ended in a bare `#<id>:`. The deployed 9.5 fork stated the body
in `text` and covered both. The bots' long-lived sessions are version 3 (the
RequestHub group session `a3dfb22c`, created 2026-09-04), so the 09-24 deploy
of 9.6 regressed them. The 09-24 ledger above recorded only the CLI change.

The producer now also renders `carrierText`, the legacy text with the
Telegram block completed, set only when it differs from `text`. Append,
collected queued turns and goal refresh keep it in step as they do
`resumableText`; the embedded runner's version-3 carrier prefers it. Not
changed: the session version, stored transcript bytes, the CLI inline prompt,
and the version-4 carrier (pinned byte-for-byte at `1d5d6c85986`).
`prependCliSessionDriftUserContext` does not update `carrierText`; its result
reaches only the CLI runner, which never reads it.

### #132409 carried at its 09-10 head (`da9b206fc93`)

The 9.6 tag's ingress files equal upstream main of 2026-09-22
(`814a7e752af`). The PR's latest head `cc8f0d00870` merges main of 09-27 and
integrates with #158637 (claim custody through settlement), which the tag
lacks; it conflicts in 4 production files here, and its hosted CI shows one
PR-caused error (an unused `ChannelIngressDrain` import in `ingress-monitor.ts`).
`217ef6a3a1f` predates #158637, applies with one import conflict, and has a
green hosted CI run (34543782080). The 09-27 additions
(`waitForQuiescenceOrStop`, `IngressAdoptionLostError("aborted")`,
`waitForIdleWake`/`hasIdleWake`) serve only #158637's retained owner and main's
reworked monitor; they are not carried. Here the owner is deregistered at
abort, a replacement drain recovers the claim at once, and an in-flight
settlement attempt that makes its release write after stop is fenced by the
claim token.

Conflict resolutions: `ingress-monitor.ts` import-only; in
`ingress-drain.watchdog.test.ts` main's two newer tests are kept and the tag's
1,666 ms heartbeat-cadence assertion stays in the PR's rewritten test
(`cc8f0d00870` dropped it); the PR's hunk for "requeues buffered spooled claims
when deferred processing times out" is not applied, because at the tag the
deferred participant settles itself on owner abort (#150080) and main later
deleted the test (#155040). `ingress-drain.ts` equals `217ef6a3a1f` plus the
tag's own 09-08..09-22 drift (20 = 20 changed lines).

Behavior change to know about (upstream's accepted trade, same at
`cc8f0d00870`): on channels that hold the lane while deferred (feishu,
googlechat, irc, mattermost, nextcloud-talk, nostr, synology-chat, tlon, zalo,
zalouser) a dispatch that ignores its abort now holds its claim and lane until
it returns or the gateway restarts, where before the watchdog freed the lane
after 5 minutes. The only trace is the one stall log line. Telegram, Slack,
LINE and WhatsApp release the lane on deferral; for Telegram, grammY
`sequentialize` already serialized the chat.

### The line-cap ratchet (`45d6c57f661`)

`check:line-cap-ratchet --base 1d5d6c85986` refused the carry: three Telegram
test files are over the cap here (upstream main has since shrunk them). The
PR's update-tracker test moved unchanged into
`bot.create-telegram-bot.spooled-owner-abort.test.ts`;
`polling-session.test.ts` uses the SDK's `waitForAbortSignal` instead of a
local copy; `webhook.test.ts` builds its fixture with the spool test-support's
`directUpdate`. No test removed or weakened.

### Review

Independent review found no P0 or P1. Fixed: the fix-1 test skipped the
envelope's append step (`72d328e364b`), and the commit message's wording on
stop. Left, with reasons:

- No test drives the real grammY `sequentialize` with the update tracker and
  the drain: every Telegram harness mocks `sequentialize` as a pass-through.
  The incident path (B blocked behind a deferred A, watchdog, retry) was
  traced by reading and is covered in parts by the PR's polling-session and
  watchdog tests. A live group message on rh-bot after deploy is the proof.
- The bot-core tracker change (`!wasOwnerAbortedWhilePending()`) is redundant
  at this tag outside a settlement hold, because #150080 already settles an
  owner-aborted participant `failed-retryable`; its test passes without the
  change. Whether a completion committed under a hold should count as
  completed is an upstream question for #132409.
- `carrierText` is not updated by the CLI drift note (harmless, above).

### Validation (2026-09-29/30, on this Air, node v24.18.0, pnpm 12.4.0)

| check                                                                    | result                                                                                                                                 |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| fix 1 tests at `1d5d6c85986` production code                             | version-3 case fails (carrier ends in bare `#19452:`); 2 of 8 queued-turn cases fail; the version-4 pin passes                         |
| fix 1 tests at the tip                                                   | `attempt-prompt-context` 26/26, `inbound-meta.current-message` 8/8; 14 sibling files 866/866                                           |
| fix 2 carried tests at `1d5d6c85986` production code                     | 10 fail across 5 files; the polling-session stall case sees `[42, 42, 43]` while the first handler is still blocked                    |
| fix 2 tests at the tip                                                   | watchdog 21/21, drain 28/28, polling-session 81/81, webhook 111/111, bot.create 163/163 + 1/1, mattermost 18/18, zalouser 14/14        |
| `tsgo:core`, `tsgo:extensions`, `tsgo:extensions:test`, `tsgo:test:root` | rc=0, 0 errors each                                                                                                                    |
| `tsgo:core:test`                                                         | rc=0, 25 of 25 shards (3,137 s under load); `agents-other` re-run after the test commits, rc=0                                         |
| `node scripts/check-changed.mjs --base 1d5d6c85986`                      | 13 checks pass, then stops at `config:docs:check` (fail-fast); the other 18 planned non-tsgo commands run one by one: 17 pass          |
| the two that fail, `config:docs:check` and `check-deadcode-exports`      | byte-identical output at `1d5d6c85986` (config counts 2455/3750/4353 over budget; unused exports in 9 files the branch does not touch) |

Not run: the full suite, and any live proof.

rh-bot's checkout is on `fix/per-attempt-total-tokens-persist`
(`ad67756d28e` = `1d5d6c85986` + 2 unbuilt commits in `attempt-finalize.ts`
and `session-usage.ts`). Review found two defects there: the advance re-read
its fence from the row after the attempt (so `/new` or a reset mid-run let
the old run's total land on the new session), and it ran once per attempt,
after the whole tool loop, so it never showed growth mid-run. Three local
commits fix both (`fix/per-attempt-total-tokens-fence`): `a1306ba7254` and
`a8acd97fc01` fence on the attempt's admission facts, and `bd02247c7fe`
moves the write to every successful model response (`onModelCallSettled`,
`attempt-context-total-tokens.ts`; settle flushes it before turn-completion
accounting and abandons it on error paths). The bot fixes cherry-picked onto
that are `fix/v2026.9.6-bot-fixes-combined`. Which branch deploys is Alex's
call. Known gap: runs that preserve user-facing session model state
(progress-card refresh) can still advance the value; that flag stays in the
command layer.

Drop `da9b206fc93` and `45d6c57f661` when #132409 (or an equivalent) reaches
the fork's base tag; drop `9e0cdd2c129` and `72d328e364b` when #151099 lands
upstream with the version-3 case.

## SQLite maintenance noise and HTTP loop pooling onto the 9.6 carry (2026-10-01)

Four commits on top of `f0c5175ad38` (the tip of
`fix/v2026.9.6-bot-fixes-combined`), then this note, on
`fix/v2026.9.6-sqlite-noise-and-http-loop`. Approved by Alex on 2026-10-02
(UTC). None is deployed.

| commit        | kind                       | source                                             | apply result                                                                                   |
| ------------- | -------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `379547c4789` | port                       | upstream #156583, `20445202d31` (main, 2026-09-23) | `cherry-pick -x`, clean: the kick module and its test equal upstream's blobs                   |
| `d11d26a4a5f` | port, adapted              | upstream #157834, `f5833978f3b` (main, 2026-09-25) | applied without #155988; 2 of upstream's 4 typed guards exist here; diagnostics equal upstream |
| `bd3810976fb` | port, adapted              | upstream #157121, `1b32a8b3c7f` (main, 2026-09-24) | the WAL scheduler returns a promise (upstream's came with #155631, not carried)                |
| `68d40047169` | fork fix, pending upstream | none (no upstream issue or PR found, 2026-10-01)   | `/tools/invoke` and `tools.invoke` no longer feed session tool-loop detection                  |

### Why the bots carry it

The deployed bot logs "SQLite reclamation Worker failed ... inputs changed
before commit" about 95 times a day; those runs are superseded automatic
maintenance that retries and succeeds. #156583 coalesces superseded plans
behind a write-quiet timer (1 s, then 2 s) and pauses after three rejections;
#157834 types the commit guards' refusal, so a fast superseded Worker logs at
debug as "SQLite reclamation Worker superseded by newer inputs". #157121 waits
up to 350 ms for the shared-state lifecycle coordinator, records contention as
`blocked` health, retries once after 1 s, and reports only every fifth
consecutive block. Its holder naming reads `/proc/locks`, so off Linux the
holder stays `unknown` and the error text is unchanged.

openclaw-scheduler polls `sessions_list` on `agent:main:main` every 20 s
through `/tools/invoke`. The shared engine (`tools-invoke-shared.ts`) ran
`before_tool_call` with that session's key and `loopDetection` but no `runId`,
so each poll entered the session's tool-loop history in a run-less bucket: the
eleventh identical poll logged a loop warning against the session, and the
polls shared the 30-entry history window with the session's model runs. The
engine now omits `loopDetection`; plugin hooks, trusted policies and approvals
still run. MCP loopback (`mcp-http.ts`) carries the CLI run's `runId` and is
unchanged.

### #155988 was not carried

Upstream #155988 (`1ed98e67c92`, "move maintenance planning and archive
metadata into workers") sits between #156583 and #157834 on main. Here it
applies with four conflicts, and once one tag-private function is exported,
`tsgo:core` reports three errors. Two are the `signal` argument to
`runExclusiveSqliteSessionWrite`, which arrived with #155288 (55 files,
cancellable FIFO writer admission); the third is a missing import. Carried
with that argument dropped, as the tag's other worker-lifetime users already
queue, `tsgo:core` passed but two of its own tests failed: "cancels queued
pending writer publication at agent close / state close without waiting on
another queue owner" ("close waited on an unrelated queue owner"). Its archive
half needs #155288. The adapted attempt is not on the branch.

Without it, #157834 types the two guards that exist at the tag ("inputs
changed before commit", "age fact changed before commit"). The two "after
no-op planning" guards upstream also typed are #155988 code. The tag's
in-process skip path still throws an untyped "database path changed"; it never
reaches the Worker diagnostics. Upstream's test "reschedules maintenance
superseded by a write during Worker planning without a Worker failure warning"
passes here, and fails with the kick module at its previous blob.

### Review

An independent read-only review of the four commits found no P0, P1 or P2.
Left, with reasons:

- A superseded maintenance Worker that runs 1 s or longer still logs "slow
  SQLite reclamation Worker operation" at warn (upstream behaves the same), so
  part of the bot's noise may move to that line. Later upstream changes to the
  kick and diagnostics modules are not carried: #158878, #158885, #159083,
  #160815, #162212 and `5ca95288927` (main, 2026-09-26 to 2026-10-01).
- `kick.ts` still throws a plain "owner retired" Error when the database
  handle closes or is replaced mid-run; that is not a superseding write, and
  upstream has the same throw.
- No test covers #157121's 1 s retry through deferred write admission, here or
  upstream; the unadmitted path is covered.
- `68d40047169` is fork-only and will conflict on each upgrade until upstream
  takes an equivalent.

### Validation (2026-10-01, on this Air, node v24.18.0, pnpm 12.4.0)

| check                                                                   | result                                                                                                                                                         |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session-accessor.sqlite-maintenance-kick` at `379547c4789`             | 21/21                                                                                                                                                          |
| `session-accessor.sqlite-reclamation-worker` at `d11d26a4a5f`           | 3/3; the superseded-write test fails with the kick module at its previous blob (plain `Error`, not the typed one)                                              |
| 11 sessions maintenance and reclamation neighbor files at `d11d26a4a5f` | 11 files, 150/150                                                                                                                                              |
| #157121's tests and 8 WAL and coordinator neighbors at `bd3810976fb`    | 10 files, 115 passed, 8 skipped; checkpoint 13/13 and state-db coordinator 14/14 include both new tests (the Linux-only holder assertions do not run on macOS) |
| `tools-invoke-http.loop-detection` with the engine change reverted      | fails: the eleventh HTTP call emits a loop warning with count 10                                                                                               |
| the same test at `68d40047169`                                          | passes                                                                                                                                                         |
| the 5 `tools-invoke*` gateway test files and `tool-loop-admission`      | 6 files, 85/85                                                                                                                                                 |
| `oxfmt --check` and `git diff --check` over the branch                  | clean (21 files)                                                                                                                                               |
| `tsgo:core`                                                             | rc=0, 0 errors                                                                                                                                                 |
| `tsgo:test:src`                                                         | rc=0, 21 of 21 shards, 0 errors (1,094 s); a first run had stopped at `gateway-root` on two narrowing errors in the new test, fixed before the commit          |

Not run: `check-changed`, the full suite, `pnpm build`, and any live proof; the
log-volume drop on the bot is expected from the tests, not observed.

Drop `379547c4789`, `d11d26a4a5f` and `bd3810976fb` when the fork's base tag
contains #156583, #157834 and #157121. Drop `68d40047169` when upstream stops
passing `loopDetection` from `invokeGatewayTool` (unchanged on main
`949f3f52121`, 2026-10-02).

## Length-stop, tool-free finalization and memory fixes (2026-10-01)

Three commits on `fix/v2026.9.6-length-stop-and-memory`, based on
`f0c5175ad38` (the tip of `fix/v2026.9.6-bot-fixes-combined`), then this
note, then one follow-up commit that adds the extra finalization attempt. Approved by Alex on 2026-10-02 (UTC) from what the bots logged between
2026-09-24 and 10-01. Nothing here is deployed or pushed.

| commit        | kind              | what it changes                                                                                                         |
| ------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `83d5abc1577` | fork fix          | a reasoning-only final response stopped on length gets one answer-only finalization, even when the run is replay-unsafe |
| `fd1dae0bde9` | fork fix          | tool-free finalization stops at its first tool call; its result projection accepts a clean answer after rejected calls  |
| `f2c2804572b` | fork fix (plugin) | memory-lancedb never captures or recalls `[System]` turns; a doctor-only migration deletes the ones already stored      |

### One answer-only pass after a reasoning-exhausted response (`83d5abc1577`)

qwen3.8-27b at `/think xhigh` gets a 32,768-token reasoning budget from the
gpufarm gateway, equal to its `maxTokens`. Eleven calls spent at least 32,765
tokens on reasoning and stopped on `length` with nothing visible. On mac-mini
(2026-10-01 03:54:15Z) earlier tools had made the run replay-unsafe, so
`shouldSkipNonVisibleTurnRetry` refused the reasoning-only retry and the user
got "Agent couldn't generate a response".

`resolveLengthStopAnswerOnlyInstruction` (`incomplete-turn-recovery.ts`)
matches a current response with `stopReason=length`, reasoning blocks only
(`hasOnlyAssistantReasoningContent`, so no text and no tool call), and no
payload, tool presentation or tool media. It reuses
`shouldSkipNonVisibleTurnRetry` with `tolerateSideEffects`, so only the
replay-safety clause is waived; client tool calls, yields, approvals, tool
errors, spawns, and unsettled or async work still block it. The pass runs
through the settled-turn finalization owner, which is already tools-disabled
and independent of replay state. It takes precedence over the settled-tool
request, caps `thinkLevel` at `low` (`minimal` and `low` are kept; `off`
becomes `low`, since exhausting the budget at `off` shows the transport
ignored it), makes one attempt, and on an empty or failed pass keeps the original
incomplete-turn outcome instead of the "tool run finished" fallback. Log line:
`running one answer-only finalization (tools disabled, thinking=low)`.

Behavior change: a replay-safe turn of the same shape used to get up to two
ordinary reasoning-only retries at the session's reasoning level. It now gets
this one pass instead, because a retry at the level that just exhausted the
budget tends to exhaust it again. Whether the model sees its earlier reasoning
depends on the transport replaying it (`openai-completions` sends it back under
the thinking block's signature field); otherwise it answers from the
transcript at low effort.

`resolveSettledTurnFinalizationRequest` moved from `terminal-resolution.ts`
into `settled-turn-finalization-request.ts` beside the new resolver, because
`terminal-resolution.ts` is over the line cap (727 grandfathered). Four test
files changed only their import path.

### Tool-free finalization stops at its first tool call (`fd1dae0bde9`)

On rh-bot (2026-10-01 19:05:35 EDT) the isolated finalization ran with tools
disabled, the model called write, edit and exec anyway, and each "Tool X not
found" got another model call: 4 calls in 4m42s. The clean 4,193-character
answer that followed was rejected as "capability activity"
(`settled-turn-finalization-result.ts:119` at the base).

- `settled-finalization-tool-stop.ts`, installed from
  `attempt-session-runtime-prepare.ts`, wraps `prepareNextTurnWithContext`
  only when `operation === "settled-tool-finalization"` and
  `disableTools === true`. After an assistant turn with a tool call it returns
  `{ stop: true }`, so the not-found result is recorded but never answered.
  `attempt-session-prepare.ts` would have been the natural home, but it sits
  exactly at the 700-line cap.
- `projectSettledTurnFinalizationAttemptResult` accepts a clean final answer
  when every tool meta is an error (not async, terminating or suspended), the
  last tool error has `executionStarted === false`, and nothing is still
  running. Only then does it ignore the current attempt's replay marking,
  which goes by tool name. The execution-based `replayMetadata`, which only
  an executed side-effecting call marks, stays strict. Message sends, media,
  cron adds, spawns, client tool calls, yields and the rest still reject, and
  a pass that ends on its tool call is rejected as "returned a tool call".

With the stop in place, the built-in harness's pass ends on the tool call,
so the relaxed acceptance only applies to harnesses that run their own loop
through the SDK projection (copilot).

#### One extra tools-off attempt after the stop (follow-up commit)

Alex chose to add the extra attempt. When a finalization pass ends on a tool
call that its own tool surface rejected (the same evidence as above), the
projection throws `RejectedToolCallSettledTurnFinalizationError` instead of a
plain error. The finalization loop treats it like an empty pass: it spends
the existing two-attempt bound (`MAX_EMPTY_SETTLED_FINALIZATION_ATTEMPTS`) and
adds no new budget, so at most one extra model call. The extra attempt is
still tools-off, and its prompt adds `SETTLED_FINALIZATION_TOOL_CALL_RETRY_INSTRUCTION`,
because a not-found result is not guaranteed to survive transcript replay.
The log line is `settled-turn finalization stopped at a tool call with tools disabled: ... tools=write — retrying 1/1 with tools disabled`.
A clean answer from the extra attempt is accepted. A second tool call ends
with the original fallback, and there is no third call. The answer-only pass
keeps its one-attempt bound, so it never gets the extra attempt.

For rh-bot this means: call 1 emits `write`, the stop records "Tool write
not found" without another model call, and call 2 either answers or ends with
the fallback.

### memory-lancedb kept OpenClaw's own system turns (`f2c2804572b`)

With `autoCapture` on, the gateway restart recovery prompt
(`main-session-restart-dispatch.ts`, a user-role turn built by
`formatSystemTurnPrompt`, ending "never claim completion or success") matched
the capture triggers and was stored. Agents later told users "the gateway
restarted" when none had. At this base the prompt is 729 characters, which is
over the 500-character default `captureMaxChars`. So the bots either raise that
limit or ran a shorter prompt. Not checked.

`isSystemTurnPromptText` (`memory-capture-sanitization.ts`) matches text that
starts with `[System]`, the marker every generated system turn carries:
restart recovery, stranded-reply retry and recovery continuation. The marker
is copied from core because a plugin cannot import it. `shouldCapture` rejects
these turns, and recall and duplicate detection skip them, so stored rows stop
surfacing as soon as the plugin is deployed. `memory-lancedb-system-turn-rows`
is a plugin-owned, doctor-only state migration that deletes them on
`openclaw doctor --fix`; startup never runs it. It shares one implementation
with `memory-lancedb-legacy-envelope-rows`, whose messages are unchanged (its
test asserts them). The plugin manifest declares the new id.

After deploy, run `openclaw doctor --fix` on each bot to delete the stored
rows. Its preview shows the count first. No real store was written here.

### Review

An independent read-only review of the three commits found no P0. Its P1 was
that in the built-in harness the stop made the relaxed projection
unreachable, so rh-bot got the fallback after one call, not the answer. Alex
chose the extra attempt above. Also fixed after review:

- The projection waived `replayMetadata` along with the name-based
  current-attempt marking. A not-found call leaves `replayMetadata` clean, so
  it is now strict, and its test fixture uses the real shape.
- `off` was kept for the answer-only pass; it now becomes `low`.
- The replay-safe pre-emption had no test; the answer-only test now covers a
  replay-safe turn at `off`.

Left as is, with reasons:

- A leftover `lastToolError` blocks the answer-only pass. Only replay safety
  was to be waived; the measured incident had none (its "couldn't generate"
  text requires `!lastToolError`).
- Copilot's finalizer reads `reasoningEffort`, not `thinkLevel`. Neither
  copilot nor codex produces a `length` stop, so the trigger cannot fire there.
- `memory_store` still accepts `[System]` text that recall will then hide.
  Envelope text has the same gap today. Follow-up.
- The doctor cleanup matches on the prefix across all agents, so a
  user-written memory starting with `[System]` would be deleted too.

### Validation (2026-10-01/02, on this Air, node v24.18.0, pnpm 12.4.0)

| check                                                                       | result                                                                                                                                                                                  |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| fix 1 tests at `f0c5175ad38` production code                                | 4 of 6 fail: finalization never runs (0 calls) with no tool batch in the attempt; with a settled batch it runs at `thinkLevel: "xhigh"`; the 2 precision guards pass                    |
| fix 1 at the tip                                                            | 6/6; 17 sibling files (terminal resolution, finalization, moved-resolver importers) 269/269                                                                                             |
| fix 2 tests at `f0c5175ad38` production code                                | runner: 2 model calls instead of 1; projection: the clean later answer throws "reported capability activity"                                                                            |
| fix 2 at the tip                                                            | runtime-prepare 5/5, projection 23/23; with builtin harness, selection, session, copilot and codex finalizer suites: 9 files 536/536                                                    |
| rerun after the review fixes                                                | answer-only, 4 more finalization files, projection, builtin and copilot harness: 8 files 200/200                                                                                        |
| fix 3 tests at `f0c5175ad38` plugin code                                    | `shouldCapture` returns true for the `[System]` prompt; recall keeps the row; the migration is absent                                                                                   |
| fix 3 at the tip                                                            | 15 memory-lancedb files + doctor declarations + `system-turn-prompt`: 17 files pass; root `test/memory-lancedb-system-turn-capture.test.ts` 1/1; 5 doctor-contract registry files 50/50 |
| `tsgo:core`, `tsgo:extensions`, `tsgo:extensions:test`, `tsgo:test:root`    | rc=0 each (71 s, 109 s, 250 s, 113 s)                                                                                                                                                   |
| `tsgo:test:src`                                                             | first run failed in `agents-tools` on a readonly `as const` test table (fixed); rerun rc=0, 21 of 21 shards                                                                             |
| `tsgo:core`, `tsgo:test:src` again at `f2c2804572b`, after the review fixes | rc=0 each; 21 of 21 shards                                                                                                                                                              |
| extra attempt: rh-bot test at `75bd6a2df86` production code                 | 2 of 2 fail: only one finalization pass runs (`[1]` model calls, expected `[1, 1]`)                                                                                                     |
| extra attempt at its commit                                                 | 2/2; finalization, terminal and incomplete-turn files 23 files 384/384; harness, lifecycle, session, copilot and codex finalizer files 10 files 562/562                                 |
| extra attempt: `check:line-cap-ratchet`, oxfmt, `git diff --check`          | OK, 22 changed source files; clean                                                                                                                                                      |
| extra attempt: `tsgo:core`, `tsgo:test:src`                                 | rc=0 each (59 s; 21 of 21 shards)                                                                                                                                                       |
| `check:line-cap-ratchet --base f0c5175ad38`                                 | OK, 20 changed source files                                                                                                                                                             |
| `format:docs:check`, `git diff --check`                                     | clean                                                                                                                                                                                   |
| pre-existing, not this branch                                               | `run.plugin-runtime-refresh.integration.test.ts`: the same 3 media cases fail (3 attempts, expected 2) with this branch's production code reverted                                      |

Not run: the full suite, `check-changed`, and any live proof on a bot.

## Per-call context total brought to the upstream design (2026-10-03)

One commit on `fix/v2026.9.6-token-writer-upstream-parity`, based on
`939c4e8ea12` (the tip of `upgrade-v2026.9.6`), then this note. Requested by
Alex on 2026-10-03 after reviewing the upstream port. Nothing here is deployed
or pushed.

| commit        | kind     | what it changes                                                                                                                                   |
| ------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `1b80d2fcd83` | fork fix | the mid-turn writer from `bd02247c7fe` / `f0c5175ad38` takes the upstream port's design; both "latest row wins" finalizers keep their final total |

The upstream version is openclaw/openclaw#164551 (issue #164550), opened
2026-10-03 from `amittell/openclaw:feat/per-call-context-total-tokens` at
`9f71ba93b4c` and since extended locally with `b4b8a18565b` (goal-budget test) and
`65d65d69b2d` (lint fix). This branch carries the same design onto the 9.6 tag.

### What was wrong in the carry

An independent review of the upstream port found these, and each one is in
the carry (tests from this branch, run against `939c4e8ea12` production code):

- **Open fence after a reset.** The writer fenced only on facts it had. A run
  that created its row is admitted before the row exists, so it had no
  lifecycle or claim fact, and reset keeps the session id
  (`session-reset-service.ts`: `currentEntry?.sessionId ?? randomUUID()`).
  The writer could stamp the reset row: `expected 80000 to be +0`.
- **Per-attempt ownership.** Advance-only refused any value below a fresh one
  the attempt had not written, so a retry after tool-result truncation could
  not lower the previous attempt's peak (`expected 50000 to be 30000`), and a
  larger pre-run total, such as one from before a model switch, stayed fresh
  for the whole run (`expected 200000 to be 150000`).
- **Progress-card refresh still advanced the value** (the known gap in the
  earlier note): `expected 10000 to be +0`.
- **The agent-command finalizer drops its own total.**
  `updateSessionStoreAfterAgentRun` merges with
  `projectSessionSnapshotChanges`, where "the latest row wins conflicts". The
  run's own per-call writes change `totalTokens` under the run's snapshot, so
  the finalizer skipped its final value: `expected 185000 to be 120000`, and
  `185000` kept fresh where the final call had no context snapshot.
- **The cron persist has the same drop.** `createPersistCronSessionEntry`
  merges with `mergeSessionSnapshotChanges` against the run's baseline, and
  `run-finalize.ts` writes the final total into the live entry before
  `settleUsage` persists it. The per-call 190000 stayed on the row instead of
  the run's 120000. This applies when the cron run uses the base row
  (`runSessionKey === agentSessionKey`).

### What changed

- The latest settled call wins under the fence: session id, the writer claim
  (`expectedWriterRunId`, or the run's own id when it created the row, which
  the initial writer stamps as `activeWriterRunId`), and the lifecycle
  revision when the run was admitted with one. Alex ruled out the
  "never lower another writer's value" rule on 2026-10-03: nothing else writes
  the field while the run holds its claim, and turn-completion and compaction
  accounting land after every attempt has closed its writer.
- Skipped: detached runs, input provenance for which
  `shouldPreserveUserFacingSessionStateForInputProvenance` is true (what
  turn-completion accounting already leaves alone), and incognito sessions.
- The agent-command finalizer and the cron persist apply the run's final
  `totalTokens`, `totalTokensFresh` and `totalTokensVersion` after the merge.
  In cron, `run-finalize.ts` sets `contextTotalsAccounted` only when the run
  used the base row, and the persist clears it after the commit, so earlier
  candidate persists and the merge's rule for benign concurrent writes are
  unchanged.
- `abandon()` runs in a nested `finally`, so it still runs if stream cleanup
  throws.
- Names match the upstream draft: `createContextTotalTokensWriter`,
  `persistSessionContextTotalTokens`, `contextTotalTokensWriter`.

### What is different from the upstream draft, and why

- **No worker path.** Upstream routes the write through the SQLite worker
  (`workerGuard: {}`) because its AGENTS.md forbids new main-thread database
  access. The 9.6 tag has no worker-routed session patch, so the write uses
  the same `patchSessionEntryCore` path as `persistSessionUsageUpdate` here.
  The writer keeps at most one write in flight per attempt and coalesces the
  rest, so the added load is at most one entry patch per model call.
- **Incognito.** Upstream skips incognito sessions because their store has no
  worker path. Here every store is in-process, so the skip is kept only for
  parity; incognito rows are excluded from session listings anyway.
- **Tests.** The settle gate is an inline race (this tag has no
  `awaitGateBeforeSettlement`). The composition test stays in
  `attempt-stream-prepare.test.ts`, which is under its line cap here. The
  finalizer cases are in `session-store.context-totals.test.ts`, because
  `session-store.test.ts` is over its cap (3519 counted lines) and the ratchet
  rejects growth. `session-usage.total-tokens-advance.test.ts` is removed: it
  covered advance-only and `compactionCount` fence behavior that no longer
  exists, and the writer tests cover the primitive through its only caller.
- The subscriber (`onModelCallSettled` in `embedded-agent-subscribe.model-state.ts`)
  is unchanged; it already matched.

### Not covered

- Codex app-server and CLI backend runs still update only at turn completion.
- The value lands on `turn_end`, which the agent loop emits after the call's
  tool batch, so during a long tool call readers see the previous call's
  total.
- A call that reports an unavailable context snapshot does not clear the
  previous per-call value; turn completion marks it unknown.
- A goal with a token budget can reach `budget_limited` mid-turn, since goal
  accounting runs with each published total.
- The cron case sets finalization's marker directly; that suite mocks the
  session writer, so finalize itself is not exercised end to end.

### Validation (2026-10-03, on this Air, node v24.18.0, pnpm 12.4.0)

| check                                                                                         | result                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| writer tests at `939c4e8ea12` production code (adapter for the call signature)                | 4 of 8 fail, one per defect above                                                                                                                                                                                                                                                              |
| finalizer and cron tests at `939c4e8ea12` production code                                     | `session-store.context-totals` 2 of 2 fail; `run-session-state` 1 of 27 fails                                                                                                                                                                                                                  |
| at the tip                                                                                    | writer 8/8, `session-store.context-totals` 2/2, `session-store` 105/105, `run-session-state` 27/27, `model-state` 32/32, `attempt-execution-settle` 11/11, `attempt-stream-finalize` 14/14, `attempt-stream-prepare` 34/34                                                                     |
| `tsgo:core`                                                                                   | rc=0, 0 errors (145 s)                                                                                                                                                                                                                                                                         |
| core-test graphs for the changed paths (`run-tsgo-core-test-shards.mjs --changed-paths-json`) | rc=0, 25 of 25 graphs (1,123 s)                                                                                                                                                                                                                                                                |
| `check:line-cap-ratchet --base 939c4e8ea12`                                                   | OK, 13 changed source files (first run rejected `session-store.test.ts` 3519 -> 3581; the cases moved)                                                                                                                                                                                         |
| oxfmt, `git diff --check`, `format:docs:check`                                                | clean                                                                                                                                                                                                                                                                                          |
| oxlint on the two files below, after the review (2026-10-04)                                  | the drain loop and two test promise executors failed `no-unmodified-loop-condition` / `no-promise-executor-return` (the loop came from `939c4e8ea12`); fixed with upstream `65d65d69b2d`'s recursive drain and `createDeferredCore`; oxlint rc=0, writer 8/8, `attempt-execution-settle` 11/11 |
| `pnpm build` (independent review, 2026-10-04)                                                 | rc=0                                                                                                                                                                                                                                                                                           |

Not run: the full suite, `check-changed`, and any live proof on a bot.

# Carrying onto v2026.9.8 (9.6 -> 9.8), 2026-10-07

Branch `upgrade-v2026.9.8`, built from `upgrade-v2026.9.6` at `442bed7de46`,
which both bots ran when the carry started (read per host 2026-10-07 05:30Z:
HEAD and `dist/build-info.json` both `442bed7de46`, trees clean). Alex chose
`v2026.9.8` (GitHub "Latest", 2026-10-02) over `v2026.10.1-beta.2` (newest
tag, cut 2026-10-06, no published release) on 2026-10-07.

## Topology

    v2026.9.6^{commit}          eb377ac59e6
    v2026.9.8^{commit}          fc23bc864e4
    merge-base                  814a7e752af   (upstream main, 2026-09-22)
    commits merge-base..9.8     3,396
    9.6 -> 9.8                  27,978 files, +1,571,903 / -1,656,164
    9.8 vs v2026.10.1-beta.2    separate release branches (9.8 is not an ancestor)

Same squash-and-cherry-pick as 9.4, 9.5 and 9.6:

    SQUASH=$(git commit-tree <reduced-fork>^{tree} -p v2026.9.6^{commit})
    git cherry-pick -n $SQUASH        # onto v2026.9.8

## Revert pass: what 9.8 already contains

Every amittell PR number and every PR the fork ported was matched against the
subjects AND bodies of the 3,396 commits `814a7e752af..v2026.9.8`. No amittell PR
lands in 9.8. Five fork commits were reverted in a scratch worktree before
squashing, and each reverted file was then byte-identical to the 9.6 tag (the
one exception, `run.overflow-context-recovery.test.ts`, carries older fork
content that stays):

| fork commit   | what                                         | 9.8                                               |
| ------------- | -------------------------------------------- | ------------------------------------------------- |
| `bd3810976fb` | port of #157121 (WAL coordinator contention) | `1b32a8b3c7f` in 9.8                              |
| `d11d26a4a5f` | port of #157834 (typed superseded Worker)    | `f5833978f3b` in 9.8                              |
| `379547c4789` | port of #156583 (maintenance replan backoff) | `20445202d31` in 9.8                              |
| `e173e39a3fd` | port of #157673 (proxy completions budget)   | `63944b8a1df` in 9.8                              |
| `6e1031f10f0` | fork all-modes delta on top of #157673       | re-applied after the squash, on 9.8's own #157673 |

#155988 and #155288, which the 9.6 carry could not take, are in 9.8 natively.

The #132409 port (`66b068ec4ab`, `daba3c89f03`) was also reverted before
squashing. It was carried at its 09-10 head because 9.6 lacked #158637; 9.8 has
#158637 (`75e416f1ac2`), and the PR's current head `606f04bfa59` (on main of
2026-10-03) applies to 9.8 with 2 conflicts against many for the old head. It is
re-applied at `606f04bfa59` as its own commit.

    fork delta vs 9.6     482 files -> 472 after the reverts
    conflicts             124 -> 120 (117 content + 7 modify/delete before the #132409 revert;
                          113 content + 7 modify/delete after)

The 120 matched `git merge-tree --write-tree --merge-base v2026.9.6^{commit}`
exactly.

## Deleted-file decisions

9.8 deleted seven test files the fork modifies; no fork-modified production
file was deleted (fork-modified files absent at 9.8: 8 of 378, the eighth a
rename, `automatic-startup-config-repair.test.ts` ->
`automatic-config-repair.test.ts`).

| file (deleted upstream by)                                                   | fork delta                                    | ruling                                            |
| ---------------------------------------------------------------------------- | --------------------------------------------- | ------------------------------------------------- |
| telegram `bot-native-command-plugins.test.ts` (#155040)                      | harness re-anchor                             | dropped with the file                             |
| telegram `bot-native-commands.test.ts`, `bot.command-menu.test.ts` (#155040) | `/dashboard` filter on upstream tests         | dropped with the files                            |
| telegram `send.test.ts` (#155040)                                            | #151923's 1860 s pins                         | dropped with the file                             |
| `embedded-agent-subscribe.deferred-reply-supersession.test.ts` (#160205)     | import path                                   | dropped with the file                             |
| telegram `request-timeouts.test.ts` (#155040)                                | #151923's upload-sizing tests                 | kept as #151923's own file at `fe89fffb2d4`       |
| telegram `bot-processing-outcome.test.ts` (#155040)                          | fork tests of the visible-reply delivery fact | kept as a fork-only file holding just those tests |

Trap-5 sweep: 179 fork test files, 544 added test/describe names, 15 found in
another 9.8 file. None is a duplicate in the carry: 13 are fork line-cap splits
whose originals the fork delta removed (0 copies left in the 9.8 files), one is
a `describe` name over disjoint tests, one is an unrelated UI test name.

## Per-file rulings (120 conflicts: 113 content, 7 modify/delete)

Resolved in six parallel lanes split by subsystem; every lane diffed each
resolved file against stage 2 (9.8) and confirmed the remainder is the fork's
stage 1 -> 3 delta. Full per-file reports were kept with the session; the
notable rulings, where 9.8 moved the code the fork changed:

| area / file                                                                                                                                   | 9.8 change that collided                                                                                   | ruling                                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/media/store.ts` (+ `media/fetch.ts`, whatsapp, telegram `delivery.resolve-media.ts`)                                                     | `saveMediaBuffer`/`saveMediaStream` gained a 7th `options` parameter in the fork's positional `scope` slot | the fork's scope moved into `options?: { assertCommitAllowed?, scope? }`; every caller updated; inbound-save log (56cb4a3b826) kept                                      |
| `src/media/media-reference.ts` -> `inbound-media-uri.ts`                                                                                      | 9.8 moved `parseInboundMediaUri`                                                                           | #101866's raw-authority guard re-applied at the new home (now also covers 9.8's `parse-output.ts`)                                                                       |
| `run/params.ts` -> `src/agents/internal-runtime-context.ts`                                                                                   | 9.8 moved `CurrentInboundPromptContext`                                                                    | the version-3 `carrierText` field lives there now                                                                                                                        |
| `run/attempt-stream-prepare.ts`, `attempt-execution-settle.test-support.ts`                                                                   | `subscription` renamed `streamSubscription`; fixture moved to test-support                                 | per-call context-total writer re-attached; writer mock moved into 9.8's fixture                                                                                          |
| `run/auth-controller.ts`                                                                                                                      | AWS-SDK and key paths merged into one `prepareRuntimeAuthForModel`                                         | #93952-family 360 s deadlines wrap the inlined credential resolution and the single runtime-auth call; refresh-path deadline unchanged                                   |
| `failover/context-overflow.ts`                                                                                                                | exclusions folded into one condition                                                                       | split to keep the fork's #111913 long-context check ahead of the billing exclusion                                                                                       |
| `agent-hooks/compaction-safeguard.ts`                                                                                                         | #157505 removed the `modelRegistry` cast                                                                   | 9.8's typed `requestAuth`; #138416/#130393 pull-forwards, #721 block, #722 degrade intact; `resolveCompactionSummaryBudgetChars` stays absent                            |
| `auth-profiles/oauth-refresh-failure.ts`                                                                                                      | classifier rewritten as an ordered signal table                                                            | the fork's reuse prose signals and `refresh_token_expired` rename added as table rows                                                                                    |
| `src/agents/agent-tools.ts`, `scheduled-message-invocation.ts`, `plugins/tools.ts`, `skills/runtime/tool-dispatch.ts`, `memory-core/index.ts` | new policy-filter diagnostics (`onFilter`), undeclared-tool check, lazy memory tool loop                   | owner-only stubs re-applied on 9.8's shapes; `onPolicyFilter` threaded through the fork's `filterTurn` so 9.8's diagnostics still fire (owner-only event now fires last) |
| `src/agents/command/session-store.ts`                                                                                                         | runtime-model branch rewritten                                                                             | #73790 fallback guard first, then 9.8's branch; per-call total finalizer kept                                                                                            |
| `cron/isolated-agent/run-session-state.ts`, `run-prepare.ts`                                                                                  | `MutableCronSession` collapsed; `PreparedCronRunContext` now inferred                                      | `contextTotalsAccounted` added on 9.8's type; the producer in `run-prepare.ts` annotated so the flag type flows                                                          |
| `src/gateway/server-connection-state.ts`                                                                                                      | per-client projectors return `SessionEventProjection`                                                      | #89526's health projection returns `{ payload }` (the hook runs for every event family, so it is on the production path)                                                 |
| `src/gateway/config-reload.ts`                                                                                                                | watcher moved to `config/source-file.ts`; pending writes validate the notification snapshot                | #89526 observation re-expressed on 9.8's revisions; hybrid restart warning kept; fork `config-reload-watcher.ts` deleted (9.8's `resolveUsePolling` owns it)             |
| `server-methods/chat-history-*.ts`                                                                                                            | history reads moved to a worker; offset pages use the incremental tail                                     | compactionId span read kept in-process (fork design), messageId anchoring on 9.8's branch                                                                                |
| `server-methods/cron.ts`, `cron-job-access.ts`                                                                                                | `cron.remove` moved onto `scopedCronJobHandler`                                                            | idempotent missing-id answer is a new `respondMissingToUnscopedCaller` scope option                                                                                      |
| `agent-turn/agent-run-execution-phase.ts` (+ types, service)                                                                                  | `storePath` param deleted as unused (30a2198d2de)                                                          | restored; the answered-turn marker writes to the session's resolved store                                                                                                |
| `channels/turn/lifecycle.ts`, `delivery-visibility.ts`                                                                                        | 9.8 rewrote two helpers inline (trap 3)                                                                    | fork extraction kept; 9.8's `isRecord` rewrite ported into it                                                                                                            |
| `auto-reply/reply/inbound-meta.ts`                                                                                                            | new delivery-format prompt; pragma removed                                                                 | #151099 extraction kept; collision resolved to 9.8's import set                                                                                                          |
| `auto-reply/reply/agent-runner-failure-reply.ts`                                                                                              | `resolveReplyFailoverFacts` moved; local-worker timeout branch added                                       | fork transport-failure copy runs after 9.8's local-worker check                                                                                                          |
| `infra/heartbeat-events-filter.ts`                                                                                                            | relay predicate collapsed to one line                                                                      | #156537's killed exclusion folded in: `Boolean(output) \|\| (!killed && !succeeded)`                                                                                     |
| telegram `bot-core.ts`, `send-context.ts`, `fetch.ts`, `outbound-media.ts`                                                                    | timeout helpers deleted (#159258); bot async; #156842 pool `pipelining`                                    | #151923 guards: 1860 s client timer set directly, upload transformer, byte tagging; pool options module with 9.8's `pipelining`                                          |
| telegram `update-offset-store.ts`, `monitor.ts`                                                                                               | `prepareTelegramAccount` replaced read-and-delete-on-rotation                                              | fork v4 store (Bot API root tracking) re-applied on it; identity marker records `apiRoot`                                                                                |
| telegram `bot-native-commands.ts`                                                                                                             | `builtinCommands`                                                                                          | `/dashboard` yield to the Mini App command kept                                                                                                                          |
| telegram `bot-handlers.*`, `bot-processing-outcome.ts`                                                                                        | import churn                                                                                               | bot-pair loop guard, replied-before-failing guard, #155273 dedupe, #100565 all intact                                                                                    |
| discord `monitor/message-media.ts`                                                                                                            | `DiscordMediaOperation` factory                                                                            | media scope stamped from the top-level message                                                                                                                           |
| memory-lancedb `doctor-contract-api.ts`, `lancedb-store.ts`, `config.ts`, `index.ts`                                                          | `withMemoryTable` helper; `count()` and `api.ts` deleted; `isRecord` narrowing                             | system-turn and envelope migrations on `withMemoryTable`; `memory_refresh` kept and now calls 9.8's `assertRetainedToolEnabled`                                          |
| `extensions/codex` projection test, diagnostics-otel `service.test.ts`                                                                        | low-value test removals                                                                                    | 9.8's deletions kept; fork checkpoint/turn-scope assertions re-applied to surviving tests                                                                                |
| `scripts/check-changed.mts`, `scripts/format-docs.mts`                                                                                        | `chunkFilesForCommand` un-exported                                                                         | export restored for the fork's chunked format check                                                                                                                      |
| `src/cli/gateway-cli/run.ts`, `cli/models-cli.ts`, `register.status-health-sessions.ts`                                                       | startup options spread; shared paste paths; Tasks removed                                                  | supervised-lock watchdog after `...startupOptions`; `models auth clean`; `sessions abort` kept, Tasks registration dropped                                               |
| `test/scripts/mantis-telegram-failure.test.ts`                                                                                                | 9.8 fixed the macOS socket path (#159078)                                                                  | took 9.8; the proof-test half of #144979 stays (9.8 did not fix that file)                                                                                               |

## Commits after the squash

| commit        | what                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `755f44fd9bb` | the squash, conflicts resolved (above)                                                                                                                                                                                                                                                                                                                                                         |
| `9c74721c3b1` | 5 tests meet 9.8 APIs (auto-recall `cooldownMs`; `send.runtime.ts` deleted, mock `plugin-sdk/web-media`; worker options lost the spool dir; 2 importers of the moved `resolveSettledTurnFinalizationRequest`)                                                                                                                                                                                  |
| `092cf9743ab` | #132409 at `606f04bfa59` (see "Revert pass"). On the carry a third conflict: the PR moves 9.8's spooled-retry tests into `test-support/bot-spooled-retry.ts`, and its moved copy of "persists recorded dispatch failures during normal polling" contradicts the fork's #100565. That test is replaced there by the fork's "keeps recorded dispatch failures retryable", marked FORK DIVERGENCE |
| `61d3199c9bb` | #158145 moved from `31f7e210dfe` (its first commit) to `452a23f4716`: the bounded OTel redaction no longer exports parts of open-quoted values, long registered secrets, JWTs, configured redact patterns or URL passwords. Every PR file equals the head except `redact.test.ts` (9.8's low-value deletions kept). +2 `plugin-sdk/logging-core` exports                                       |
| `c2a6d6f1bac` | #158161 at `57d604fb5ce` instead of re-applying `6e1031f10f0` (see "Changes the bots will see")                                                                                                                                                                                                                                                                                                |
| `49a1839c61e` | 4 fork tests re-anchored: #89526 observation tests to 9.8's write-notification snapshots (the it.each pinning 9.6's reread is removed; the reread no longer exists), the strict-probe test to the configured probe, a missing `scheduler`, `toMatchObject` for `disableMessageTool`                                                                                                            |
| `2e186c305e6` | regenerated prompt snapshots, assertion ratchet pruned (19 lowered, 0 raised), 4 carry-caused lint fixes                                                                                                                                                                                                                                                                                       |

## Changes the bots will see (against the deployed 9.6 build `442bed7de46`)

- Everything upstream between 9.6 and 9.8 (3,396 commits), including agent schema 23 -> 24
  (session snapshots split out of hot entries) and state schema 18 -> 19 (two nullable
  profile-authority columns). Both one-way: rollback needs the pre-doctor DB backups.
- #158161: non-thinking requests near the context limit are re-budgeted from the unmargined
  estimate instead of refused, so qwen sessions compact at about 81% real fill instead of
  65-73%; TGI context errors now compact.
- #158145: content capture redacts the five secret shapes above.
- #132409 at its newer head (claim custody through settlement, #158637, now in the base).
- `memory_refresh` revalidates that memory is still enabled after a hot reload (9.8 parity).

## Census of Alex's PRs against 9.8 (2026-10-07)

No amittell PR lands in 9.8 (subjects and bodies of all 3,396 commits searched). Changes
from the 9.6 rulings:

- #158145, #158161: re-pulled at their current heads (above).
- #144979: the failure-test half is superseded by 9.8's #159078; the proof-test half stays
  (9.8 did not fix `mantis-telegram-proof.test.ts`).
- #164551: fork variant kept; 9.8 has no worker-routed session patch (`workerGuard`
  arrived on main with #163378 after the 9.8 cut), so the head cannot be carried as-is.
- #151924: fork wiring kept (taking the restored head too would count each message twice).
- #68280: test-only, skipped (its expected wording is main's, not 9.8's).
- Fork PR #8: nothing left to carry; 9.8 removed the Tasks runtime (#159179).
- Fork PR #11 (re-dispatch and steer dedupe, opened 09-28): NOT carried, held for Alex. It
  targets the fork's July `main` (`pi-embedded-runner` paths) and would need re-deriving;
  the deployed build never had it; the 09-29 loop it targets was handled by the v3 carrier
  body, #132409 and fork #10.
- Dead or duplicated fork code left as it was (behaviour-neutral, a separate decision):
  `overloadBackoffMaxMs` (no production caller since 9.2; 9.8's own transient retry covers
  overload), and #73790's session-store half (9.8's `post-run.ts` preserves the runtime model).

## Guards (2026-10-07, on the Air, node v26.8.2, pnpm 12.5.1)

| check                                                                                                                                                                        | result                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tsgo:core`, `tsgo:extensions`, `tsgo:extensions:test`, `tsgo:test:root`, `tsgo:test:src` (21 of 21 shards), `tsgo:test:packages`, `tsgo:test:ui`, `tsgo:ui`, `tsgo:scripts` | rc=0, 0 errors each                                                                                                                                                                |
| `pnpm build`                                                                                                                                                                 | rc=0, 6m11s, `build-info` names the head                                                                                                                                           |
| `plugins:assets:check`                                                                                                                                                       | generated assets match the committed bytes (the workboard hash is 9.8's own)                                                                                                       |
| `prompt:snapshots:check`                                                                                                                                                     | rc=0 after regeneration                                                                                                                                                            |
| `protocol:check`                                                                                                                                                             | registry, schema, Swift and Kotlin pass and regenerate byte-identical; its `check-protocol-since` step fails on the guard-base trap (`origin` is the WritHub mirror's July `main`) |
| `check:env-var-count`                                                                                                                                                        | rc=0 (477)                                                                                                                                                                         |
| `check:assertion-safety --base v2026.9.8^{commit}`                                                                                                                           | rc=0 after a shrink-only prune                                                                                                                                                     |
| `check:max-lines-ratchet`                                                                                                                                                    | rc=0                                                                                                                                                                               |
| `check:line-cap-ratchet --base v2026.9.8^{commit}`                                                                                                                           | rc=1, 10 over-cap files grown by the fork. Pre-existing class (48 on the 9.6 carry, issue #9); not split here                                                                      |
| `config:docs:check`                                                                                                                                                          | rc=1, config counts over budget (core 2474/2473, channel 3796/3786, plugin 4432/4431) from fork config keys. Pre-existing class (the 9.6 carry failed identically)                 |
| oxfmt over 471 changed code files                                                                                                                                            | clean                                                                                                                                                                              |
| oxlint over the same                                                                                                                                                         | 4 carry-caused errors fixed; the rest are lines present verbatim in the deployed `442bed7de46` (pre-existing fork lint) or the over-cap class                                      |

## Tests (2026-10-07, on the Air, node v26.8.2)

`node --import ./scripts/tsx.mjs scripts/test-projects.mts --changed v2026.9.8^{commit}`
with `OPENCLAW_TEST_PROJECTS_PARALLEL=2`: at concurrency 1 the runner stops scheduling at
the first red shard (the 9.6 run lost 14 of 35 shards that way); a parallel multi-config
run does not. 42 shards, 22 min, at `2e186c305e6`: 39 passed, 3 failed, all test seams:

| shard                     | cause                                                                                                                                                                                                        | fix (`06f89bfdfc2`)                                                                                  |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| agents-embedded-agent-run | the fork's answer-only and tools-off-retry tests mocked the 9.6 `backend.ts` wrapper; 9.8 calls `runAgentHarnessSettledTurnFinalization` from `harness/selection.js` directly, so the mock was never reached | mock 9.8's seam, as 9.8's sibling tests do                                                           |
| runtime-config            | #101866's `transcript-grounding.test.ts`: 12/12 pass, then teardown fails 9.8's agent-database custody check (state dir removed while a DB is held)                                                          | close agent DBs in an `afterEach` registered after the temp-dir tracker                              |
| agents-tools              | 9.8's new message-tool case reuses one runId and one text; the fork's duplicate-send guard (per-runId, process-global) suppresses the third case                                                             | reset the guard before each core test in `test/setup.ts`, as `test/setup.extensions.ts` already does |

Rerun of the three shards' full file sets after the fix: 33 files, 1,104 tests, 0 failures.
`tsgo:test:root` and all 21 `tsgo:test:src` shards rc=0 again at `06f89bfdfc2`.

Not run: the full 744-shard suite, and live proof (the deploy below is the live proof).

## Open for Alex

1. Fork PR #11 (re-dispatch and steer dedupe) is not carried; it needs re-deriving for 9.8 and
   a decision that it is still wanted.
2. #158161's head changes when qwen sessions compact (about 81% real fill instead of 65-73%).
   Revert `c2a6d6f1bac` and re-apply `6e1031f10f0` to restore the 9.6 behaviour.
3. Telegram `resetUpdateOffset` still deletes the offset record, as the fork always did; in 9.8
   that record is also the bot-identity marker, so a token change between a reset and the next
   start would skip 9.8's ingress purge. Rewriting the marker instead would change fork behaviour.
4. Dead or duplicate fork code to delete or rewire (behaviour-neutral today): `overloadBackoffMaxMs`
   and `maybeBackoffBeforeOverloadFailover`; #73790's session-store half; the cooldown-probe
   extraction in `auth-controller.cooldown-probe.ts` (only for a line budget 9.8 no longer needs).

# Carrying onto v2026.9.9 (9.8 -> 9.9), 2026-10-08

`upgrade-v2026.9.9` carries the deployed 9.8 fork (`upgrade-v2026.9.8` = `2a92460fe12`) onto
`v2026.9.9` (released 2026-10-08 10:23Z; `v2026.10.1` exists only as beta.1 and beta.2).

## Topology

    v2026.9.8^{commit}          fc23bc864e4
    v2026.9.9^{commit}          bcfc88812a3
    9.8 ancestor of 9.9         yes (same release line, 185 commits, 1,111 files)
    fork delta vs 9.8           509 files; 19 also changed by 9.9
    git merge-tree fork vs 9.9  0 conflicted paths

Because 9.9 descends from 9.8, the carry is `git merge --squash` of the fork tip onto the tag
(no reduced fork, no conflict lanes).

## Revert pass: what 9.9 already contains

Every PR number named in the fork's commits was checked against `v2026.9.8..v2026.9.9` by
subject and by `git patch-id --stable`, not by ancestry of upstream's main-branch sha:

| fork commit   | what                                                  | 9.9                                                      |
| ------------- | ----------------------------------------------------- | -------------------------------------------------------- |
| `7bc0ee9aa0c` | port of #146905 (openai-completions `contextUsage`)   | `ab24b53b879`                                            |
| `6a7e3150c4a` | port of #163742 (Telegram final replies after reload) | `00602f4d22c`, release-branch cherry-pick, same patch-id |

Both drop out (the squash staged 500 of the 509 files). The #163742 check in the 9.8 notes
compared ancestry of main's `9564f5783594`, which cannot see a release-branch cherry-pick.
Our regression test from `2a92460fe12` stays and now covers 9.9's copy. #89526, #101866,
#132409, #151923, #158145 and #158161 are still open upstream and stay carried.

## Commits

| commit        | what                                                                                     |
| ------------- | ---------------------------------------------------------------------------------------- |
| `ab86a49d625` | the squash                                                                               |
| `5aa2a53c34f` | upstream #155320 at `82dfc68daa49` (still open): a failed child delivery whose cleanup   |
|               | completed is no longer "outstanding", so it stops reappearing in every prompt (677f2ddc) |
| `2e74e0c8d5e` | the fork's model-catalog self-poll test moved to 9.9's `acquireGatewayE2ePortBlock` /    |
|               | `startClaimedGateway` (9.9 #166341 removed `getGatewayE2ePortBlock`)                     |
| `2baf16b06b0` | shrink-only prune of the stale max-lines entry for telegram `fetch.ts`                   |

## Guards (2026-10-08, on the Air, node v26.8.2, pnpm 12.5.1)

- `tsgo:core`, `tsgo:extensions`, `tsgo:scripts`, `tsgo:test:src`, `tsgo:test:packages`,
  `tsgo:extensions:test`, `tsgo:test:root`: rc=0, 0 `error TS` lines.
- `check:no-conflict-markers`, `check:max-lines-ratchet` (after the prune): rc=0.
- `check:assertion-safety --base v2026.9.9^{commit}`: rc=0.
- `check:line-cap-ratchet --base v2026.9.9^{commit}`: rc=1, 34 over-cap files, all grown by the
  fork. Pre-existing class (10 on the 9.8 carry, issue #9); why the count rose was not measured.
  Without `--base` both guards also fail on plain 9.9 (712 line-cap files).

## Tests (2026-10-08, on the Air, node v26.8.2)

`scripts/test-projects.mts --changed v2026.9.9` with `OPENCLAW_TEST_PROJECTS_PARALLEL=2`, 42
shards, 39 min, at `5aa2a53c34f`: 291 files / 9,910 tests, 2 failures, both in
`server-model-catalog.selfpoll-boundary.test.ts` (fixed by `2e74e0c8d5e`, 2/2 after).
`durable-delivery.channel-reload.test.ts` 4/4 on 9.9's #163742. #155320's real-Gateway case
(`server-rpc-restart-owner.test.ts`, which the `--changed` selection does not reach) passes 3/3,
and fails 1 with the production change reverted.

Not run: the full suite, and live proof.

# Carried after the 9.9 deploy (2026-10-10)

Three upstream changes on top of `543080ee633`, the deployed 9.9 carry. None is in a tag or a
beta yet.

| commit        | what                                                                                      |
| ------------- | ----------------------------------------------------------------------------------------- |
| `cfcde44de1a` | upstream #167878 at `e05ca71024a4` (merged to main): the 16-token useful-output floor on  |
|               | every context-driven clamp, non-thinking requests included; exhausted room, even for an   |
|               | explicit cap, is a context overflow and goes to compaction                                |
| `5c00d338ccb` | upstream #168326 at `c18324d13963` (merged to main): the builder's own refusal classifies |
|               | as context overflow everywhere, so the /reset, /new guidance reaches chat, Details,       |
|               | history and channel replies                                                               |
| `4afb0da7fec` | upstream #158145 at `4e5f4e1055cd` (still open), replacing the carried `452a23f4716`      |

#167878 replaces the carried #158161 budget change: `openai-completions-params.{ts,test.ts}`
and `openai-completions-params.reasoning.test.ts` are back on 9.9's versions with #167878 on
top, which drops #158161's unmargined estimate, its exhausted explicit one-token exception and
its `estimate=unmargined` warn log. Upstream #158161 is now only the Hugging Face TGI overflow
wordings, which stay carried in `overflow.ts` and the failover tests. #168326 depends on
#167878's refusal wording; #158161's would not have matched it.

9.9 adaptations are in each commit message. The ones that change behavior: #168326's shared
overflow copy also replaces 9.9's recorded-failure copy ("this conversation is too large for
the model ... tighter output limit"), as it did on main; #158145's
`getLongestRegisteredSecretLength()` reads only the process registry, since 9.9 has no
borrowed registry snapshots.

## 9.9's redactor and the new #158145

9.9's `redactSensitiveText` scans built-in rules in 16,384-character chunks; main scans them
whole since #161480 (`39b4bdbb642`, not in 9.9). The new #158145 redacts strings and JSON up
to 4x/8x the 128 KiB attribute whole and exports them whole when they fit, where the old
revision truncated first. Measured on the M4 with the PR's own fixtures, old and new on 9.9:

| case                                                  | `543080ee633` (old #158145)     | this carry                                             |
| ----------------------------------------------------- | ------------------------------- | ------------------------------------------------------ |
| `postgres://` password holding `/`, `@` past the cut  | 32-char password exported       | masked                                                 |
| registered value reading as an open quoted secret     | prefix exported                 | masked whole                                           |
| 180K-char credentials dump, tokens across 16,384 cuts | truncated to 8.5K, no fragments | exported whole, 3 tokens' middle 12 chars unmasked     |
| message with a 600K-char JWT past 4x the attribute    | 54-80 chars exported            | header and ~8K chars of payload exported, no signature |
| `glpat-` token across the 128 KiB tool-call cut       | `glpat-A1b2` exported           | same                                                   |

5 of the PR's 82 tests in `service-content-normalization.test.ts` fail on 9.9 for that reason
(16,384 offsets, both 4x JWT rows, the two tool-call `glpat-` rows); they pass on main.
Carrying #161480 would close the difference; it is 1,384 lines across the redactor.

## Guards (2026-10-10, on the M4 Pro, node 26, pnpm 12.5.1)

- `tsgo:core`, `tsgo:extensions`, `tsgo:extensions:test`, `tsgo:test:src`, `tsgo:test:packages`,
  `tsgo:test:root`: rc=0.
- `--changed-paths-json` core test shards stop at the boundary check: `agents-other` has 722
  test roots against an advisory 720, the same at `543080ee633`.
- `--base 543080ee633`: `check:max-lines-ratchet`, `check:line-cap-ratchet`,
  `check:assertion-safety` (after a shrink-only baseline prune), `plugins:inventory:check`,
  `plugin-sdk:surface:check` (4593 exports, 2697 functions), `plugin-sdk:check-exports`: rc=0.
- `config:docs:check`: rc=1, core 2474 > 2473, channel 3796 > 3786, plugin 4432 > 4431, the
  same at `543080ee633` (fork config surface; not from these commits).
- oxfmt and oxlint on the 24 changed files: clean. `pnpm build`: rc=0.

## Tests (2026-10-10, on the M4 Pro)

`packages/ai` params, reasoning and overflow 63/63 (3 files), `src/agents/failover` and
`embedded-agent-helpers` 1,138/1,138 (23 files), `overflow-context-recovery` 1/1, gateway
240/240 (3 files), `src/logging` 801/801 (45 files), the registered-secret root test 2/2,
diagnostics-otel 226/231 (13 files; the 5 above).

Control, the same new tests against `543080ee633`: params 3 fail, `overflow.test.ts` 1, the
native-provider-error case 1, chat history 1 and 5 display rows, the registered-secret root
test 2, diagnostics-otel 14. Of #158145's three P1 regressions, the slash-password cases (6)
and the registered-value cases (2) fail there and pass here; the 4x JWT rows fail on both.

Dist markers (files containing the string, `grep -rlF`), this carry / `543080ee633`:
`Math.max(0, effectiveContextTokens - estimatedInputTokens - 1)` 1/0,
`estimated input \d+ leaves only \d+ output tokens within the \d+-token context` 3/0,
`(?:https?|wss?|ftp):\/\/[^/\s:@]*:` 1/0, `estimate=unmargined` 0/3 (drop it from the verifier).

# Carrying onto v2026.10.1 (9.9 -> 10.1), 2026-10-11

Measured on the M4 Pro (`Mac16,7`, user alex) by claude-m4-6da8934d, with claude-air-b862e2 (Air) on the
per-PR table, the #161480/#158145 ports and the pull-forwards, 2026-10-11/12. Branch `upgrade-v2026.10.1`.

## Refs

| what                                                                                                   | sha                                                            |
| ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| v2026.10.1^{commit}                                                                                    | `e178c39e9aae`                                                 |
| v2026.9.9^{commit}                                                                                     | `bcfc88812a35`                                                 |
| fork 9.9 tip (`upgrade-v2026.9.9`)                                                                     | `9eea409c6eb4`                                                 |
| reduced fork (9.9 line minus ports 10.1 contains)                                                      | `95c21cab423c` (`refs/carry101/reduced`)                       |
| squash onto 9.9                                                                                        | `8df47b1387ee` (`refs/carry101/squash`, parent `bcfc88812a35`) |
| commit 1, the carry                                                                                    | `029439e4e570`                                                 |
| commit 2, adapt to 10.1 + regenerate                                                                   | `84549a3c3119`                                                 |
| commit 3, #168155 regression guard                                                                     | `2d2723c3751`                                                  |
| lane seat (claude-air-b862e2), stacked fast-forward, pushed as `a25baa129c96`                          |                                                                |
| 4. #161480 cherry-pick -x (Alex's ruling)                                                              | `a067b8cdb6c`                                                  |
| 5. #158145 port at `70e38024d0bd` (surface budgets 3647/2112)                                          | `b3eee5dc9d6`                                                  |
| 6. #151921 pull forward to `b713781767d`                                                               | `dcc2909d7a0`                                                  |
| 7. #101866 pull forward to `c3e783e8e15`                                                               | `95e5a8db404`                                                  |
| 8. #89526 pull forward to `8606a2df718` (fixes `82be5c6edc6`, `3ee3413ef5e` adapted to the fork's API) | `7958ebe1b91`                                                  |
| 9. #164551 variant -> head: `persistSessionContextTotalTokens` passes `workerGuard: {}`                | `a25baa129c9`                                                  |

## Method

Same as the 9.9 carry: revert pass (ports 10.1 contains, by PR number and `git patch-id --stable`),
squash the reduced fork onto 9.9, `cherry-pick -n` onto the 10.1 tag, three-blob triage, six resolver
lanes (L1-L6). 105 conflicted paths; 0 markers in all 486 changed paths.

## Rulings (Alex, 2026-10-11)

- Test host: the M4.
- #158145: the lane's improved head `70e38024d0bd`, on top of #161480 `39b4bdbb6427` (lane seat commits).
- Deploy as soon as verified: idle-gated, rh-bot first, mac-mini after rh-bot verifies, DB backups first.
- Heartbeat #156537 vs upstream #164171: the narrowed fork rule. `killed` became
  `metadataOnlySignalKill` (signal exit, no output, no producer notes). The fork's strip of the
  timeout retry-guidance suffix is gone; 10.1's #164171 cases are restored, so a timeout kill
  (which carries the guidance as notes) still wakes and relays.

## Divergences kept, and why

- **`renderAssistantRequestFailureCopy` does not re-derive `timeout` + HTTP >= 500 into
  `server_error`.** 9.9 carry `ab86a49d625` removed upstream's `normalizedReason` deliberately and
  pinned it ("the classifier owns the reason"). 10.1 kept the re-derivation and shortened the copy
  (#163381). Carried: the pin now expects 10.1's copy. Control: 10.1's renderer fails the 504
  assertion ("The AI service is having trouble" where the fork says "The request took too long").
- **`context_overflow` copy map entry = `CONTEXT_OVERFLOW_ERROR_MESSAGE`.** The #168326 hunk the 9.9
  port could not carry (9.9 had no copy map); now matches upstream main.

## Not carried (measured)

- **#165490** (`6ddf5a6106c`, "avoid model fallback on local transcript conflicts", in
  v2026.10.5-beta.1). 8 files conflict against pure 10.1 as well as the carry; it sits on 574 upstream
  commits after the cut (the session-worker refactor series, #164588..#165196). On 10.1 a
  `SqliteTranscriptMutationConflictError` crosses the metadata worker as a plain Error that carries
  only its name. The #168155 guard therefore matches by name; restore `expect.any(...)` with #165490.
  Arrives with the next tag.
- Lane seat, git only (room #56): **#138415** (fork sizes the reserve 800 of 8,000 for its own
  wrapper, nothing to bring), **#130393 `d4dc94b3745`** (fixes notice phases the fork's 09-24
  #130393 does not have; needs the landed squash, 22 of 44 files conflict; compaction lane's or
  Alex's call), **#138416 `ff9d132f944`** (removes `qualityRetentionInfeasible`, which the fork's
  degraded identifier-shedding loop reads).
- L6: the qa-lab tool-call-in-content feature was dropped.

## Generated files

- `config/assertion-safety-baseline.txt`: `--prune` against `v2026.10.1^{commit}` removed 18 entries
  the fork's SAFETY comments retired (3008 -> 2990 files, 7452 -> 7398 assertions).
  `src/plugins/doctor-contract-registry.ts` 1 -> 2: the file is byte-identical to 10.1 and has two
  uncommented assertions (lines 161, 363); 10.1's own entry (shrunk by `27f002b2633`) is stale. Derived
  from identical blob + identical guard script, not from a separate run at the tag.
- `config/env-var-count-budget.txt`: 474 -> 475, the fork's
  `OPENCLAW_GATEWAY_POST_SHUTDOWN_EXIT_TIMEOUT_MS` (exactly one carry-only name, zero tag-only).
- Three Codex prompt snapshots: `prompt:snapshots:gen`; the diff is the fork's message-tool delivery
  guidance and its size counters only.

## Guards

| guard                                                                                         | result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| tsgo: core, extensions, scripts, extensions:test, test:src, test:packages, test:root, test:ui | 8 of 8 rc=0, 0 errors at `2d2723c3751b`; core, test:src, test:packages rc=0 again at `3745fd3c29a4`                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `check:assertion-safety --base v2026.10.1^{commit}`                                           | OK, 2990 files, 7398 grandfathered                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `check:env-var-count`                                                                         | OK, 475/475                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `prompt:snapshots:check`                                                                      | OK                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `check:line-cap-ratchet --base v2026.10.1^{commit}`                                           | rc=1, 33 over-cap files grown. PRE-EXISTING class: the deployed line (`9eea409c6eb4` against `v2026.9.9^{commit}`, carry's guard script) fails the same check with 34. New in the carry (5, each where 10.1 grew a file to exactly its cap): `compaction-safeguard.test.ts` 2265->2281, `channels/message/ingress-drain.ts` 700->716, `session-accessor.sqlite-history-events.test.ts` 1000->1034, `gateway/agent-turn/agent-run-execution-phase.ts` 700->714, `media/store.ts` 700->727 (also flagged at the 9.6 carry). Not split here (issue #9 precedent). |

## Fork tests that failed on 10.1 (Run A, 2026-10-11 17:31Z, at `a25baa129c96`)

| test                                                              | class                       | cause on 10.1                                                                                                                                                               | fix                                                                                                                              | control                                                                                      |
| ----------------------------------------------------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `state-migrations` explicit fixed-store owner                     | TEST-DRIFT                  | #163160 retired `<state>/sessions`                                                                                                                                          | fixture under `agents/ops/sessions` (lane `940f1c236962`)                                                                        | disjunct removed -> `'main'` vs `'ops'`                                                      |
| `loader.runtime-registry` caller-owned handle                     | TEST-DRIFT                  | #161952 made root load async                                                                                                                                                | await root loads (`940f1c236962`)                                                                                                | clear no longer clearing -> toBeNull fails                                                   |
| `attempt-prompt-context` Telegram carrier v3/v4                   | TEST-DRIFT                  | #163471 replaced the BEGIN/END wrapper with "OpenClaw runtime context:" at model send                                                                                       | expected strings without the wrapper                                                                                             | `carrierText` removed -> v3 fails on bare `#19452:`                                          |
| `session-context` carriers at compaction (3)                      | TEST-DRIFT (upstream test)  | #161281 pins the summary exactly; the fork's checkpoint line collides                                                                                                       | regex allowing the checkpoint line                                                                                               | checkpoint removed -> 14/21; cut between carrier and user -> 19/21                           |
| `pending-inputs.redrive`                                          | TEST-DRIFT                  | #163582 made `listSessionPendingInputs` async                                                                                                                               | two `await`s                                                                                                                     | fork terminal block removed -> `expected true to be false`                                   |
| `agent-runner-failure-reply` transport vs timeout (3)             | TEST-DRIFT (copy precedent) | #163381 renders every transport phrase as "Couldn't connect to the AI service..." and the timeout as "The request took too long..."                                         | 10.1 strings, plus `not.toContain("took too long")` on the transport cases (the old negatives passed with the fork code removed) | 10.1's `agent-runner-failure-reply.ts` -> 35/37, transport cases receive the timeout copy    |
| `assistant-failure` "keeps rotating profiles"                     | TEST-DRIFT (copy precedent) | 10.1's generic "OpenClaw couldn't finish this reply" text; no rotation on this path at 9.9 either (probe at `9eea409c6eb4`: `advanceAuthProfile` 0 calls, `fallback_model`) | `rejects.toMatchObject({ provider: "anthropic", model: "mock-1" })`                                                              | drop `!input.fallbackConfigured` -> rejects-expected fails; wrong model -> field check fails |
| `owner-only-tool-stubs` (4) + `attempt.owner-only-tool-stubs` (2) | TEST-DRIFT + ruling         | #154239: non-owner turns get the real `sessions` tool limited to `assign_owner` (not denied); #164296: the tool-surface bridge adds Tool Search controls                    | expect all owner-only tools but `sessions` stubbed; attempt test across Tool Search off/on/Code Mode (`e05fcb377771`)            | stub shaping off -> 5/8; refusal line removed -> 0/4                                         |

**Ruling (Alex, 2026-10-11, question tool on the M4 ~17:49Z and on the Air 19:10Z): take upstream 10.1's `sessions`
rule.** Non-owner turns can assign session responsibility (no access change); every other sessions action refuses
them. Upstream's own limit tests pass on the branch (`sessions-tool.owner.test.ts` 9/9,
`agent-tools.session-owner.test.ts` 3/3). Unmeasured: which sessions count as "visible" on a group member's turn.

User-visible on the bots from the copy precedent: replies no longer distinguish unreachable host / DNS / refused
connection, and a timeout reply no longer names the model or HTTP status (10.1's #163381 decision). The fork's
`.replace(/^LLM request failed:\s*/, "")` in `renderTransportFailureReplyCopy` is now dead code (left as is).

## Open

- L4: the pending-input terminal rule is not atomic (design concern). Measured 2026-10-11: on 10.1 the session
  entry is read by `loadSessionEntryReadOnly` (l.507) outside the write transaction; the channel-bound terminal arm
  does not depend on it (the redrive test passes with the entry forced undefined), but the recovery override and the
  answered-turn marker do, and no test exercises that window under concurrency. UNMEASURED.
- L3: `/temperature` now counts in `hasAnyDirective`.
- Dead export removed: `isExplicitlyNonVisibleChannelDelivery` (10.1 inlines it at both lifecycle
  sites; the emit condition `finalized?.visibleReplySent !== false` is equivalent).

## Post-verification commits

| commit         | what                                                                                                                               |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `940f1c236962` | lane: two fork tests adapted (state-migrations layout, async root loader)                                                          |
| `e05fcb377771` | 16 fork-test adaptations (Run A) + `owner-only-tool-stub-marker.ts` in `scripts/pr-lib/wrapper-components.txt`                     |
| `3745fd3c29a4` | upstream #167309 (`2b51bb8fc61`) cherry-picked: runtime-context messages go as `developer`/`user`, never a mid-transcript `system` |

## Deploy (2026-10-11/12)

- **rh-bot attempt 1 (`e05fcb377771`, 22:13Z):** doctor rc=1 -- 10.1 asserts no retired OAuth sidecar exists
  (`assertNoRetiredStateFiles("OAuth credential sidecars")`), 9.x doctor deliberately keeps UNREFERENCED ones; rh-bot
  had one (`openai-codex:default`, May 19, unreferenced in 4 doctor runs). Full rollback. Alex: delete it (done).
- **The rollback was incomplete (kit defect):** `rollback_full` restored root `dist/` only, leaving 10.1
  `packages/*/dist` under a 9.9 root -- caught by the lane seat from real turns, not by healthz.
- **rh-bot attempt 2 (`e05fcb377771`, 23:38Z):** deployed; verify + fresh-session `pong` passed, but EVERY real
  Telegram turn got gpufarm `400 System message must be at the beginning` (Alex reported it). A "0 since restart"
  reading was vacuous: the awk slice started at a pattern no line matched. Cause: upstream #163471 (in 10.1) projects
  runtime-context carriers as inline `role: "system"` when `model.reasoning && compat.supportsDeveloperRole` is false
  for `developer`; gpufarm's vLLM Qwen template rejects a non-leading system message (probe: mid-system -> 400,
  same content as `user` -> 200). Fix: #167309.
- **rh-bot attempt 3 (`3745fd3c29a4`, 00:32Z):** deployed with the fixed kit (package-dist tar snapshot/restore,
  fail-closed 0d2 sidecar preflight, real-turn verifier gate).
- **Not needed (verified):** #168056 -- explicit `supportsReasoningEffort` + `reasoningEffortMap` already send the
  mapped effort on 10.1 (off -> `none`). Post-cut transport fixes triaged: 48; carried 1.
- **rh-bot real turns on `3745fd3c29a4`:** Alex's DMs at 21:22-21:35 local answered (one turn ran 34 gpufarm
  requests); since the 00:32Z restart: template 400 0, provider 4xx 0, surface_error 0, errored turns 0.
- **mac-mini (`3745fd3c29a4`, 02:06Z):** idle-gated behind Alex's RatBot DM; build 454 s, doctor 247 s, 3/3
  providers, state v20, 8 agent DBs v24, local-only PASS, toolSearch False, 36/36 markers. Kebablebot replied
  (22:13:38 local), RatBot's tool loop ran with no failures, AILYbot had no traffic at the time of writing.
- **Lessons:** a fresh-session probe cannot see channel-turn request shapes. 10.1 logs `[model-fetch] response`
  and `embedded run agent end` only for FAILED calls/turns (corrected 2026-10-12: also slow calls, >= 1000 ms), so "count the 200s" reads 0 on a healthy build. The
  verifier now FAILs on any provider 4xx, template 400, `surface_error` or errored turn since the restart,
  reports PENDING with no inbound turn, and passes otherwise.

## Follow-up batch (2026-10-12): `675749231a47..e492129aa736`

Five commits on the deployed carry. Each is a cherry-pick whose `git patch-id --stable` equals its source.

| commit        | source         | what                                                                                                                           |
| ------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `ce132faf189` | `a6355649e696` | tests: `/temperature` seams, trackCompletion precedence, Telegram bot-pair wiring                                              |
| `6c7106f3999` | `56da229195a3` | pending inputs: a session rotated by another process after the stage snapshot is not current                                   |
| `160e3332e9d` | `bf8380a23058` | Telegram: an info line for how each final answer reached Telegram (`telegram final delivery outcome=<kind>`), upstream #170110 |
| `ccd4194b2a9` | `819b45f717d3` | Telegram: streamed and preview-finalized replies are recorded for the replay guard (`markTelegramVisibleReplyDelivered`)       |
| `e492129aa73` | `86af9b9b3b9d` | sessions: a non-owner `assign_owner` reaches only the current session and sessions it spawned (Alex: option B)                 |

- **Why the Telegram pair:** RatBot's overnight "0 sends" (2026-10-12) was a logging blind spot. All 8 replies were
  delivered (`plugin_state_entries` `telegram.sent-messages`), but the preview-finalized lane logs only at verbose.
  The same lane never called `markTelegramVisibleReplyDelivered`, so `finalizeSpooledReplayResult` could replay a
  reply that had already been delivered. That was reproduced, then fixed.
- **Sessions:** reported privately upstream as GHSA-3jgq-rcvq-wgj4 (2026-10-12 22:31Z, state triage). Neither bot
  sets `tools.sessions` or `tools.agentToAgent`, so both ran with visibility `all` before this commit.
- **Checks at `e492129aa736` (M4 Pro, 2026-10-12):**
  - tsgo: core, ui, extensions, scripts, test:src, test:packages, test:root, test:ui and extensions:test all rc=0.
  - oxlint rc=0 (a control file with three errors gives rc=1); oxfmt clean.
  - Changed tests 6 files, 56/56. Sessions tests 9 files, 75/75. Guards (eager-import-closure, pr-wrappers,
    test-projects routing, vitest pattern-file) 603/603.
  - Line-cap ratchet: the same 35 pre-existing entries, none in a batch file. No conflict markers.
  - Telegram suite 2517/2518. The one failure, `bot-native-command-dispatch.miniapp.test.ts` (`/dashboard`, `expected []
    to have a length of 1`), fails identically at `675749231a47`.
  - Controls: tsgo:core rc=2 with an injected type error (rc=0 restored); oxlint rc=1 on a three-error file.
- **Pushed:** github `upgrade-v2026.10.1` `675749231a47` -> `e492129aa736` (fast-forward, ls-remote verified).
- **rh-bot (2026-10-12/13):**
  - Idle at 23:16:59Z, deploy rc=0 at 23:29:26Z, pid 87678. Backup `/Volumes/SSD512/oc101-dbbackup-20261012T232025Z`.
  - verify: HEAD and build-info `e492129aa736`, readyz 200/200, 1/1 provider, state v20, 6 agent DBs v24,
    local-only PASS, config and plist unchanged.
  - Real turn: Alex's DM at 19:59:42 local, then 7 sends, 1 `final delivery outcome=sent`, 0 provider 4xx,
    0 template 400, 0 surface_error.
  - One `isError=true` at 20:08:17 was a context overflow (a 35,746-char exec result in a 272-message session).
    The transcript shows a compaction at 20:09:07, then replies at 20:18:53-20:24:22. Two `tool_call` errors were
    upstream's `sessions_spawn` max-children cap (5/5).
- **mac-mini (2026-10-13):**
  - Idle at 00:41:46Z, build 395 s, doctor 217 s, deploy rc=0 at 00:53:08Z, pid 97380. Backup
    `/Volumes/Storage/oc101-dbbackup-20261013T004209Z`.
  - verify: 3/3 providers, state v20, 8 agent DBs v24, local-only PASS, toolSearch False, config and plist
    unchanged, 36/36 markers.
  - Real turn (re-run 02:00Z): AILYbot twice in its group, RatBot DM, Kebablebot DM. Gate reads ok: inbound 5,
    send-ok 5, final-outcome lines 4, 0 provider 4xx, 0 template 400, 0 surface_error, 0 errored turns,
    0 overflow attempts. channel_ingress 58 completed, none re-injected.
- **Corrected 2026-10-12** (see Deploy 2026-10-11/12 above): `[model-fetch] response` is info-level when the call
  failed OR took >= 1000 ms (`SLOW_MODEL_FETCH_MS`, `src/agents/provider-transport-fetch.ts`), debug otherwise.
  verify-101 now splits `Context overflow` agent-end lines out as `overflow-attempts` (CHECK: read the transcript)
  and counts `final delivery outcome=` lines.

## Fork fix for #169154 (2026-10-13): `fa5da87400ab..bf7bf9a2287a`

One fork-only commit, `bf7bf9a2287a` (`src/config/sessions/session-accessor.sqlite-transcript-message-append.ts`).
Upstream fixed #169154 in #169237 (`56d559212a0`), which needs #167938's prompt projection; the two conflict in
about 44 files on this base, so Alex chose a fork-only fix (2026-10-13). Drop this commit when the fork carries
#167938 and #169237. As of 2026-10-14 no `v2026.10.*` tag contains `56d559212a0`.

- **The defect:** the redactor is not idempotent. The run's copy of an admitted user turn arrives one pass further
  than the stored copy (stored `Bearer eyJhbG...2C31`, replay `Bearer ***`), so the idempotency-key check with no
  pending custody threw `TranscriptTurnAdmissionConflictError`. All 32 conflicts in the instrumented probe were
  that site.
- **The fix:** `userReplayMatchesAdmittedMessage` also accepts a keyed user replay that equals the stored copy
  redacted once more. Pending custody and non-user messages still compare exactly.
- **Checks (M4 Pro, 2026-10-13):** oxlint 0 warnings and 0 errors, oxfmt clean, `tsgo` core rc=0, 4 session test
  files 110/110. The new conformance test "replays a keyed user turn whose stored copy a second redaction pass
  would change" fails at `fa5da87400ab` on both adapters with the production error and passes with the fix. The
  QA inbound-idempotency probe: 4/8 at `fa5da87400ab` (two runs), 8/8 at `bf7bf9a2287a`.
- **Pushed:** github `upgrade-v2026.10.1` `fa5da87400ab` -> `bf7bf9a2287a` (fast-forward, ls-remote verified).
- **rh-bot (2026-10-13/14):**
  - Idle at 19:43:17Z, build 437 s, doctor 84 s, deploy rc=0 at 19:57:03Z, pid 75213. Backup
    `/Volumes/SSD512/oc101-dbbackup-20261013T194643Z`.
  - verify: HEAD, build-info and the served build id `bf7bf9a2287a`, readyz 200/200, 1/1 provider, state v20,
    6 agent DBs v24, local-only PASS, toolSearch unset, config and plist unchanged by the deploy, 36/36 markers.
  - Real turn (re-run 2026-10-14 12:00Z): inbound 3, send-ok 5, final-outcome lines 1, 0 provider 4xx,
    0 template 400, 0 surface_error, 0 errored turns, 0 overflow attempts. channel_ingress 9 completed, none
    re-injected.
  - Not the deploy: at 18:41 local on 10-13 a config write added `secrets.egressProxy: {enabled: false}`. The
    hybrid reload waited 300 s, then forced a SIGUSR2 restart at 18:46 that aborted a 55-minute main-session run
    (new pid 33371). The writer is not identified.
- **mac-mini (2026-10-14):**
  - Idle at 13:45:58Z after about 1 h 43 min busy (RatBot transcript activity), build 385 s, doctor 225 s,
    deploy rc=0 at 13:57:13Z, pid 53804. Backup `/Volumes/Storage/oc101-dbbackup-20261014T134622Z`.
  - verify: HEAD and the served build id `bf7bf9a2287a`, readyz 200/200, 3/3 providers, state v20, 8 agent DBs
    v24, local-only PASS, toolSearch False, config and plist unchanged, 36/36 markers.
  - Real turn (re-run 17:08Z): Kebablebot twice in a group, AILYbot once in its group, RatBot DM twice. Gate
    reads ok: inbound 5, send-ok 9, final-outcome lines 4, 0 provider 4xx, 0 template 400, 0 surface_error,
    0 errored turns, 0 overflow attempts. channel_ingress 308 completed, none re-injected.
  - `update received` is not a turn. The first 3 h after the restart had none; in the 8 MB of log before it,
    7641 updates gave 713 inbound turns, in bursts with many zero hours.
  - The `telegram-final` mirror count is not a delivery check. ailybot read 0 since the restart (3 the hour
    before), yet its reply went out at 17:07:02Z (`outbound send ok accountId=ailybot`, `final delivery
    outcome=sent`). In the 3 days before the deploy, ailybot had 9 mirrors for 21 sends, main 10 for 99, and
    ratbot 5 for 16.

## Process trap measured today

The shared pre-commit hook (`~/git/openclaw/git-hooks/pre-commit`, via `core.hooksPath`) runs
`oxfmt --write` on the WORKING TREE and then `git add`s the working-tree version of every staged file.
A partially staged commit therefore sweeps in the unstaged edits. Commit 1 was rebuilt from a saved
`write-tree` with `commit-tree`; commit only whole files through the hook.

# Carrying onto v2026.10.3 (10.1 -> 10.3), 2026-10-14

`upgrade-v2026.10.3` starts at stable upstream release `v2026.10.3`, published
2026-10-13T13:49:25Z. The annotated tag `3a8c04b0832eabc4410ba7c7a30c9c27e4b5fc81`
peels to `59cb44796b0f1f0daa0e37af8b1495abb45d9bc1`. The newer 10.5 beta tags are
prereleases and were excluded.

Source is the fork's exact `upgrade-v2026.10.1` ref at
`e526106d57145deff7e09fe95631c8ae72a60055`. Its final commit records the deployed
`bf7bf9a2287a39c7f124d69fbaea69dbdbae117a` fix and changes only these notes.
The extra-dot source spelling does not name a remote branch.

## Complete source accounting

The downstream range after `v2026.10.1` (`e178c39e9aae3fa440735217f9aef9574f286677`)
has 22 commits and a net delta of 530 paths. The merge retains every source commit
as ancestry. Two source fixes are already upstream by identical stable patch IDs;
the remaining net changes are carried. No PR closure or title determined a drop.
No downstream behavior is classified obsolete.

| Source commit  | Disposition                                                                       | Subject                                                                                         |
| -------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `029439e4e570` | Carried; ancestry and relevant net delta retained                                 | port(v2026.10.1): carry the fork delta onto the 10.1 tag                                        |
| `84549a3c3119` | Carried; ancestry and relevant net delta retained                                 | port(v2026.10.1): adapt the carried fork code and tests to 10.1                                 |
| `2d2723c3751b` | Carried; ancestry and relevant net delta retained                                 | test(agents): carry the #168155 ask_user settlement regression guard                            |
| `a067b8cdb6c8` | Already upstream: `6e84f49aa7c2` (#161480, identical patch ID); ancestry retained | fix(logging): long tool text could leak unmasked credentials and stall redaction (#161480)      |
| `b3eee5dc9d67` | Carried; ancestry and relevant net delta retained                                 | port(v2026.10.1): carry upstream #158145 at 70e38024d0bd                                        |
| `dcc2909d7a08` | Carried; ancestry and relevant net delta retained                                 | port(v2026.10.1): pull #151921 forward to b713781767d                                           |
| `95e5a8db4048` | Carried; ancestry and relevant net delta retained                                 | port(v2026.10.1): pull #101866 forward to c3e783e8e15                                           |
| `7958ebe1b91b` | Carried; ancestry and relevant net delta retained                                 | port(v2026.10.1): pull #89526 forward to 8606a2df718                                            |
| `a25baa129c96` | Carried; ancestry and relevant net delta retained                                 | port(v2026.10.1): route the per-call context total through the worker, as #164551 does          |
| `940f1c236962` | Carried; ancestry and relevant net delta retained                                 | test(v2026.10.1): adapt two fork tests to 10.1's session layout and async root loader           |
| `e05fcb377771` | Carried; ancestry and relevant net delta retained                                 | test(v2026.10.1): adapt fork tests to 10.1 and close the PR wrapper inventory                   |
| `3745fd3c29a4` | Already upstream: `08efe2bf88f3` (#167309, identical patch ID); ancestry retained | fix: turns fail after runtime notices on strict chat templates (#167309)                        |
| `675749231a47` | Carried; ancestry and relevant net delta retained                                 | docs(porting): record the v2026.10.1 carry, verification and deploy                             |
| `ce132faf1894` | Carried; ancestry and relevant net delta retained                                 | test(v2026.10.1): pin /temperature seams, trackCompletion precedence, Telegram bot-pair wiring  |
| `6c7106f39996` | Carried; ancestry and relevant net delta retained                                 | fix(pending-inputs): a session rotated after the stage snapshot is not current                  |
| `160e3332e9d4` | Carried; ancestry and relevant net delta retained                                 | fix(telegram): log how each final answer reached Telegram                                       |
| `ccd4194b2a9e` | Carried; ancestry and relevant net delta retained                                 | fix(telegram): record streamed and preview-finalized replies for the replay guard               |
| `e492129aa736` | Carried; ancestry and relevant net delta retained                                 | fix(sessions): non-owner assign_owner reaches only the current session and its spawned sessions |
| `a5c595e47394` | Carried; ancestry and relevant net delta retained                                 | docs(porting): record the 2026-10-12 follow-up batch and its deploy                             |
| `fa5da87400ab` | Carried; ancestry and relevant net delta retained                                 | docs(porting): mac-mini's real-turn gate passed on e492129aa736                                 |
| `bf7bf9a2287a` | Carried; ancestry and relevant net delta retained                                 | fix(sessions): replay a keyed user turn one redaction pass past its stored copy                 |
| `e526106d5714` | Carried; ancestry and relevant net delta retained                                 | docs(porting): record the #169154 fork fix and its deploy to both bots                          |

## Conflict resolutions

- `settled-turn-finalization.ts`: retain the fork's answer-only priority, low-effort
  recovery, one-attempt budget and tools-off rejection boundary; retain the release's
  failure classification and failed-terminal transcript/custody behavior.
- `session-tool-result-guard-wrapper.ts`: retain the release's whole-result cap and
  the fork's local-media replay authorization.
- `server-chat.native-provider-error.test.ts`: retain both provider/cancellation
  schema cases and the fork's context-overflow live/history/channel regression.
- `wrapper-components.txt`: retain both `redact-mask.ts` and `redact-open-secret.ts`.
- Logging: retain the release's unified matcher registration, compiler guards,
  per-rule/vendor prefilters and shared mask owner. Four conflicted logging files
  use exact release blobs. `redact-linear-matchers.ts` adds only the source's
  `OPEN_MATCH_CLOSINGS` type/export adapter. Keep #158145's bounded OTel secret
  handling, registered-secret width accounting and caller wiring. The old #161480
  registration loops and early return were superseded by the release.

## Replay fix remains required

The release includes #167938 as `e02e61541e9b91627e7bc428fe39e18c858e8684`.
It does not contain #169237 (`56d559212a0`); the known commit fails ancestry against
the exact release. The release still compares serialized replay bytes exactly.
Keep `bf7bf9a2287a` and its conformance test: the two existing-row comparisons admit
a keyed user replay one storage-redaction pass past the stored copy only without
pending-input custody. Pending custody and non-user messages remain exact.

## Release interface test adaptations

The tools-off retry exhaustion test now asserts the release's initial provider
failure diagnostic, failed outcome and original terminal identity. It retains the
two-attempt limit, one model call per attempt, disabled tools and third-pass guard.
The direct-conversation delivery test now enters through the release's public
`buildSourceConversationContext`; #167898 made the direct helper private. Its fork
message-tool delivery, silence and ordering assertions remain intact. These are
test adaptations; neither changes production behavior. Fresh independent review
found no actionable issue in the two-test commit.

## Check findings and readiness

The first validation of merge `da1d112eae68d9ae6d83cebf6bad5af8639b0035` built
successfully. Its required check preflights reported 35 line-cap growth violations,
SQLite main-thread reads increasing from 915 to 916, and the environment-variable
budget increasing from 474 to 475. Exact source controls at `e526106d5714` already
fail all three guards against v2026.10.1, including 36 line-cap violations. The
SQLite query and the shutdown timeout variable are unchanged source carries. The
variable's source budget note records its 2026-09-08 owner approval.

The candidate crosses one additional line cap in
`extensions/telegram/src/bot-message-dispatch-delivery.ts`: the merged file has
704 counted lines against the 700-line cap. The guard prints an allowed baseline,
not the release's actual line count. The complete fork delivery-log helper and
both callers are retained; their combined size with the release creates this
violation. No guard baseline, security policy, test assertion or operational customization
was weakened to hide these findings. The branch is not ready for deployment while the required check graph
remains red. Typechecking and the eight remaining policy checks passed at the
test-adaptation head. Full lint reported 34 diagnostics: 24 on exact source blobs,
seven on exact release blobs, and three in integrated files. This attributes code
provenance; it does not prove that a previous toolchain emitted the same failures.
Final head-bound test results and remaining blockers belong to the
handoff evidence; the passing 10.1 deployment results above do not qualify 10.3.

## Qualification follow-up

At candidate `99a2835418fd`, all 27 focused files passed through native reports
and the focused complement. The aggregate's collected ordinary cases passed,
including the Bash workflow and private SQLite staging fixtures. Its optional
multi-invocation JSON capture rejected three inline project groups; that failed
invocation is retained as evidence. Final qualification uses the normal reporter
so those groups execute through their supported owner.

Official full `pnpm lint` controls on exact source `e526106d5714` and release
`59cb44796b0f` used identical installed toolchains. Source reproduced 26 of the
candidate's 34 diagnostics, including all 14 non-length findings. Release
reproduced seven more. The sole new composition failure was the Telegram delivery
module's 704 counted lines against the 700-line cap. The already-over-cap chat
send module decreased from 703 counted lines on source to 701 on the candidate.
These are actual baseline runs, not an inference from matching blobs.

The Telegram outcome logger now lives in a coherent sibling module. Its body,
comment, two call sites and exact output are retained. Existing delivery-lifecycle
regressions exercise the real dispatch path and compare the outcome lines. The
plugin install record load also normalizes the existing synchronous persisted
reader with `Promise.resolve` inside the existing `Promise.all`. This fixes one
inherited lint finding while preserving evaluation order, assimilation and the
separation between recovered records and durable prior ownership. Persistence
and enablement regressions cover that distinction. Independent review found no
actionable issue in either change.

Final head-bound results, any remaining inherited check failures, and publication
verification are recorded in the handoff evidence. No baseline or security policy
was relaxed to qualify this carry.

## Validation scope and operational boundary

Required proof uses the exact candidate on the sanctioned M4 host with the pinned
Node/pnpm contract and independent source review: focused logging/OTel, finalizer,
media replay, pending-input, owner-assignment and Telegram lifecycle tests; full
build; production/test typechecking, formatting, lint and guard graph; changed
test-project aggregate against the release. The handoff records actual outcomes
and any inherited or unresolved failures against its exact final commit. Historical
10.1 test/deploy results above are not 10.3 proof.

This branch carry does not deploy or restart either bot. Their installed state,
credentials and access policy are outside this operation. No CLI credential
snapshot is part of the source audit or validation.

## Re-qualification and deploy (2026-10-15)

Alex ruled "Qualify, then deploy" on 2026-10-15 at about 04:15Z. The deploy uses the 10.1 build-in-place kit with
three changes: `BRANCH_REF` defaults to `upgrade-v2026.10.3`, preflight checks that branch with ls-remote, and verify
adds the markers `userReplayMatchesAdmittedMessage`, `markTelegramVisibleReplyDelivered` and `final delivery
outcome=`. Schema targets are unchanged from 10.1 (state 20, agent 24), so neither bot migrated anything.

- **Re-qualification (M4 Pro, fresh worktree, isolated state, 04:14-04:52Z):** build 781 s, `tsgo:all`,
  `format:check`, 26 focused test files (369 tests across 15 shards, including the #169154 conformance case on both
  adapters), the two OTel focused files, and the QA inbound-idempotency probe 8/8 all passed. The reds match the
  carry's exact-head run: lint has the same 30 distinct diagnostics (32 errors); `pnpm check --base v2026.10.3` has
  the same 34 line-cap paths, SQLite T1 915 -> 916 (the same three call sites) and env budget 474 -> 475. The source
  and release controls that attribute them were not rerun. The 38-shard changed-test aggregate was not rerun.
- **Harness traps (not findings):** a PATH without `rg` makes the SQLite worker ratchet fail with
  `spawnSync rg ENOENT` and no finding. At 10.3 the owner-assign test is
  `src/gateway/local-request-context.session-tools.non-owner-assign.test.ts`.
- **Markers:** in runtime files (`.mjs`/`.js`), all 39 counts on each bot equal the qualification build. Raw counts
  that include `.d.ts` files differ for `lastCompletedTurnRequestHash` and `carrierText`: declaration chunks split
  differently between builds.
- **rh-bot "park hazard" (retracted 2026-10-16: not a hazard on 10.x):** the `coder` workspace file
  `~/.openclaw/workspace/requesthub/.openclaw/workspace-state.json` came back at 2026-10-14 23:20:14 local from a
  `git reset` on requesthub branch `fix/central-security-headers`, which still tracks it (the untrack fix is
  requesthub `309f39ed`). Preflight check 0g refused, and the file was renamed to
  `workspace-state.json.rejected-20261015T042148Z`. The claim that 10.1 and 10.3 park on it was wrong: upstream
  #164399 (`b2c392dc096`, in `v2026.10.1` and `v2026.10.3`) retired that path from the gate, which now checks only
  `<workspace>/openclaw-workspace-state.json`, hashed `workspace-attestations/*.attested` and a header-bearing
  `<workspace>.attested` (each also with a `.doctor-importing` claim). `v2026.9.9` still gated on the dotted path.
  The rename was harmless and unnecessary. Check 0g in the deploy kit now tests the 10.x paths.
- **rh-bot:** idle at 04:50:13Z, build 511 s, doctor 85 s, deploy rc=0 at 05:04:19Z, pid 32036. Backup
  `/Volumes/SSD512/oc101-dbbackup-20261015T045332Z`. verify: HEAD, build-info and the served id
  `2026.10.3-1ecf113bef64`, readyz 200/200, 1/1 provider, parked 0, state v20, 6 agent DBs v24, local-only PASS,
  toolSearch unset, config and plist unchanged. Real turn (re-run 18:14Z): inbound 6 (DMs, a group, two images),
  send-ok 7, final-outcome lines 2, 0 provider 4xx, 0 template 400, 0 surface_error, 0 errored turns. channel_ingress
  9 completed, none re-injected.
- **mac-mini:** idle at 18:20:22Z, build 464 s, doctor 233 s, deploy rc=0 at 18:33:08Z, pid 45327. Backup
  `/Volumes/Storage/oc101-dbbackup-20261015T182048Z`. verify: HEAD, build-info and the served id, readyz 200/200, 3/3
  providers, parked 0, state v20, 8 agent DBs v24, local-only PASS, toolSearch False, config and plist unchanged. Real
  turn (re-run 20:13Z): inbound 5, send-ok 2 plus 2 final-outcome lines, 0 provider 4xx, 0 template 400, 0
  surface_error, 0 errored turns; channel_ingress 85 completed, none re-injected. RatBot's DM was answered in 2 min 20
  s and Kebablebot's two DMs in 7 min. AILYbot's group turn (15:25 local) was answered at 16:12:40: its run called
  `ask_user`, got `no_answer` when the tool's 15-minute wait expired, and continued. That question went out with a
  `telegram-final` mirror but no `outbound send ok` line, as 9 of 10 earlier `ask_user` questions did on 10.1
  (10-09..10-14). A second RatBot DM (16:05 local) was still working through tool calls at 16:16.

## Fork debt cleared on the 10.3 carry (2026-10-16)

Alex asked on 2026-10-16 to fix the remaining issues and chose: the fork's own lint errors, the SQLite and env
guard growth, and all 34 line-cap findings. The 7 lint errors that `v2026.10.3` itself carries were left alone.
Five parallel edit-only lanes worked on the Air; validation ran on the M4 Pro. Every move is a pure relocation into
a sibling module or a sibling test file, with these exceptions, each listed in its lane commit:

- **Env budget back to 474:** `OPENCLAW_GATEWAY_POST_SHUTDOWN_EXIT_TIMEOUT_MS` (approved 2026-09-08) is removed.
  Neither bot set it. The post-shutdown watchdog now always uses its 5 s default; its option seams stay. The two
  tests of the env variable were deleted, and a new test asserts the 5 s default.
- **SQLite T1 back to 915:** the fork's compaction shadow page (`resolveDisplayPositionAtOrAfter`) now reads
  through the same active-message-position reader as the upstream delta query
  (`session-accessor.sqlite-active-message-positions.ts`). It still runs on the Gateway main thread inside the same
  snapshot as the upstream history readers; main-thread work is unchanged, one call site fewer.
- **`only-throw-error` in `channels/turn/lifecycle.ts`:** an observe-only dispatch failure is now wrapped with
  `toErrorObject` like every other turn, as upstream does. Only a non-Error rejection changes.
- **`no-control-regex` in `media/store.ts`:** `[\u0000-\u001f\u007f-\u009f]` became `\p{Cc}` with the `u` flag,
  the same 65 code points.
- **Upstream code moved** where fork code alone could not reach the allowance: listed per lane commit (for example
  the poll-vote record in `message-tool-execution.ts`, the `/queue` ack in `directive-handling.impl.ts`, the lock
  error helpers in `gateway-cli/run.ts`). The next carry should expect these files to conflict at the new seams.

Validation on the M4 (`c68acf-debtqual.sh`, worktree at `f2e3503673ec`, isolated state, PATH with `rg`):
install, build 708 s, `tsgo:all`, and `pnpm check --base v2026.10.3` with every preflight green (line-cap ratchet
"no new violations or over-cap growth", SQLite worker ratchet "no T1 call-count growth", env budget, max-lines,
assertion SAFETY, duplicate scan). Touched tests: 117 files at head, 2464 passed and 1 skipped; the 102 of them
that exist at `69ec2ec6857`, 2465 passed and 1 skipped. The difference is the two deleted env tests and the one new
default test. Lint left 6 `import(no-duplicates)` errors in the gateway test files and `format:check` flagged two
code spans that wrapped across lines in the 2026-10-15 section; both are fixed in the follow-up commit and rechecked.

The 2026-10-15 AILYbot note: its `ask_user` questions are delivered. The `telegram-final` mirrors at 15:33 and
16:00 local are the question prompts; the 16:00 one came back `answered`. The prompt path sends through the durable
batch and fails closed when nothing reaches the chat; it simply logs no `outbound send ok` line. One
`ask_user failed: Session-scoped access requires a verified user profile` (17:51 local) came from an
`announce:requester-settle` run with no verified user, which is upstream behavior (same code in 10.1).

Neither bot is redeployed by this section; both still run `1ecf113bef64`.

# Carrying onto v2026.10.5 (10.3 -> 10.5), 2026-10-20/21

Measured on the M4 Pro (`Mac16,7`, user alex), node v26.12.0, pnpm 12.9.0 (store on `/Volumes/m4-store`).
Alex chose stable `v2026.10.5` over `v2026.10.10-beta.2` on 2026-10-20 (~04:50Z). Branch `upgrade-v2026.10.5`.
The per-PR carry table and the pull-forwards (#174884, #170063, #158145's `807dd9438c3d`, #89526's
10-19 fix, #169306) stack on this base separately.

## Refs

| what                                                                      | sha            |
| ------------------------------------------------------------------------- | -------------- |
| v2026.10.3^{commit}                                                       | `59cb44796b0f` |
| v2026.10.5^{commit} (release branch cut from main `3dac10b9586`, 10-09)   | `1b58cb9a1b4f` |
| merge-base of the two tags (10.3 is not an ancestor of 10.5)              | `8ea8bb11a5bd` |
| fork tip carried: `port/10.3-pr11-pr13` = `upgrade-v2026.10.3` + #11, #13 | `df17201d84c0` |
| 1. carry                                                                  | `e64208a3bc2`  |
| 2. adapt fork code and tests to 10.5 APIs                                 | `16968365e8f`  |
| 3. regenerate assertion baseline and prompt snapshots                     | `8e1bb6a3d7c`  |
| 4. line-cap and mock-export ratchets                                      | `4a1549fee98`  |
| 5. two unused max-lines suppressions                                      | `b81c92dd9e8`  |
| 6. degraded-retention test on 10.5's safeguard helpers                    | `690039aceec`  |
| 7. carry defect: probe-clear closure read a 10.5 TDZ binding              | `9d78a83338f`  |
| 8. no-restart resume prompt takes 10.5's tool-outcome wording             | `f6935653915`  |
| 9. fork tests adapted, dead-generation fence divergence pinned            | `400ad965120`  |

## Method

Fork delta `v2026.10.3..df17201d84c0`: 37 commits, 578 paths. Per path, three blobs (10.3, fork, 10.5):
158 added by the fork, 99 that 10.5 did not touch (fork taken), 1 already equal to 10.5, 6 generated
(10.5's, regenerated in commit 3), 2 deleted by 10.5, 312 merged with `git merge-file --diff3`
(197 clean, 2 dropped, 113 conflicted with 186 hunks). Seven resolver lanes edited only their files.

## Drops (10.5 already has them)

- **#151921** landed as `9faffc888ef6` (cherry-pick of main `07c5ac29475`). The fork's 10.1 port
  `dcc2909d7a0` scored 21/41 added lines in 10.5; upstream `9faffc888ef6` scored 30/33 in the fork.
  `messaging-dedupe.ts`, its sanitize test and the lifecycle test are byte-identical to 10.5.
- **#161480** and **#167309**: in 10.3 already (patch-ids equal `39b4bdbb6427`, `2b51bb8fc61d`). Of
  #161480's 31 added lines not in 10.3, 0 are in the fork tip. Its four files that still differ from
  10.5 carry #158145's `OPEN_MATCH_CLOSINGS` adapter, not #161480.
- **#165490** was never carried; all 20 of its files equal 10.5. The #168155 ask_user guard is back
  on `expect.any(SqliteTranscriptMutationConflictError)`.
- Instruments: 109 PR numbers from this ledger and the fork commits searched in subjects and bodies of
  the 2,704 commits `v2026.10.3..v2026.10.5`; patch-ids of the 36 fork commits against 2,681 upstream;
  a forward line score per fork commit and a reverse score over the 670 upstream commits touching
  fork paths (only #151921, 90.9%, and #165565's deslop, 45%, over 30%).
- Still carried (not in 10.5): #158145, #101866, #89526, #164551 variant, #169237's absence keeps
  `bf7bf9a2287`, #168326, #170110, and the rest of the Air seat's keep list.

## Deleted by 10.5

- `embedded-agent-subscribe.tools.media.test.ts` (#166619): recreated with only the fork's tests
  (bounded media scan, `acceptMediaUrl` on the legacy `details.path`, local-media replay authority).
- `ingress-monitor.inspection.test.ts` (#166566): deleted with upstream; the fork had only adapted one
  upstream test to the #132409 watchdog fence, which `ingress-drain.watchdog.test.ts` covers.
- Orphans removed: `bot-message-context.media-kind.ts`, `cron-tools-allow-policy.ts`, and the fork's
  `compaction-safeguard.scenario.test-support.ts` (10.5 exports the same helpers).

## Divergences kept

- **Dead-generation fences** (rh-bot 2026-09-03): on a row not marked interrupted, the live Gateway
  settles fences from dead generations. 10.5's new "clears only fences with terminal evidence
  (terminal=false)" expects them kept; that case is pinned to the fork outcome. Open for Alex.
- Fork #13: a resume claims a restart only for a cycle with cause `gateway_restart`; the no-restart
  prompt now carries 10.5's interrupted/missing/aborted tool-outcome guidance.
- Earlier rulings unchanged (5xx copy, `sessions` owner rule with option B, heartbeat
  `metadataOnlySignalKill`). A completed no-output command reaches the agent since 10.5 (#166123).

## Generated files

- `config/assertion-safety-baseline.txt`: `--prune` removed 16 entries, raised none; all 16 files carry
  fork SAFETY comments.
- `config/test-mock-exports-baseline.txt`: 21 stale entries removed. 58 fork mock factories trip
  10.5's new mock export ratchet: 20 now spread the real module, 38 carry `// mock-isolation:`.
- `config/max-lines-baseline.txt`: 2 entries removed with their unused suppressions.
- Four Codex prompt snapshots: same size delta as on 10.3 (compactionId, message-tool guidance).

## Guards (final head)

- tsgo core, extensions, scripts, ui, extensions:test, test:packages, test:root, test:ui, and all 21
  test:src shards: 0 errors. Control: an injected type error gives rc=2, 1 error.
- Build rc=0 (2m17s), `build-info` names `400ad965120`.
- Ratchets with `--base v2026.10.5^{commit}`: line-cap, assertion SAFETY, mock export, SQLite worker,
  test timeout race OK. Six fork growths fixed by moving code (commit 4).
- Inherited, identical on bare v2026.10.5: max-lines ratchet (`doctor-memory-search.test.ts`), env-var
  budget 456/455, 22 `max-lines` oxlint errors. Carry lint otherwise clean (control: a planted file
  gives rc=1). oxfmt check clean on 47,860 files. Prompt snapshots current.
- `dup:check` rc=0; 3 clone pairs are fork test files.

## Tests

`test-projects.mts --changed 1b58cb9a1b4f` with `OPENCLAW_TEST_PROJECTS_PARALLEL=2`,
`OPENCLAW_NODE_TEST_PLAN_CONTINUE_ON_FAILURE=1`, `OPENCLAW_VITEST_MAX_WORKERS=4`: 49 shards, no stall.

- **Run A** (`690039aceec`, 41 min): 150 failing tests in 17 files. Each file was rerun alone on the
  carry and on bare v2026.10.5.
  - ENV: 125, the same files and counts at bare 10.5. `ci-workflow-planning` (97),
    `ci-workflow-guards` (6) and `release-workflow-matrix-plan` (1) need Bash 5+; `crabbox-staging`
    (21) fails identically at 10.5.
  - FLAKY: 5, `gateway-backed-exit.process` (33/33 alone on both trees). The alone run added one
    planning case (a SIGILL in its source-scan child) that passed alone 2/2.
  - CARRY-DEFECT: 10 tests, one cause (commit 7). The fork's probe-clear closure read
    `fallbackAttempts`, which 10.5 declares as a `const` after the run loop: a TDZ that tsgo cannot
    see. 4 upstream execution-probe tests, 4 prepared-harness delivery tests and the startup WebChat
    recovery test pass alone at 10.5, fail on the carry, and pass after the fix; the fork's own
    probe-pin test fails with the fork hunk reverted.
  - Carry gap: 1 (commit 8), the 10.5 restart-prompt case.
  - TEST-DRIFT: 9 tests in 8 files (commit 9), each with a revert control.
- **Run B** (`400ad965120`, 40 min): 125 failing tests in 4 tooling files, the same set bare v2026.10.5
  fails alone (97, 21, 6, 1). Every other shard green.

Not run: the full suite, live proof, deploy. Neither bot changes with this section.

## Pull-forwards and the PR audit (2026-10-21/22)

Stacked on `a1ccb69867e2` (Air seat, validated on the M4):

| upstream                                 | commit        | note                                                                  |
| ---------------------------------------- | ------------- | --------------------------------------------------------------------- |
| #174884 at `fbe01bba4ae8`                | `0a5f8c14ed9` |                                                                       |
| #170063 at `c0b41f36fd6f`                | `0d8d45afd93` |                                                                       |
| #158145 at `807dd9438c3d`                | `d366bab4bcf` |                                                                       |
| #169306 at `e353566c506d`                | `61eef3678d1` | the kernel's `view.questionAnswers` hunk lands in the metadata worker |
| #89526's same-frame fix (`832a0c2cffae`) | `93fae7b1dbe` | regression fails with the fix reverted                                |
| #178677 at `2ef2ffabe40`                 | `103a17976a1` | on `88b53f0df609`; resolution in the commit body                      |

**PR audit, all 95 of Alex's openclaw PRs against `93fae7b1dbe1`** (this ledger plus a score of each PR's
distinctive added lines present in the candidate; control: 9 PRs merged inside the 10.5 tag score only
0.33-0.80, so a score is evidence, not proof):

- Merged (16): all present, in the tag, carried or pulled forward.
- Closed (64): the 09-10 audit covers those closed before it; the rest are ruled on in this ledger, except
  #112932 (Codex OAuth), which the local-only bots do not use.
- Open (15): every runtime change is carried, as the PR or as the fork's variant (#93952, #138415,
  #151924, #164551). The one gap was **#178677**, carried above: on mac-mini, 11 scheduled runs for the
  configured `ratbot` and `ailybot` accounts failed closed with `Scheduled account ... is unavailable`.
- **Not a gap: #101866's 10-16 commit `0ff83d79b6c`.** It rebuilds #101866 on upstream #169619's
  single-snapshot reader (10-11, after the 10.5 cut). At 10.5 the fork's selector reads one snapshot for
  any limit up to 1,000 rows (default 10).
- Test-only, not carried: #176070, #175029, #168611, and #164551's 10-19 fixture.

# Carrying onto v2026.10.6 and v2026.10.7 (patch releases on the 10.5 line), 2026-10-23..26

Measured on the M4 Pro (`Mac16,7`, user alex) with a private, checksum-verified node v26.12.1 on PATH (both tags
refuse older Node in preinstall) and pnpm 12.15.0. Alex chose (question tool, 2026-10-23 ~20:19Z) to carry onto 10.6
and deploy it to both bots, and (2026-10-26 ~01:44Z) "10.6 to both, then 10.7". Both tags are fast-forwards of the
previous one, so each carry is a squash of the previous fork tip onto the tag (as 9.8 -> 9.9 was).

## Refs

| what                                                                       | sha            |
| -------------------------------------------------------------------------- | -------------- |
| v2026.10.6^{commit} (+294 on 10.5; agent 25, state 20)                     | `fe06181dc5ec` |
| `upgrade-v2026.10.6` squash of `f8d05dd6861f`                              | `389a645fb9b`  |
| poll-vote map kept in the import-free send-suppression module              | `8154791ae93`  |
| v2026.10.7^{commit} (+73 on 10.6; same schema, Node and pnpm)              | `157d8c2bc3ea` |
| `upgrade-v2026.10.7` squash of `8154791ae938`                              | `be0a832f8e5`  |
| main-session-recovery-state line-cap split                                 | `ff4a71434f5`  |
| restart-cause resume wording, compaction-provenance pin                    | `7bb739a7242`  |
| degraded-compaction fork tests re-pinned to 10.7 (proxy ruling, room #221) | `b267a8b2947`  |
| porting notes for the 10.6 and 10.7 carries                                | `a9baeb4e4d3`  |
| diagnostic: name the integrity condition that refuses a direct reader (#1) | `676c2e35a57`  |
| `intent` for non-owner turns adopted from 10.7 (Alex's ruling, #3)         | `7ba03bd5ebd`  |
| porting notes: intent, diagnostic, deploy state                            | `e97eba53bd3`  |
| upstream #138415 carried in full at the fork's feedback sizing (room #259) | `9cf2e71d2f9`  |

## Method

`git merge --squash <previous fork tip>` onto the tag, then per-file rulings for the conflicts (10 on each tag;
the commit bodies of `389a645fb9b` and `be0a832f8e5` carry them). Qualification: build, `tsgo:all`, the
assertion-safety and line-cap ratchets against the tag, oxlint and oxfmt on every hand-resolved file, and a fast
gate of the `--changed <tag>` plan (562 files on both tags) plus the tests of every hand-resolved file and the
cron, compaction, memory-core and tool-catalog suites. Every failing file was then run ALONE in three cells:
the carry, the bare tag, and the previous carry.

## Drops (the tag already has them)

- **10.6:** #170063 (`04809113654`), the 10.5 pull-forward `0d8d45afd93`. #155019 fixed the fork's #154834
  settled-failed-delivery case; `subagent-active-context{,.test}.ts` are 10.6's, and the deploy kit's marker for
  it is dropped.
- **10.7:** `a16ff7f3230` ("backport harness recovery remediations") absorbed most of the fork's compaction degrade
  work: the `degraded` finalize flag, the split-turn reservation in the suffix cap (`compaction-suffix.ts`),
  `qualityDegraded` provenance on `compactionResult`, and the `quality_guard_degraded_fallback` path (now with a
  best summary across attempts).
- Still not in either tag: #174884 (merged to main 10-18), #138415 (merged to main 10-23 02:54Z), #178677.
  The carry has #174884 in full (22/22 added lines, measured in room #259) and #138415 in full since
  `9cf2e71d2f9` (below).

## Divergences kept

- **Compaction (10.7):** on 10.7's file the fork keeps its tool-failure split, `wrapUntrustedQualityFeedbackBlock`
  for corrective-retry reasons, the retention-aware fit with identifier shedding on the degraded path
  (`identifier-retention` / `quality-retention` losses), SAFETY comments on every cast, and
  `compaction-details.ts` (with `qualityDegraded` in `CompactionDetails`; its `extractLatestUserRequest` now
  selects through 10.7's `latestCompactionUserText`). `findCutPoint` keeps the open tool-call frame guard.
- **Degraded fallback source (10.7), ADOPTED from upstream** (proxy ruling, room #221): the fallback keeps the
  draft the audit rejected, not the previous summary. Four fork tests re-pinned in `b267a8b2947`.
- **Restart-cause resume prompt (10.7):** 10.7 made the shared `RESTART_RECOVERY_INTERRUPTION_NOTE` cause-neutral,
  so the fork's restart variant now states the restart itself (`7bb739a7242`).
- **Compaction checkpoint handle:** the fork's handle line follows a compaction summary in the model context;
  `compaction-provenance.test.ts` is pinned to it (`7bb739a7242`). It also fails, unpinned, on the 10.6 carry
  (test only; the 10.6 fast gate never selected that file).
- **Poll-vote echo (10.6):** 10.6's `poll-vote-echo.ts` owns suppression and recording; the fork keeps its
  `message_tool_only` gates and duplicate-send guard, and the vote map lives in the import-free
  `message-tool-execution.send-suppression.ts`. A heavy import there loads before each test file's
  `vi.mock("node:worker_threads")` and broke three files (`8154791ae93`).
- **`intent` for non-owner turns (10.7), ADOPTED from upstream** (Alex's ruling, alexm/openclaw#3, 2026-10-26):
  10.7's #176892 declares `intent` the same on every turn and puts it in `GATEWAY_OWNER_ONLY_CORE_TOOLS`, so
  execution needs an explicit owner. `extensions/memory-core/index{,.test}.ts` are 10.7's (the fork's stub and
  `ownerOnly` registration for `intent` are gone; plugin `ownerOnly` stays for other plugin tools), and
  `owner-only-tool-stubs.test.ts` uses a synthetic `plugin_owner_only_probe` as its plugin stand-in
  (`7ba03bd5ebd`).
- **#138415 at the fork's sizing** (Alex, room #259 and this carry's question tool, 2026-10-27):
  `missingIdentifierAuditReasons()` is byte-identical to upstream's merged `e44fb5c340bf`. The fork keeps its
  identifier budget, `MAX_QUALITY_FEEDBACK_INSTRUCTION_CHARS - 800` (7200), because its defect list travels in
  the 8000-char `wrapUntrustedQualityFeedbackBlock`. Upstream uses `MAX_UNTRUSTED_INSTRUCTION_CHARS - 600`
  (3400) for its 4000-char block. Upstream's docs paragraph and final test cases are carried, sized to 7200/800.
  Setting the budget to upstream's fails exactly the two sizing cases.
- **Integrity-refusal diagnostic (fork-only, #1):** `assertSource` logs which condition refused a direct
  shared-state reader before it throws the unchanged error (`676c2e35a57`; `openclaw-state-db-direct-reader-refusal.ts`).

## Guards (heads above)

- 10.6 at `8154791ae93` and 10.7 at `b267a8b2947`'s parent `ff4a71434f5` onward: `tsgo:all` rc=0, assertion-safety
  OK (10.7: 6,712 grandfathered), line-cap OK (10.7 after the `main-session-recovery-terminal-only.ts` split),
  oxlint and oxfmt clean on the resolved files, build rc=0.

## Tests

- **10.6 fast gate, 785 files:** every failure is in four tooling files that fail identically on bare 10.6
  (`ci-workflow-planning`, `ci-workflow-guards`, `crabbox-staging`, `release-workflow-matrix-plan`; 126 tests).
- **10.7 fast gate, 897 files:** the same four inherited tooling files, plus 8 files classified in three cells and
  resolved above (restart-cause, compaction-provenance, four degrade tests, and the two `intent` files in
  `7ba03bd5ebd`).
- **After `7ba03bd5ebd`:** `prepare.completion-tools` 30/30, `owner-only-tool-stubs` 8/8, memory-core `index`
  37/37, and the memory-core + cli-runner + owner-only set (212 files) 2287 pass, 0 fail, 4 skip. tsgo (core,
  extensions, src tests, extension tests), line-cap, assertion-safety and max-lines ratchets: all OK.

## Deploy (10.6)

- Node 26.12.1 on both bots first (the Air with Alex, room #207-#211): both bots `brew pin node`, and a new
  Homebrew node needs Alex's macOS Local Network grant on each bot's own screen.
- pnpm 12.15.0 is younger than the repo's 7-day `minimumReleaseAge`; Alex chose to pre-install it into each bot's
  `~/Library/pnpm/.tools` from outside the repo.
- rh-bot: `8154791ae938` deployed 2026-10-26 01:51:52Z; real-turn gate passed 09:41Z. mac-mini deployed 12:16Z;
  real-turn gate passed 12:36Z.
- Bot config, 2026-10-27 04:19Z (Alex's ruling, #2): `update.checkOnStart=false` on both bots, a hot-reload key.
  The update check's fetch into the live checkout set off a full git repack that filled mac-mini's disk.

## Deploy (10.7): HELD

Alex, 2026-10-26 (#5): "CI on mega-mini first". 10.7 deploys only after a forge-CI build on the arm64 lane exists
and a Linux-built dist is proven against a bot's macOS build. Two macOS builds of one commit already differ in the
build stamps and in `control-ui/` content-hash names, so the comparison is CORE plus a normalized control-ui
digest (`bot-dist-ci` branch on alexm/openclaw, `.writhub/scripts/dist-digest.mjs`).

# Carrying onto v2026.10.8 (2026-10-28, session 6da8934d)

Alex's ruling (alexm/openclaw room #261): create `upgrade-v2026.10.8`. It replaces the held 10.7 deploy. Scope by
PROXY-RULING #269 (option 1 of #266): the 10.7 carry plus one pull-forward. The deploy follows the existing process
and stays gated on #5 (a forge-CI build on the arm64 lane, proven against a bot's macOS build).

| step                                                                        | commit                       |
| --------------------------------------------------------------------------- | ---------------------------- |
| v2026.10.8^{commit} (+188 on 10.7; agent 25 / state 20, same Node and pnpm) | `dc2523e5a5c7`               |
| `upgrade-v2026.10.8` squash of `upgrade-v2026.10.7` (`210bba9ef05`)         | `2a408342e3f`                |
| #183006 pull-forward (failover: redaction-destroyed 400/422 body)           | `da2a0af4c64`                |
| line-cap split of attempt-session-prepare.ts (attempt-session-settings.ts)  | `e160396b8c6`                |
| #1 diagnostic listed in the PR wrapper inventory                            | `3f505693c78`                |
| restart-cause test pins (restart-recovery prompt, WebChat startup recovery) | `f7fb7ed55db`, `f71bbed49eb` |

## Resolutions

- **Squash:** one conflict, in `src/auto-reply/reply/restart-recovery-claim.ts`. The import list takes both sides:
  10.8's #178888 `canReplaceAbortedRestartRecoveryClaim` and the fork's `hasLiveRestartRecoveryDeliveryClaim`. In
  the claim guard the auto-merge keeps 10.8's aborted-claim gate around the fork's liveness clause, which had
  replaced `!isTerminalSessionStatus(entry.status)` in the 10.7 carry.
- **#183006:**
  - `isExplicitNoBodyHttpMessage` keeps 10.8's form. Its `status` is optional on the 10.7/10.8 line; main made it
    required earlier, and upstream's one-line form would reject a leading status when `status` is undefined.
  - The fix itself (`REDACTION_DESTROYED_BODY_RE`) applies unchanged.
  - `classify.test.ts` gains main's `noPlugin`, `validation` and `validationSignal` helpers.

## Deferred (PROXY-RULING #269), with the trial cherry-picks measured on `da2a0af4c64`

- **#138416 (`a5a92cd2231b`):**
  - 2 conflicts, plus a design change. The fork carries an earlier revision (its own `summary-budget` test).
  - Merged #138416 removes the `qualityRetentionInfeasible` flag (search budgets, then fail closed). The fork's
    retention-aware fit and degrade path read that flag in 5 places, so taking it would disable the fork's
    degrade-on-infeasible path. That is Alex's design call.
- **#130393 (`83b5f5425eab`):** 16 conflicts across the compaction subsystem. Five are add/add: the fork has an
  older revision of this PR.
- **10.10 backports:**
  - #168169 `6a9bccad9eca`: 5 conflicts.
  - #169237 `56d559212a09`: 15 conflicts.
  - #169584 `d502f1aac87a`: 12 conflicts.
  - Their modify/delete conflicts show they assume main's later file layout.
- **Where they come from instead:** all five are native in `v2026.10.10-beta.4`. Until a 10.10 carry, the bots keep
  the FrenChat prompt-cache drop causes 1 and 4 (#168169, #169237) and the #177656 exec error (#169584, issue #1).
- **Candidate drops, line-checked 2026-10-28: none is a drop.**
  - **#158161:** the fork's port (`57d604fb5ce`: `packages/ai/src/utils/overflow.ts` plus two failover test files,
    +43) is NOT in 10.8. `e05ca71024a` is #167878, a different fix whose message mentions #158161. Upstream merged
    #158161 on main as `177b090d8f4`, not in 10.8; replace the fork's port with it at the next carry that has it.
  - **#155000:** the fork's port (`d1bb7d61de0`: `subagent-reasoning-only-retry.ts`, its test, and
    `terminal-resolution.ts`, +296/-76) is fully present beside 10.8's #162567. A line check cannot show
    redundancy; dropping it needs a behavior test of the subagent reasoning-only exhaustion case on bare 10.8.
  - **#130400** (closed upstream, never merged): a Telegram replay guard against answering the same message twice.
    The carry has 215/219 of its substantive added lines; bare 10.8 has 2/219. Dropping it would remove the fix from
    the bots.

## Qualification (M4, Node 26.12.1, at `e160396b8c6`, then the three fixes above)

- **Static checks:** build rc=0 (152 s), `tsgo:all` rc=0, assertion-safety OK (6,707 grandfathered), line-cap OK
  (after the split: bare 10.8 is already at exactly 700 in `attempt-session-prepare.ts`), oxlint and oxfmt clean on
  the resolved files.
- **Fast gate:** 946 targets (the `--changed v2026.10.8` plan, 567 files, plus the compaction, memory-core, failover,
  restart-recovery, cron, tool-resolution, state-db and exec-approval suites). Result: 954 files, 17,488 tests, 17,330 pass,
  139 fail, 19 skip. Every failing file was then run ALONE on the 10.8 carry, bare v2026.10.8 and the 10.7 carry.
  - **Inherited, identical on bare 10.8:** `local-state-owner.process` (3), `ci-workflow-guards` (7),
    `ci-workflow-planning` (97), `crabbox-staging` (21), `release-workflow-matrix-plan` (1).
  - **Load-related, passes alone everywhere:** `server.chat.gateway-server-chat`.
  - **Fork-caused, all already failing on the pushed 10.7 carry `210bba9ef05` and now fixed:**
    - `eager-import-closure` (5), `pr-wrapper-source-closure` (1) and `pr-wrappers` (1, a SIGILL in the extracted
      wrapper's source scan): the #1 diagnostic module was missing from `scripts/pr-lib/wrapper-components.txt`
      (`3f505693c78`). Now 17/17, 3/3 and 73/73.
    - `main-session-restart-recovery` ("interrupted native tool outcome") and `server.startup-recovery-webchat`:
      upstream expects the cause-neutral recovery note, but after a recorded Gateway restart the fork names the cause
      (`7bb739a7242`). Both are pinned to the fork's wording (`f7fb7ed55db`, `f71bbed49eb`): 154/154 and 1/1, twice
      each. 7bb739a7242's own qualification did not re-run either file.

# Carrying onto v2026.10.10-beta.4 (2026-10-28, sessions 68acf50e and 6da8934d)

Alex's rulings (alexm/openclaw room #277): carry onto `v2026.10.10-beta.4` now instead of deploying the 10.8 carry,
and build the bot dist through CI on mega-mini (#5). Every 10.8 deferral under PROXY-RULING #269 is native in beta.4,
so this carry replaces those backports. The squash was a 3-way merge with base `v2026.10.8`: 110 content conflicts,
6 add/add, 1 modify/delete. The Air and the M4 resolved disjoint file sets and pushed fast-forwards to
`wip/beta4-carry` in turn.

| step                                                                           | commit        |
| ------------------------------------------------------------------------------ | ------------- |
| v2026.10.10-beta.4^{commit} (10-26; merge-base with 10.8 is `3dac10b9`, 10-09) | `5a94eab2146` |
| WIP squash of `upgrade-v2026.10.8` (`eb8762e1109`): 117 conflicted files       | `5ea7b9585cc` |
| state: beta.4's read connection; the fork's #1 diagnostic dropped (M4)         | `dbace93fec4` |
| compaction (Air)                                                               | `5f12ad29984` |
| gateway, auto-reply, config, plugins, cli, logging: 41 files (M4)              | `f33f1417f3b` |
| auth, failover, sessions, restart recovery (Air)                               | `5aa08da5fd6` |
| config-reload #89526, transcript grounding, gateway close, cron, ingress (M4)  | `13dc53311ee` |
| tools, runner, tool docs (Air)                                                 | `830b0bb7b43` |
| cron attribution, compaction-span visibility, tests, baselines (M4); 0 markers | `6fbe0ac5c1b` |

## Native on beta.4 (fork copies dropped)

- **#169584 (`d502f1aac87a`):** beta.4 deletes the direct shared-state reader and its "requires current integrity
  admission" throw. The fork's #1 diagnostic, its test and its `wrapper-components.txt` line are dropped as
  superseded.
- **#130393 (`83b5f5425eab`) and #138416 (`a5a92cd2231b`):** the fork carried older revisions of both. The
  safeguard's structure, fit and degrade logic, agent-core `compaction.ts` and `compaction-details.ts`, the six
  compaction tests and the three compaction docs are all beta.4's. The 10.8 line's `compaction-suffix.ts` is deleted.
  Upstream's `degrade(...)` commits a `qualityDegraded` summary on exhausted checks, which covers the fork's #722
  divergence.
- **#158161 (`177b090d8f4a`):** replaces the fork's port `57d604fb5ce`.
  `classify.legacy-provider-predicates.test.ts` is beta.4's.
- **#169306 (`e353566c506d`):** replaces the fork's pull-forward. `session-manager-append-custody.ts` is deleted,
  and `session-manager-persistence.ts` and `-metadata.worker.ts` are beta.4's.
- **#169237:** supersedes the fork's double-redaction replay helper (#169154). The conformance redaction-replay
  test and its adapters module are deleted (`63a2759b28d`), because beta.4 stores the bearer token unredacted (there
  is no first pass), so #169154's case cannot arise.
- **#168169 and #169237:** FrenChat prompt-cache drop causes 1 and 4. Native; nothing was carried for them.

## Still carried (not in beta.4: ancestry and the `(#N)` subject grep both negative)

- **#174884 (`fbe01bba4ae8`):** 41/41 substantive added lines present at `6fbe0ac5c1b`; bare beta.4 has 10/41.
- **#138415 (`e44fb5c340bf`):** carried as the fork's variant (`wrapUntrustedQualityFeedbackBlock`, 8000-char
  budget, 800 reserve). Both its test files equal the 10.8 carry's. The 18 upstream lines not present are the
  narrower wrapper and test that the variant replaces.
- **#183006 (`c6770abf7036`):** 28/30. The two absent lines are main's required-`status` form, which the fork
  does not take (see the 10.8 section).
- **#155000 port and #130400:** unchanged files. `subagent-reasoning-only-retry.ts` is present; beta.4 has
  neither PR.

## Resolutions

- **Compaction (Air):** the fork keeps only the #138415-variant feedback wrapper, the SAFETY comments and agent-core's
  I1 open-tool-call cut guard (`createToolCallOccurrenceQueue`, `extractToolCallsFromAssistant`,
  `extractToolResultId`). The fork's `compact.hooks.codex-plans.test-support.ts` is removed, because beta.4 defines
  the helper inline.
  - The fork's `compaction-safeguard.degraded-retention.test.ts` (10.5 carry, `690039aceec`) is deleted. Upstream's
    `degraded-fallback.test.ts` carries the same cases: an identical `it.each`, a superset of its assertions, and one
    case more. Its own header said "upstream carries no file at this path", which is no longer true.
  - The fork's `compaction-safeguard.degrade-fallback.test.ts` (#722) stays and passes on beta.4's logic. It pins
    what upstream's file does not: the retry budget is exhausted before degrading, a passing summary is untouched,
    the reason codes are deduped, and no cancellation is left behind.
- **Auth, failover, sessions, restart recovery (Air):**
  - `skipInheritance` moves to `runtime-read.types.ts`, where beta.4 now defines `LoadAuthProfileStoreOptions`.
  - #93952's `withAuthDeadline` wraps beta.4's `forceRefresh` argument object. The cooldown-probe extraction stays.
  - beta.4's runtime-provider change moves into the fork's split-out `auth-controller.test-support.ts`, because
    beta.4's SIWC tests need it.
  - `session-store.ts`: the fork's per-attempt `contextSnapshot` goes ahead of beta.4's recovery patch.
  - The restart-cause wording is threaded through beta.4's `prepareRestartRecoveryDeliveryCurrent` and `isCurrent`.
  - 3 of the 5 tests in `transcript-file-state.compaction-checkpoint.test.ts` follow upstream's #170532 removal.
- **Tools, runner, tool docs (Air):**
  - `agent-tools.ts`: the fork's `assembleTurnToolSurface` stubs combined with beta.4's unavailable-publication-tool
    filter.
  - `recordPreExecutionBlockedToolCall` has one owner, the fork's `before-tool-call.state.ts`.
  - `message-tool-execution.ts`: beta.4's poll-vote echo check and record, together with the fork's duplicate-send
    guard, sit behind one `checkMessageToolSendGuards` call in `message-tool-execution.send-guards.ts`. That takes it
    from 713 to 695 counted lines; the cap is 700, and beta.4's own file counts 699.
  - The fork's two `message_tool_only` gates are dropped: `pollEchoSessionKey` is already undefined outside that
    mode (#167979).
  - `attempt-session-prepare.ts` is beta.4's inline settings block plus the fork's three changes, at 699 counted
    lines. The `attempt-session-settings.ts` split is deleted.
- **Line caps (ratchet with `--base` beta.4), Air's three files.** The fork's additions moved to siblings:
  - `compaction.ts`: the I1 open-tool-call cut guard is now `open-tool-call-cut-guard.ts`, and the file is at 813
    (beta.4 813).
  - `compaction-safeguard.ts`: `formatQualityFeedbackReasons` in `compaction-safeguard-quality.ts` builds the
    corrective feedback block, and the file is at 1011 (beta.4 1013).
  - `main-session-restart-recovery-store.ts`: beta.4's candidate predicate (with the fork's generation argument)
    and the fork's passed-over warning are now in `main-session-restart-recovery-shared.ts`, and the file is at 699
    (cap 700).
- **Telegram version-3 carrier:** a clean-merge bug, caught in review. `runtime-context-prompt.ts` ran the fork's
  `carrierText` through #166869's joiner-aware `append`, which puts late context first for a space joiner. The
  carrier is rendered without a joiner, so it gets its own paragraph-order append. beta.4's joiner `it.each` pins
  `carrierText` for both joiners.
- **M4 areas** (each commit body has the detail):
  - the heartbeat dedupe on the worker read (#169622);
  - #89526 hooked onto beta.4's serialized reload transaction;
  - the transcript grounding on beta.4's bounded-tail pages;
  - the fork's shutdown state on beta.4's server close;
  - cron fallback attribution, moved to `run-prompt-executor.ts`;
  - the secret-redaction registry without beta.4's removed snapshot scope (#169063);
  - the compaction-span reader, whose subagent facts now come from the history worker's `inline-visibility`
    lookups, because #170712 (`3de654bfc844`) deleted the host projection; it fails closed;
  - the baselines, by merge-base arithmetic.

## Known gaps and follow-ups

- **Compaction span page (room #292):**
  - A quoted reply to a message outside the span can fail that page on every retry. This happens when the quoted
    message is a `sessions_send` input whose source session no span message asks about: its lookup was never
    prepared, so `requireFact` throws.
  - `84760e8fb48` fixes that failure: an unasked lookup answers "hidden", and a worker failure still fails the read.
    Remaining, display only: a reply preview is projected alone, so an ordinary assistant reply quoted in the span
    view reaches an unasked `isSubagentRunMessage` and reads `not_visible` (room #299).
  - Preparation also makes one sequential worker request per missing fact, for up to 4 passes.
  - The owner-correct fix is to read the span inside the worker.
- **Committed-turn replay read (`63a2759b28d`).** The fork's answered-turn rule reads the committed session row
  with the synchronous host `loadSessionEntryReadOnly` for durable scopes; session-actor scopes still read through
  the worker. Cause: the worker read with `readConsistency: "latest"` missed another process's write in
  `pending-inputs.entry-race` (9 of 9). beta.4 has 19 non-test callers of the same read, but this adds one in fork
  code against AGENTS.md's main-thread rule (room #314). The stale worker "latest" read is an upstream-shaped issue.
- **The prompt-snapshot fixtures** are beta.4's until the snapshot tests regenerate them.

## Qualification

**Deploy route, Alex's ruling (M4 question tool, about 00:5xZ on 10-29):** "M4 build for this deploy". beta.4
deploys from the M4's qualified macOS build of the qualified sha, which needs no LanceDB re-point. Shipping from
the mega-mini CI dist (#5) follows as separate work: a forge artifact blob is capped at 25 MiB, the dist is 416 MiB
unpacked, and the CI job has no write credential.

On the M4 (Node 26.12.1):

- **At `84760e8fb48`** (room #298 and #300):
  - `tsgo:all` rc=0 in 186 s;
  - `pnpm build` rc=0 in 22m37s;
  - the compaction suite at 335/335, including the fork's `degrade-fallback` test.
- **At `81b7e06e072`, after the line-cap fixes** (room #310, no edits during the run):
  - `pnpm build` rc=0 in 1520 s;
  - `tsgo:all` rc=0 in 467 s;
  - both ratchets OK with `--base` beta.4 (assertion-safety: 2682 files, 6259 grandfathered; line-cap: 551 changed
    source files, no new violations);
  - oxlint and oxfmt clean over the 548 changed TS files;
  - the PR-wrapper inventory test passes.
- **Fast gate at `81b7e06e072`** (room #311): 779 files, 11217 tests, 11073 pass, 138 fail, 6 skip.
  - 97 of the failures are `ci-workflow-planning`, an environment failure: it needs Bash 5+, and the host has
    macOS's 3.2.
  - The rest were 13 files, all the carry's own: bare beta.4 passes every one of those files it has (3-cell
    check, room #315).
  - After `a1314c6b96f` (the Air's 6 files) and `63a2759b28d` (the M4's 7 files), each of the 12 surviving files
    passes alone. The 13th, redaction-replay, is deleted.
- **Static gates at `63a2759b28d`** (`qual-c1010.sh` run q1010c, done 2026-10-29 03:08:59Z): build rc=0 (179 s),
  `tsgo:all` rc=0, both ratchets OK with `--base` beta.4 (assertion-safety: 2682 files; line-cap: 549 changed
  source files, no new violations), oxlint rc=0, oxfmt clean on 546 files, and the wrapper inventory passes. That
  run's fast step did not start: its list still named the deleted redaction-replay test.
- **Fast gate at `569299d7f42`** (room #333; started about 19:04Z on 2026-10-30, after the M4's reboot, rc=1 in
  2332 s, no edits during the run): 778 files, 11215 tests, 11112 pass, 97 fail, 6 skip. All 97 failures are
  `test/scripts/ci-workflow-planning.test.ts`, the Bash 5+ environment failure above, which bare beta.4 shares. No
  carry failure is left.
- **Qualified at `569299d7f42`,** which is code-identical to `63a2759b28d` (the two differ only in this file). The
  deploy branch `upgrade-v2026.10.10-beta.4` was created at `569299d7f42`, so later commits to this file on
  `wip/beta4-carry` do not move the deployed sha.

# Carrying onto v2026.10.10-beta.5 (2026-11-01, session 68acf50e; qualification on the M4)

Alex's ruling (question tool, 10-31): "Finish beta.4, then carry beta.5". beta.4 passed its real-turn gate on
both bots at `b333906f3b5` (alexm/openclaw room #363), which opened this carry.

| step                                                                                  | commit        |
| ------------------------------------------------------------------------------------- | ------------- |
| v2026.10.10-beta.5^{commit} (10-29; a descendant of beta.4, 652 commits, 2363 files)  | `7e15622f37b` |
| the beta.4 carry's tree at `419ff411cf0`, 3-way onto beta.5 with base beta.4: 9 files | `8d1661f13d5` |
| upstream #188980, `cherry-pick -x 199176839ce`, in place of the fork's cron pair      | `e88114ae8cf` |
| the fork's two configured-key auth-continuity integration tests (from `b5ce5b49e70`)  | `63f3825aaa2` |

## Method

The carry is applied as one 3-way merge, not replayed commit by commit: the beta.4 carry's first commit is a WIP
squash that held conflict markers its successors resolved. A temporary commit with `419ff411cf0`'s tree and parent
beta.4 was cherry-picked onto beta.5. The carry touches 577 files, 63 of them overlap beta.4..beta.5, and 9
conflicted. `8d1661f13d5`'s body records each resolution.

## Native on beta.5 (fork copies dropped)

- **#183006 (`34259c9f421`):** `classify.ts` is byte-identical to the fork's carry; `classify.test.ts` is beta.5's,
  and the fork's `noPlugin`/`validationSignal` helpers are removed.
- **#138415 (`b630f9cf885`):** the code is upstream's (`missingIdentifierAuditReasons` byte-identical). The fork's
  sizing stays by Alex's ruling (room #259): the 8000-char `wrapUntrustedQualityFeedbackBlock`, a 7200-char
  identifier budget and an 800-char reserve. The test file is the fork's, at that sizing, with every beta.5 case.
- **#169536:** `getOrCreateAccountThrottler` takes no `apiThrottler`; the fork's upload-timeout transformer stays.
- **#173411 (the fork's backport `b5ce5b49e70` + `b333906f3b5`):** replaced by release-branch #188980, which also
  fixes `cron.add` (`captureCronInferenceBinding`), the half the fork's version left refusing configured keys
  (room #366). #188980 drops on its own once a 10.10 tag carries it (patch-id `b880a3db4d4e120c`).

## Still carried (not in beta.5: the `(#N)` subject grep over beta.4..beta.5 is negative)

#174884, #130400 and the #155000 port, #186998 (`419ff411cf0`; its backport #189935 is open), #93952's
`withRuntimeAuthRefreshDeadline` (#189144 is main-only), #151924, #182429, #101866, #89526 and #158145, plus every
fork-only change listed under beta.4.

## Open for qualification and Alex (room #358, #359, #366)

- **Run on the M4:** the build, `tsgo:all`, both ratchets with `--base` beta.5, oxlint, oxfmt and the fast gate.
  The commits were made on the Air with the repo's hooks skipped, because those run pnpm (no builds or tests on the
  Air), so formatting and lint are unmeasured until then.
- **Measure, then decide:** whether the fork's two cron integration tests pass against #188980; the bots without
  #101866; whether the #155000 port is redundant now that #162567 is in (it has been since beta.4).
- **Alex's call:** the transport-failure copy (`renderTransportFailureReplyCopy`) only adds provider and model naming
  to #168247's "Couldn't connect to the AI service" message. It is carried unchanged until he rules.
- **Docs gap:** `docs/automation/cron-jobs/payloads.md` and `troubleshooting.md` (beta.5's and the fork's) still say
  new host-managed jobs reject environment and config keys at creation, which #188980 reverses. Not edited here.
- The surface-report baselines (3764 and 2199) are arithmetic (beta.4 + 1 upstream + 3 carry); the report run checks
  them.

## Qualification q1010b5a (M4, `claude-m4-6da8934d`, openclaw room #370) and its rulings

Ran on `82d86af2309` from 05:00:21Z to 06:07:24Z on 2026-11-01.

- **Static gates pass:** build, `tsgo:all`, assertion-safety, oxlint and oxfmt over 555 changed TS files, the
  PR-wrapper inventory, and `plugin-sdk:surface:check`, so the 3764/2199 baselines hold.
- **Line cap, accepted as upstream growth:** `src/agents/cli-runner/prepare.ts` counts 1731 lines against a 700 cap
  (1728 on beta.5). The carry's only delta there is `e88114ae8cf`'s hunk from #188980 (same patch-id
  `f0f4fb979a9498b8` on both), so the growth is upstream's and drops out once a tag carries #188980. It is not
  re-extracted, so the cherry-pick still drops cleanly.
- **Fast gate:** 917 files; 12,691 tests, 12,582 pass, 99 fail, 10 skipped.
  - 97 in `ci-workflow-planning.test.ts` are the known Bash 5 environment failure. Bare beta.5 fails the same 97.
  - **Known red, accepted:** "keeps the complete full manual manifest output below the safety budget". The fork's
    extra test files put upstream's full-manual CI manifest at 262,234 chars against a 262,144 limit; bare beta.5
    passes. It matters only if upstream's full-manual workflow is dispatched on the fork, which the bots and this
    qualification never do.
  - **Fixed in `7b8aa8e3df4` (test only):** `extensions/memory-lancedb/auto-recall.deadline.test.ts`. beta.5's
    cold-start cases straddle upstream's 15 s auto-recall budget; the fork keeps 5 s (`AUTO_RECALL_TIMEOUT_MS`), so
    the cases now use 3_000 and 6_000. Control: with the budget set back to 15 s, both cases fail.
- **#155000: keep the port.** On beta.5 the subagent lane's exhausted turn reports `fallbackSafe: false` bare and
  `true` with the carry, so only the carry hands it to the fallback model. Keep it until a tag reports `true` on its
  own.
- **Docs gap closed:** `payloads.md` and `troubleshooting.md` under `docs/automation/cron-jobs/` now say an
  environment or provider-config key keeps a job unbound and running, that it stops instead of switching once a
  stored account becomes eligible, and that creation follows the same rule, as #188980's code and tests do. The
  wording follows main's #173509 paragraph without main's later Doctor adoption text, which this line lacks.
- **Alex's ruling (2026-11-01 about 15:33Z, question tool): keep the fork's transport-failure copy.** Replies keep
  naming the provider and model in front of #168247's "Couldn't connect to the AI service" message, so the failing
  backend shows in the chat. `renderTransportFailureReplyCopy` stays carried.
- **Still open:** the bots without #101866.

# Carrying onto v2026.10.10 (2026-11-03, sessions 6da8934d and 68acf50e; qualification on the M4)

Alex's ruling (question tool, 11-03, on `claude-m4-6da8934d`'s 11:17Z question): "Wait for the Air's two". The
deploy goes out once, after #180846 and #186300 are in and the port is reviewed (alexm/openclaw room #403).

| step                                                                                       | commit        |
| ------------------------------------------------------------------------------------------ | ------------- |
| v2026.10.10^{commit} (GA; a descendant of beta.5, 240 commits, 708 files)                  | `7dc3350cb9f` |
| the beta.5 carry's tree at `b4f9f0a12c1`, 3-way onto GA with base beta.5: 18 files overlap | `1e127ad9166` |
| #172978, `cherry-pick -x 45f8946406f`, adapted to GA's `session-lifecycle-state.ts`        | `6d8c2f26c21` |
| #179060, `cherry-pick -x ccedbdc7ba3`, the heartbeat-preemption gate only                  | `fe3d2b9eec6` |
| #180846, `cherry-pick -x f113dde017e`, clean                                               | `22273802ef7` |
| #186300, `cherry-pick -x 39e4093b654`, two conflicts (below)                               | `270bb120450` |
| portal test pin: the fork's owner-only stub on non-owner embedded turns (test only)        | `95338b8ff3f` |
| no silent-stop nudge for a `sessions_send` target answering inline                         | `e665daaf0e3` |

## Method

Same as beta.5: one 3-way merge, not a commit-by-commit replay. The carry touches 582 files, 18 of them overlap
beta.5..GA, and none conflicted. The port was reviewed on the Air by recomputing
`git merge-tree --write-tree --merge-base 7e15622f37b 7dc3350cb9f b4f9f0a12c1`: rc 0, tree `a81ca489e8dd`, equal to
`1e127ad9166^{tree}`, with parent GA (room #401).

## Native on GA (fork copies dropped)

- **#188980 (`199176839ce`):** six overlapping files come out identical to GA's (`cli-runner/prepare.ts`,
  `run/auth-plan.ts`, `provider-model-auth-source-plan.ts`, `cron/inference-binding-executor.test.ts`,
  `cron/inference-binding.runtime.ts`, `server-methods/cron.inference-binding.test.ts`), so the carry's backport
  `e88114ae8cf` adds nothing there. `cron/isolated-agent/run-prompt-executor.ts` comes out as the carry's. With
  #188980 in the tag, `prepare.ts` no longer grows past the line cap.

## Conflict resolutions

- **#172978:** `src/gateway/session-lifecycle-state.ts` conflicted with an unrelated perf commit GA lacks. GA's code
  is kept with only the fix's two lines applied. Reverting the source fails 8 tests in 6 files with `Terminal write
  owner changed before commit` at `agent-run-terminal-writes.ts:107`, the stack mac-mini logs.
- **#186300:** in `attempt-execution-phase.ts` GA's `onIdleTimeout` handler is kept, and only `normalizeToolCallIds`
  joins the stream-guard destructure. In `attempt-midturn-precheck.test.ts` GA's file is kept. All 89 `attempt-*`
  test files pass in q1010gb.

## Qualification (M4, `claude-m4-6da8934d`)

- **q1010ga on `fe3d2b9eec6` (room #399) and q1010gb on `95338b8ff3f` (room #405).** Static gates pass in both: the
  build, `tsgo:all`, assertion-safety, line-cap, oxlint, oxfmt over 565 files, the wrapper inventory and
  `plugin-sdk:surface:check`.
- **q1010gb fast gate:** 1155 of 1169 files (the 14 missing are `*.live.test.ts`); 17,414 tests, 17,278 pass, 116
  fail, 20 skipped.
  - 98 are `ci-workflow-planning.test.ts`: the Bash 5 environment failure plus the accepted manifest-budget red
    (beta.5 entry).
  - The rest fail identically on bare GA (`sqlite-snapshot-staging.ownership` 1/11, `git-backup-plugin-secrets` 2/3)
    or at Crabline's m4-store boundary.
- **Ruled carry-caused reds, both fixed:**
  - **`agent-tools.session-portal.test.ts`, 2 of 7 on `fe3d2b9eec6`.** GA's `914d1ae1618` makes
    `createAvailablePortalTools` always declare `portal` and refuse non-owner calls in `execute`; the fork's owner-only
    stub path then turns it into a refusing stub instead of dropping it. Nothing new can execute (probe: execute throws
    `portal is not available on this turn: owner-only.`). `95338b8ff3f` pins the two rows to the stub, the same kind
    of pin as `7b8aa8e3df4`; 7/7.
  - **`sessions-send-visible-child.product-proof.e2e.test.ts`, 1 of 3 on `95338b8ff3f`.** The fork's silent-stop
    nudge (`terminal-resolution.ts`, beta.5 carry) fired on a `sessions_send` target that had answered inline, so the
    child made a third model request; with a real model it could post into the user's channel. Ruling (room #404): skip
    the nudge when `inputProvenance` is `{ kind: "inter_session", sourceTool: "sessions_send" }`; `subagent_announce`
    and every other `message_tool_only` turn are still nudged. `e665daaf0e3` adds the guard and a two-row test that
    fails without it; `terminal-resolution.test.ts` 28/28, the product-proof e2e 3/3, and the 8 `terminal-resolution*`
    files plus `run.plugin-runtime-refresh.integration` (10 files, 107 tests) pass.

## Deploy

rh-bot first, then mac-mini, through the idle gate (`BRANCH_REF=wip/ga-carry-air`), with the new
`ARCHIVE_STALE_AGENTS` step moving unconfigured agent dirs to `~/.openclaw/agents-archived-<ts>/` after the backup:
`agent,claude,codex,openclaw` on rh-bot (configured: coder, main) and `agent,claude-code,claude,openclaw` on mac-mini
(configured: ailybot, main, ratbot, voice). Both rollbacks move them back first.

- **rh-bot (alexm/openclaw room #409):** on `e665daaf0e3` since 23:09Z on 11-03. HEAD, build info and the server build id
  agree; healthz/readyz 200/200. The DB backup is at `/Volumes/SSD512/oc1010-dbbackup-20261103T230453Z`. `agent`,
  `claude`, `codex` and `openclaw` were moved to `~/.openclaw/agents-archived-20261103T230453Z/` with the gateway
  stopped. No schema migration; `doctor` took 182 s. Real-turn gate passed on the first inbound turn (23:42:58Z): 1
  inbound, 2 sends, 0 provider 4xx, 0 errored turns, 34/34 fork markers present in dist.
- **mac-mini:** the idle gate never opened overnight: 180 probes from 23:50Z to 03:15Z on 11-04, with the longest quiet
  gap 169 s against the 300 s gate, mostly from `agent:main:main`. Alex then ruled "deploy now, interrupt"
  (question tool, `claude-m4-6da8934d`). Launched 17:09Z on 11-04, deploy rc 0 at 17:23Z: HEAD and build info agree
  on `e665daaf0e3`; healthz/readyz 200/200; agent DBs `ailybot`, `main`,
  `ratbot` and `voice` at v27, state v22, no schema migration. `doctor` took 404 s and printed `agent database
  clean-close receipt: checkpoint-incomplete` twice, which is what this first interrupted stop leaves. `agent`,
  `claude-code`, `claude` (534 MiB) and `openclaw` were moved to `~/.openclaw/agents-archived-20261104T171106Z/`; the
  DB backup is at `/Volumes/Storage/oc1010-dbbackup-20261104T171106Z`. Real-turn gate passed at 17:31Z: 1 inbound,
  3 sends, 0 provider 4xx, 0 errored turns, 34/34 fork markers (alexm/openclaw room #415, #417).

# Carrying onto v2026.11.2 (11.1 -> 11.2), 2026-11-09/10 (session 68acf50e; builds and tests on the M4)

## Refs

| ref                                                          | commit        |
| ------------------------------------------------------------ | ------------- |
| `v2026.11.1^{commit}`                                        | `4ffdd2047d1` |
| `v2026.11.2^{commit}` (166 commits past 11.1)                | `b556fdf457b` |
| the deployed 11.1 carry, fork branch `wip/1111-carry-deploy` | `eee763b8eb2` |
| one merge of the two (fork branch `upgrade-v2026.11.2`)      | `3eefd13b896` |

The 11.1 carry itself (21 commits on `v2026.11.1`, session 6da8934d, 11-05/06) has no section in this ledger;
its commits name each change (`git log v2026.11.1..eee763b8eb2`).

## Method

One `git merge` of `eee763b8eb2` onto the tag. Eight files conflicted, all changed on both sides since 11.1;
each was triaged against the three blobs (11.1 tag, carry, 11.2 tag):

- `extensions/diagnostics-otel/src/service-content-normalization.ts`, `service-genai-content.ts`: the carry's
  (#158145 normalizer). 11.2 has upstream's #186666 instead; see "otel" below.
- `docs/automation/cron-jobs/payloads.md`, `troubleshooting.md`: the tag's, with the carry's two
  non-conflicting hunks re-applied (the `reauthorizationRequired` status paragraph and the
  "no recorded creator channel" bullet).
- `src/cron/isolated-agent.auth-continuity.integration.test.ts`: the tag's. Its "legacy cron jobs without a
  recorded account" block is a strict superset of the carry's copy.
- The three `codex-runtime-happy-path` prompt snapshots: the tag's, then regenerated (below).

After the merge: 0 conflict markers, 0 duplicate test titles in the five test files both sides changed, and
no PR line the 11.1 carry held is missing (every one of Alex's 114 PRs scores at least as high on
`3eefd13b896` as on `eee763b8eb2`).

## otel: the fork keeps its #158145 normalizer (`9b351fa0838`)

Alex closed #158145 on 11-06 as superseded by #186666 (`bc871e70213`, in 11.2). With the tag's two content
files in the carry's place, 11 of the fork's own content-normalization tests fail (231/242 against 240/242),
so the carry keeps its normalizer. Of 11.2's new tests, two failed on it:

- "drops image bytes too large to export whole": taken as is (#186666's 7-line drop in
  `redactInternalReasoningParts`; the normalizer now exports `MAX_OTEL_CONTENT_ATTRIBUTE_CHARS`).
- "redacts each string of a large transcript once ... (#158116)": its spy sat on `security-runtime`, but the
  carry reaches `redactSensitiveText` through `logging-core`. The fork redacts bounded windows rather than
  memoizing whole strings, so "once per string" became the same bound on total work (redacted characters <=
  transcript characters). Measured: 248 calls, 662,311 characters for 800,590, largest call 84,803, 98 ms.
  Not run: a mutation proving the bound fails when every string is redacted per attribute.

otel 242/242, `src/logging` redaction 37/37.

## Pull-forward of Alex's PRs (census of all 114, 2026-11-09)

Heads fetched 23:3xZ on 11-09, after the M4 lead's batch pushes. Four lanes ported in parallel; each PR is
one commit with a test that fails with the source reverted, all run on the M4 (Node 26.12.1).

| PR                      | head           | commit                       | note                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------- | -------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #151099                 | `8ff501e27074` | `52c7ae9d4bb`                | delta since the 9.6 pull-forward: a comment-only commit and the allocation record; the rest of the newer head is main-only reshuffling                                                                                                                                                                                                                                                                                       |
| #151923                 | `75c01bc9f3fd` | `a4837c9ce50`                | delta since `fe89fffb2d4`: two header-comment drops, a test removal, the thread-binding isolation, the allocation record                                                                                                                                                                                                                                                                                                     |
| #170110                 | `e90dd3e3b3ef` | `580f586696f`                | delta since `bf8380a23058`: the channel_transform skip test. The outcome line stays at INFO: main demoted it with #174260/#174402, which this branch lacks, and here every send still logs at INFO                                                                                                                                                                                                                           |
| #191687                 | `8fec891ad7e0` | `7a0791a48d1`                | `api-logging.ts` hand-applied (older shape here); the inbound typing tests wait for the branch's early typing cue (main removed it in #178524)                                                                                                                                                                                                                                                                               |
| #191787                 | `d096fe01a3cf` | `e9e0a7d8c08`                | `reply-tool-authority.ts` hand-applied; Slack and Matrix gain nativeApprovals here (Discord still uses the sync factory)                                                                                                                                                                                                                                                                                                     |
| #185388                 | `1aba44bf4281` | `622b6fa191e`, `1daeda239b5` | merged upstream, not Alex's; Alex D8 (11-09) and "carry all of it" (11-10). First commit: private completions, with #185667's precedence (an explicit expectation wins). Second: public-completion quiet settle, the "Subagent completion delivery is blocked" notice removed, part of #185840 for the QA mock                                                                                                               |
| #191857                 | `cb4d3469f05c` | `c22b4779f6e`                | 11.1 rows load and read as delivered (codec and read types unchanged; read, not run live)                                                                                                                                                                                                                                                                                                                                    |
| #190572                 | `1cb5e029db33` | `d51ed46af95`                | the branch's schema owner is the same zod MessageToolConfigSchema                                                                                                                                                                                                                                                                                                                                                            |
| #192999                 | `eae91e923b9b` | `f57432baeff`                | defect present: a late pipe answered `pipe-received` only, so the slot stayed held (limit 256 here)                                                                                                                                                                                                                                                                                                                          |
| #190513                 | `6e8aec42f5e9` | `3da3f8cf028`                | its QA scenario is not carried: this branch never records the rejection notice in `chat.history` for a `chat.send` turn                                                                                                                                                                                                                                                                                                      |
| #191301                 | `35ed4298bdd4` | `79f87485d26`                | retires the fork's `renderTransportFailureReplyCopy` (`d2f0e8c5139`), which ran first and named the last fallback model (Alex, 11-10)                                                                                                                                                                                                                                                                                        |
| #191649                 | `a18dac5b480d` | `7755b026c49`                | with the extraction into `prompt-cache-provider-prefix.ts`: without it `prompt-cache-observability.ts` is 706 counted lines against 700                                                                                                                                                                                                                                                                                      |
| #192348                 | `b817a354437c` | `ef72ab4be2b`                | the PR's own commit `6af705e9694`                                                                                                                                                                                                                                                                                                                                                                                            |
| #189935                 | `59047d2f7897` | `809e6a32c58`                | tests only: the source is already here as #186998 (`419ff411cf0`); the fork's one-test `state-migrations.audit-missing-companion.test.ts` is removed (the carried moved-file row covers more)                                                                                                                                                                                                                                |
| #189956                 | `dcf76a146006` | `ae508588c1a`                | replaces the fork's `f2c2804572b` capture/recall check (same intent; the PR also checks the raw turn and allows a leading timestamp); the fork's doctor-only row cleanup now uses it; the PR's QA scenario is dropped (the fork's silent-stop nudge answers first)                                                                                                                                                           |
| #178677                 | `48ab4a7444d0` | `906a4d8b7a3`                | delta since `88ee80cd3cd` (this ledger's `2ef2ffabe40` line was stale): the empty-cap script reauthorization fix and its docs wording                                                                                                                                                                                                                                                                                        |
| #190472 (branch-native) | `ee3411e1a707` | `bf164e56334`                | Alex, 11-10: redesign; upstream's fix needs #157806 and #185476. exec captures the starting turn's sender from the run context; the completion turn gets it back only on an exactly matching route and chat type, so it can only narrow. A completion never becomes an owner turn (upstream's owner path needs #185476). Test file about 50 s wall, over the 30 s budget. Drop when a release with upstream's fix is carried |
| #195612 (branch-native) | `272d4c60652b` | `b97f7b0c6c0`                | Alex, 11-10: redesign; upstream's fix needs #175837 and #181105. a per-session hold from a recognized `/stop` until its exchange is mirrored to the transcript, capped by the delivery barrier timeout (15 s); only `/stop`, as upstream. Drop when a release with upstream's fix is carried                                                                                                                                 |

On v2026.11.5-beta.4 the fork carries #195612 as the PR itself (head `272d4c60652b`), replacing `b97f7b0c6c0`;
see "Carrying onto v2026.11.5-beta.4".

Not carried:

- #193829: the defect cannot occur here. It needs main's instance-dropping invocation scope (#184243, `62e0b2b7fcf`)
  and `delivery-owner.ts` (#163685); the PR's own regression test, run without its fix, reads the runtime
  in all three places.
- Test-only, as before: #168611, #175029, #176070, #192254.
- Closed upstream: #192166 (its A/B did not reproduce the misattribution), #192277/#192346 (no user-visible
  effect; #192348 is the path that has one).

## Fork changes made with the carry

- `4429761ba7e`: the fork's silent-stop nudge is marked with `formatSystemTurnPrompt`, so
  memory-lancedb capture and recall skip it, and the fork's doctor-only `memory-lancedb-system-turn-rows`
  cleanup also deletes rows whose text is exactly the legacy unmarked nudge (Alex, 11-10). Measured
  2026-11-10: one such row on each bot (mac-mini written 10-27, rh-bot 08-20). They go when the deploy runs
  doctor after the DB backup. The match is exact, so check that doctor's preview lists the nudge row on each
  bot (the same cleanup also counts `[System]` rows, so the preview is not 1).
- `3586a4e5f04`: `agent.test.ts` "uses explicit session keys for embedded runs" and "scopes bare
  explicit session keys ..." failed on the deployed 11.1 carry too (2 of 57): the carry's
  `updateSessionStoreAfterAgentRun` does not persist a model other than the one the run asked for
  (`isFromFallback`), and the tests' mocked run always answered p/m. The mock now reports the requested
  model; a mutant that never sets the runtime model fails both.
- `83871dbf34c`: Alex, 11-10: keep #132409. "keeps a timed-out update retryable while its
  original middleware is still waiting" (from upstream #169202, `6d624f3af2a`) failed on the deployed 11.1
  carry too: the #132409 stall watchdog holds the timed-out claim until the original dispatch returns, where
  #169202 re-queues it. Measured: update 802 is processed exactly once, in order, either way. The case moves
  to the fork-only `telegram-ingress-claim-hold.e2e.test.ts` as a FORK DIVERGENCE pin (the upstream file was
  already over max-lines); it fails with the quiescence wait skipped. Dropping #132409 for #169202 waits for a
  live re-delivery proof.
- `0117ea5b64f`: Alex, 11-10: the fork's silent-stop nudge (`bab392de8d3`, 2026-07-25) retried with every tool
  callable, so `gateway-completion-replay.e2e` saw a requester's `exec` side effect run twice (it failed on the
  deployed 11.1 carry too, and passes on bare v2026.11.2). It now fires only when the attempt can call the
  message tool and its harness can enforce a narrowed tool set, and the retry runs with `["message"]` only, the
  rule upstream's stranded-reply recovery has had since #152786 (`f2dff0dcf9c`). The e2e passes (one effect,
  child delivery suspended, unchanged after restart); red-before 6/1/3 rows across three files.
- `efa05c6d40e`: #191687's test moved into `account-throttler.typing-unsent.test.ts`,
  the eight `tools.message.*` labels into `schema.labels.message-tool.ts` (same key order), and the
  subagents-tool `subagent-list.js` mock spreads the real module (its baseline entry dropped).

## Generated files

- Codex prompt snapshots (`5c5d457bb84`): regenerated; the only prompt change is the fork's message-tool
  delivery wording, as in the 11.1 carry's snapshot. `prompt:snapshots:check` reported exactly these three.
- Config docs baseline (`593eb576e87`): still the tag's (2515/4031/4650) before any pull-forward, so
  `config:docs:check` failed at `3eefd13b896`. The 11.1 carry adds 1 core, 10 channel and 1 plugin path,
  #190572 4 core: now 2520/4041/4651.

## Qualification

Full run at `83871dbf34c` (M4, Node 26.12.1, Vitest on Node, 2026-11-10 18:05-20:59Z): install, build, `tsgo:all`,
assertion-safety, line-cap, oxlint over 625 changed files, oxfmt, the wrapper inventory, `plugin-sdk:surface:check`,
mock-exports, conflict markers and `prompt:snapshots:check` all exit 0. Fast gate over 2,121 test files: 41,409 passed,
325 failed, 129 skipped. 12 of the 13 failing files fail identically on bare v2026.11.2 (`launchd.integration.e2e`,
`worker.runtime`, `package-openclaw-for-docker.e2e`, the `test/scripts` CI-planning, crabbox and release-workflow
files, `update-repair-cancellation`, `sqlite-snapshot-staging.ownership`, `update-managed-service-handoff-recovery`).
The 13th, `gateway-completion-replay.e2e`, is fixed by `0117ea5b64f`, whose own runs on this tree are above, with the
embedded-runner directory at 378 files / 4,588 passed and the one failure
(`message-tool-terminal.loop.test.ts`, "surfaces a steered input failure after the preceding source reply
(final=true)") failing identically at `83871dbf34c`. Head: `0117ea5b64f`.

Earlier failures resolved on the way: the first full run (`593eb576e87`) failed line-cap, oxlint and mock-exports on
carried files (`efa05c6d40e`), and three files failed on the carry but not on bare v2026.11.2, all already red on the
deployed 11.1 carry: `agent.test.ts` (2), the ingress-coalescing e2e (1), and the completion-replay e2e (1), fixed or
pinned above.

Not run: a live re-delivery proof for keeping #132409 over #169202; a real-model run of the nudge change; the
Telegram live sittings the upstream PRs still lack.

# Carrying onto v2026.11.3 (11.2 -> 11.3), 2026-11-11/12 (session 68acf50e; builds and tests on the M4)

## Refs

| ref                                                       | commit        |
| --------------------------------------------------------- | ------------- |
| `v2026.11.3^{commit}` (96 commits past 11.2)              | `847611dcaa3` |
| the deployed 11.2 carry, fork branch `upgrade-v2026.11.2` | `a6e14b5af8f` |
| one merge of the two (fork branch `upgrade-v2026.11.3`)   | `7030d0d6c3a` |
| the last code commit, qualified below                     | `c73cb5acb36` |

## Method

One `git merge` of `a6e14b5af8f` onto the tag. Eight files conflicted, each triaged against the three blobs:

- `src/agents/runtime-auth-refresh.ts`, `.test.ts`, `src/agents/embedded-agent-runner/run/auth-controller.ts`,
  `auth-controller.refresh-deadline.test.ts`, `auth-controller.test-support.ts`, and
  `src/agents/auth-profiles/oauth-manager.test.ts`: see "auth" below.
- `src/infra/heartbeat-events-filter.test.ts`: the carry's rows, written against 11.3's
  `isExecCompletionSystemEvent({ text, contextKey: "exec" })`.
- `docs/.generated/config-baseline.sha256`: regenerated.

## auth: 11.3's run deadline owns provider auth, with the fork's hard backstop folded in

11.3 bounds provider auth by the run deadline (`53a9f35dfe6`, `createRuntimeAuthDeadline`). The fork's backstop
(`withRuntimeAuthRefreshDeadline`, 360 s) also covers runs whose deadline is unlimited: an approval wait, no
timeout, or the 48 h default. Upstream's bound does not cover those. The merge keeps upstream's owner, with one
timer that fires at the earlier of the run deadline and `RUNTIME_AUTH_REFRESH_HARD_TIMEOUT_MS` (360_000) and
throws `RuntimeAuthDeadlineError`. `withRuntimeAuthRefreshDeadline` is gone. Control: the tag's
`createRuntimeAuthDeadline` without the backstop fails 3 of 6 rows in `runtime-auth-refresh.test.ts` and 5 of
21 in the auth-controller files (each hung step runs until the 20 s test timeout).

## Fork changes made with the carry

- `ead5569915a`: #190572 at `a499477f3c6`. Since the 11.2 carry took `1cb5e029db33`, the PR gained `9aadc2bbc5c`
  (confine `/tools/invoke` calls bound to a listed conversation kind) and `92aee940aa8` (its test allocation, 512
  here against upstream's 493). Both apply unchanged.
- `aafb068c562`: that port took `src/gateway/tool-resolution.ts` to 702 counted lines (cap 700). The
  direct-invocation chat-type inference moves to `tool-resolution-direct-invocation.ts` unchanged in behavior.
- `e4e46a32ee1`: Alex, 11-11 (room #559): accept the wider silent-stop nudge and pin it. 11.3's #182458
  (`3881c3a5d1a`) removed `lastToolError` from `hasAttemptTerminalState`, the only condition keeping the
  nudge off failed-tool turns. A `message_tool_only` turn whose tool failed with a composed but unsent answer
  now retries through the message tool alone; commentary alone still completes with #182458's warning. With
  11.2's gate restored, the pin fails (1 of 2 rows).
- `9c3659db43b`: 11.3's `session-manager-model-context-snapshot` test (`859420bce99`) expects the compaction
  summary verbatim; the fork appends its checkpoint handle (carried since 9.5). The worker-compaction row now
  matches that shape, marked FORK DIVERGENCE. Failed on the carry only.
- `ff99b8103ac`: `ci-release-node-test-plan`. The fork's 8 `src/config/sessions` tests plus 11.3's 2 new
  `src/config` tests take the runtime-config set to 578 files, past 9 x 64, so the hosted release split packs
  its stripes. Ports upstream main's `1f31394cc6d` test change (not in 11.3); every per-row assertion kept.
  Bare 11.3 has 570 files and passes.
- `c73cb5acb36`: the fork-only `bot.media.reply-source-identity.e2e.test.ts` album case was flaky. It failed 2 of 2
  runs on the deployed 11.2 carry, and 2 of 7 runs alone on this carry. The media-group deadline callback only
  releases the album, and the downloads, reply chain and dispatch run later in its queued task. On the M4 that took
  968-1020 ms after the flush, against `vi.waitFor`'s default 1000 ms budget. A timed-out run also leaked its
  dispatch into the next case, which then failed with "got 2 times". The case now awaits the album's queued task
  through the shared `bot-media-timers.test-support` helpers, as the warning-topics album cases do; every assertion
  is unchanged. Test-only: the product files on this path are identical to the deployed 11.2 carry. With each
  album download delayed 1.1 s, the old case fails 3 of 3 and the new one passes 3 of 3. At `c73cb5acb36` the case passed 10 of 10 runs.

## What the carry still holds (2026-11-12, at `ff99b8103ac`; `c73cb5acb36` adds only the album test)

- Alex's PRs: all 114, fetched 17:3xZ (17 open, 22 merged, 75 closed; none new since 11-09). Each PR's added
  lines (>= 24 characters, same path) were counted on the tag, the 11.2 carry and this head. 111 score the same
  or higher here. The three that score lower are explained: #130393 and #138416 lost lines to upstream's
  #195028 (`5c582e1b866`), which moved #138416's retention check to `compaction-safeguard-budget.ts` and
  removed #130393's split-turn reservation by design (these were the tag's lines, not the fork's); #156537's
  one line is the heartbeat test rewrite above.
- Every PR the 11.2 carry pulled forward is at the head it was taken at, except #192999 (one new commit, an empty
  CI re-run) and #190572 (ported above).
- Merged upstream after the 11.3 cut: #189935 and #174884 are carried whole; #155273's merged head adds test
  lines only, and the carry holds the same reply-media dedupe in its own shape. #193829 stays uncarried (its
  defect needs main's #184243).
- The 11.2 carry's own lines: 26,732 across 726 files; 61 are absent here, all in the eight conflicted files
  above or regenerated (auth 54, heartbeat test 3, the #190572 allocation record 2, config baseline 2).
- Dependency patches: identical on the 11.2 tag, the 11.2 carry, the 11.3 tag and this head (11 files, 9
  workspace entries); the fork adds none.
- The verifier's fork markers: 45 of 47 in this head's source. The two absent were already absent at
  `a6e14b5af8f` (`renderTransportFailureReplyCopy`, retired by #191301; `createUnrecordedScheduledAccountRefusal`,
  beta.4 only).
- Both bots, read 18:0xZ: checkout `a6e14b5af8f0`, all 24,315 deployed dist files match the bundle (0 changed,
  0 missing), and no tracked source is modified or untracked under `src`, `extensions`, `packages`, `scripts`,
  `patches`. No hand patch exists outside the carry.

## Qualification

M4, Node 26.12.1, Vitest on Node.

Final pass at `c73cb5acb36` (2026-11-12 21:34-22:35Z), in a fresh worktree:

- Static gates, all exit 0: install, plain build, `tsgo:all`, assertion-safety, line-cap (687 changed source
  files), oxlint (0 errors), oxfmt, the wrapper inventory, `plugin-sdk:surface:check`, mock-exports, conflict
  markers and `prompt:snapshots:check`.
- The repo's own changed-test plan against the tag: 41 shards, 354 files, 7,402 tests, 0 failed.
- The album case: 10 of 10 runs pass.

Wider passes, run earlier on the same carry:

- 11.3's own changed tests not in that plan, at `e4e46a32ee1`: 166 files, 164 pass.
- The tooling config's 1,043 files, at `e4e46a32ee1`: 1,013 pass, 24 fail, 6 skipped.
- The e2e config's 288 files, every one now run:
  - 89 through the whole-config pass (`ead5569915a`). 2 fail: `launchd.integration.e2e` and
    `package-openclaw-for-docker.e2e`.
  - 121 straight through Vitest (`ff99b8103ac`). 3 fail: the album case, fixed above;
    `codex-account-model-route.product-proof.e2e` and `openclaw-sandbox-workspace-isolation.e2e`.
  - 78 one file per process (`ff99b8103ac`). They had never reported, because a worker died with SIGABRT
    mid-batch in the previous pass; one file per process did not reproduce the crash. 2 fail:
    `agent-sandboxed-exec-behavior.e2e`, because the M4 runs no Docker daemon, and `ci-prepared-runtime.e2e`.
- The tool-resolution and terminal-resolution suites at `ff99b8103ac`: 10 files, 118 tests, 0 failed.

Every file that failed in a carry pass was run on bare v2026.11.3. Of the 28 non-e2e failing files, 26 fail
identically there: `launchd.integration.e2e`, `package-openclaw-for-docker.e2e`, `openclaw-test-instance`,
`openclaw-prepack`, `update-cli.already-current` and 21 `test/scripts` files. The other two failed on the carry
only and are fixed by `9c3659db43b` and `ff99b8103ac`. In the four e2e files that failed in the last two passes, every
failing test also fails on bare 11.3. On bare, `codex-account-model-route` fails one more test than on the
carry: "keeps the known dual-route model on ChatGPT when an API key is also stored".

Earlier on the way, at `ead5569915a`, line-cap and oxlint failed on `tool-resolution.ts` (fixed by `aafb068c562`).

Not run: a real-model run of the wider nudge; a live sitting for the #190572 confinement; the Telegram live
sittings the upstream PRs still lack.

## Carried after the 11.3 deploy (2026-11-14, session 68acf50e; Alex, room #588)

- `34961af850a`: upstream #196115 at `622cf1bd17cf` (open and unmerged; upstream main `cd61ce32dd28` still has the old
  call). Post-turn session maintenance (the memory flush, then compaction) was admitted with
  `runWithGatewayIndependentRootWorkAdmission`, which keeps the caller's async work scope. Scheduled from a channel
  turn, it inherited that turn's scope, and once the scope drained it refused with "Async work scope is closed": neither
  the flush nor the compaction ran (upstream #196105). mac-mini logged the line at 2026-11-13T19:26:11Z; four later
  flushes aborted with no reason, and `agent:main:main` compacted only on a context overflow at 20:20Z. rh-bot logged it
  4 times from 10-25 to 11-13. The fix admits maintenance with `runWithGatewayDetachedWorkAdmission`, which 11.3 already
  has. 11.3's call site differs from the PR's base, so the one-import, one-call change is made by hand.
- The PR's regression needs main's `run.test-support.ts`, which 11.3 lacks. The same row is written against 11.3's
  real-scheduler fixture in `run-admission.worker.test.ts` (47 lines, allocation
  `196115-post-turn-maintenance-async-scope.txt`). Without the fix it fails: the flush is called 0 times.

Qualification (M4, Node 26.12.1, 2026-11-14 02:27-02:5xZ): `tsgo:all`, oxlint (0 errors), oxfmt, conflict markers and
the line-cap, max-lines, assertion-safety and test-timeout-race ratchets against `59bd8863eb2`, all exit 0.
`session-maintenance/run.test.ts`, `run-admission.worker.test.ts`, `coordinator.test.ts` and
`process/gateway-work-admission.test.ts`: 20 tests, 0 failed. The new row passed 4 of 4 runs. Not run: the repo's
changed-test plan and the wider passes above, because the change is two lines in one module.

# Carrying onto v2026.11.5-beta.4 (11.3 -> 11.5-beta.4), 2026-11-15/16 (session 68acf50e; builds and tests on the M4)

## Refs

| ref                                                                   | commit        |
| --------------------------------------------------------------------- | ------------- |
| `v2026.11.5-beta.4^{commit}` (`release/2026.11.5` head, 2026-11-15)   | `2c173a37a48` |
| `v2026.11.5-beta.3^{commit}` (the conflict lanes' base; beta.4 = +38) | `c2f4dde2638` |
| the deployed 11.3 carry, fork branch `upgrade-v2026.11.3`             | `bcbaaea09d7` |
| beta.4 plus the 21 picks below                                        | `f9bb430d4de` |
| plus pick 22, upstream's own test fix for pick #189144                | `b98d86fc0d5` |
| the merge: first parent pick 22, second parent the 11.3 carry         | `9cbd3ca2c29` |

The 11.5 line was cut from upstream main on 2026-10-29; the 11.3 line on 2026-10-14. beta.4 holds 11,745
commits that 11.3 does not, among them #175837 (one controller per session for turns, queues and Stop) and #185730
(resume running sessions after graceful restarts), which retire the fork's main-session restart recovery.

## Rulings

- Alex, room #611 (2026-11-15): port, qualify and deploy 11.5-beta.3; then "Ok sounds good, let's do the latest tag
  we can", so the target became beta.4, tagged the same day.
- Room #613: carry all 16 fixes the bots run on 11.3 that beta.4 lacks. 14 needed carrying. #186666 and #196277
  are already in beta.4 under other commits: 123 of #186666's 126 added lines (>= 20 characters, same path) and 37
  of #196277's 38 are in the tag.
- Room #615 (2026-11-16T01:20Z):
  - Q1: carry the 7 further fixes from the 11.3 line whose subjects carry no PR number. The first census matched
    `(#N)` in subjects; 562 of the 1,558 commits on the 11.3 line have none.
  - Q2: keep the fork's answer-only pass (Alex, 10-02) exempt from upstream #182231. A reply that spent its whole
    budget on reasoning gets one tools-off pass; that answer is delivered with no "cut off" notice and the run
    counts as a success.
- Room #616 and #617 (2026-11-16T13:01Z and 13:07Z) narrow Q2: the exemption holds only when the turn ran no tools.
  After tool work, upstream #178300's notice ("The model was cut off at its output token limit, so the summary
  above was written afterwards without tools. ...") and the failed status stand. #617 restates #616 after a
  correction: the 2026-10-01 mac-mini turn the pass was built from had run tools, so it is flagged too.

## Method

1. One merge of `bcbaaea09d7` onto beta.3 with `v2026.11.3` as the base. 308 paths conflicted. Nine lanes
   (gateway; runner; channels; auto-reply and cron; agents, subagents and tools; agents core; recovery; config and
   infra; extensions and tooling) resolved each file as beta.3's file plus the fork's delta (11.3 -> carry),
   with the per-file rulings in this file binding. Open items came to the lead, and each decision is below.
2. The 21 picks onto beta.4 (`git cherry-pick -x`, in upstream merge order), then pick 22 (qualification).
3. The resolved beta.3 tree moved forward onto the picks (merge base beta.3). 6 paths conflicted, resolved below.
4. The history: one merge commit whose first parent is the picks' tip and second parent the deployed carry
   `bcbaaea09d7`, with the resolved and qualified tree; then a `docs(porting)` commit with this section.

## The 22 picks

| pick          | upstream source | PR      | what                                                                         |
| ------------- | --------------- | ------- | ---------------------------------------------------------------------------- |
| `968f9ad9683` | `0a171b4f631`   | #184433 | long punctuation runs stall abort-trigger detection                          |
| `9e9d7d4e362` | `5958c8191e0`   | #191146 | the next turn starts blank when the previous one exceeds the byte cap        |
| `47626f724a4` | `c5c37ca1b95`   | #191318 | redact secrets with interspersed `config set` options                        |
| `9add0edfe20` | `232147c49bc`   | #191422 | the cron scheduler fails to start after a long job is interrupted            |
| `d3d04ab8fab` | `c9d9baced1f`   | #191523 | Doctor requires repair consent for unattended plugin downloads               |
| `0fb358d6ba4` | `3e3935a6b4a`   | #191748 | web search honours sandbox provider trust                                    |
| `5e88d7785e9` | `4f21b50f669`   | #191819 | durable message retries keep their original sender                           |
| `92246e30aa3` | `c5c4ec06d1f`   | #191980 | release MCP grants after warm CLI turns                                      |
| `c4bbb2759bb` | `076924b41ef`   | #191102 | workspace environment roots cannot add local tools to PATH                   |
| `54af543b695` | `d7ab9ccf153`   | #190770 | synchronous exec through the macOS app node repeats as an Exec finished wake |
| `389df656d5e` | `87ba3bf150d`   | #193452 | cancel Telegram initialization during Gateway shutdown                       |
| `23e0665fbbd` | `5918b1d7bf4`   | #191693 | configured plugin executables keep working after updates                     |
| `e5b6fc3f260` | `3f7ee388a1f`   | #187884 | dynamic shell predicates require approval                                    |
| `2efaebebb1b` | `2d4ec7bf48c`   | #195028 | compaction keeps a long session's own decisions when tool output overflows   |
| `a0b5a0b9871` | `b277db00687`   | #186787 | update repair loops on its own error after a crashed update                  |
| `c6ff5be7ffd` | `7bd53ff28f6`   | #189144 | stalled provider authentication fails at the run deadline                    |
| `10a56f21075` | `159d00bed3f`   | #175678 | the Gateway exits on resume when a queued cron run hits a storage error      |
| `9c54ad0b61f` | `b3991b182c0`   | #190665 | Doctor allows config promotion after plugin migration guidance changes       |
| `99a9ce62fab` | `00ffb825ec6`   | #190698 | collected turns keep per-message context ("Queued #N" labels)                |
| `5ff161c5ba9` | `d6c8ad3ff2f`   | #191251 | a clean stop no longer waits for systemd's timeout when a handle leaks       |
| `f9bb430d4de` | `9676ea517d5`   | #192686 | response recovery honours user constraints                                   |
| `b98d86fc0d5` | `f34fb556b7b`   | #193451 | test only: #189144's auth test loads auth metadata before fake timers        |

Pick 22 came out of qualification: #189144's test "settles slow runtime auth inside the budget" failed in
a file group on the M4 (a tsx disk-cache timer counted as a leaked auth timer) and passed alone; upstream fixed the
test four days later. The carry's file was byte-identical to that fix's parent (`2d25958b847`).

The first 14 are room #613's (five adapted to beta.4 with their tests: #195028, #187884, #191693 and the two
absorbed above); the last 7 are room #615's. #191251's doc conflict keeps beta.4's wording plus the fix's
sentences: beta.4 still retires the watchdog on a clean stop (`run-loop-cleanup.ts`), so the gap it closes is real
there.

## Fork code retired with this carry

- **Main-session restart recovery** (23 files plus 5 fork-only ones). beta.3's #185730 (`9344233e7a6`) deleted
  every file; its owner is now `src/gateway/session-restart-resume.ts`, which marks running sessions only on a
  committed graceful close and resumes them with one model-facing input at startup. Every anchor symbol of the
  fork's recovery (`transitionMainSessionRecovery`, `markRestartAbortedMainSessions`,
  `createReplyRestartRecoveryClaimController`, `announceRestartRecoveryResumption` and the rest) has 0 hits in
  beta.3, and beta.3 strips the `restartRecovery*` keys from persisted entries at read, so the bots' rows stay
  readable. What changes for the bots (upstream behaviour, not fork delta):
  - a crash, SIGKILL, OOM or reboot resumes nothing; queued inputs are settled as cancelled and resendable (#187083);
  - the Telegram "I'm continuing your interrupted request now" notice (#141797) is gone;
  - the first beta.4 boot after the 11.3 carry resumes only rows the 11.3 Gateway's close marked, and only within
    6 h of that stop.
- **The answered-turn replay rule keeps no restart arm.** beta.4's `pre-persisted-user-turn.ts` "already-delivered"
  says only that an input is already in the transcript, not that its turn was answered, so the fork's
  `lastCompletedTurnRequestHash` rule stays; its restart-recovery arm and the six claim-dependent test cases go.
- **Subagent transcript recovery** (`resolveSubagentRecoveryCompletion`): beta.3's #164445 (`e02ae3ecb66`) retains
  stale unended runs instead of error-finalizing them, so the helper had no caller.
- **#156537's `metadataOnlySignalKill` filter and heartbeat target awareness**: beta.3's heartbeat turn paths
  (#180563, #180192) replaced them. The writer-less `lastHeartbeatAwareness*` keys stay reserved.
- **The fork's compaction cut direction** (`open-tool-call-cut-guard.ts`): beta.3 keeps a tool call with its result
  by moving the cut back to the call, the same invariant.
- **`scripts/lib/openclaw-test-state.mts`**: beta.3's version. The fork's canonical `upgradeSurvivorConfig` came
  from 8.1-beta.2 release-branch commits (`34f468cde2e`, `d494aec270b`) that no later release carried.
- **diagnostics-otel**: the fork's #158145 normalizer is kept (ruling above); beta.3's second redactor
  (`createOtelContentRedactor`) is dropped.

## Carry decisions on the new base

- **#195612** (Alex's open PR): the fork now carries the PR itself, head `272d4c60652b`, replacing the
  branch-native hold `b97f7b0c6c0`. Alex's 11-10 ruling chose branch-native because #175837 and #181105 were
  absent; both are in beta.3, and beta.3's file equals the PR's base.
- **#192999** (open): PR head `eae91e923b9b` verbatim in `pipe.ts` and its test; the PR's two lines in `host.ts`.
- **#190472** (Alex's open PR, head `14e7606d4249`): the branch-native requester plumbing stays. The PR was rebased
  onto main `18a62d6ff934` and its base blobs differ from beta.4 in `session-event-context.ts`,
  `session-event-target.ts` and the handoff test. Revisit when a carried tag contains its base.
- **#190017** (cron context totals): beta.3 moved the cron merge into the `cron-session` writer operation; upstream
  #190017 (`e0ed68c7b84`, in main, not in beta.4) made the same fix in that shape, and the carry holds exactly its
  lines.
- **#93952** (the fork's provider-auth backstop): beta.4 + #189144's `runtime-auth-refresh.ts`, with the fork's
  11.3 delta on top as 11.3 had it: one timer at the earlier of the run deadline and
  `RUNTIME_AUTH_REFRESH_HARD_TIMEOUT_MS` (360 s), throwing `RuntimeAuthDeadlineError`.
  `runtime-auth-refresh.test.ts` (deleted upstream by #182997) holds only the backstop's cases.
- **Answer-only pass** (rulings Q2, #617): `settled-turn-finalization.ts` skips `recoveredOutputLimit` and the
  cut-off notice only for an answer-only pass whose turn shows no tool work: no `toolMetas` in the cut-off attempt
  and no `replayMetadata.hadPotentialSideEffects` for the run. upstream's three #178300 cases pass unchanged; the
  fork's answer-only test expects the notice and an `incomplete_turn` error for its two tool-work rows.
- **Group prompt order**: beta.3's #170534 order (the "If no text reply is needed" line last); `groups.test.ts`
  asserts it.
- **`/temperature`**: the session read now runs in the session worker, per the rule against new synchronous
  SQLite reads on the Gateway main thread, through the read-only reader `readSessionEntryReadOnlyInWorker`. The
  first version used `readSessionEntryInWorker`, whose writable open created the agent database on a detached run
  (upstream's `run-orchestrator.projection.test.ts` asserts `<stateDir>/agents` stays absent); 11.3 read with
  `loadSessionEntryReadOnly`.
- **Lazy exec schema** (`lazy-exec-tool.ts`): beta.4 #182865 builds the exec definition from whether `process` is
  callable; the fork's unavailable-tool marking (`0d7028563ad`) takes `process` out of a completion run's callable
  set, so the CLI catalog lost `background`/`yieldMs`. The definition now follows the offered tools and the runtime
  binding follows the callable ones (exec then runs synchronously, with beta.4's warning).
- **Forward merge onto beta.4** (6 paths): telegram `action-runtime.ts` drops its local target helpers (beta.4
  has them in `targets.ts` and `action-params.ts`); `approval-native.ts` takes beta.4's async capability;
  `agent-session-compaction.ts` takes beta.4's `projectCompactionReplacement`, with the fork's
  `shadowedEntryCount` moved there; `session.ts` keeps both beta.4's `projectSessionContextMessage` and the fork's
  `withCompactionCheckpointHandle`.
- **Line caps** (oxlint `max-lines`: 700 counted lines for source, 1000 for tests; a file over the cap at the tag
  may not grow). 13 files failed the ratchet after the merge; each now passes by moving a unit into a new sibling
  module. Where no fork unit was big enough, upstream code moved too, and that is future conflict surface:
  - fork code only: `polling-session.test.ts` 1904 -> 1803 (`polling-session.startup.test.ts`),
    `attempt-stream-prepare.test.ts` 1056 -> 991, `queue.collect.test.ts` 2548 -> 2515, `deliver.test.ts`
    2944 -> 2927, `memory-lancedb/index.ts` 702 -> 693 (`isHeartbeatHookContext` to `memory-policy.ts`).
    Three of the moved test units are the picks' upstream tests (#193452, #190698, #191819): delete the moved
    copies when a carried tag contains them.
  - upstream code moved as well: `ingress-drain.ts` 808 -> 753 (`ingress-drain-watchdog.ts`,
    `ingress-drain-stall-settlement.ts`), `server-close.ts` 730 -> 696, `chat-history-handler.ts` 734 -> 693,
    `sessions-patch.ts` 705 -> 693, `server-lifecycle.ts` 701 -> 692, `run-attempt-dispatch.ts` 706 -> 696,
    `agent-session-compaction.ts` 710 -> 689, `session-accessor.pending-inputs.ts` 726 -> 694.
  - `ingress-drain.ts` (753) and `ingress-monitor.ts` (701) still fail oxlint `max-lines`. Both already fail it at
    the tag (765 and 731), neither is in `config/max-lines-baseline.txt`, and the line-cap ratchet against the tag
    passes. upstream main has since cut `ingress-drain.ts` to 692; the next carry takes that split instead of
    moving more upstream code now.

## Deploy kit

The 115b4 kit is the 11.3 kit with its version tokens renamed (comments, which carry its history, untouched), plus:

- **Send count.** #174260 removed `telegram outbound send ok`, so the old count would read 0 on a working bot.
  `verify-115b4.sh` and `soak-check.sh` count `tool_delivered` rows in each agent database's
  `message_tool_run_outcomes` since the restart, plus the fork's `telegram final delivery outcome=` lines and
  `Telegram send failed` errors. The verify gate never keyed on that count. Control on rh-bot, read-only: 16 rows
  in the last 24 h, 0 for a start time in the future.
- **Retired heartbeat config.** Both bots' `openclaw.json` set `agents.defaults.heartbeat` (disabled on both:
  `every: "0m"`, `target: "none"`), which 11.5 refuses (the Gateway exits 78, "Unrecognized key"). The kit's `doctor --fix --non-interactive` migrates it into a cron
  automation, but only when the default cron partition selection is resolved; otherwise Doctor keeps the original
  config. On both bots the state database has no binding and one partition keyed
  `/Users/alexm/.openclaw/cron/jobs.json`, which is 11.5's default path, so the selection resolves (read from the
  source and both databases; not yet executed). The kit now rolls back before the restart if the key survives
  Doctor. `agents.defaults.models` is legacy too, but it still validates; Doctor moves its refs into
  `agents.defaults.modelPolicy.allow`.

## Qualification

All on the M4 (Node 26.12.1), 2026-11-16, under the heavy-job lock.

- **The changed-test plan** (09:48-11:36Z, at the pre-qualification head `9643e7ee1ce`): 673 test files (548, plus
  125 gateway files one per process). 14 files failed. `heartbeat-repeated-relay.test.ts` is retired with the
  heartbeat target awareness it tested. Controls for the other 13: bare beta.4, which says nothing for a file a pick
  touched, and the picks' tip `f9bb430d4de`.
  - Inherited, failing on the same cases at the tag and at the picks' tip: `update-repair-cancellation.test.ts`
    (2 of 7, a "Settled keys:" detail on the M4's TMPDIR; upstream later reworked the fixture, #197831) and
    `server-close.sandbox-registry.test.ts` (1 of 1).
  - Carry defect, fixed in source: the `/temperature` read's writable open (Carry decisions).
  - Carry defect, fixed in source: the lazy exec schema (Carry decisions).
  - Upstream test defect: #189144's auth test counted a tsx disk-cache timer as leaked; fixed by pick 22.
  - Ruling: the three #178300 cases, now passing under #617.
  - Fork tests moved to beta.4's contracts:
    - `session-event-exec-requester.test.ts`: silence is read from `meta.terminalReply`, not the payload text.
      Its command-owner row expects owner status (#185476), as #190472's own test does.
    - The Telegram replay-guard cases publish the runtime config snapshot (#174256 removed the bot's
      config dependency).
    - `session-store.test.ts` passes explicit default models (#177284).
    - `ingress-monitor.scheduling.test.ts` releases the deferred claim the fork's watchdog holds (#132409, kept
      over #182237).
    - `media-reference.test.ts` folds the fork's URI-authority cases into beta.4's flattened test.
    - The WhatsApp media test passes the fork's scope argument.
- **The final tree** (13:09-13:27Z; `6244ad87709`, then a format-only commit):
  - tsgo, 7 lanes with `CI=1`: 0 errors. The lanes are incremental. A positive control injected one type error
    into a changed file per lane (core, core:test with every shard, extensions:test), and each lane reported it
    at that line.
  - oxlint on the 667 changed `.ts` files: only `max-lines` on `ingress-drain.ts` and `ingress-monitor.ts`. Both
    fail at the tag.
  - `oxfmt --check` on the same files: clean.
  - Tests: 40 files (the 13, every test file changed since `9643e7ee1ce`, the exec-tool coverage and the
    finalizer's sibling tests). 491 passed, 3 failed, all 3 the inherited cases above. The three files touched
    by the format commit passed again afterwards.
  - `pnpm build`: rc 0, 122 s. Exactly one dist chunk defines `Symbol("gatewayReloadWaitingRoots")`
    (`gateway-work-admission-state-*.mjs`; 8 files reference it). The gateway therefore has one reload-roots
    AsyncContext, and the 11.3 line's `Symbol.for` carrier change (`77a79f67719`) is not needed here.
- **Not run:** the full `pnpm test` suite and live channel proof. Live proof is the deploy kit's verify and soak.
- **Instruments that were void**:
  - Bare-tag controls for pick-touched files.
  - Debug copies run as separate test files. They run outside their file's project setup. In-place
    instrumentation, restored from HEAD on exit, was the valid instrument.
  - The first carrier count: it filtered `*.js` and the build emits `.mjs`, so the count and its control both
    read 0.

## After the push: 11.4 and the /dashboard yield (2026-11-16)

- **Upstream v2026.11.4** (stable, 04:17:42Z) came out after beta.4 (03:12:26Z). It descends from 11.3 on the
  release line (merge base with beta.4 `459cad76530`, 2026-10-14). Census of its 218 non-merge commits since 11.3
  against this carry. A commit counts as in the carry by:
  - the same commit;
  - its `-x` source;
  - its PR number in any carry message, read as a backport list;
  - its patch reverse-applying to the carry's tree.

  The control is 9 bot-surface fixes known to be in the carry; all 9 classify as in.
  - 91 in the carry. That includes the 9: `88787149555` (#190242, #197484, #197658, #197606), `9afcc1b7b29`
    (#196217, #198038, #197519), `9e9bb278418` (#198357), and #196282 by patch. A first census by `(#N)` subject
    alone scored them absent; Alex's #618 "pick the 9 first" was answered on that premise and needed no picks.
  - 6 apply cleanly, so they are absent. One is a product change: `50e6a4a1e19` "fix(gateway): preserve effective
    model policy across migration".
  - 121 apply in neither direction because the two lines' code differs. 72 of them touch production code: release-line
    repairs, not settled here.

- **/dashboard yield dropped** (Alex, room #618): `bot-native-commands.ts` and its registry test are beta.4's bytes
  again. The yield (#142532, closed upstream unmerged) protected a Mini App `/dashboard`. Since #161369 the Mini App
  registers `/controlui`, so the yield only hid core `/dashboard`. Upstream's `bot-native-command-dispatch.miniapp`
  test passes again. Earlier carries recorded it as failing (the 10.1 notes).

## The 72 11.4 repairs reviewed against the carry (2026-11-16)

Alex, room #620: "Review the 72 first", then port what applies, requalify, deploy rh-bot first. The census above
counted 72 of its 121 as touching production code; 11 of those change only tests and fixtures, and were not reviewed
further. Five read-only lanes read the other 61 against the carry's code. Before porting, each NEEDED verdict was checked again: no ancestry, no `-x` source in the carry, and merge-tree
onto the carry. Where main has its own version of the fix, the port takes main's, since beta.4 is cut from main.

**Ported** (six `-x` picks of main's commits, in PR-number order):

| pick    | upstream                | what it fixes                                                                               | how it applied                                                                                                                                                                                        |
| ------- | ----------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| f6b4f60 | #187499 (`f980e011502`) | exec approval for recursive shell assignments                                               | conflict only in the integration test: both the carry's dynamic-predicate test and the pick's test kept; product files equal upstream's                                                               |
| 4e8b681 | #187653 (`3f34977399e`) | exec approval for legacy `$[...]` arithmetic                                                | the pick's test inserted; the change equals the pick's own                                                                                                                                            |
| 35e5301 | #188023 (`9ca944e298b`) | Code Mode cells stop when tool reply decoding fails (11.4's `25bc7fd6007`)                  | clean                                                                                                                                                                                                 |
| 9bb63ba | #195400 (`e2a180733f7`) | Telegram restart recovery leaving final replies silent (11.4's `cf9a023c222`)               | clean                                                                                                                                                                                                 |
| f156f1a | #196297 (`ac797242b03`) | conversations with enabled automations kept from automatic archiving (11.4's `a447dc11a65`) | import conflict: the carry keeps `resolveCronJobBoundSessionKeys` where main has `resolveCronJobSessionBindings`; the new maintenance test adapted to beta.4's one-argument `classifyScheduledParent` |
| f3ef01c | #197960 (`285f053854c`) | auth refresh retaining a closed plugin scope (11.4's `7420e1f3807`)                         | import conflict; the change equals the pick's own                                                                                                                                                     |

`623fd6dad99` (beta.4's #199512 backport, automation links follow the conversation) is a different PR from #196297:
beta.4's automation index registers no session-maintenance preserve provider, and the pick adds it.

**Deferred, each with its reason:**

- `25ba38e6ebf` / main `56493a1a999` (#195459, Doctor transcript repair heap). The carry's file differs from the
  pick's base by 52 lines from main `fce0e56fc0a` (schema 39) and `7ce05f41e0a`, which beta.4 lacks, so the pick does
  not apply. The bots' exposure is small (read-only, 2026-11-16 15:49Z). Every agent database's repair cursor is
  `{"phase":"complete"}` (version 1), so this carry's Doctor reopens only the masked-provider pass. That pass reads only
  rows containing `"provider":"***"`. The counts are 0 rows on rh-bot, 1 on mac-mini ailybot, and 6 (0.01 MB) on
  mac-mini ratbot; archives are streamed.
- `747fb081578` (disk scans joining database cleanup): does not apply to the carry's tree and needs helpers the carry
  lacks; a race between a disk-budget scan and agent-database cleanup.
- `580028454fb` (a), lease release under maintenance contention: the carry already retries contention; the 11.4 throw
  changes a best-effort release contract for callers not audited here.
- `edd8fbc3ed9` / main `71a7e546a1e` (Doctor widening restrictive allowlists): its trigger is absent on both bots
  (no `skills.allowBundled`, and rh-bot's `secrets.egressProxy` has no `allowedHosts`; read-only, 15:40Z).
- `fd357d6d3f8` (#196570, busy config reloads): relevance low-medium. An automatic plugin reload fences new model
  admissions before it waits for busy work. Main's `e230abd098e` spans 52 production files, so it needs a real port
  at the next rebase rather than a hunk; four 11.4 follow-ups depend on it.
- The transport-host trio `25a72bd5ef1`, `787ce0ad312`, `70586c2f219`: needs a second copy of `@openclaw/ai` in one
  thread, which the built gateway does not have.
- `23ece463973` (Tool Search schema validation): depends on the provider's tool schema profile; looser, not stricter,
  for the bots' providers.
- `a38363bbb0e` (delegation reader): a narrow race on a config change; upstream main has the same gap.
- `11a0a9680d2` (runtime reader ownership): low; port main's version via the 11.4 close-out merge `ea69fcbb62f` with
  the next rebase.
- `71629978971` (#191389, reserved keys in operator CLI `KEY=VALUE` entries): operator CLI input only.
- `b70175def54` (#190497, MEMORY.md on a failed Doctor merge), `9aede0c1e48` (latent, unreachable on the bots by default), and the gateway, channel and exec rows
  rated low or none: `6faf9d96185`, `480d7812929`, `50e6a4a1e19`, `9cb390834ac`, `d760f236366`, `ebee8e52eb9`
  (10a, 10e), `1c0bec9af60` (11c), `7b5e966f1b9`, plus `7f8d87a58c0`, `c73839039a8`, `1cd37884e33`, `6381531048e`
  off the bots' paths.

Two were UNSURE:

- `00275d273c1` (#194362, canonical replay context) is MOOT here. It matters only to a non-legacy context engine,
  and the carry picks the engine from `plugins.slots.contextEngine`, falling back to `"legacy"`. Both bots set only
  the `memory` slot (`memory-lancedb`; read-only, 2026-11-16).
- The `3f2a99268e3` residual (a chat.history assert on rows nested over 1000 levels deep) is deferred. It needs
  pathological input, and upstream main has the same assert.

The rest were PRESENT (beta.4 has the fix in another form), MOOT (the code it patches is not in the carry) or
RELEASE-ONLY (release scripts and formatting). The lane reports are not kept in the repo; the verdicts above are the
record.

**Qualified on the M4** (Node 26.12.1, 2026-11-16), on top of the pushed `3c9b3962c3b`:

- tsgo, all seven lanes with `CI=1`: 0 errors at `f3ef01c6399`. Before the fold, `tsgo:core:test` reported the one
  error the adapted test fixes. A deliberate type error in `session-automation-index.ts` and in
  `test/telegram-lifecycle-notice-send.test.ts` surfaced in `tsgo:core` and `tsgo:test:root`, and nothing else did.
- oxlint and oxfmt on the 38 changed `.ts` files: clean.
- The test-lines, line-cap and max-lines ratchets against `3c9b3962c3b` (`--base ... --no-merge-base`): OK. Without
  `--base` they compare against the M4's `origin/main`, which is from 2026-07-05, and report hundreds of unrelated files.
- 103 test files: each pick's own tests, the tests beside each changed module, and 32 files that import the changed
  delivery-recovery modules. 102 passed. The 103rd, the new automation maintenance test, failed 3 of 18 cases, all at
  main's two-argument `classifyScheduledParent` call and after their archiving assertions had passed. After the fold
  it passes 18 of 18, and `session-automation-index.test.ts` 4 of 4.
- `pnpm build` rc 0 (154 s). One dist chunk defines the reload-roots AsyncContext, counted over `.js` and `.mjs`.

## Owner-only memory visibility from rh-bot (2026-11-16)

On 2026-11-15 Alex approved "Option A" in his Telegram DM to rh-bot: group and team users get memory-backed answers,
but his personal memories stay out of every non-owner read. A subagent of rh-bot's main agent wrote it as `3daa4568bc4`
on the bot's local branch `patch/memory-visibility-20261115` (the 11.3 plugin, +536 -26). The commit was never built,
pushed or deployed. Room #622 (17:16:59Z): "Port A first, one deploy". The source does not apply to this carry: beta.4
changed 36 of the plugin's files, deleted `auto-recall.ts` and changed `lancedb-store.ts` by 233 lines. So the carry
rewrites it on beta.4's store as `5e5ca005d3c` ("feat(memory-lancedb): owner-only memory visibility"). That commit's
message lists what is kept from the source and what differs: every read defaults to `team`; forget and refresh use
the caller's scope; the operator CLI reads as owner and gains `ltm visibility`; the host provider runtime reads as
owner; an owner tag is never written untagged.

**Rollout.** Each row gets a `visibility` tag. The first memory open after the deploy adds the column with every
existing row set to `team`, so no read changes until rows are tagged with `openclaw ltm visibility owner <id...>`.
rh-bot's table holds 662 rows and 18 MB (read-only, 2026-11-16). Once the column exists, a build without this commit
cannot store memories: LanceDB 0.40 refuses the append ("Append with different schema: ... missing=[visibility]",
measured on the M4). The deploy kit therefore copies the LanceDB directory in step 3, while the writers are stopped,
and `rollback_full` puts that copy back.

**What it does not do.**

- Automatic recall is `team` for every turn, as in the source: the prompt hook has no `senderIsOwner`. Beta.4's hook
  context does carry `memoryAudience`, which the host mints as owner-private only for the owner's direct chat, so it
  could scope automatic recall for the owner later.
- `memory_recall` keys on `senderIsOwner` alone, as the source does. In a group where Alex is the sender, it returns
  owner rows, and the reply goes to the whole group.

**Kit changes for this deploy.**

- The schema targets are read from `src/state/openclaw-schema-versions.ts`, where beta.4 moved both constants; the
  contract files only re-export them. The old parse found nothing at `758a9f572a4`, and the rh-bot preflight failed
  "schema targets not parsed". This affects `preflight-115b4.sh`, `deploy-115b4.sh` 0d and `verify-115b4.sh`. Controls:
  agent 27 / state 22 at `bcbaaea09d7` (old layout), agent 38 / state 36 at `758a9f572a4`.
- Step 0c names one exception to "HEAD == running build". It applies only when rh-bot's checkout is exactly
  `3daa4568bc4` on `patch/memory-visibility-20261115`, that commit's parent is the running build, and it changes only
  `extensions/memory-lancedb`. The deploy detaches HEAD and never touches the branch. A rollback restores the running
  build's commit.

**Qualification** (M4, 2026-11-16, `5e5ca005d3c` on `758a9f572a4`, clean tree):

- tsgo: 7 lanes with `CI=1`, 0 errors. The positive control fired in `extensions:all` and `extensions:test`
  (product 1, test 1, other 0), and the tree was clean after the restore.
- oxlint (10 files), oxfmt, and the test-lines, line-cap, max-lines and assertion-safety ratchets against `758a9f572a4`:
  all rc 0.
- Tests: 27 of 27 files pass. These are the 26 non-live `extensions/memory-lancedb` files,
  `test/memory-lancedb-system-turn-capture.test.ts` and `src/plugins/contracts/boundary-invariants.test.ts`. The new
  `lancedb-store.visibility.test.ts` takes 8 s wall.
- The first pass (`148ddb31d8c`) failed four checks, and each was fixed in the commit rather than waived:
  - `index.ts` went to 702 counted lines against its 700 cap. Automatic recall now keeps upstream's call and the store's
    default scope.
  - oxlint found a spread inside `.map`, and sorts without a compare function.
  - `memory-cli.test.ts` still expected the CLI search without its owner scope.

## Owner memories in groups is a config option (2026-11-16)

Room #626 (18:23:21Z), A2: "Make it a config option, default to owner DM only, set my bots to include groups for
owners". `5660b1eb8a7` adds `ownerRecallInGroups` (boolean, default false) to the memory-lancedb plugin config. By
default `memory_recall`, `memory_forget` and `memory_refresh` read owner rows only when the host passes the owner-private
memory audience. The host mints that audience only for the owner's direct chat and that chat's lineage
(`src/plugins/memory-audience.ts`). With the option true, any turn the runtime marks `senderIsOwner` reads owner rows
too, which is the rule `5e5ca005d3c` shipped. Automatic recall is unchanged and stays `team` for every turn.

**Rollout.** rh-bot runs `bc3935e26ee`, whose rule is the same as the option set to true, so its behaviour already
matches Alex's choice for his bots. The deploy kit's new step 6b writes `ownerRecallInGroups: true` into
`openclaw.json` after doctor, while the gateway is stopped. It writes only when the target's manifest declares the key;
`OWNER_RECALL_IN_GROUPS=false` leaves the default. An older build refuses the key: its manifest has
`additionalProperties: false`, and the gateway exits 78 on an unrecognized key. Both kit rollbacks restore
`openclaw.json` from the backup, which removes the key. Any other move to a build before `5660b1eb8a7` must remove it
first. Both bots' files reproduce byte-exact as 2-space JSON and have a `memory-lancedb` config object (read-only,
2026-11-16), so step 6b applies on each.

**Qualification** (M4, 2026-11-16, `5660b1eb8a7` on `758a9f572a4`, clean tree):

- tsgo: 7 lanes with `CI=1`, 0 errors. The positive control fired in `extensions:all` and `extensions:test` (product 1,
  test 1, other 0).
- oxlint (11 files), oxfmt, and the test-lines, line-cap, max-lines and assertion-safety ratchets against `758a9f572a4`:
  all rc 0. oxfmt ignores `**/*.json`, so nothing checks the manifest's formatting.
- Tests: 27 of 27 files pass, the same set as before.
- Two mutations of `memoryVisibilityScopeForCaller` each fail `lancedb-store.visibility.test.ts`. The pre-A2 rule
  (`senderIsOwner` alone) returns the owner row to the owner in a group with the option off. Audience-only returns
  none with the option on. The restored code passes.
- Step 6b's writer was run on eight synthetic configs. It applies true, and is a no-op when the value is already set.
  It skips under the old manifest and when no entry exists. It applies false over true. It refuses a missing config
  object and a file whose formatting does not reproduce. It keeps mode 600 when it writes.

## 11.5: the carry moves to the v2026.11.5 tag (2026-11-17)

Upstream v2026.11.5 went to npm `latest` and `beta` on 2026-11-17 at 4:59 AM EST (tag object `0581065e2e2`, commit
`e13cf15ece9`). It is beta.4 (`2c173a37a48`) plus 66 commits, 31 of them runtime. None of the 31 was in rh-bot's
`bc3935e26ee`, checked by PR number and by subject (control: 19 "carry upstream" hits). Alex, room #636: move the carry
to 11.5, backport #192743/#193548, fix the `memory_refresh` ids, qualify on the M4, deploy rh-bot, soak briefly, then
mac-mini.

**The merge** (`d3948eb27f2`, parents `08bc269302b` and `e13cf15ece9`). 19 files changed on both sides; 14 merged
cleanly, and an added-line audit of those 14 found none lost (control: run against the carry itself, it reports 14).

- 11.5 restores array-based compaction (#199561, from main `a4cc2adb5d1`) and deletes beta.4's bounded-source modules
  (19 files, among them `compaction-safeguard-source.ts`, `bounded-compaction-session.ts`, `prepared-compaction.ts`
  and `session-compaction-source*.ts`). The merge takes 11.5's side there.
- `compaction-safeguard-budget.ts` is the carry's (post-#195028: `contextChars`, the heading kept on a cut). 11.5's
  copy predates #195028 and still has `reservedChars`; 11.3, main and the carry all have the later version.
- `compaction-safeguard.ts` takes 11.5's imports from `compaction-safeguard-context.ts`; its body keeps the carry's
  #195028 suffix assembly and `formatQualityFeedbackReasons` (#721).
- `request-budget.ts` drops `projectCompactionReplacement`, which no caller is left to use.
- `32b0d922e9d` regenerates the assertion-safety baseline (2378 -> 2377 files, 5392 -> 5390 assertions) and the
  config docs baseline.

**A regression of the merge, fixed in `72fb8088c35`.** Dropping `projectCompactionReplacement` also dropped the
`shadowedEntryCount` it set on the projected boundary (`8c77e2f40f4`). The committed boundary renders that count, so
the budget estimate priced a shorter request than the one it committed. On the merge, `agent-session-compaction.test.ts`
failed 1 of 19 (`tokensAfter`) and `agent-session-compaction-headroom.test.ts` 2 of 11; both pass on the carry and
on bare 11.5. 11.5's inline `projectReplacement` now sets the count with `countCompactionShadowedEntries`; 19/19 and
11/11.

**`0da626afded`**: 11.5's `server-plugin-subagent-runtime.fork-transport.test.ts` (#197203) expects the bare summary,
and the carry renders the checkpoint line inside it. The test failed on the beta.4 carry too. It now expects
`[compaction checkpoint <id>: shadows 1 earlier entries]`.

**Fixes from rh-bot's 2026-11-17 log review**:

- `b60e6113f01` fix(memory-lancedb): `memory_refresh` showed 8-character ids and replace needs the full UUID
  (`lancedb-store.ts` rejects anything else with "Invalid memory ID format"). The preview and the replace
  confirmation now show full ids. The replace test takes its id from the preview text.
- `a39d444826b` backports #192743 (`352e51e78c6`, `-x`): archives are read as streams with a 4 GiB disk ceiling, in
  place of the `stored.length + 1 MiB` bound that refused most real archives. Only the reader, its callers and their
  tests are taken. The Usage half builds on six main-only Usage PRs (#188621, #190295, #190938, #191852, #192270,
  #192732), so Usage keeps its materialize path, which now streams. #193548 is not ported: it deletes
  `materializeSessionArchiveForRead`, which the carry's usage worker still calls.

**Qualification** (M4, Node 26.12.1, 2026-11-17, `a39d444826b`):

- build rc 0; tsgo all lanes rc 0; the assertion-safety, line-cap, mock-export and test-lines ratchets, the SDK
  surface, wrapper invariants, conflict markers, prompt snapshots and config docs: all rc 0.
- oxlint: only `max-lines` on `ingress-drain.ts` (753) and `ingress-monitor.ts` (701), as in the beta.4 quals. 11.5's
  own copies are longer (885 and 800).
- oxfmt: clean on 740 files.
- Tests: 319 files (every test file 11.5 changed that exists here, plus each fix's tests and sibling tests). 3 files
  failed, 116 tests, all inherited: `test/scripts/ci-workflow-planning.test.ts`, `ci-workflow-guards.test.ts`
  and `install-sh.test.ts` fail 100, 14 and 2 tests on the beta.4 carry, on bare 11.5 and on the merge alike (each file
  run on its own on all three trees).
- The fixes' own runs before the cherry-pick: `memory-refresh-replace` 7/7, `archive-compression` 5/5,
  `session-transcript-readers` 15/15, the usage owner-attribution integration 14/14, all failing before on product
  code at `08bc269302b`; 91 files, 90 passing, the 91st (`session-cost-usage-worker-io.test.ts`) fixed in its
  preload and then 9/9 twice.
- Not run: the full `pnpm test` suite and live channel proof.

**Deploy.** The bundle (`dist-bundle-a39d444826bf.tar`, sha256 `bb56b797b393…`) comes from a plain `pnpm build` after
the gate, since the fast gate's E2E prep rebuilds dist in place.

- rh-bot: deployed 2026-11-17 at 1:53 PM EST in an idle window. Doctor rc 0 in 102 s; backup in
  `/Volumes/SSD512/oc115b4-dbbackup-20261117T184504Z`. Verify: HEAD and build id `a39d444826b`, healthz/readyz
  200/200, state DB 36 and agent DBs 38, local-only PASS, 41 of 41 fork markers in the dist.
- rh-bot soak, gateway pid 31870, 1:48 to 3:59 PM EST: no restart, RSS 132 to 1067 MB with no memory-pressure
  lines, 10 Telegram ingress events all completed on the first attempt (both DMs answered, unmentioned group
  messages skipped), 0 errored turns, 0 failed automation runs.
- The kit's real-turn gate counted `[telegram] Inbound message` lines. That line is in neither the beta.4 carry's
  source nor 11.5's (rh-bot's last one: 2026-11-16 10:38 AM EST, before the beta.4 deploy), so the gate read
  PENDING through real turns. It now counts completed `channel_ingress_events` rows, and counts sends as message-tool
  deliveries plus `final delivery outcome=sent` lines; on rh-bot it reads 10 inbound, 4 sends. One of its failure
  patterns, `decision=surface_error`, is in neither tree either.
- mac-mini, attempt 1 (5:28 PM EST, from 11.3 `bcbaaea09d7`): step 0d's GitHub fetch ran 62 minutes and ended
  `fatal: early EOF` / `fetch-pack: invalid index-pack output` with a 562 MiB partial pack (about 150 KB/s). The
  script stopped there, before the gateway (`FATAL (nothing stopped yet)`). The objects 11.3 lacks are 2.1 GB: a git
  bundle of `a39d444826b` minus `bcbaaea09d7`, built on the M4 in 23 s and copied over the LAN in 309 s, was fetched
  into the private ref `refs/oc115b4/seed`. The deploy's own GitHub fetch then took 1 s and still set the target ref
  from GitHub.
- mac-mini, attempt 2 (6:42 PM EST): the 11.3 gateway stopped at 6:45 PM EST in 28 s, logging two
  `shutdown step failed (gateway close)` lines (plugin runtime cleanup past its hard deadline). Backup 14 minutes
  (`/Volumes/Storage/oc115b4-dbbackup-20261117T234528Z`). Doctor rc 0 in 585 s migrated the state DB 22 -> 36 and
  five agent DBs to 38, and wrote six `*.pre-startup-migration-*.bak` files (6.6 GB, 7:04 to 7:05 PM EST) under
  `~/.openclaw`; verify counts these as "written by the gateway itself", but the gateway started at 7:09 PM EST.
  Deployed at 7:14 PM EST, gateway pid 9871.
- mac-mini verify: HEAD and build id `a39d444826b`, healthz/readyz 200/200, every DB at its target, local-only
  PASS, 41 of 41 fork markers. The real-turn gate reads PENDING: the six group messages since the restart were each
  `skipping group message` with `reason: no-mention`, and no DM had arrived. The fleet-loop cron resumed (its run
  in flight at the stop ended `Gateway stopping.`; the next ran 7:11 to 7:32 PM EST, ok).
- Verify's `model-start`/`model-resp` counts (`[model-fetch] start`) read 0 on both hosts, and also on mac-mini's
  11.3 stdout log earlier that day, so the log half of the local-only check has a zero denominator. The JSON file
  log names one provider all day, `gpufarm`.

**`voice` refused at mac-mini's first 11.5 start; #194480 ported in `25e4e96d3f6`.** At 7:09:37 PM EST the `voice`
agent's startup preparation failed with `SQLite worker queue capacity reached` (`open-wait` 5754 ms, `open`
10043 ms; the five agent DBs open together, and `main`'s is 4.8 GB, with 7 to 17 s validations). 11.5 retries only
SQLite locks around open and migration (`retryLockedPreparation`, `shouldRetry: isSqliteLockError`) and only pool
overload around the deletion-journal read, so `failPendingAgentDatabase` recorded a lasting
`agent-database-inspection-failed` refusal with Doctor advice. The refusal is in-process (`refusalsByState`), and
while it stands `runSessionRegistryMaintenance` skips every minute with `session child inventory incomplete`
(rh-bot's skips stopped 10 s after its start; mac-mini's kept going), so session-registry pruning is paused for all
agents. `voice` itself had been idle since 2026-09-18, and its only cron (`heartbeat-voice`) is disabled. Upstream
fixed this on main in #194480 (`953b2dd17e6`, 2026-11-06), after the 11.5 branch point. Alex, room #640: backport,
no restart. The port keeps 11.5's publication error handling (11.5 has no `AgentDatabaseStartupPublicationError`)
and leaves out `scripts/perf/agent-startup-inspection.ts`, which 11.5 does not have.

**Qualification of the port** (M4, Node 26.12.1, 2026-11-17). The commit is `20fda90a320`: `25e4e96d3f6` with
`oxfmt` applied to `agent-database-admission.ts`, which changed indentation only.

- tsgo core and core:test rc 0. A positive control fired in `agent-database-startup.ts`,
  `agent-database-admission.ts` and `agent-database-startup.journal-bound.test.ts` (one hit each). oxlint was clean on
  5 files and oxfmt on 6. The test-lines, line-cap, max-lines and assertion-safety ratchets against `a39d444826b` were
  all rc 0, and so was `docs:check-mdx`.
- `docs:check-links:anchors` reports 5 broken anchors, the same 5 as on the beta.4 carry `08bc269302b`. None is in, or
  points at, the one doc the port changes.
- Tests: 56 files. They are the changed tests; every `src/state/agent-database-*`,
  `src/gateway/server-agent-database-startup*` and `src/cron/session-registry-maintenance*` test; and every test that
  names the admission functions. 53 passed on the first run. The other 3 failed with `listen EINVAL` on unix sockets
  under the runner's long `TMPDIR`, which is past macOS's 104-byte socket path limit:
  - `server-agent-database-startup.test.ts`: the 2 `recover` cases of 13 timed out at 120 s;
  - `server.spawn-broker.test.ts`: 5 of 9;
  - `worker.transcript-failure.test.ts`: 3 of 3.
    With `TMPDIR=/tmp/c115s` all three files pass (13/13, 9/9 and 3/3), both at the port and with `a39d444826b`'s two
    product files, with no `EINVAL`.
- Before: the changed tests fail 15 cases against `a39d444826b`'s `agent-database-startup.ts` and
  `agent-database-admission.ts`, all of them new retry or repair-hint cases. That is 6 of 24 in
  `server-agent-database-startup.preparation.test.ts`, 2 of 20 in `agent-database-admission.test.ts` and 7 of 29 in
  `agent-database-startup.journal-bound.test.ts`.

**`voice` retired on mac-mini (Alex, room #641).** `voice` was the agent behind a Twilio phone bridge, a local
`server.js` on :3456, published at `kebablebot.aism.app` by a Cloudflare tunnel. Its `/call` and `/sms/send` routes
answered the public internet with no authentication. The agent's only sessions were two cron heartbeats (2026-09-11
and 09-18). The bridge and tunnel LaunchAgents were stopped and disabled. The bridge, the agent's DB and its cron job
are archived on mac-mini under `/Volumes/Storage/agent-work/voice-retire-20261118/`.

`openclaw agents delete voice` removed it from the config and deleted its cron job. It then returned `UNAVAILABLE`,
because the session purge hit the in-process 7:09 PM refusal: twice, at 8:05 PM EST after 27 s and at 8:07 PM EST
after 204 ms. With `voice` out of the config, session-registry maintenance completed again (8:05:48 PM EST), after
skipping every minute since 7:09 PM. `/readyz` then turned 503, with `failing: ["agent-database:voice"]`; verify had
read it 200 at 7:14 PM EST with the same refusal standing. The cause is readiness's refusal filter,
`listAgentDatabaseAdmissionRefusals().filter((refusal) => !canIsolateAgentDatabase(cfg, refusal.agentId))` in
`server-runtime-state-prepare.ts`. `canIsolateAgentDatabase` (`agent-database-admission.ts`) is true only for an agent
in the config that is not a reserved system agent (`openclaw`, `crestodian`) and is neither the ambient owner nor the
legacy compatibility agent. Such an agent's refusal does not count. Once the agent leaves the config, the same refusal
fails the whole gateway's readiness until a restart. Alex, room #642: deploy the backport now.

**First 20fda90 deploy rolled back on a kit false positive (2026-11-17).** The idle gate opened at 11:12 PM EST after
73 busy probes. The gateway (pid 9871) stopped at 11:15 PM EST, the backup took 19 minutes (6.9G, 11 DBs, to
`/Volumes/Storage/oc115b4-dbbackup-20261118T041513Z`), and doctor `--fix` returned 0 after 802 s. Doctor's agent
deletion journal step finished `voice`'s deletion. It first logged `Prepared agent database schema in
.../agents/voice/agent/openclaw-agent.sqlite for pending deletion recovery`, then removed `agents/voice/agent/`
(directory mtime 11:47 PM EST). The kit's post-doctor schema check loops over the agent DBs it globbed before
doctor. It read the missing file as `NOT MIGRATED ... unable to open database file` and ran a full rollback:
`a39d444826b`, its dist and extension dists, LanceDB, config and 10 DBs restored. `voice`'s restore failed because its
directory was gone, which is what the deletion wanted. The gateway came back on `a39d444826b` at 11:53 PM EST (pid
41645), down 38 minutes.

That restart then hit the bug the backport fixes. At 11:54:10 PM EST `a39d444826b` refused the system agent's
`openclaw` DB with `SQLite worker queue capacity reached`. `openclaw` is `SYSTEM_AGENT_ID`, so the refusal cannot be
isolated, and `/readyz` reads 503 with `failing: ["agent-database:openclaw"]`. `main` finished preparing at 11:55:34
PM EST and Kebablebot answers. The restored DB files are new inodes, so the gateway also logged `Deferred restart
resume failed for agent ratbot` and `... for agent main`: `Session database target changed outside captured
discovery custody`. The idle gate had found nothing running at the stop.

A re-run cannot trip on `voice` again. Its file is gone, so the pre-doctor glob no longer lists it, the live set is
10 against mac-mini's floor of 10, and the target's doctor drops a missing registered DB with `Skipped missing
registered agent database` rather than failing (`state-migrations.media-persistence-targets.ts`). The kit lesson: a
post-doctor check must not count a DB whose agent is out of the config and whose journaled deletion doctor completed.
The deploy was relaunched on the same idle gate at 11:58 PM EST against pid 41645.

**Doctor restarts the gateway, and the rollback reverted what it took in.** `doctor --fix` restarts a managed gateway
it finds stopped (`restoreGateway` in `doctor-maintenance.ts`; `leaveStopped` is false without
`OPENCLAW_UPDATE_IN_PROGRESS`). The a39d deploy's doctor did it too. At 11:46:58 PM EST it started 20fda90 (pid
29301), which ran until the rollback's SIGTERM at 11:48:02 and was still shutting down at 11:48:57, past its
deadline. The rollback had waited only for port 18789 to close. In that minute it took 11 Telegram updates from one
bot's stream, 592482259 to 592482269 (10 queued during the outage, 1 new at 11:47:29), and confirmed the offset. The
restored state DB predates them, and the restored gateway's first update was 592482270, so none were replayed. The
detailed log records 8 as `no-mention` in one group chat, which needed no reply; the other 3 left no
auto-reply line. The same gateway retried `openclaw`'s capacity refusal (`startup capacity reached; retrying
preparation agentId=openclaw phase=open attempt=1`, 11:47:21) and recovered it at 11:47:28, the first live run of
the backport's retry. Kit fix, `deploy-115b4.sh` 032d6a56 (was 71d1e37d): step 6a stops doctor's gateway and waits for
its process before any check reads the DBs; `rollback_full` waits for the process, up to 360 s, and restores
nothing while it lives; step 7 re-records the log offsets so verify counts only the real restart; the time window
covers mac-mini's 05:00 Time Machine run (03:50-05:50).

**Second relaunch refused on disk (12:30 AM EST, 2026-11-18), nothing stopped.** Free space on mac-mini's data volume
fell from 21,937 MiB at 11:12 PM to 16,337 MiB, under the 2,648 MiB budget plus the 15 GiB floor. The rollback
rewrote about 6.5 GB of DBs in place while a Time Machine local snapshot from 5:00 AM EST on 2026-11-17 exists
(Time Machine auto backup is off; `com.openclaw.tm-daily-backup` runs `tmutil startbackup` at 05:00). The 05:00
run on 2026-11-18 replaced that snapshot with `2026-11-18-050031`, and free space read 22,842 MiB at 11:48 AM EST,
so the snapshot was holding it. Alex, room #643: waive the floor to 10 GiB and deploy tonight; the waiver file names
that ruling and applies only if the 15 GiB floor does not fit. The idle-gated launch is scheduled on the M4 for 11:00
PM EST against pid 41645.

**The macOS update could not be installed unattended (11:00 PM EST, 2026-11-18).** From 11:48 AM EST macOS prepared
an update on mac-mini (automatic install is on), and free space fell to 12,675 MiB by 1:24 PM, under the 12,888 MiB
the deploy needs with the 10 GiB waiver. Alex, room #644: install macOS 26.7.3 at 11:00 PM, then deploy. `sudo -n
softwareupdate --install 'macOS Tahoe 26.7.3-25G342' --agree-to-license --restart` downloaded the update and then
exited 1 with `Failed to authenticate`: on Apple silicon the install needs the owner's password, which passwordless
sudo does not supply. The job saw no install for 10 minutes and stopped without running anything else. Free space
had recovered to 21,922 MiB by 11:00 PM, with `com.apple.os.update-MSUPrepareUpdate` still listed (the cause of the
recovery was not measured), so the deploy was launched alone at 11:12 PM EST against pid 41645 under the #643 waiver.
mac-mini stays on 26.6.2 until the update is installed with the owner's password.

**Third relaunch refused on config (11:14 PM EST, 2026-11-18), nothing stopped.** The kit's local-only assertion
(Alex, 2026-10-01: every provider points at gpufarm.lan) failed 3 ways on a `chatjimmy` provider that Alex's bot
added at 6:15 PM EST: `models.providers.chatjimmy.baseUrl='http://127.0.0.1:8788/v1'`, plus
`chatjimmy/llama3.1-8B` in `agents.defaults.models` and `modelPolicy.allow`. 8788 is a POC proxy to chatjimmy.ai
that the gateway's process supervisor started at 7:53 PM; a v2 on 8789 started at 9:40 PM the same way, so a
gateway restart ends both. Alex, room #645 (8:51 AM EST, 2026-11-19): keep it and deploy tonight. Kit
`deploy-115b4.sh` 1028763e and `verify-115b4.sh` 204ac6b5 except exactly provider `chatjimmy` at
`http://127.0.0.1:8788/v1` on mac-mini and the refs naming it; the primary and fallbacks must still be gpufarm
models. Checked on the live file (PASS) and against three controls that still FAIL: the same file as rh-bot,
chatjimmy moved to 8789, and chatjimmy added as a fallback. The deploy is scheduled for 11:00 PM EST on 2026-11-19,
and starts the two proxies again afterwards if nothing listens on their ports.

**Deployed (10:16 AM EST, 2026-11-19).** Alex said "proceed" at 9:39 AM EST, so the deploy ran then instead of at
11 PM. The idle gate passed at 9:40 AM; the gateway (pid 41645) stopped at 9:44:15 AM and exited in 8 s. The backup
of 10 DBs (6.9 GB, quick_check clean) took 25 minutes. Doctor ran 336 s, and step 6a stopped the gateway it started
(pid 96089), which exited and released 18789 after 58 s. 20fda90 started at 10:16:13 AM as pid 1394: `/readyz` 200
with `failing: []`, build id `2026.11.5-20fda90a3207`, three Telegram providers, state DB v36 and all four agent DBs
v38 (including `openclaw`), no `capacity reached` or `retrying preparation` lines, local-only PASS with the #645
exception, and all 41 fork markers present. The outage ran from 9:44 to 10:16 AM, 32 minutes. One `Deferred restart
resume failed for agent main: Session database target changed outside captured discovery custody` at 10:17:20 AM,
the same as after the 2026-11-17 restores. Doctor's report still lists the retired voice agent DB and the voice-calls
state DB, whose files are gone. The chatjimmy proxies were started again at 10:23 AM (8788 pid 11867, 8789 pid
11870; `/v1/models` 200).

**After the deploy.** The four-hour RSS watch (pid 1394, every 5 minutes, to 2:24 PM EST) read `ps` RSS between 331
and 2,207 MB with no upward trend, and the gateway logged no `[diagnostics/memory]` line. `/readyz` was still 200
with `failing: []` at 2:25 PM EST.

A verify re-run at 2:25 PM EST failed its real-turn gate: 67 `isError=true` agent ends since the restart and no
`telegram final delivery` lines. Neither count means what it looks like. This gateway logs `embedded run agent end`
only for errors (0 `isError=false` lines in the whole log, 642 `isError=true`), and mac-mini's bots logged 0 final
delivery lines on 2026-11-17 and 2026-11-18 as well. The gpufarm gateway answered mac-mini's chat completions 200
about 1,400 times from 15:00Z to 19:30Z, 124 to 351 an hour, inside the 82 to 634 an hour of the two days before. The
real change is 66 `503`s for `qwen38-27b-rtx5090-prod` from 11:04 AM EST, each after about 120 s: 49 in AILYbot
subagent sessions, 10 in AILYbot cron runs, 5 in Alex's RatBot DM, 1 in his Kebablebot DM and 1 in a Kebablebot
group. The 5090's router on mini-beast (`mini-beast.lan:8080`) produced them itself: its
`router_requests_total{status_code="503"}` read 67 against 3,924 `200`, with `router_backend_up` 1 and 6 requests
in flight. Before 2026-11-19 mac-mini had seen one 5090 `503`, at 21:00Z on 2026-11-18. These look like capacity
refusals on the single 5090 rather than a 20fda90 regression, but the cause on the router was not established.

**A scheduled CLI send wedged rh-bot's DM; upstream #199365 carried in `ec06c3a5efa` (2026-11-19/20).** From 10:25 AM
EST on 2026-11-19 every Telegram message in Alex's DM with requesty (`@requestymcrequestfacebot`) failed with
`ReplySessionInitConflictError: reply session initialization conflicted ...; please retry your message.` The gateway
log has 1,956 failed dispatches across 4 messages, each kept for retry (up to 195 attempts), and no reply for 11
hours; k8s Loki (`{job="openclaw-gateway",host="rh-bot.lan"}`, `service_name="requesty"`) has 8,368 conflict lines.
The last reply before it was at 11:40 PM on 2026-11-18.

The trigger is the scheduler's Daily Workspace Audit, which runs at 6:00 AM and sends to that chat with
`openclaw message send`. The CLI client connected at 6:00:31 AM, and at 6:00:48 the CLI process committed the delivery
row into the DM's session itself (`transcript_events` seq 41404, model `automation-result`, idempotency key
`outbound-delivery:...`). The gateway's resident session actor kept its older copy of the session, so every
reply-session initialization after that lost its compare-and-swap. This is upstream #199155 (reported on stable
2026.11.5, Telegram and Slack, the same wedge until a restart). A gateway restart cleared it at 9:25 PM EST. The audit
primed the DM again at 6:00:36 AM on 2026-11-20 (seq 41486), and a second restart at 10:39 AM cleared that before a
message hit it. mac-mini logged 174 CLI sends from 2026-11-17 to 2026-11-19 and no conflict, so it is exposed but
was not hit.

Upstream fixed it in #199365 (`f06e5cda8f7`, merged 2026-11-19 13:52Z, in no stable tag yet): every Gateway `send`
goes through the Gateway's own message runner, which commits the route and the transcript row, and the caller-side
`recordGatewayActionSend` and `callerRecordsDestinationHistory` are removed. `ec06c3a5efa` is that commit
cherry-picked with `-x` onto `20fda90a320`, with no conflicts. The carry already had the `gatewayClientScopes` fields
the fix threads through (`deliver-contracts.ts`, `deliver-core.ts`).

**Qualification** (M4, Node 26.12.1, 2026-11-20, `ec06c3a5efa`, clean tree):

- `tsgo:core` rc 0 (incremental; the cache was rewritten by the run).
- The fix's focused tests: 6 files, 139 tests, 0 failures (`send.test.ts`,
  `send.destination-transcript.integration.test.ts`, `message-action-send.test.ts`,
  `message-action-send.mirror-order.test.ts`, `outbound-send-service.test.ts`, `zalo-message-tool-delivery.test.ts`).
- `test/cli-send-destination-transcript.runtime.e2e.test.ts` (a real CLI process sends through a resident Gateway,
  then the resident agent appends a tool turn) passes against the build of `ec06c3a5efa`. The e2e harness rebuilds
  `dist` from the working tree before it runs, so a run against an older `dist` is not a control.
- Negative control: the same e2e with the six production files of the fix put back at `20fda90a320` (the test
  kept) fails, `expected undefined to be truthy`, 1 of 1. The tree was then reset and `dist` rebuilt at `ec06c3a5efa`.
- Plain `pnpm build` rc 0 in 117 s, build-info `ec06c3a5efa`; bundle `dist-bundle-ec06c3a5efab.tar`, sha256
  `8e2848c86dd5...`. `callerRecordsDestinationHistory` is in 0 files of the new `dist` and in 5 of `a39d444826b`'s.

**rh-bot's checkout moved to SSD512 (Alex, room #653).** The first deploy attempt (10:44 AM EST, 2026-11-20) stopped
nothing: step 0f refused on the 15 GiB floor. Its own step 0d had used 2.0 GB of the internal disk: git negotiated from
all ~9,100 local refs, gave up, and fetched 274,370 objects for a target 2 commits ahead of HEAD (mac-mini's 62-minute
fetch on 2026-11-17 was the same thing). Free space on rh-bot had fallen from 34,616 MiB at the 2026-11-17 deploy to
14,176 MiB. The main users of the internal disk were a staged macOS update (`/System/Volumes/Update`, 15,149 MiB),
colima's VM disk (14,870 MiB) and the openclaw checkout (20,066 MiB, of which `.git` is 12.5 GiB in 26 packs). The pnpm
store has been on the SSD since 2026-10-30 (`~/Library/pnpm` -> `/Volumes/SSD512/pnpm`), so the checkout's
`node_modules` were full copies, not clones.

The checkout now lives at `/Volumes/SSD512/openclaw-live.noindex/openclaw` (`.noindex` keeps Spotlight off its 359,143
entries), with a symlink at `~/.openclaw/openclaw`; the plist, `/opt/homebrew/lib/node_modules/openclaw` and the
worktrees resolve through it unchanged. Before anything stopped, a temporary LaunchAgent running the gateway's own
wrapper and node read and imported from the copy (launchd itself refuses a plist stored on SSD512, `bootstrap` error 5,
so the probe's plist sat in `/tmp`). The swap stopped the gateway, scheduler and inbox-watcher at 12:24:12 PM EST, ran
a final rsync (itemized delta 0 lines, same HEAD), renamed the internal copy to
`~/.openclaw/openclaw.pre-ssd-20261120T1724Z`, linked the SSD copy and started everything: pid 13470, ready,
healthz 200, one Telegram provider, 0 `Cannot find module`, 0 `EPERM`, no open file on the old copy. The outage was
93 s. The checkout is no longer in Time Machine (SSD512 is excluded; the internal path was included).

Kit changes (`deploy-115b4.sh`): step 0c compares the worktree top with the resolved checkout path; step 0d fetches
with `--negotiation-tip=<HEAD>`; step 0f budgets the bundle and install on the checkout's own volume when it differs
from `$HOME`'s and keeps the 15 GiB floor on `$HOME`'s. The preflight then passed with 0 failures: budget 0 MiB on the
internal disk, 17,369 MiB free.

**Deployed to rh-bot (12:28 PM EST, 2026-11-20).** The idle gate opened at 12:26:52 PM. Step 0d took 1 s, but the
target was already on the host from the first attempt, so the negotiation change was not exercised. The gateway
stopped at 12:28:28 PM, doctor ran about 5 minutes (no DB migrated; every agent DB was already v38), and `ec06c3a5efa`
started at 12:33:36 PM as pid 18185: build-info `ec06c3a5efa`, healthz/readyz 200/200 with `failing: []`, requesty's
Telegram provider started, 0 `Cannot find module`, local-only PASS, `openclaw.json` and the plist unchanged, all 41 fork
markers present. The outage was about 5 minutes. `callerRecordsDestinationHistory` is in 0 files of the live `dist` and
in 5 of the internal copy's (`a39d444826b`), which was then deleted: free space on the internal disk went from 17,960
to 39,561 MiB. Not yet seen live: a CLI send to the DM followed by an inbound turn. The next 6:00 AM workspace audit is
the natural one. mac-mini runs `20fda90a320`, which has the same CLI-send path and logged 174 CLI sends with no conflict
from 2026-11-17 to 2026-11-19; it is not deployed there.

## 11.6: the carry moves to the v2026.11.6 tag (2026-11-20)

Upstream v2026.11.6 (commit `06afb10d3272`, tag object `e780fed30f3a`) is v2026.11.5 plus 406 linear commits. It does
not contain #199365: `callerRecordsDestinationHistory` is in 4 files of 11.6's `src` and of 11.10-beta.1's, and in 0 of
`ec06c3a5efa`'s (beta.1 was cut at 05:24Z on 11-19; the fix merged at 13:52Z). Alex, room #657: skip the 11.5 deploy on
mac-mini, carry 11.6 plus the fix, and deploy it to both bots.

**The merge.** `d577aa1fa52` merges the tag into the 11.5 carry `f0b428b8c5d` (first parent the carry, as the 11.5
merge `d3948eb27f2` did), so `ec06c3a5efa` and the rest of the fork's history stay ancestors. 165 files changed on both
sides; 19 conflicted; the commit message lists each resolution. Two more fixes came from typecheck, not from conflict
hunks: `config-reload.ts` kept a `homedir` import with no caller left (the fork moved its last use into
`config-reload-external-audit.ts`), and `deliver.test.ts` kept 11.6's local `setTestPlugin` beside the fork's import of
the same name from `deliver.plugin-registry.test-support.ts`.

- `subagent-completion-mutation.kernel.ts` merged wrongly, not just with a conflict: 11.6 re-indented the settlement
  block and ort matched the fork's two added lines against the wrong region. The file is 11.6's blob plus those two
  lines (#191857), applied by hand.
- `bash-tools.exec-authorization.integration.test.ts`: taking the fork's side of the hunk would have defined two tests
  twice, because 11.6 already carries both further down. A scan of the 135 code files both sides changed found no other
  test name or declaration defined twice (positive control: it reports exactly those two in the pre-resolution file).
- 31 upstream PRs are carried on both sides. 11 files they touch still differ from 11.6; each difference is fork-only
  work. The fork's moved helpers (`exec-authorization-risks.ts`, `command-explainer/shell-text.ts`) match 11.6's inline
  copies line for line.

`8658b584134` moves `normalizeDenylist`, `denylistBlocksName` and `denylistBlocksPlugin` from `src/plugins/tools.ts`
into `src/plugins/tool-denylist.ts`: the file is exactly at the 700-line cap in 11.6 and the fork's owner-only gate adds
4 lines (`check:line-cap-ratchet --base v2026.11.6`: 700 -> 704).

**On top of the merge**, in order:

- `8658b584134`: the denylist helpers move (above).
- `5b87cf6d31c`: #195612's final maintainer commit `324e470eb41`, which landed after the head the fork carried.
- `6a32b11b768`: the qa-lab thread-memory fixture gives its `memory_search` output a `call_id` (11.6's
  `696f1b3712e` counts only linked outputs).
- `142991bb371`, `156d2f2ae2d`, `de4447b2660`: upstream #198908, #199003 and #199122.
- `7e206675895`: Alex's #200854 at `a84c030947a`, with two fixes the gates here found in the PR head itself:
  `lines[i]?.trim()` (TS2532 under `noUncheckedIndexedAccess` in tsgo:core and check:test-types), and
  `sliceUtf16Safe` from `@openclaw/normalization-core/utf16-slice` in place of `tail` from
  `bash-process-registry.ts`, whose import put two files outside `scripts/pr-lib/wrapper-components.txt` into the
  trusted PR wrapper's closure (`eager-import-closure.test.ts`, "PR wrapper inventory"). Both failed on the PR head
  on its own main base; the same two fixes went to the PR as `7199e72e732` and `f92d202c20c` (Alex, room #660/#661).
- `8e26fe7655c`, `482f646d717`: two fork tests brought to 11.6 (below).
- `fcf025dd6f8`: the config baseline and three codex prompt snapshots, regenerated for #199003/#199122.

**PR audit** (heads fetched 21:1xZ, 2026-11-20; Alex: "finish the upgrade-v2026.11.6 branch with all our carried
forward patches, fixes, and PRs"). Every line each of Alex's 14 open PRs adds over its main base is present in this
head exactly as often as in the deployed 11.5 carry (the merge lost none). Against the current heads:

- At the carried head, or moved only by merges of main with no own commits since: #170110, #189956, #190513,
  #191301, #191649, #191787, #191857, #190572 (its 11-10 confinement commit is in the 11.3 carry point
  `a499477f3c6`), #192999 (one empty CI re-run commit). #191857's newer head also records private consumption in
  main's `consumed` branch of `prepareBlockedSubagentCompletion`; 11.6 has no such branch.
- #170110: the outcome line stays at INFO, for a new reason. The 11.2 one (this branch lacked #174260/#174402) no
  longer holds, as 11.6 has both. Since 11.5 the bots log no `outbound send ok` (rh-bot's last is 2026-11-16), so
  `[telegram] final delivery outcome=` is their only per-answer delivery record at the default level: 265 lines in
  rh-bot's `gateway.log`, 26 on mac-mini on 2026-11-20 by 4:39 PM EST. The PR's `logVerbose` would hide it.
- #190472 stays branch-native: the PR's main base (11-14) is still not in 11.6.
- Test-only, as before: #168611 (also a dependency patch, `@openclaw/crabline`), #175029.
- #200282 is not carried. The fork's owner-only memory visibility (Alex's Option A, room #622, and `A2`,
  room #626: `ownerRecallInGroups`, set true on both bots) owns this policy; the PR's `ownerOnly` (default true) would
  give group chats no stored memories at all, team rows included.
- #200854 is carried on upstream #199122, which it builds on (Alex, room #659), with #199122's own base: #198908
  and #199003. On 11.6 the wake kept the first 179 characters of the last 400 output characters, whitespace
  collapsed, so any longer output lost its ending. `exec-request-preparation.ts` keeps 11.6's shape for the default
  flip (true unless the operator sets false); docs keep 11.6's wording where main's describes work absent here
  (#188465 durable processes, #192369 visible spawned-session wakes, the Control UI `wakesSession` card).

Alex's PRs merged upstream but absent from v2026.11.6 (checked by ancestry, by PR number in the tag's history, and by
line presence): #191687, #151923, #151099, #178677 and #189935 are carried, their remaining differences being test
lines or main's merge shape; #155273 as before (the carry holds the same dedupe). #195612 merged with a maintainer
commit after the head the fork carried; `324e470eb41` is cherry-picked (no behavior change: the Stop source is
released on the fast-abort result and reply settlement instead of in a `finally`). #193829 stays uncarried: #184243 is
still not in 11.6, and its merged test cannot speak to 11.6 (6 of 17 fail on bare 11.6, one on the main-only
`createDirectDeliveryDispatch`).

Schema and toolchain are unchanged from the deployed 11.5 carry: agent 38, state 36, pnpm 12.15.0, node
`>=24.16.0 <25 || >=26.1.0`. No migration runs on deploy, and the 11.5 carry stays a valid rollback.

**Qualification** (M4, Node 26.12.1, `8658b584134`):

- tsgo:core (cold cache), tsgo:extensions, check:test-types: 0 errors. config:docs, prompt snapshots, runtime sidecars
  and the sessions schema check pass after regeneration. Assertion safety and the line cap pass against
  `--base v2026.11.6`.
- Static gate (`qual-116.sh`): build rc 0 (190 s), tsgo:all rc 0, assertion safety and line cap rc 0, format,
  wrapper inventory, plugin SDK surface, test mock exports and conflict markers rc 0. oxlint rc 1 on two `max-lines`
  errors, both inherited: bare v2026.11.6 fails the same rule on the same files with more lines
  (`ingress-drain.ts` 765 there, 753 on the carry; `ingress-monitor.ts` 731 there, 701 on the carry), as 11.5 did.
  Prompt snapshots, the test-lines ratchet and the config docs check rc 0.
- Changed tests at `8658b584134` (`fast-split-116.sh`: 568 files in chunks of 40, then 147 under `src/gateway/`
  one per process; 2026-11-20 20:42Z to 22:35Z): 713 of the 715 files report results (the other two are
  `.live.test.ts` files, which do not run without live opt-in). Counting each test once (Vitest prints some shard
  summaries twice): 9,472 tests, 9,466 passed, 4 failed, 2 skipped. Each failure was run alone on the carry, on
  bare v2026.11.6 and on the deployed 11.5 carry:
  - `extensions/qa-lab/.../server.thread-memory.test.ts` (fork-only): 11.6's `696f1b3712e` counts a tool output
    only when it carries a `call_id`, and the fork's fixture had none. Fails on the carry and on bare 11.6 with
    the fork's test; passes on the deployed carry and on bare 11.6 with the fixture fixed. Fixed in `6a32b11b768`.
  - `src/config/sessions/transcript-grounding.test.ts` (fork-only), "preserves history above 128 while
    preparing its media root once": 6 `stat` calls where 2 were expected, four of them on the test's own
    `state/openclaw-quarantine.sqlite`. 2 of 3 in-order runs of its shard failed; 4 of 4 runs alone passed, and
    so did the deployed carry. Fixed in `8e26fe7655c` by counting the stats under the media root, as its
    `realpath` assertion already does. The file that leaves the SQLite work running was not identified.
  - `test/telegram-final-restart.e2e.test.ts` (fork-only, from the #195400 carry): v2026.11.6 backports #200553
    (`9c20ca8bbb5`), which resends an ordinary final text left in `send_attempt_started` once instead of
    refusing it. The restarted gateway logged `retrying an unconfirmed final text reply` and delivered the
    answer; the test waited for `refusing blind replay` and the notice. Passes on the deployed carry, which has
    the old rule. `482f646d717` asserts the new contract (resent once, delivered once, model not asked again,
    no notice); `telegram-lifecycle-notice-send.test.ts` still covers the notice. Upstream main's copy still
    expects the refusal with the same policy code; it was not run here.
  - `src/gateway/server-close.sandbox-registry.test.ts` (11.6's file, unchanged by the carry), "joins accepted
    sandbox removal across scheduler cancellation after database reopen": `promise resolved "undefined" instead
    of rejecting` at line 89 on the carry, on bare v2026.11.6 and on the deployed carry alike. Inherited: the
    tag's copy of the test differs from main's (+6/-3).
- #199365 negative control on the bare tag: the fix's integration test and e2e, copied into a v2026.11.6 worktree where
  every helper they import exists, both fail on assertions, not on loading. The integration test fails 5 of 5
  (`expected [] to have a length of 1`, the destination's assistant row `undefined`); the e2e fails 1 of 1
  (`expected undefined to be truthy`, the same signature as 11.5's negative control). On the carry both pass: the
  integration test 5 of 5 and the e2e 1 of 1 (below).

**Qualification of the head** (M4, Node 26.12.1, `fcf025dd6f8`, clean tree, 2026-11-20 23:20Z to 23:39Z):

- tsgo:core, tsgo:extensions and check:test-types: 0 errors. config:docs, prompt snapshots, runtime sidecars and the
  sessions schema check pass with no regeneration.
- Static gate: build rc 0 (119 s; `dist/build-info.json` names `fcf025dd6f8`), tsgo:all, assertion safety, line cap,
  format, wrapper inventory, plugin SDK surface, test mock exports, conflict markers, prompt snapshots, the test-lines
  ratchet and the config docs check rc 0. oxlint rc 1 on the same two inherited `max-lines` errors (753 and 701).
- 152 test files: every test file added or changed after `8658b584134` (the fixed failures' files among them), the
  exec, process, abort, dispatch, system prompt, cron tool, config schema, session memory, outbound send and delivery
  queue suites around them, and #199365's `send.destination-transcript.integration.test.ts` and `send.test.ts`. 152
  of 152 report: 2,246 tests, 2,239 passed, 0 failed, 7 skipped.
- e2e: `test/telegram-final-restart.e2e.test.ts` 1 of 1 (83 s) and #199365's
  `test/cli-send-destination-transcript.runtime.e2e.test.ts` 1 of 1 (23 s).

**Deployed to rh-bot (6:51 PM EST, 2026-11-20).** The bundle `dist-bundle-65eb3e94cb18.tar` (558 MB, sha256
`835790100f1e…`) is a plain `pnpm build` of `65eb3e94cb1` on the M4 (73 s). `callerRecordsDestinationHistory`, which
#199365 removes, is in 0 of its runtime files; its three `qa-*` entries are plugin SDK `.d.ts` files, as in the
`ec06c3a5efa` bundle. The idle gate opened at once. Gateway pid 76007 started at 6:56:49 PM: the build id names the
head, healthz and readyz 200, state 36 and agent 38 unchanged (no migration ran), 42 of 42 fork markers in the dist
(new: `selectExecCompletionContent`), config and plist unchanged, local-only PASS. `respond-check.sh` answered `pong`
in 9 s through the gateway and the Telegram account probed ok. `ps` RSS read 177 to 841 MB in the first 36 minutes,
then 212 to 407 MB by 9:12 PM; 11.5's soak read 132 to 1,067 MB.

**mac-mini: the swap and the deploy without the idle gate (Alex, room #662).** ailybot's `preprod-pipeline-collect`
(every 30 minutes) keeps up to four coding and reviewer subagents writing every few seconds. The swap gate's 240
probes (1:48 to 7:21 PM EST) never saw its 120 s window; the longest gap was 106 s. Alex chose to go ahead and cut
the subagents.

- Swap (`relocate-checkout-ssd.sh`, 7:23 PM): final delta 0 for the checkout and the store, symlinks in place, the
  gateway back from `/Volumes/Storage` after 204 s with 3 providers. The four subagents ended `killed` at the stop
  and restart recovery did not resume them; the pipeline's run after the deploy dispatched new ones.
- The deploy's floor check then failed: 14,380 MiB free on the internal disk against 15,360. Deleting the verified
  internal copies (checkout 18,233 MiB, store 4,865 MiB) brought it to 35,187 MiB; 20.8 of the 23.1 GB came back.
- Deploy (7:36 PM): rc 0. The gateway was down from 7:40:46 to 8:19:29 PM, 39 minutes. The DB backup to the USB
  volume took 21 of them (step 3, a 6.6 GB live set) and doctor 12.5.
- Verify (9:07 PM): the build id names the head, healthz and readyz 200, 3 providers, state 36 and the four agent
  DBs at 38 (no migration), 42 of 42 markers, config and plist unchanged, local-only PASS. Since the restart: 32
  inbound, 3 final delivery lines, 0 provider errors or errored turns. `ps` RSS 1,608 MB at 53 minutes up (11.5:
  331 to 2,207 MB).
- `preprod-pipeline-collect` failed at 01:50Z with `Wait for Agents failed`. Not new: 9 of its runs on 2026-11-20
  under the 11.5 carry failed the same way.

## 11.7: the carry moves to the v2026.11.7 tag (2026-11-23 to 2026-11-25)

Upstream v2026.11.7 (commit `e31bbf056de3`, tag object `de3c8f72b0a6`) is v2026.11.6 plus 736 linear commits. Alex,
room #664 to #669: merge the tag with four upstream fixes from the post-11.6 error investigation, carry #199283 so
#199585 can come too (the yield chain, shown to him before it went on the branch), update his upstream PRs, fix the
two silent-stop nudge cases the qualification found, and rework #175029.

**The merge.** `941cada64f6` merges the tag into the 11.6 carry `d57cd122466` (first parent the carry, as before).
31 files conflicted; the commit message lists each resolution. The carry's #199122 port keeps #200854 on top: 11.7
backports #199122 without #200854's last-line wake content.

**Upstream fixes carried on top** (the error investigation's list, 2026-11-21):

- `eb394fc496a` #199587 (watchdog `warn` state and the `stalled session:` line removed), `53c82182e5c` #199113 (one
  wake turn for background commands that exit together), `0196e05bf34` #198843 (unreachable and undeliverable
  completions logged, cherry-picked from `fbdeb6e150e`).
- #195987 (deferred restart resume) is not carried, and the small fork patch Alex chose for it (room #665) turned out
  unnecessary: the tag already has `885c560bac1` "retain captured agent scope during restart discovery", the fix for
  #200651, the custody bug behind the failed resume after the 11.6 deploy. It is an ancestor of v2026.11.7 and of this
  branch, and not of `d57cd122466` or the deployed `65eb3e94cb1`.
- The yield chain (Alex, rooms #665/#666/#669): `965ea05e79c` is #199283 (`1fff14f6019`); 22 of its 28 files carry
  upstream's changed lines exactly. The others keep 11.7's subagent docs wording (#192369's hidden/visible split is not
  in 11.7), the `sessions_yield` options type without `terminal`, and 11.7's `exec-notify` import, and two prompt
  snapshots are regenerated. `183830d72cc` is #199585 (`d0733c6e0e8`); 18 of 19 files match, and
  `exec-tool-timeout.ts` is skipped because 11.7 lacks the function it edits. `19321429c45` adapts #199585 to 11.7:
  the ended-run refusal skips the server-owned generated-media continuation (11.7 still runs cron media after the run
  ends; upstream moved it inline in #199529), and the one-shot cron e2e expects the late exit to be withheld as a
  deleted conversation (11.7's exec-notify reads the session before admission; main changed that in #200099).
  `49dd9a1ee70` allocates its test lines.

**Fork changes made with the carry**, in order:

- `e0db5f135e0`: config baseline and codex prompt snapshots regenerated for the merge.
- `97020d0df41`: `prepareCronSession` declares its return type, keeping `run-prepare.ts` at the 700-line cap.
- `4ff0e628764`, `28ccf76e3fc`, `6e0d06f880f`, `95aca08fce6`, `566661df1c5`: tests aligned with the carry. The state
  test's mock dedupes failures and still calls the real refusal owner; three exec tests opt out of the shared
  fixture's exit wake; the Auto Review case expects `observe`, since #199587 removes `warn`, as main's copy does; the
  replayed compaction summary carries the checkpoint line; and the message-tool loop suite resets the duplicate-send
  guard, which `test/setup.env.ts` (unit-fast) does not.
- `781cfee88cd`: a fork defect, already in the 11.6 carry. `readSessionContextSeed` and actor memory's full-fidelity
  path rendered no compaction checkpoint line, so a seeded context sent and priced a summary with no handle.
  `session-context-seed.test.ts` caught it; the 11.6 qualification ran only files the carry changed.
- `0187c66b08e`, `9f672b52e9b` (Alex, room #668: "Fix both, with tests"): the silent-stop nudge now skips a turn whose
  message send failed after it started and may have reached the user (a send the platform refused before dispatch is
  still nudged), and skips exec-completion and system-event turns, whose silence is valid. The first commit kept the
  fact in the terminal retry state, which the plugin-refresh and normalization retries bypass;
  `run.plugin-runtime-refresh-delivery.integration.test.ts` still failed. The second moves it onto the attempt, carried
  by the attempt carryover and the plugin-refresh owner. The nudge moved into `silent-stop-nudge.ts`
  (`terminal-resolution.ts` 726 -> 696 lines).
- `27c9aad543a`: the merge kept two byte-identical copies of one exec follow-up test; the tag's copy goes.
- `ff07d977de8`: the multi-input steering case waits for the stalled input's dead-letter write. The carried #132409
  watchdog makes a guillotined claim's cancel callback wait for that write, a SQLite worker round trip of 5 to 6 ms of
  real time that the test's fake 250 ms advance cannot move. Not something a user sees.

Schema and toolchain are unchanged from 11.6: agent 38, state 36, pnpm 12.15.0, the same Node range. `package.json`
and the lockfile changed, so a deploy runs a fresh install. No migration runs on deploy; the 11.6 carry stays a valid
rollback.

**PR round** (Alex, rooms #667 and #668). Eight PRs were brought up to date with main and their evidence refreshed:
#191301, #191787, #170110, #191857, #190472, #190572, #200282 and #168611, plus a note on #200854 (11.7 ships #199122
without it). #175029 (room #669): two of its three cases failed on main `00a9cbf6d65` because #203271 removed
`DEFAULT_MODEL`, so the fixture's handoff was never consumed, and #199529 removed two handler parameters. The PR is at
`d0ac4439e28` with the fixture bound to its configured model; it stays test-only here. Still uncarried: #200282 (the
fork's owner-only memory visibility owns that policy) and #168611 and #175029 (test-only). #190472 stays
branch-native.

**Qualification** (M4, Node 26.12.1, Vitest on Node):

- Static gate at `97020d0df41` and again at the head `49dd9a1ee70` (`qual-117.sh`, 2026-11-25 03:20Z to 03:27Z):
  build (192 s), tsgo:all, assertion safety, line cap, format, wrapper inventory, plugin SDK surface, test mock
  exports, conflict markers, prompt snapshots and config docs rc 0. oxlint rc 1 on the two inherited `max-lines`
  errors (`ingress-drain.ts` 753, `ingress-monitor.ts` 701), as in 11.6. The test-lines ratchet is red and inherited:
  the bare tag is 784 lines over its own ceiling (6,389,672 against 6,388,888, `--base v2026.11.6`), and this branch
  21,414 (6,414,112 against 6,392,698). Each change carried here adds an allocation, as before.
- Wide run at `28ccf76e3fc` (1,775 files in chunks of 40, then 630 under `src/gateway/` one per process; 2026-11-24
  04:14Z to 11:08Z). The failing files were run alone on the carry and on the bare tag. Seven were caused by the
  merge and are fixed above: `code-mode.bridge.autoreview`, `agent-session-summary-limit`, `session-context-seed`,
  `run.plugin-runtime-refresh-delivery.integration`, `message-tool-terminal.loop`, `followup-turn-execution.steering`
  and `session-message-events.exec-completion`. One is inherited: `doctor-state-storage.test.ts` ("diagnoses an
  immutable database at the command boundary") fails alone on the bare tag too, on the same assertion. The rest (the
  spawn-broker files, `worker.runtime`, `control-ui-session-pr-access`, `server-agent-database-startup`,
  `server.spawn-broker`, the TUI PTY and Discord-capture e2e files) were the run's TMPDIR, not the carry: their logs
  hold `listen EINVAL` (57 in chunk 40, 130 in chunk 43, 2 gateway files), and they pass with a short TMPDIR (below).
  An earlier reading called them order-sensitive because they passed alone; that run's TMPDIR was shorter.
- The yield chain's 223 targeted files at `43718a3c78c` (the chain before its patch-identical rebase onto
  `ff07d977de8`): 223 of 223 report, 3,189 passed, 23 skipped, 0 failed.
- At the head `49dd9a1ee70`, one process per file: every test file changed since `28ccf76e3fc`, plus the wide run's
  failing files (2026-11-25 03:27Z to 04:29Z). 31 of 31 report: 433 passed, 4 failed, 4 skipped; 13 of them ran
  again with a short TMPDIR after the first pass hit the socket limit below. The 4 failures are inherited and fail
  the same way on the bare tag: `doctor-state-storage.test.ts` (1, the same assertion) and `tui-pty-local.e2e.test.ts`
  (3: the local-mode turn ends with `run error: Session MCP runtime scheduler has not been bound by its lifecycle
  owner` before any model request, 4 times in the tag's log as well; no upstream issue mentions it). The bots run
  the Gateway, not the local TUI mode.
- A TMPDIR trap on this host: with `TMPDIR` under `.../68acf50e-c117/tmp/final-files`, the spawn-broker and worker
  tests fail with `listen EINVAL`, because their Unix socket paths reach 108 to 114 bytes and macOS caps `sun_path` at 104. Keep TMPDIR short (`/Volumes/m4-store/alex/agent-scratch/t68` gives 79).

Not deployed. A deploy needs Alex's go and a release-tag recheck.

## 11.10: the carry moves to the v2026.11.10 tag (2026-11-25)

Upstream v2026.11.10 (commit `6ea542fd97e2`, tag object `891104d3aa17`, npm `latest` since 2026-11-25 05:07Z) was
cut from main on 2026-11-16 at `48cd549b1c4`. The 11.7 line was cut from main on 2026-10-29 at `9559c51dd05`, so
11.10 is not a descendant of 11.7: it has 8,309 commits 11.7 lacks, and 11.7 has 1,679 that 11.10 lacks. Alex, room
#671: "is 11.10 live now? if so, lets merge forward into a new upgrade-v2026.11.10 branch".

**The merge.** As for the 11.5 cut, the fork's delta over 11.7 is replayed onto 11.10:
`git merge-tree --write-tree --merge-base=v2026.11.7 v2026.11.10 <11.7 carry f4fd6097437>` gave 146 conflicted
paths (130 content, 9 modify/delete, 7 add/add; an auto-base merge gives 2,418). Five lanes resolved them by owner
area, each file as 11.10's file plus the fork delta 11.10 still needs; where 11.10 already ships a fix the fork had
picked, the file is 11.10's. The merge commit's first parent is 11.10 plus the picks below, its second the 11.7
carry.

Fork changes retired with this carry, each because 11.10 now owns the responsibility:

- The per-call context-total writer (the #164551 variant): Alex closed #164551 on 2026-11-03 as superseded by #190017
  (`e0ed68c7b84`) and #190161 (`1498a2c2e6d`), both in 11.10. `attempt-context-total-tokens.ts`, its test and
  test-support, `session-store.context-totals.test.ts` and the writer's hunks in 8 files are gone; those 8 files equal
  11.10's. The "Per-call context total" section above and its rows describe history, not this branch.
- `resolveSettledTurnFinalizationRequest`'s fork copy in `settled-turn-finalization-request.ts`: 11.10's copy in
  `incomplete-turn-recovery.ts` behaves the same and every importer uses it. The fork file keeps the answer-only
  resolver.
- `session-accessor.pending-inputs.collected-sources.ts`: a line-cap split of `finishPendingInputSources`, which 11.10
  owns in `session-pending-input-live-owner.ts` (with #186073's `userInitiated`).
- `tools-invoke-http.loop-detection.test.ts` (fork `68d40047169`): #199591 replaced session tool-loop history with a
  per-turn repeat guard in the agent loop, so `/tools/invoke` calls cannot feed it; the fix's production hunk already
  equals 11.10's.
- The 11.7 cron-media workaround in `agent-session-prepare.ts` (`19321429c45`): 11.10's own ended-run refusal
  replaces it.
- Tests 11.10 deleted in its consolidations (#198933, #198943) whose fork delta was test-only.

Merge breaks fixed by the lead (auto-merged, not conflicted): a duplicate `finishPendingInputSources` import,
`AgentRunChannelContext` moved to `command/execution-context.types.ts`, `registerTrustedToolNoStartError` renamed
`markToolExecutionNotStarted`, 11.10's new sender-media caller of `hydrateMedia` given the fork's Telegram media
scope, and `readRecentUserAssistantTextFromSqliteTranscript` applying 11.10's `deliveryOnly` (#183190) after the
window is chosen, as `readRecentTranscriptConversationText` does.

Docs: the #190472 sender-policy sentence in `background-process.md` now starts "Before a Gateway restart": the
captured requester lives in the in-memory `targetScopes` map, and after a restart durable outcomes use the owning
session principal's authority, as 11.10's next item says.

11.10's prepared/worker compaction path (`472cd0a2f54`, the default for embedded compaction) wrote its boundary
through `prepared-compaction-session.ts` with no `shadowedEntryCount`, so the merge commit's checkpoints there render
`[compaction checkpoint <id>]` without ": shadows N earlier entries". `e87199bbe40` (below) closes it: the plan
counts the shadowed rows and the worker writes that count (`session-compaction-prepared.worker.ts`); the in-memory
path still counts them in `session-manager-entries.ts`.

**Release-line fixes 11.10 lacks.** Per the 11.5 precedent, the 11.6 line (what the bots run) was censused against
11.10: 941 commits not in 11.10; 288 patch-equivalent, 164 with their `-x` source in 11.10, 77 with the same subject,
32 present by reverse-apply. The 207 remaining non-test, non-release rows were read by hand in two lanes: 175
PRESENT (most through the same post-cut main source on both lines, or a second `cherry picked from` trailer), 23
NOT-APPLICABLE, 8 NEEDED, 1 UNSURE. Carried, as picks on 11.10 (`refs/c68acf/1110-picks`):

- `ef720f212f0` from `118c56915df3`: recheck recall authority at publication (sessions.search could return hits from
  conversations whose sharing was revoked mid-search). Main has its own version, `b66dc6fa3a2`, which does not apply.
- `d1cb53791da` from `ab2c614025ed` (#198452 follow-up): a throwing first-denial warning left a blocked document
  request unfailed and the tab paused.
- `d3eedeb99f5` from `7ca4c3c69590` (#196362): Doctor again clears session titles an older Doctor set to a raw wake
  marker.
- `6efc89aff75`, after the merge commit, from `bf1305808b2b` (which the 11.6 line re-applied in this custody shape as
  `fa613976dc4`). When a host-thread native SQLite open retained an admission while the async owner's `fs.open` was
  still in flight, custody threw `SQLite descriptor custody changed during admission`, and the async descriptor stayed
  open and untracked after both retirements. 11.10 and main `40b23868a5d` still throw. Custody now records the second
  descriptor as an extra and closes it at retirement or publication. `sqlite-database-admission-record.ts` was at the
  700-line cap, so its write-scope retention ledger and bucket snapshot moved unchanged to
  `sqlite-database-admission-write-scope-buckets.ts` (same global singleton key; listed in the PR wrapper
  inventory). The new host and worker cases in `sqlite-database-admission.worker.test.ts` pass at the carry head (2
  of 2; the file 17 of 17, `sqlite-database-admission.retention.test.ts` 28 of 28) and fail with that error when the
  three production files are 11.10's (2 failed).

Not carried: `65a86d3a6de8` (QA mock provider only), `c317a25bf66a` (Matrix crypto shutdown; the bots do not run
Matrix), `9500658d2fdd` (spawn-broker endpoint, only reachable when parent and child differ in platform),
`525d41b11a8a`'s missing half (update failure report detail only; 11.10's `launchCanary` takes `entryPath`), and the
UNSURE `bae0ea962463` (a cold recall lane could stall on 2-CPU hosts; the bot hosts have more). The 11.7 to 11.9
releases' own line (2,004 commits not in 11.10) was not carried: the bots never ran it.

**After the merge commit**, in order:

- `c6a3b9ef7c0` carries the follow-up pushed to upstream #200854 (`197f535527a`): a truncated tail reduced to its last
  line is headed `last line of N output chars`, not `last 2000 of N`.
- Static-gate fixes: `c6f89262692` says why `pw-session-navigation-standing.test.ts` mocks the logger without
  `importOriginal` (the first-denial warning must throw, which the real logger never does); `463a170cf22` shrinks
  `compaction-safeguard.ts`'s assertion-safety baseline from 3 to 2, as the ratchet asked; the PR wrapper inventory
  line for the new SQLite module is in `6efc89aff75`.
- Nine line-cap commits (`e43d7cd57a3` to `c68b512832b`). 11.10 trimmed nine files to the cap, and the fork's delta
  pushed them over. Each fork hunk moved to a sibling module or test file, and no case was dropped:
  `attempt-session-runtime-prepare.test` 1,073 to 999 counted lines (29 cases to 30: the trust-set assertions became
  their own case), `terminal-resolution.test` 1,065 to 995 (98 cases across its files before and after),
  `subagent-registry-lifecycle-delivery.test-support` 703 to 692, `agent-runner-execution` 703 to 698,
  `reply-tool-authority` 705 to 677 (the operator key moved to `reply-tool-authority-operator.ts`, byte-identical to
  upstream #191787's head `f796277c273c`), `doctor-config-flow` 703 to 696, `memory-lancedb/index.ts` 702 to 700,
  `transcript.ts` 719 to 674, and `session-accessor.sqlite-bounded-context.test` 1,029 to 965 (one case moved to
  `...bounded-context.reset-compaction.test.ts`; 25 cases before and after).
- `1537ca1ac18`: `pnpm run deadcode:exports` lists nothing on the 11.10 tag, 27 entries on the 11.7 carry, and 27 on
  this carry before the commit, 4 of them new. Three came from the `transcript.ts` line-cap move, which left
  `selectRecentConversationRows`, `groundRecentConversationRows` and `RecentConversationPageReader` used only inside
  `transcript-recent-grounding.ts` and its test. The reader now lives in `transcript-recent-grounded-read.ts`, and
  the grounding module is back to the 11.7 carry's bytes. The fourth, `MAX_HISTORY_DIFF_FIELDS` in
  `prompt-cache-provider-prefix.ts`, lost its importer when 11.10 gave `prompt-cache-history.ts` its own constant;
  it is no longer exported. After the commit the scan lists 23, every one also on the 11.7 carry (fork debt, not
  this merge's).
- `1a133e7cad1`: `6efc89aff75`'s new `sqlite-database-admission-write-scope-buckets.ts` imported the
  `Admission` and `ScopedWriteRevision` types back from the admission record, and
  `openclaw-state-read-operation-registry.test.ts` (which counts type imports) failed on the two-file cycle.
  `ScopedWriteRevision` now lives in the bucket module, which imports nothing from the record. The registry test
  passes (1 of 1), `check:import-cycles` and `check:madge-import-cycles` report 0, and the admission worker,
  retention and write-scope tests pass 17, 28 and 14 of 17, 28 and 14.
- Four fixes for full-suite failures outside compaction (each file 0 failures alone after; counts are failed of
  total on the carry before):
  - `29d30b8f067`: `bash-tools.process.poll-timeout.test.ts` (2 of 23) and `bash-tools.process.delivery.test.ts`
    (1 of 13) are back to 11.10's bytes. The 11.7 carry's `28ccf76e3fc` set `notifyOnExit: false` there because the
    shared fixture armed an exit wake while 11.7's tests still expected the manual-collection follow-up; 11.10
    ships the fixture change (#198908 `2a8e0b3c6ed`, #199122 `00636f0c7ab`) and rewrote both tests, so the opt-out
    now adds the follow-up they no longer expect.
  - `5cecd78c024`: #199226 (`8fc58f8c027`) changed the connection-failure copy from "in the Control UI" to "in the
    OpenClaw app". The fork cases in `agent-runner-failure-reply.test.ts` (3 of 25) and
    `settled-turn-finalization.tool-call-retry.test.ts` (1 of 2) read it from `formatTransportErrorCopy` instead of
    copying it, and the latter pins `isError: true`, as 11.10's `...provider-error.test.ts` does for that payload.
  - `04596f24e25`: #202637 (`412ba1d4f88`) stopped copying the running session's own turns into `InboundHistory`.
    The fork's media replay authority cases (`embedded-agent-subscribe.tools.media.test.ts`, 2 of 7) had no
    `SessionKey`, so they now restore another session's turns, the path that still copies transcript text; every
    assertion is kept.
  - `458e13f8353`: the fork's answered-turn marker (`lastCompletedTurnRequestHash`/`lastCompletedTurnAt`, carried
    since `1e127ad9166`) was stamped on every `final`, even when the user turn never committed. 11.10's
    "pending custody survives replacement through cleanup" case in `chat-send-global-identity.test.ts` (1 of 21;
    the 11.7 carry fails it too) fails the persist with `SessionPendingInputCustodyError`, and the marker still
    landed. It now records once, after the turn is persisted. All 124 `src/gateway/server-methods/chat*.test.ts`
    files pass on the combined tree (1,428 tests).
  - `ui/src/pages/chat/composer-native-drop.browser.test.ts` fails 4 of 6 alone on the carry and on the tag alike
    (the carry changes nothing under `ui/`): 11.10 on macOS, not this carry.
- Six compaction fixes (counts are failed of total on the carry before; each file passes alone after):
  - `e87199bbe40` prices the checkpoint line the committed boundary renders. The fork appends `[compaction checkpoint
    <id>: shadows N earlier entries]` to the active summary (`de6484af41b`, `781cfee88cd`). 11.10 moved replacement
    projection into `createCompactionReplacementProjector` (`472cd0a2f54`), which projected the boundary under the
    work item id with no shadow count, and token pressure now reads content (#190017 `e0ed68c7b84`), so every
    summary, replay and `tokensAfter` budget priced a line the transcript never shows. This is the 11.5 defect
    `72fb8088c35` fixed, recurring on the new owner; it put `agent-session-summary-limit.test.ts` (4 of 7) over its
    window by 5 to 9 tokens. The boundary id is now generated before planning, the native plan counts shadowed rows
    from its full facts, and id and count travel through finalize to the committed entry. That also clears
    `preparation.test.ts` (1 of 3; it now expects the line), `session-manager-hydration-stream.test.ts` (1 of 14; it
    threads the plan's checkpoint, and `compactionId` matched the persisted id all along),
    `prepared-compaction-plan.test.ts` (4 of 21; the replay budgets drop by the line's 21 estimated tokens, 3577 to
    3559 and 12417 to 12399, derived beside the assertion) and `compact.delegate.test.ts` (7 of 43; the native policy
    budget is derived from the plan's random id instead of upstream's literal 618, which it must stay below).
  - `e0d2fc3ad3c` judges history reduction under the replacement's checkpoint id. With no preferred size the request
    limit is current history minus one token, and current history was priced with the old id while the replacement had a
    new random one (random ids price 343 to 357 tokens over 20,000 draws), so a real reduction could read as no
    progress: two "unchanged" cases in `agent-session-compaction-headroom.test.ts`.
  - `e57fc31b494` shrinks that file's "new" and "carrier" pending fixtures from 410 to 406 records (92 characters): they
    were sized for upstream, which renders no line, and the line's 89 characters put the requests at 3857 and 3860
    against 3840. With the line disabled the file passed 11 of 11, twice. 4 of 11 failed before `e87199bbe40`.
  - `6bd6aadc32b`: 11.10's `e24d94b8111` records an `openclaw.compaction-attempt` entry when an attempt settles, and the
    fork's leaf guard (from `1e127ad9166`) read it as a foreign append and refused the commit
    (`agent-session-compaction-prepared.test.ts`, 1 of 5). The guard now moves onto that one record; any other append
    still blocks.
  - `1c2791ea286`: `host-seed.test.ts` (10 of 25; 6 of 18 on the 11.7 carry) now expects the checkpoint line that fork
    `781cfee88cd` added to seeded context.
  - `ce32a73a1f1`: 11.10 stores a deterministic floor beside the generated summary (`93e4800f6df`). The fork's
    `agent-session-compaction.commit-guards.test.ts` (1 of 2) and `...safeguard-budget.test.ts` (1 of 1) compare
    after `stripSummaryFloor` and bound the generated part by `MAX_COMPACTION_SUMMARY_CHARS`.
  - Swept at the lane head: `src/agents` (1,104 files: 1,067 passed, 10 skipped, 23 `.live` not selected, and the 4
    the commits above fix), `src/agents/sessions` (87 passed, 1 skipped, 3 `.live`), `src/agents/harness` (93),
    `src/agents/embedded-agent-runner` (165, 1 Postgres-only skipped), `src/config/sessions` (428, 6 Postgres-only
    skipped), `packages/agent-core/src/harness/session` (1) and `src/agents/sessions/compaction` (2): no other
    failure.
  - Open, no failing test: the worker path's current-history estimate and
    `resolveCompactionRetentionBudgetFromTokens` still leave out the active boundary's line (at most 160
    characters), and the host formatter's `sessions_history` read hint is unpriced, as on 11.7.

**Qualification** (M4 Pro, Node 26.12.1, short `TMPDIR`; the host ran at load 130 to 165 on 14 cores from
other work throughout).

- Static gate on `c68b512832b`: install, build (125 s), `tsgo:all` (102 s), the assertion-safety ratchet (2,343
  files, 5,275 grandfathered), the line-cap ratchet (584 changed source files), oxlint on the 581 changed files (no
  problems), oxfmt, the PR wrapper inventory, the plugin-SDK surface, the mock-export ratchet (6,195 grandfathered
  factories), conflict markers, prompt snapshots (6 files) and config docs passed. The test-lines ratchet fails (net
  +21,541 test lines against an allowance of 400 and 3,738 allocation credit), as on the 11.7 carry: the fork's
  test delta, not this merge.
- `pnpm check` stage by stage (`--include-architecture --include-test-types`, ratchets against the tag) and `pnpm
  check:architecture`, on `1a133e7cad1` and on the bare tag side by side: typecheck (production and tests), policy
  guards and `check:architecture` pass on both. Lint fails on both: over 55,925 linted files the carry has 305
  diagnostics (27 errors) and the tag 306 (28); the only difference is the tag's max-lines error in
  `session-accessor.sqlite-bounded-context.test.ts`, which the line-cap commit above cleared. Preflight passes on the
  tag and fails on the carry in the SQLite worker ratchet, at its first guard: `src/commands/models/auth-clean.ts:269:
  unreviewed personal credential writer reference to ...store-runtime.ts:ensureAuthProfileStore`. The 11.7 carry
  fails it the same way against `v2026.11.7`: the fork's `models auth clean` (`78fc371e00d`, 2026-03) predates the
  guard, and no carry gate had run `pnpm check`. That guard ends the ratchet before its T1 call-count comparison
  runs, so it also hid a T1 failure (whether the 11.7 carry has it too was not measured: the same guard stops it
  first). Both are fixed after qualification, below.
- Full suite (`scripts/test-projects.mts`, 3 projects in parallel, 2 workers) on `c68b512832b`, 2026-11-25 23:27Z
  to 2026-11-26 09:28Z: rc 1, 756 shards, 273,663 tests passed, 962 failed, 2,398 skipped, 92 distinct failing
  files (the parser's 93rd, `first.test.ts`, is a fixture project that `control-ui-e2e-browser-lifetime.test.ts`
  runs). Each file was rerun alone (1 worker) on the carry and on the bare tag, the two started together:
  - 52 fail on the tag with the same result (49 with the same failing tests by name; 3 select no tests on macOS).
    16 need Bash 4 or 5 (the host has 3.2), 5 time out, 5 hit pnpm's self-switch inside a sandbox, 1 hits
    ENAMETOOLONG, 25 fail otherwise. 11.10 on this host, not this carry.
  - 22 pass alone on both: load in the full run.
  - 17 fail on the carry and pass on the tag, or are fork-only tests; an 18th,
    `ui/src/pages/chat/composer-native-drop.browser.test.ts`, was first rerun under a wrong path. Rerun alone on the
    11.7 carry `f4fd6097437`, `host-seed.test.ts` (6 of 18) and `chat-send-global-identity.test.ts` (1 of 21)
    already failed there; the other 15 pass there or do not exist there. The fixes are listed above.
- On `ce32a73a1f1`, with every fix above: the 17 carry-only files pass alone (`host-seed` 25 of 25, `compact.delegate`
  43, `prepared-compaction-plan` 21, `session-manager-hydration-stream` 14, `agent-session-compaction-headroom` 11,
  `agent-session-summary-limit` 7, `agent-session-compaction-prepared` 5, `preparation` 3, the two fork guard tests 2
  and 1, `poll-timeout` 23, `delivery` 13, `agent-runner-failure-reply` 25, `settled-turn-finalization.tool-call-retry`
  2, `embedded-agent-subscribe.tools.media` 7, `chat-send-global-identity` 21, the state read registry 1). oxfmt and
  oxlint pass on the 30 files changed since `1537ca1ac18`; the line-cap ratchet (597 changed source files), both
  import-cycle checks (0), `tsgo:core` and `tsgo:core:test` (0 errors) and the PR wrapper inventory pass;
  `deadcode:exports` lists the 23 entries the 11.7 carry already had, none new. The `pnpm check` graph repeats the
  result above: typecheck, policy and `check:architecture` pass, lint has the same 305 diagnostics against the tag's
  306, and preflight fails the SQLite worker ratchet's credential guard on `auth-clean.ts`, which hid the T1 failure
  below.
- A full-suite rerun on `43a4c4348cd`'s tree is recorded with the deploy.

**After qualification** (Alex, #675 and #676, 2026-11-26).

- `bd2b6654903` (#675: rework the command): `models auth clean` no longer opens the store write-enabled before its
  lock. The 11.10 auth store is SQLite (`<agentDir>/openclaw-agent.sqlite`), and retired `auth.json` and
  `auth-profiles.json` files are imported by `openclaw doctor --fix`, not by a runtime load, so the pre-lock
  `readOnly: false` load migrated nothing and could only sync external CLI credentials outside the lock. Both
  probes are now read-only, the locked update is the only write, and the plan's store path names the SQLite file.
  `auth-clean.test.ts` 36 of 36 (the previous command fails 3 of them), `models-cli` 33 of 33. With the guard
  passing, the ratchet reached its T1 comparison and failed it: `SQLite T1 live calls: 166 -> 167`, one
  `executeSqliteQuerySync` at `session-accessor.sqlite-active-message-positions.ts:23`.
- `99bd92a4336` (#676: move the read to the worker, classify the file T3): that call serves
  `readSessionMessagesShadowedByCompactionAsync`, the `chat.history` read of the span a compaction summarized, which
  ran on the Gateway main thread; every sibling reader in `session-transcript-readers.ts` already used the history
  worker. The deployed 11.6 carry has the same code. The span is now a projection reader served from the worker's
  readonly snapshot (request `compaction-shadow`), its types are a leaf `*.types.ts` (a type import from the reader
  module closed a madge cycle through `session-history-types.ts`), and the file has a T3 inventory entry naming its
  callers. A new facade test
  reads the span with no host transcript SQL; on the previous code it records 12 host statements. The ratchet passes
  (166 -> 166). The shadow-page, both history-events, readonly-reader, chat-history-pages and history-worker
  runtime, lifecycle and error tests pass (9 files, 137 tests), as do oxfmt, oxlint, both import-cycle checks (0),
  the line-cap ratchet, `tsgo:core` and `tsgo:core:test` (0 errors). `deadcode:exports` lists 22 entries: the 11.7
  carry's 23 less the type re-export this commit removed.
- The pre-commit hook these two commits ran is the one `core.hooksPath` names in the M4 checkout's config, an older
  copy that only runs `oxfmt --write`; it found no `node` and formatted nothing. oxfmt had already passed on every
  staged file. The tree's own hook, `guard-staged-content.mjs`, scans for the literals `hooks.blockedLiteralsFile`
  lists, which that checkout does not set, so it would have scanned nothing.
- Kit markers: 39 of the 11.6 kit's 44 are in this carry's source. `createContextTotalTokensWriter` left in this
  merge (retired above). The other four were already absent from the deployed 11.6 sha `65eb3e94cb1`, whose
  verifier derived its 42 markers from source and so never expected them: `renderTransportFailureReplyCopy` (retired
  by the #191301 port `79f87485d26`, Alex 11-10), `metadataOnlySignalKill` (retired in the 11.5-beta.4 carry),
  `holdReplyRunSuccessorAdmissionForCommandExchange` (the branch-native #195612 fix `b97f7b0c6c0`, replaced on
  11.5-beta.4 by the PR itself, which upstream merged), and the automation-refusal copy, which now reads "...or a
  key in the environment or provider config" in the same file.

**Full-suite rerun** (Alex's #675 A4). The whole suite on `43a4c4348cd`'s tree on the M4 (8:42 AM to 6:06 PM EST,
2026-11-26, 33,881 s, the same 756 shards) failed 66 files and 485 tests, against 94 and 542 in the classified run
on `c68b512832b`. 63 files fail in both runs, and 31 classified files now pass. Three files fail only in the
rerun, `extensions/knowledge/src/evidence-reconciliation.test.ts` (`RangeError: Maximum call stack size exceeded`
inside `marked`), `src/cli/update-cli/update-command-admission-schema.test.ts` (fs-safe: `private Darwin creation
requires native descriptor ACL inspection`) and `src/infra/openclaw-process-census.native.test.ts` (`Host process
census is incomplete`), plus one new failing test in a file that already failed,
`bash-tools.exec-group-cleanup.real > tracks every survivor of one command past the cap`. Each of the four passes
alone on the deploy head `112d6ec4666` and on bare `v2026.11.10`, run side by side, twice: 16 of 16 runs. In the
suite the exec-group test took 10.1 s against 4.8 s alone. The rerun left an untracked
`openclaw-agent.sqlite` (700 KB, written at 12:44 PM EST) in its worktree's root; which test writes it was not
traced.

Correction (2026-11-28): the parser behind these counts matched `FAIL` lines with a one-word project label only, so
it missed `src/gateway/server-model-catalog.selfpoll-boundary.test.ts` (label `gateway-server
(gateway-server-parallel)`) in both runs; the counts above now include it. This paragraph said no failure is
carry-only, which was wrong for that file: it is the fork's (absent from `v2026.11.10`) and fails on every run. The
11.11 section has the cause and the fix (`7ffd9d4e819`).

**Deployed to rh-bot (6:21 PM EST, 2026-11-26).** Tags rechecked first: no tag newer than `v2026.11.10`, npm
`latest` 2026.11.10. The bundle `dist-bundle-112d6ec46669.tar` (558 MB, sha256 `a8ced54b901a…`) is a plain
`pnpm build` of `112d6ec4666` on the M4 (211 s). The idle gate opened at once. The gateway was down from 6:37:23 to
6:43:17 PM. Doctor took 123 s (106 s on 11.6) and moved the coder, main and openclaw agent DBs from 38 to 42; the
state DB is at 40. The build id names the head, healthz and readyz 200, config changed only by
`lastTouchedVersion` and two new `skillWorkshopPlugin` / `skillLibraryToolSplit` flags, plist unchanged,
local-only PASS. `respond-check.sh` answered `pong` in 10 s through the gateway and the Telegram account probed
ok. A second verify at 9:06 PM: 9 inbound turns completed, 3 sends, 0 errored turns or provider errors, 40 of 40
fork markers in the dist.

- The first verify read one marker MISSING while its code shipped. `v2026.11.10`'s `tsdown.config.ts` sets minify
  `codegen: true` (11.6 had `codegen: false`), so the dist reads ``const t=e.kind===`failed-retryable`&&l();``
  in `transport-status-*.mjs`, with no spaces and backtick strings, and the spaced pattern matched nothing. The
  kit's verifier now accepts both forms, and `sessionEventToolNames` left its upstream sanity list (0 files in
  `v2026.11.10` and in `65eb3e94cb1`, 2 in `v2026.11.1`).
- rh-bot's 11.10 gateway log has no `[model-fetch]` lines since the restart, because no model call failed. A
  successful call logs nothing at info on these builds: `start` goes through `emitModelTransportDebug`, which
  logs at debug unless an `OPENCLAW_DEBUG_*` variable is set (none is), and rh-bot's log has no `start` line after
  2026-09-24 and no `status=200` response after 2026-10-30. Between the 11.6 deploy and the 11.10 restart all 62
  such lines were failures: 34 `error`, 26 `status=502`, one 500 and one 404. (The previous notes commit called
  the lines missing on 11.10 with the cause not found; that was wrong.) The verifier's model-fetch counts, 0 of 0,
  therefore cannot show which provider answered. Its local-only result rests on the config check and the log's
  provider mentions, all `gpufarm/qwen3.8-27b` on rh-bot.

**mac-mini: disk, then the deploy without the idle gate (Alex, #677 to #679).**

- Disk (#677): the three doctor captures in `~/.openclaw.update-captures` (18.7 GiB, from the 11-17 and 11-20
  deploys) and the 11-17 `.pre-startup-migration` backups beside the DBs (6.2 GiB) moved to `/Volumes/Storage`,
  43,087 files, each verified at the destination. Free space went only from 10.99 to 19.62 GiB. Deleting the
  5:00 AM Time Machine local snapshot (#678) changed nothing measurable at first (19.58 to 19.75 GiB; the kernel
  logged the purge done in 1.5 s), and a 7 GiB floor waiver followed (#679). By 9:03 PM free space read 42.6 GiB,
  so the preflight passed the normal 15 GiB floor and the waiver went unused. What freed the last 23 GiB between
  6:21 and 9:03 PM was not measured; #680 retracts the APFS-clone explanation the #679 question gave.
- Window: Alex's direct chat went quiet at 9:25 PM, then ailybot's subagents and the main fleet loop kept the
  120 s gap shut until the 11:00 PM deadline. The deploy launched at 11:00:37 PM with only the ingress and
  running-task terms.
- Deploy: rc 0. The gateway was down from 11:11:55 to 11:47:31 PM, 36 minutes: the DB backup to the USB volume
  took 20.6 of them, doctor 9.6 (575 s), and moved the main, ratbot, ailybot and openclaw agent DBs from 38 to 42.
  Free space on the internal disk went from 37.9 to 29.7 GiB across the deploy.
- Verify: 40 of 40 fork markers in the dist, healthz and readyz 200, the same config changes as rh-bot, plist
  unchanged, local-only PASS. `respond-check.sh` answered `pong` in 29 s, and the ailybot, default and ratbot
  Telegram accounts probed ok. In the first 18 minutes the log named one provider,
  `gpufarm/qwen38-27b-rtx5090-prod` (8 mentions), and no `[model-fetch]` lines; 1 ingress turn completed and none
  errored. RSS was 2.15 GB at 4 minutes and 1.49 GB at 18, event-loop p99 214 ms and then 22.8 ms.

## 11.11: the carry moves to the v2026.11.11 tag (2026-11-28)

Upstream v2026.11.11 (`a257c0f4d6bc`) descends from v2026.11.10: 134 commits ahead, none behind. Alex, room #696 A2:
"Start 11.11 carry", merging forward with every carried patch plus #206376 and re-proving them, with no deploy
without his approval.

**The merge** (`f0102a93b30`, first parent the 11.10 carry `501a006d89f8`, second the tag) conflicted in four paths:

- `bash-tools.exec-notify.ts`: the fork's #190472 completion requester and 11.11's #204785 `ownerContinuation` are
  independent options to `captureSessionEventTarget`; both are kept.
- `gateway-cli/run.ts`: 11.11 moved the health probe to `run-supervised-health.ts` and the fork had moved the lock
  error to `run-supervised-lock.ts`; `run.ts` imports both, and the fork's `strictLiveProbe` marker moves with the
  probe.
- `session-event-target.ts`: 11.11's `SessionEventOptions` import beside the fork's `SessionEventRequester` and
  `stableStringify` imports.
- `prepared-compaction-plan.test.ts`: #204925 raised the active replay budget from 3577 to 5784. Less the carry's
  21-token checkpoint line that is floor(6921 / 1.2) - 1 = 5766; the other variants stay 12399.

**After the merge commit**, in order:

- `57c37042165` and `2b2cf7eabc6`, upstream #206376 (Kit, `6617c258e4f` and `dc481af40af`, picked with `-x`), for
  #206032: automatic idle and daily resets planned from rows without the background-result placement marker, so
  every later turn threw `Invalid background result placement marker`. mac-mini's Kebabflix group hit it on
  2026-11-28 (48 retries over 2 h 4 min, cleared by `sessions.reset`). #206376's regression fails 4 of 4 on the merge
  commit and passes with the picks (5 files, 33 tests with its siblings).
- `12364a2d3af`: regenerated `bundled-channel-config-metadata.generated.ts`, stale since the fork carried #151924
  (Telegram `botLoopProtection`); the deployed 11.10 carry's copy was stale too.
- `33124da2a58`: drops a redundant `String()` in #206376's new test, the one type-aware core lint diagnostic the
  carry adds over the tag (272 against 271).
- `d5d2ade92e7`: reverts the #200854 last-line exec wake (`7e206675895`, `c6a3b9ef7c0`; Alex, #699 A3).
  `bash-tools.exec-output.ts` equals 11.11's again.
- `7ffd9d4e819`: the fork's self-poll boundary test waited out startup only for a `gateway startup` message, but a
  connected client now gets a retryable `UNAVAILABLE` "Chat metadata is starting; retry shortly." until chat
  metadata first publishes. The TUI `/models` case failed on every run (3 of 3 on the 11.11 carry, 1 of 1 on the
  11.10 carry) and passes 3 of 3 with the matcher accepting any retryable `UNAVAILABLE` request error.

**Qualification** (M4 Pro, Node 26.12.1, short `TMPDIR`). `check:changed --base v2026.11.11` on `2b2cf7eabc6`: 37
of 40 lanes ok, including typecheck all, import cycles, line caps and the assertion-safety, SQLite worker and
mock-export ratchets. The three reds: the bundled metadata (fixed in `12364a2d3af`), the dead-export scan (the same
16 production and 8 full-tree entries as the 11.10 carry; 0 on the bare tag) and lint (red on the bare tag too).
After the revert: `tsgo:core` ok and the 41 exec-related files pass.

The full suite on `2b2cf7eabc6` was stopped after 2 h 17 min (140 shard summaries) at Alex's #702: the run was capped
at 3 projects of 2 workers and used about 3 of the 14 cores. In its place, the 582 test files the carry changes or
that sit beside changed source (211 and 371; the carry differs from the tag in 680 files) ran on `d5d2ade92e7` at 4
projects of 4 workers in 1,499 s: 7,738 tests passed and 4 failed, in 4 files.

- `src/cron/trigger-script.test.ts` ("gives a trigger only the command's output when the command leaves a process
  running") fails the same way on bare `v2026.11.11` (1 of 28) and failed in both 11.10 runs.
- `src/gateway/server-model-catalog.selfpoll-boundary.test.ts`: fixed in `7ffd9d4e819`, above.
- `src/cron/trigger-script.account-policy.test.ts` (`cron trigger evaluation timed out` after 43 s) and
  `extensions/telegram/src/polling-session.startup.test.ts` (the foreign-offset case's wait expired before
  `persistUpdateId` ran) failed only under that load. Each passes alone (4 of 4, 2 of 2), and their whole
  projects rerun in the same file order pass apart from the inherited cron test: cron 97 of 98, database workers
  301 of 301. Neither was reproduced, so their cause is not established.

**2026.12.1-beta.1** (`180ba41af126`, cut from main on 2026-11-27): nothing to carry (Alex, #701). It does not fix
#206032, the cron admission or registry-ancestry errors mac-mini logs, or the 11.6-era restart-resume custody error
(upstream #194527 fixed that in 11.10). Its Telegram fixes (#201167, #200682, #202542, #200553, #199743) are already
in 11.11.

**2026.12.1-beta.2** (`02fd4bcc3143`, 276 commits past beta.1; npm `beta` is still beta.1): nothing to carry. No
beta.2 commit changes an error string either bot logs or touches the files that emit them, and both searches find
strings beta.2 did add (`imageMaxDimensionPx` from #205663, `Terra` from #207047). #206376 is not in beta.2, and its
one 11.10 regression fix, #205783, is already in 11.11.

**Deployed to rh-bot (2:57 PM EST, 2026-11-28; Alex, #705).** Tags rechecked first: no stable tag newer than
`v2026.11.11`, npm `latest` 2026.11.11. The bundle `dist-bundle-4cd4ed5222aa.tar` (507 MB, sha256
`81379c3eba72…`) is a plain `pnpm build` of `4cd4ed5222aa` on the M4 (236 s). The idle gate opened at once. The
gateway was down from 2:52:18 to 2:57:29 PM. Doctor took 174 s and migrated nothing: the coder, main and openclaw
agent DBs were already at 42 and the state DB at 40. The build id names the head, healthz and readyz 200,
`openclaw.json` and the plist unchanged, local-only PASS. `respond-check.sh` answered `pong` in 9 s.

**mac-mini (6:02 PM EST, 2026-11-28; Alex, #705 and #710).** mac-mini hit #206032 again that afternoon: one update
failed 30 times from 12:47 to 1:56 PM and completed at 2:11 PM.

- Floor: the first launch stopped in preflight at 5:01:48 PM, before anything was stopped, with 10,328 MiB free
  against the 15,360 MiB floor. Alex waived it to 7 GiB (#710, as #679), since the deploy budgets nothing on the
  internal disk: nothing migrates, and the checkout, bundle and DB backup are on `/Volumes/Storage`. The waiver is
  the `floor-waiver` file in the kit root, which names the ruling; preflight logged `FLOOR WAIVED` at 10,174 MiB.
- Window: on Alex's go the chat-window loop was stopped and the deploy launched without the chat gate. A single
  zero-window idle probe at 5:16:54 PM read BUSY because the newest transcript event was dated 3 s in the future;
  ten probes 15 s apart read IDLE at 5:19:06 PM.
- Deploy: rc 0. The gateway was down from 5:24:53 to 6:02:29 PM, 38 minutes: the DB backup to the USB volume (10
  DBs, 7.6 GB) took 21.8 of them and doctor 14.6 (877 s; 575 s on 11.10). Nothing migrated: the ailybot, main,
  openclaw and ratbot agent DBs were at 42 and the state DB at 40.
- Verify: 40 of 40 expected fork markers in the dist, healthz and readyz 200, `openclaw.json` and the plist
  unchanged, local-only PASS. `respond-check.sh` answered `pong` in 16 s, and the ailybot, default and ratbot
  Telegram accounts probed ok. 4 ingress events completed, none retried.

**Verifier notes** (both hosts):

- Kit markers: the 11.11 kit lists 47, the 11.10 kit's 46 plus `isResetWindowEntry` (#206376, in 2 runtime files),
  and expects the 40 that `4cd4ed5222aa`'s non-test source has. Of the 7 it does not expect, 5 are the ones the
  11.10 kit-markers paragraph names. `selectExecCompletionContent` left with the #200854 revert (`d5d2ade92e7`).
  `sanitizeTranscriptBody(<name>.agentText)`, the fork's pre-landing #151099 form, left in the 11.10 port merge
  `4ded4cac57c`, which took upstream's landed #151099 (`95e7edb652b`): the 11.7 carry `f4fd6097437` has it in 3
  source files and the merge in none. The 11.10 verifier already listed it as not in source (6 markers in all),
  and the 11.10 notes named 5.
- The `migration checkpoint ... MISMATCH` warning is logged on both hosts, as it was on both 11.10 deploys; the
  checkpoint build is from 2026-10-04 on both.
- The verifier's log-slice counter `inbound(ingress completed)` read 0 on mac-mini beside 4 `completed` rows in
  `channel_ingress_events`. Read the DB count; the log pattern was not re-derived for 11.x logs.

## 11.12: the carry moves to the v2026.11.12 tag (2026-11-29)

Upstream v2026.11.12 (`d8f98b6c6bcc`, released 12:53 AM EST, npm `latest`) descends from v2026.11.11: 122 commits
ahead, none behind. None are Alex's and #206376 is not among them, so the carry's picks of it stay. Alex, room #713
A1: merge forward, re-prove and push, with no deploy without his approval.

**The merge** (`59e1fa3fd5d7`, first parent the 11.11 carry `704b5458a047`, second the tag). 24 files changed on both
sides, and four conflicted:

- `run-attempt-dispatch.ts`: the fork's `...sessionSampling` spread and 11.12's #204325 `cyberAccessPrograms` are
  independent fields of the attempt input; both are kept.
- `assistant-request-failure-copy.ts`: 11.12's #206754 degenerate-output copy is added above the copy lookup. The
  fork still renders `facts.reason` as classified, without re-deriving `timeout` + HTTP >= 500 into `server_error`
  ("Divergences kept, and why", 9.9). Upstream's re-derivation is #134281's; the fork has lacked it since the 10.10
  port `1e127ad9166`.
- `user-input-bridge.ts`: the fork's #190513 `Question N:` header with 11.12's #204900 `formatQuestionText`.
- `gateway-cli/run.ts`: 11.12 renamed `run-supervised-health.ts` to `run-health-probe.ts` with no content change, and
  the fork's `strictLiveProbe` came with it. The merge imports the probe from the new path and keeps the fork's
  `run-supervised-lock.js` import.

`media/store.ts` merged as text and failed as types. 11.12's #206815 split `saveMediaStream` into a wrapper and
`writeMediaStream` with its own options type, and the carry's media scope stamp reads `options.scope` inside it. The
first build, `tsgo` and the plugin-sdk declarations all stopped on TS2339. The wrapper already passed the scope
through at runtime; the fix, folded into the merge commit, declares `scope` on `writeMediaStream`'s options.

Of the 86 PR numbers in 11.12's commit subjects, one is in the carry's history: #196797, as upstream's own
release-line commits (`8de821bd9ec8`, `4da6be4cebaa`). All 11 files it touches equal the tag's after the merge.

**Qualification** (M4 Pro, Node 26.12.1, pnpm 12.15.0, short `TMPDIR`):

- `pnpm build` of `59e1fa3fd5d7`: ok in 176 s, and `build-info` names the head.
- Fork markers: of the 11.11 kit's 47, the merged source has 40, the same 40 as the 11.11 carry. 5 of the 47 are in
  bare 11.12 source too.
- `check:changed --base v2026.11.12` on `59e1fa3fd5d7`: 37 of 40 lanes ok, including typecheck all. Each of the three
  reds reads the same on a control:
  - dead-export scan: the same 16 production and 8 full-tree entries as the 11.11 carry, by name; 0 on the bare tag.
  - lint: core oxlint reports 276 diagnostics on the carry and 276 on the bare tag, and no entry differs.
  - doctor deprecation registry: 21 records reached `removeAfter` 2026-11-29, today. The bare tag fails the same way.
- Related tests: the 582 test files the carry changes or that sit beside changed source (211 and 371; the carry
  differs from the tag in 680 files) ran on `33d87c88791c`, the merge before the type fix, at 4 projects of 4 workers
  in 1,466 s: 7,753 passed, 1 failed, 2 skipped. The failure is `src/cron/trigger-script.test.ts` ("gives a trigger
  only the command's output when the command leaves a process running"), which fails the same way on bare
  v2026.11.12 (2 of 2) as it did on 11.11 and 11.10. On `59e1fa3fd5d7` the six `src/media/store*.test.ts` files:
  6 of 6 pass (85 tests, 39 s).

Not done: the full suite, and any deploy (Alex, #713: no deploy without his approval).
