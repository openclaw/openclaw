---
title: Copy-on-write session forks
summary: "Draft: share fixed transcript history between independent conversations without copying every event at fork time."
read_when:
  - Designing session forks or changing transcript ownership
  - Reviewing deletion, compaction, recovery, or access for shared history
---

# Copy-on-write session forks

**Draft, 2026-12-22.** An unmerged implementation is approved for isolated evaluation. The final schema, release compatibility, merge and rollout are not approved. Update the evidence and decision log when a result changes the design.

## What a fork promises

A fork is an independent conversation. The original keeps its identity, permissions, participants, draft and running work. Later messages stay private to each branch. Closing Side Chat preserves the session.

Side Chat inherits completed history. Forking at a user message excludes it and returns it to the editor. Preserve branch order and effective model context even after the original rewinds or disappears.

## Evidence and alternatives

**Observed, 2026-12-20.** One Side Chat inherited 13,616 events (117,630,453 UTF-8 bytes, 32,724,340 compressed payload bytes). The Gateway spent 12.728 s in `sessions.create`. Writer execution accounted for 10.770 s, including a 10.189 s transaction and 57 ms native commit. Writer queue wait was zero. These durations overlap. They do not measure browser rendering or isolate the cost of each index.

[Source planning](../../src/config/sessions/session-accessor.sqlite-parent-plan.ts) decodes the transcript to select the branch. The [fork worker](../../src/config/sessions/session-parent-fork.worker.ts) hydrates selected events and appends them under a new identity. This explains why a small active model context can still produce a large write.

- **Independent copies** simplify reads, deletion and repair. Every fork repeats the inherited payloads and projection work.
- **Bulk copy** reused encoded payloads with mapped `INSERT … SELECT`. In five interleaved pairs after warm-up on an isolated copy, median writer time fell from 13.185 s to 3.157 s. Hot read through commit fell from 14.266 s to 4.420 s. The experiment checked branch transformations, search, usage and identity. It used prepared arrays, excluded the full RPC and worker handoff, and retained duplicate storage. Treat this as a stopgap experiment, not a release benchmark.
- **Temporary Side Chat** could seed a memory actor from bounded context and retrieve older evidence at a fixed boundary. It needs an explicit lifetime, permission checks and behavior when history disappears. It changes the product promise. Incognito alone does not make a durable source a valid memory fork.
- **Shared immutable history** avoids copying unchanged events. It makes readers, mutations and reclamation responsible for preserving independent snapshots. This is the direction to investigate.

## Proposed model

A **session** owns access and lifecycle. A **head** identifies one version of its ordered history. A **segment** holds immutable events. A **tail** holds appends exclusive to one session. A fork records its source for provenance; a read never follows the source session's live head.

```text
Before: A owns [1 … 8 | 9 in progress]

After:  S = [1 … 8]                       shared and frozen
        A = S + [9 in progress]           same session and active run
        B = S + []                        new session

Later:  T = [B1, B2]                      frozen when B forks
        A = S + [9, 10]
        B = S + T + [B3]
        C = S + T + [C1]
```

Keep ordinary appends direct. At the first eligible fork, describe the shared prefix in place. Rewriting a shared event creates a private replacement.

A sequence number cannot capture alternate branches, resets, tool pairing or compaction. Sharing bytes does not lower model token usage, bypass admission, isolate files or guarantee cache hits.

## What deletion has to preserve

**Verified on the baseline branch.** The [agent schema](../../src/state/openclaw-agent-schema.sql) associates a session key with a node and each session ID with a window. A key can have several generations. The cascade runs from `session_nodes` through `session_windows` to `transcript_events`, then to event identities and active positions. Cold archive metadata also depends on the window. [Window deletion](../../src/config/sessions/session-accessor.sqlite-lifecycle-state.ts) explicitly removes the transcript index and schedules trajectory log removal. [Entry removal](../../src/config/sessions/session-accessor.sqlite-entry-store.ts) can preserve windows when clearing the visible entry.

**Consequence:** a child pointer to `(parentSessionId, throughSeq)` breaks under physical deletion. Keeping the parent window forever would protect the wrong data, including messages written after the cut. A foreign key that blocks deletion exchanges data loss for a parent the user cannot remove.

Trace: [Gateway](../../src/gateway/server-methods/sessions-delete.ts), [planner](../../src/config/sessions/session-accessor.sqlite-deletion-plan.ts), [lifecycle](../../src/config/sessions/session-accessor.sqlite-lifecycle.ts), [eviction](../../src/config/sessions/session-history-eviction.ts).

| Operation                             | Required behavior with shared history                                                                                                                                                                 |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Archive or unarchive                  | Change visibility. Keep the history owner. A cold-storage transition is separate.                                                                                                                     |
| Reset, rewind, switch                 | Change the visible or model window. Preserve history required by retained versions and other forks. A reset can keep the same ID.                                                                     |
| Rollover                              | Create a new window. Release the old one only when retention permits. Never resolve a fork by looking up the latest ID for a key.                                                                     |
| Delete with `deleteTranscript: false` | Preserve the metadata-only removal path. Never infer that retained windows are dead from a missing sidebar row.                                                                                       |
| Ordinary delete                       | Preserve required recovery archives and publication retries. For an already cold file, preserve the [separate file custody rules](../../docs/reference/session-management-compaction/maintenance.md). |
| Permanent purge                       | Require the exact expected session ID. Plan all owned generations, honor in-flight protections, and do not create a new recovery archive. Never purge a surviving fork's history.                     |
| Budget eviction                       | Apply eligibility to logical generations first. Reclaim only unowned bytes and remeasure physical usage. Skipping a shared prefix may leave the store above budget.                                   |

### Proposed ownership rule

Give each retained window an ordered list of **spans**. A span maps a logical interval to a physical block and a half-open range `[lo, hi)` within it. A block has a storage identity independent of any session key or window. Only its exclusive writer may extend the tail. Never reuse an offset still visible to another head. Give the child its own header, provenance, and any rewritten boundary events.

For the first prototype, store direct spans for each window, including history needed by inactive versions. A fork copies span descriptors, not events. Work grows with fragmentation. This avoids recursive parent lookups, cycles, and deletion that must rewrite descendants. Compare a persistent tree of spans only if measurements show descriptor copying dominates. Do not build one reference per message or make a mutable counter the only evidence of ownership.

**Example.** A owns events `[0,12)`. B forks through event 3 and owns `[0,4)`. C keeps `[0,2)` and `[6,9)` after selecting another path. Purging A leaves `[0,4)` and `[6,9)`. It releases `[4,6)` and `[9,12)`. Purging C next releases `[6,9)`. A whole-block count would keep the gaps, and using the largest endpoint would keep `[4,6)`. A session owner must never be able to enumerate the other owners or read the gaps.

### Proposed delete transaction

1. **Plan outside the writer.** Resolve the exact target, aliases and generations through the lifecycle owner. Account for [previous sessions, usage families and compaction checkpoints](../../src/config/sessions/session-accessor.sqlite-references.ts), route and in-flight references. Prepare any required archive from the logical transcript, including inherited events, with a source revision. Do not archive the whole backing block.
2. **Revalidate at commit.** Under the admitted writer, check authority, session incarnation, lifecycle and transcript revisions, and ownership of each affected range. Abort stale plans. If a fork commits first, its spans survive. If removal commits first, the fork must not publish from a stale plan. A reused key never authorizes reuse of the previous generation.
3. **Transfer ownership atomically.** Save the required verified archive or establish its durable owner before dropping spans. Capture affected block IDs before cascades. Remove only the retiring logical mappings, projections, search visibility and session-specific state. The same transaction must either reclaim unreachable data or durably record the authorized cleanup work. Publish changes only after commit. Preserve the existing per-generation recovery boundaries for multi-generation operations.
4. **Reclaim the difference.** For each touched block, merge surviving ranges ordered by start and subtract their union from the released ranges. Include any durable export, repair or pending-publication owners that still depend on the block. Recheck ownership in the deleting transaction. For a large fan-out, plan from bounded pages outside the writer and reject a stale block revision. Every addition, removal or reuse must change that revision. Never free on incomplete evidence.
5. **Finish dependent cleanup.** Remove uncovered search postings and retire external files only when their own owners release them. Retry publication and cleanup idempotently after a crash. Do not report purge complete while it still depends on deferred removal of private content. If synchronous reclamation is too costly, keep independent copies for that path until maintainers accept a different completion contract.

A purge removes a session's ownership. It cannot promise erasure from independent forks, prior backups, external engines or free pages in a database file. Never expose sibling names, counts or access through a purge result. Preserve the distinction between logical bytes, exclusively reclaimable bytes and filesystem space returned.

### Evidence from disposable SQLite models

On 2026-12-21, Node 26.15.1 and SQLite 3.54.1 loaded the repository agent schema in memory with foreign keys enabled. Deleting a synthetic source node left the child window intact but reduced a pointer join from one payload to zero. This tests the cascade directly, not the Gateway's eligibility checks.

A second model added independent payload rows and a window-to-span table. A, B and C used the ranges above; D owned `[1,3)` and `[7,8)`. Across all 24 deletion orders, each of 96 steps first rolled back a delete, then committed it with two cleanup passes. Surviving reads and the remaining union matched explicit event lists. A new owner added before reclamation retained its rows. These were serial transactions, not a concurrency proof.

A separate read-only microbenchmark counted uncovered integer keys in `[0,13616)`. Owner `i` held `[0,6808-i)`, starting at zero. With an index on `(block, lo, hi)`, compare a correlated `NOT EXISTS` per event to reading sorted spans once, merging them and counting the uncovered gap by primary key. Both returned 6,808. Median milliseconds, five runs after one warm-up:

| Owners | Per event | Merge then count |
| -----: | --------: | ---------------: |
|      1 |     1.717 |            0.145 |
|     16 |     6.006 |            0.150 |
|    256 |    70.492 |            0.323 |
|  1,024 |   300.677 |            0.614 |

This favorable single-gap case excludes payload I/O, index updates, deletes and concurrent writers. Test many disjoint gaps and skewed fan-out before sizing batches. The [workspace manifest sweep](../reference/database-schemas/storage-changes.md#local-workspace-manifest-storage) already pages through roots and rechecks publication before removal. Reuse that discipline, not its retention delay or whole-pack granularity.

## Reads, writes and recovery

**Fork publication.** For an eligible same-store V2 Gateway fork, select the parent branch and cut inside the writer transaction that creates the child. Apply `forkFrom` to the history committed at that point. A reply completed before selection can enter a `last-completed` fork; an unfinished turn cannot. Ordinary appends before selection must not cause a conflict. Still verify authority, source identity and lifecycle. Commit the child entry, ordered spans, private boundary events and publication facts together. A replay returns the committed snapshot, even after the source changes.

Independent copies keep their prepared history, including across databases and for unsupported transformations. Incognito stays in memory. Never put durable references into an expiring memory actor or share data across tenants via a global deduplication index.

**Branch selection.** The [branch builder](../../src/config/sessions/session-accessor.sqlite-parent-fork.ts) merges visible and opaque append paths, normalizes parent links and retained context, preserves labels and may synthesize missing tool results. Keep those outputs private when bytes differ. Distinguish the last completed reply from its committed context changes. An isolated busy-parent reproduction lost a digest and replayed retired text. [PR #229892](https://github.com/openclaw/openclaw/pull/229892) merged as `b3ede22595c1`. It advances across recognized model metadata to a committed compaction without crossing pending messages. Include that regression in the storage candidate. The baseline at `204711c535a2` predates the fix.

**Avoid a hidden scan.** Maintain the selected leaf, append parent, completed context boundary and admission inputs as part of committed writes where possible. If those facts cannot prove an equivalent cut, use the full planner. Measure how often that happens. A metadata-only write still has linear end-to-end cost if planning decodes every payload.

**Logical reads.** Translate ordered logical positions to bounded physical ranges in the storage owner. Keep cursor identity, message IDs, reactions, attachment resolution, reset filters and idempotency scoped to the logical window. Check access to the child before disclosure, never infer it from shared storage. Preserve late revocation checks. One SQLite [WAL snapshot](https://sqlite.org/wal.html) covers a single read transaction. Do not hold it across UI pages. Extend [sliced export validation](../../src/config/sessions/session-accessor.sqlite-export-slices.ts) to the complete head revision. Across transactions, restart or reject a stale read under the caller's contract. Protect external files separately. Test equivalent PostgreSQL behavior under its transaction adapter.

**Indexes and writes.** [Active projections](../../src/config/sessions/session-accessor.sqlite-projection-read.ts) join by session and sequence. [Full-text search](../../src/config/sessions/session-transcript-fts.ts) tracks session-specific rows. Sharing compressed payloads alone leaves linear projection work. Prototype block-local postings joined to authorized spans before ranking, snippets, counts or limits. Return a hit per eligible logical session, not per physical row. Preserve branch-specific identity overrides and keep inherited usage out of child charges. Route [rewrites](../../src/config/sessions/session-accessor.sqlite-transcript-rewrite.ts), [suffix replacement](../../src/config/sessions/session-accessor.sqlite-transcript-suffix.ts), repairs and manual trimming through the same owner. Do not mutate a shared row in place.

**Cold data and backups.** Prefer self-contained cold exports per logical window first. Verify content and publish its durable replacement before releasing hot spans. Cold conversion may duplicate bytes. Avoid sharing a cold file until independently deletable ranges, backup consistency and restore verification work. Inventory spill files, media, delivery artifacts, native provider bindings and plugin-owned data separately. A transcript span cannot grant access to a source-only file. Missing shared data must fail explicitly for affected readers; never substitute another branch or silently use a shorter prompt.

### V1 consumer inventory

At `faaa73590928`, a direct `transcript_events` search finds 105 TypeScript files, 36 outside `src/config/sessions`. This is a review surface, not 105 independent runtime readers. It includes declarations and excludes generated, test and fixture paths. Repeat with `git grep -lw transcript_events faaa73590928 -- 'src/*.ts' 'extensions/*.ts' ':!*test*' ':!*fixture*' ':!*generated*'`. Also inspect dependent tables and consumers that use storage helpers rather than naming the table.

- **Two cuts.** `session-parent-fork.worker.ts` and `session-accessor.sqlite-parent-fork.ts` select the current or last completed path. `session-message-cut-plan.ts` and `session-accessor.sqlite-message-cut.ts` stop before a chosen user message and normalize ancestry. Compare the selected path, not just the number of events. Neither cut necessarily selects a contiguous physical prefix.
- **Ordering and identity.** The agent schema keys events by session and sequence. Active rows and identities point to physical events. Append, suffix replacement, exact rewrite, generation copy and repair must preserve logical positions, local idempotency, header identity and rewrite watermarks. History pages, raw deltas, model context and export must agree after a branch switch.
- **Search and recovery.** `session-transcript-index.ts` subtracts physical event owners from index owners to find orphans. A shared-only child with no private events could lose its index under that rule. Exercise reconciliation before its first append and again after parent purge. Include active facts, full-text search, projection rebuild and both database adapters in review.
- **Lifecycle.** Archive, cold navigation, eviction, restore and window repair can remove or replace physical rows. Verify surviving owners before and after a cold restore and a backup round trip. Check `src/snapshot/git-backup-codec.ts` for omitted projections that need rebuilding.
- **Outside the session store.** Check `src/infra/session-cost-usage-*` for inherited usage, `src/gateway/session-row-transcript-backfill.worker.ts` and deferred plugin reads for physical tails, Doctor for direct header and label repairs, and `src/infra/database-engine/agent-port-projections.ts` for database transfers. A child must not accrue the parent's usage or need its access grant to read its own history.

## Creation policy and mixed stores

**No transcript migration in this project.** V1 is the current layout. V2 owns payload blocks independently from the first append. Only V2 can freeze and share a prefix in place. No upgrade scan, backfill, conversion command or first-use conversion. Additive schema work still requires [storage review](../reference/database-schemas/storage-changes.md#review-checkpoint-for-material-changes).

One configuration value selects the format of **new durable transcripts**, including new fork targets. Proposed values: `v1` (default when absent) and `v2` (explicit opt-in). Validate unknown values rather than guessing. The key and scope need review. This is not a shipped setting.

- Resolve the destination policy at creation and commit the format with the new history. Retries recover the committed choice. Read and mutate each existing transcript by its durable format, never by the current config. An existing V1 window stays V1 on append, compaction, reset in place and fork. Restoring a backup preserves formats. Reject unknown formats or missing V2 data rather than returning a partial transcript.
- With V1 selected, a new fork is an independent V1 copy, even from a V2 parent. With V2 selected, a V1 parent supplies a logical copy to a new V2 child. The source stays untouched and this fork still pays the copy cost. Eligible same-store V2 forks share spans. Cross-store and unsupported cuts materialize independent snapshots in the destination format. Never reference V1 rows from V2.
- Switching back to V1 stops new V2 creation. It does not disable V2 reads, writes, repair, deletion or restore. Keep a capable reader and set the [reader floor](../../docs/reference/database-schemas/versioning.md) before an older binary could mistake a private tail for the whole transcript. A config change is not a binary downgrade.

Test a supported V1 upgrade without rewriting historical events. Toggle V1 → V2 → V1 → V2 with restarts, appends and forks in both directions. Replay creation after a config change. Verify history and permissions after purging either side and restoring a mixed backup into a different path. Check that the disabled default adds no V2 work to V1 appends.

### Keep future migration possible

Design the storage boundary so a later, separately approved converter could read a consistent logical snapshot and build an equivalent independently owned history. Keep session, generation, message and branch identities separate from block addresses. Preserve inactive branches, opaque records, parent links, compaction and reset boundaries, media references, access, idempotency and accounting. A fork changes identity and may trim context; it is **not** a converter.

For the prototype, write the same synthetic histories independently to both layouts and compare logical snapshots, including after reopen. Document any fact that cannot be represented losslessly. A future conversion would need to verify equivalence, recheck the source revision, publish atomically and recover after interruption before retiring old data. Do not implement that workflow now.

### Direct-span experiment, 2026-12-22

In a disposable SQLite 3.54.1 store, one table held independent copies and another held immutable payloads. Ordered ranges mapped the latter to histories with exclusive append tails. A format choice applied only at creation. The independent-copy layout was a simplified control, **not** the production V1 schema. A V2 cut froze the source tail, copied range descriptors up to the cut and allocated fresh space on the next append. A mixed-format cut copied the selected events. Rewrites split ranges around private replacements. Deletion swept gaps in the union of surviving ranges, then repeated the sweep.

- Replayed both V1 generators against the span model (16 traces, 115 steps), then added 128 file-backed traces with seed `221206`. Across 6,414 generated steps, 41,906 live-history comparisons matched the independent array model, including checks after 674 transaction rollbacks and 623 reopens. All four format pairings occurred. Insert triggers recorded zero payload inserts for the 385 committed V2-to-V2 forks. The rollback count is not a process-crash count.
- A 13,616-event linear history had one span. After a 12,000-event cut and 128 private rewrites, its child had 257 spans. Forking it copied no payloads. Purging both ancestors and reopening preserved exactly 12,000 cells. Separate cases covered 256 successive cuts with ancestor deletion and 1,024 siblings retaining just 32 cells. The last purge left no orphan cells. These are work counts on synthetic payloads, not latency measurements.
- A plain inner join returned an apparently empty transcript when the only payload was missing. The reference model caught the loss. Checking positions against an independently stored logical length rejected the missing cell, an internal hole, the missing final span, an absent span map and a discontinuous position. The same seeds passed again with those checks. A valid empty history must be distinguishable from a damaged one.

A production reader must verify coverage in the requested snapshot without loading the whole transcript. Length and position checks alone do not catch a wrong payload at a valid position. The experiment did not validate concurrent publication, real storage-worker overhead, projection updates, content integrity, artifact lifetime or physical file shrinkage. The model is not a Gateway backend.

## Measurement checkpoint, 2026-12-22

**Recommendation: advance to storage design review, not production rollout.** Test direct ranges and a reader that walks ordered slices. Keep independent copies for unsupported cuts. The worker experiment establishes a reduction in storage work. It does not establish a V2 `sessions.create` latency or a speedup over the running product.

### Owner-intent comparison rule

Before the first owner-intent Gateway comparison, use the committed `session-fork-comparison.e2e.test.ts` workload with independently seeded V1 and V2 stores. Run a small smoke shape before the incident-sized 13,616-event history with a committed compaction checkpoint. Keep one first-process sample separate from at least five alternating warm samples per format. Do not claim cold disk caches. Exclude seeding and startup; record host load and source hashes.

Measure fork RPC and first provider request separately, plus their combined elapsed time. Report median, nearest-rank p95 and spread. The target remains fork p95 below 250 ms and writer-transaction p95 below 50 ms; a first-request regression above 10% is not an accepted trade-off. A lower fork time alone is not success. Require identical effective prompt context and independent child writes, no inherited payload hydration or new inherited payload cells on the eligible path, and report native metadata rows, projection rows and copied search-text bytes separately. Search-index retokenization is remaining work even when it uses `INSERT ... SELECT` rather than JavaScript extraction. Preserve the independent-copy control and report unsupported shapes honestly.

### Current Gateway

A network-disabled Linux container ran the real V1 Gateway built from the `faaa73590928` base, with a loopback provider and isolated test state. The synthetic parent held 13,616 messages (117,815,985 text bytes), a header and a committed compaction that retained the latest exchange. Exclude seeding and startup. Three successive last-completed Side Chats took 15.08, 15.85 and 16.59 seconds to create. From creation to the first provider request took another 2.69, 1.15 and 1.02 seconds. All three requests were 15,369 bytes, included the checkpoint and recent decision, and excluded the retired ledger. Median eight-message history, decision search and child purge times were 30.75 ms, 14.44 ms and 1.16 s. Three samples do not establish a p95.

A different input without a committed summary took 14.06 seconds to fork, then failed history maintenance. The mock answered ordinary turns, not the required summary protocol. Do not count this as successful first-prompt proof or infer a product regression from it. The automatic-overflow test below exercises a provider that supports summaries.

### Worker costs

Two Mac Studio Crabbox Linux arm64 runs used the same upstream base, Node 26.12.1, SQLite 3.54.0, eight CPUs and 24 GiB. The standalone synthetic harness ran in a worker thread. Neither layout is the product database. Compare an ordered SQLite `INSERT … SELECT` copy with direct spans on the same input, not with the Gateway above. Times cover `BEGIN IMMEDIATE` through commit, WAL with full synchronization, a checkpoint before each sample, a known cut, one warm-up, then 20 samples per layout unless noted. The worker reports nearest-rank p50 and p95. No branch planning, compression, permissions, search indexes, RPC or model work. Purge here deletes the child after one local append while the parent survives.

| Synthetic history                          | Copy fork p50 / p95 (ms) | Span fork p50 / p95 (ms) | Copy / span child purge p50 (ms) |
| ------------------------------------------ | -----------------------: | -----------------------: | -------------------------------: |
| Empty                                      |            2.602 / 3.680 |            1.423 / 2.385 |                      1.73 / 0.91 |
| 13,616 events, 117,630,453 bytes, one span |        252.258 / 292.740 |            3.036 / 3.788 |                     25.27 / 1.97 |
| Same bytes after 128 edits, 257 spans      |        246.677 / 256.316 |            4.445 / 5.771 |                     24.89 / 4.03 |
| 257 small events, one span each            |            6.047 / 7.187 |            3.318 / 5.548 |                      3.88 / 4.28 |

Median WAL size after the linear fork fell from 116,676 KiB to 16 KiB. With 1,024 existing siblings over smaller payloads, the span fork alone measured 2.84 ms median. At 512 MiB (8,192 events, only three samples), median fork times were 1,128.05 ms for copies and 4.11 ms for spans. The first private append took 2.67 versus 6.83 ms. Do not generalize this sparse result. A separate process exit before commit left the child absent. After commit it recovered exactly 32 inherited events and all 64 original events. These tests do not cover power loss or real concurrent writers.

### Remove the read-side sort

The first shared reader joined rows and sorted by logical span position and physical offset. SQLite reported a temporary B-tree for the last ordering term. A second Studio run compared that join to locating the first intersecting span and walking indexed block slices in logical order under one snapshot. Validate each position and the declared length. Across 18 trials rotating all six reader orders, median full reads for the same 13,616 records were:

| Layout    | Independent rows | Joined spans | Ordered slices |
| --------- | ---------------: | -----------: | -------------: |
| One span  |         53.16 ms |    142.27 ms |       54.21 ms |
| 257 spans |         53.45 ms |     96.15 ms |       56.34 ms |

Median last-64 reads were 0.23 ms for copies and 0.23–0.24 ms for ordered slices. Both checked readers rejected an internal hole, missing tail, absent map and discontinuous position. The point checks do not prove arbitrary payload integrity. Validate bounded reads, cursor continuation and authorized projection access in the real worker before choosing a physical schema.

### Review request

The initial maintainer review accepted the ownership and creation contract for an unshipped implementation. Use the real worker and Gateway on isolated state, then bring a running candidate and measured results to the broader review. An absent setting must continue creating V1. A new V2 history must be independently readable after a config reversal, restore or parent purge. No migration, retention relaxation, deferred purge completion or live enablement is requested. The next implementation proof should exercise one complete same-store path with a source and a child, including restart and recovery. Stop if a fast fork requires scanning all payloads, rebuilding every projection, or moving the delay to the first prompt.

## Experiments and open decisions

1. After review, compare an integrated candidate through the actual storage worker and Gateway against the same V1 inputs. Count span descriptors, inherited payload bytes and projection work separately. Include empty private tails and child-only rewrites.
2. Run a differential oracle over randomized fork, switch, trim, reset, compact, restore and delete sequences. Compare ordered events, visible pages, provider requests, search results, export and usage after each operation. Include sibling revocation, page-boundary cursors, recycled keys and a fork racing the last release. Crash before and after archive publication and cleanup. Check missing, overlapping and orphaned spans explicitly.
3. Measure cold and warm p50/p95 RPC, writer hold, unrelated writer latency, first prompt, backscroll, search, peak memory, WAL growth, backup size and purge time. Use the incident shape plus empty, deep, wide and 512 MiB cases. The [large-worker test](../../src/config/sessions/session-accessor.parent-fork-worker.test.ts) asserts physical copies; retain that proof for the copy path and add equivalent logical reads and allocation checks for sharing. Set numerical budgets from these comparisons before rollout.
4. Resolve the release blockers: permitted purge completion semantics, ownership of external artifacts, mixed-store backup and downgrade policy, projection strategy, and acceptable ordinary-session overhead. Repeat automatic overflow compaction and external engine summary recovery separately on the candidate. Do not infer those guarantees from manual compaction or a short plugin transcript.

## Verification record

The baseline below tests independent copies. The V2 checkpoint after it is a separate, narrower proof.

On the `faaa73590928` base, 64 focused tests passed across the five storage, access, backup and recovery files. Both [seeded SQLite comparisons](../../src/config/sessions/session-fork.differential.test.ts) passed. Seed `9122026` exercises appends and current or completed cuts. A disposable adapter ignoring the completed cutoff failed on case two and shrank eight times. Path `1:0:0:0:0:0:1:1:0` replayed that same four-operation failure. Seed `22122026` adds branch-local rewrites and suffix removal. The other lifecycle checks below are targeted scenarios, not generated operations.

A network-isolated build exercised nine Gateway scenarios with a synthetic provider. Eight passed together. The opt-in engine summary case initially requested a model override that policy denied. Removing the fixture override let it use the session's mock model; the focused rerun passed without a permission change. Automatic overflow retained the recovered checkpoint after restart only on the later fork. In a separate manual compaction, Lossless Claw 1.2.0 stored a summary on the parent; after restart the parent used it and the earlier fork retained its original history. This does not establish automatic overflow recovery inside Lossless Claw.

- [Gateway lifecycle](../../test/e2e/qa-lab/runtime/session-fork-lifecycle.e2e.test.ts): concurrent forks, message cuts, backscroll, rewind, branch switch, archive, reset, purge, search, export snapshot, generated compaction, provider requests and restart. Eight generations and 16 surviving branches retained their histories after the ancestors were purged.
- [First model request](../../test/e2e/qa-lab/runtime/session-fork-first-request.e2e.test.ts): an oversized fork retains recent decisions within budget. The lifecycle suite also checks a test context engine. Set `OPENCLAW_E2E_LOSSLESS_CLAW_DIR` to a trusted, built plugin directory for the optional Lossless Claw case. Version 1.2.0 passed with isolated storage and post-restart prompts. Other engines and summary policies remain untested.
- [Access](../../src/gateway/server.session-fork-access.test.ts): an invited writer can create an independent fork. Revoking source access blocks reads and new forks there. It neither revokes the guest's fork nor grants its contents to the original owner.
- [Retry](../../src/config/sessions/session-accessor.parent-fork.test.ts) and [writer exit](../../src/config/sessions/session-parent-fork.crash.test.ts): same-store and cross-store replay, no child before commit, complete child after commit.
- [Eviction](../../src/config/sessions/session-history-eviction.test.ts) and [cold backup](../../src/snapshot/session-cold-storage-backup.test.ts): reclaim an old source generation and restore a full backup with divergent history after removing access to the original database.

### Integrated V2 path, 2026-12-22

An unmerged integration branch now exercises new V2 histories through the real creation service, SQLite owner and Gateway. Existing histories remain in their recorded format. No migration, reader-floor change or deployment was performed.

Forty focused local tests passed across V2 payload ownership and corruption checks, message rewrites, and the existing V1 fork and differential regressions. Shared-message edits allocate a new private cell, retain the sibling's original payload, reject stale edits and reclaim the original cell after its last owner disappears. A later fork reuses the edited payload without another cell allocation.

Three selected Gateway checks passed in a network-isolated runtime built from a hash-verified source snapshot: the default V1 engine control, the V2 engine path across restart, and the V2 standard-context path after parent purge and restart. The V2 checks assert physical sharing separately from logical histories and verify the resumed provider request's branch contents and identity. These are correctness scenarios, not fork-latency measurements.

The first V2 agent turns exposed a physical payload read in message-rewrite preparation. Preparation and its expected-body comparison now use logical payloads; replacement preserves V2 ownership rather than falling back to inline message copies. Temporary stack-only diagnostics were removed before the passing runtime build. An independent read-only review of this rewrite change found no P0–P2 findings; it was not the broader storage review required before shipping.

The first V1-only read-boundary layer is isolated from the feature: the existing payload-read owner supplies a typed relation, while metadata stays physical. This layer introduces no V2 schema, configuration, coverage checks or cache changes. Sixty-four focused tests and five affected reset-boundary cases passed, together with types, lint and a scoped independent review.

The retained integration moves V2 detection and coverage into a read-only implementation and keeps SQL types with the schema owner. Seventy-one affected local tests and the same three Gateway scenarios passed after that extraction. Review found a stale E2E type-only import; it was redirected to the type's owner and the E2E typecheck passed. Runtime source remained identical to the replayed snapshot. This is the first separately reviewable layer, not the complete landing split or a performance improvement.

### Mixed stores and archive recovery, 2026-12-22

Eight [mixed-format cases](../../src/config/sessions/session-transcript-mixed-format.test.ts) cover V1-to-V2 and V2-to-V1 prepared forks within and across stores, an independent V2-to-V2 cross-store copy, rejected creation and retry, and replay of direct-worker V2-to-V1 forks. Reopening under the opposite creation policy left existing histories in their original format and independently writable. This tests policy selection at the creation API, not a live configuration rollout. Additional [shared-fork checks](../../src/config/sessions/session-shared-fork.test.ts) cover all four direct-worker format pairings, replay after a policy reversal, entry-worker selection and an independently owned cross-store V2 destination.

Cold preparation and archive-backed eviction both failed on V2 message rows before the archive readers used logical payloads. Cleanup now releases only the archived window's swept ranges. The cold marker keeps the verified archive authoritative during restore; the worker reconstructs private message cells before publishing hot history. The [lifecycle cases](../../src/config/sessions/session-transcript-v2-lifecycle.test.ts) verify reclamation, surviving-fork reads, append after restore, recovery after an interrupted batch and reopen, and visible failure followed by recovery when the archive is temporarily unavailable.

Both [full-state backup and SQLite snapshot restore](../../src/snapshot/session-cold-storage-backup.test.ts) recovered a cold V2 parent and a divergent hot child with the original agent directory unavailable. Subsequent writes with matching event IDs remained independent. The 23 backup tests and 81 V1 cold-storage and eviction regressions passed. These checks used disposable stores and left the schema, reader floor and retention policy unchanged.

Compatibility floors, broader rollout coverage, remaining boundary extractions and the landing sequence remain unfinished. The eligible same-store V2 owner-intent path now prepares branch metadata without materializing inherited message events for publication. Unsupported shapes retain the full planner and independent-copy path. Keep the creation setting off on live installations.

### Owner-intent Gateway comparison, 2026-12-22

**Exploratory result, not acceptance or rollout approval.** The runtime and workload were hash-pinned before execution, but the workload was not yet committed at launch. This does not fulfill the committed-workload comparison rule above. The [comparison](../../test/e2e/qa-lab/runtime/session-fork-comparison.e2e.test.ts) passed all five small-shape checks, then all 13 incident-shape checks without another runtime build. The isolated candidate was based on `dc7dcf2d22ae` plus uncommitted owner-intent changes.

The network-disabled Linux container had eight CPUs and 24 GiB. Independently seeded V1 and V2 parents each contained 13,616 events, including 13,614 messages and a committed checkpoint: 117,798,697 text bytes and 121,473,081 canonical event bytes. Seeding and Gateway startup are excluded. One first-process sample per format is separate from five interleaved warm samples. Disk caches were uncontrolled. A during-run observation recorded host load averages of 4.25, 3.01 and 3.10 on 16 logical CPUs.

| Warm elapsed time (ms)                     | V1 median / nearest-rank p95 | V2 median / nearest-rank p95 |
| ------------------------------------------ | ---------------------------: | ---------------------------: |
| Fork RPC                                   |        14,940.87 / 15,059.95 |          2,242.11 / 2,598.07 |
| First child turn to first provider request |          1,086.21 / 1,532.87 |            759.58 / 1,392.70 |
| Fork start to first provider request       |        16,060.47 / 16,473.84 |          3,001.75 / 3,990.82 |

Warm fork ranges were 14,193.26–15,059.95 ms for V1 and 1,977.81–2,598.07 ms for V2. With five samples, nearest-rank p95 is the maximum, not a production-tail estimate. Median fork RPC improved 6.66 times and the combined interval improved 5.35 times. The 250 ms fork-p95 target is still missed. Writer hold was not measured.

The first-process fork RPC measured 15,487.69 ms for V1 and 2,450.66 ms for V2. Its first-request leg measured 2,235.76 ms and 2,479.76 ms respectively: V2 was 10.9% slower in that single leg, despite a shorter combined interval. Do not infer absence of a cold-process regression from the warm medians.

Every sample made one 15,428-byte provider request containing six messages and four tools. It preserved the exact checkpoint and retained exchange, excluded retired history, and kept child writes independent. The OpenAI adapter appends relocated Runtime data as a separate block on the first user message; comparing flattened text had incorrectly treated that metadata as inherited summary content. The corrected oracle requires the exact summary block, exactly one well-formed Runtime block with the configured child identities, and the exact retained user and assistant text.

After shutdown, each V2 child had zero added inherited native-message payload bytes, versus 2,841,370 encoded bytes for each V1 child. The repetitive synthetic text compresses more than the observed production history; this is not a capacity estimate. Both formats still duplicated 117,798,697 inherited full-text bytes per child. Each child had 13,623 logical native rows, 13,622 active projection rows, 13,621 active fact rows and 13,616 full-text rows after its first turn. Sharing native payloads has not removed the linear projection and search-index work.

This comparison did not measure payload hydration, writer hold or unrelated-writer latency. The separate probe below attributes one transaction. The measured candidate rechecked the prepared source version and could reject a normal parent append. It did not test the creation-time snapshot chosen in the [decision log](#decision-log). Broader storage review and a capable-reader floor remain required before shipping.

### Creation-time snapshot verification, 2026-12-22

The earlier candidate rejected normal appends between preparation and creation. The isolated regression reproduced that conflict for a newly completed reply both with and without a subsequent unfinished turn. The revised writer checks the same store, current parent and transcript generation in the child creation transaction. It reuses the prepared selection when the version still matches. On append, it selects from the committed branch again. If the new branch cannot be shared, the writer can still materialize an independent copy.

The worker checks passed for an append before creation, isolation from later appends and both `last-completed` cases. The latter checked the inherited boundary, shared span, preview, search results and independent child writes. A mismatched physical owner left no child. Three selected real Gateway cases passed in isolation: default and V2 cold restart, and V2 continuation after parent purge and restart. The controlled append race was exercised at the worker boundary, not over RPC.

The timing results above and the attribution below describe the earlier candidate. They do not measure reselection, independent copying inside the transaction, or writer contention on the revised path.

### Owner transaction attribution, 2026-12-22

The [timing collector](../../test/e2e/qa-lab/runtime/session-fork-comparison-diagnostics.test-support.ts) and its two privacy checks were committed as `c75eeff35883` before the probe. E2E types, targeted lint and formatting passed. One filtered V2 incident case passed against the unchanged frozen candidate. This was the first child after setup, not a warmed cohort or a replacement for the comparison above. The first attempt passed its assertions but retained no console metrics under the default silent E2E setting; it is excluded. Capture recovery changed only the existing output setting, not the workload or runtime.

The source-derived fingerprint matched the full-text-copy CTE: **1,496.27 ms for 13,614 inserted messages**. The same worker recorded one long write transaction at **2,101 ms**, including 1,952 ms of SQL/callback work, 148 ms of commit and 1 ms of admission wait. Its commit phase matched the independently identified 147.21 ms `COMMIT` statement. The copy requires an active write transaction and exceeds the 1,000 ms slow-hold threshold, supporting correlation with that sole same-thread hold. The collector did not retain its operation label; no label is inferred.

The FTS statement accounts for 71.2% of the observed hold. Another 604.73 ms of hold time is outside it. A second source-derived fingerprint identifies the native `transcript_events` metadata copy in [the shared-fork owner](../../src/config/sessions/session-shared-fork.ts): 161.01 ms for 13,615 inserted rows, before projection copying. These are observed components, not predicted timings after a redesign. Deduplicating full-text data alone is not demonstrated to meet either the 250 ms fork budget or the 50 ms writer-hold budget. Payload-hydration counts, unrelated-writer latency, writer-hold p95, and fragmented and 512 MiB integrated histories remain unmeasured. Review the complete ownership change before implementing another storage representation.

Run this only in an already prepared, isolated prebuilt candidate checkout, not a serving installation. `OPENCLAW_E2E_VERBOSE=1` retains the benchmark's console metric rows; the default E2E configuration suppresses them. Some runner output repeats identical metric rows: preserve the raw capture and collapse only identical records, not distinct samples.

```sh
OPENCLAW_VITEST_RUNTIME=node OPENCLAW_E2E_USE_PREBUILT_DIST=1 \
  OPENCLAW_E2E_VERBOSE=1 OPENCLAW_E2E_FORK_COMPARISON=1 \
  OPENCLAW_E2E_FORK_COMPARISON_SHAPE=incident \
  OPENCLAW_E2E_FORK_COMPARISON_SAMPLES=1 \
  pnpm test:e2e:gateway \
  test/e2e/qa-lab/runtime/session-fork-comparison.e2e.test.ts \
  -t "warm 1: v2" --maxWorkers=1
```

### Revised Gateway comparison, 2026-12-22

**The creation-time writer still misses both latency targets.** The [committed workload](../../test/e2e/qa-lab/runtime/session-fork-comparison.e2e.test.ts) and collector at `c75eeff35883` ran against the unmerged implementation. The prebuilt entry and 85 pinned inputs matched the isolated build. The smoke run passed five checks and the incident run passed 13. Each version used a separate 13,616-event parent with 117,798,697 message text bytes, a committed checkpoint and no concurrent parent append. The network-disabled Linux container had eight CPUs and 24 GiB. The host's one-minute load average rose from 3.47 to 6.28. OS caches were uncontrolled. This is a paired comparison within this run, not evidence that the snapshot change caused a difference between runs.

Five interleaved warm pairs, in milliseconds. The range ends at nearest-rank p95 (the maximum of five, not a production-tail estimate).

| Warm operation                             |               V1 median (range) |            V2 median (range) |
| ------------------------------------------ | ------------------------------: | ---------------------------: |
| Fork RPC                                   | 17,140.68 (15,914.77–18,047.77) | 2,574.18 (2,125.38–3,082.94) |
| First child turn to first provider request |    1,204.81 (1,118.37–2,082.85) |     890.27 (718.98–1,181.67) |
| Fork start to first provider request       | 18,562.56 (17,033.19–19,181.53) | 3,437.29 (3,133.24–3,973.27) |

The separate first-process pair measured 16,335.65 / 2,614.48 ms for fork RPC and 2,265.90 / 2,425.53 ms for the first-request leg (V1 / V2). The latter was 7.04% slower on V2 in this one pair. All 12 samples produced one 15,428-byte provider request, with the expected summary, retained exchange and private child turn. Each V2 child added zero inherited native payload bytes; all six combined shared 81,684 message occurrences. Each still copied 117,798,697 bytes into the full-text index and had 13,622 active projection rows. This did not measure payload reads.

**Writer attribution is by sequence, not RPC identity.** Each format logged six slow transactions. In V2, each followed the same worker's 13,615-row event insert and 13,614-row search copy. The full-head copier compiled to statement `fef7d213af462f45`. Excluding the first sequence, V2 transaction elapsed time was 2,083 ms median and 2,588 ms maximum, versus 16,178 and 16,978 ms for V1. Database admission waits were zero. The V2 search copy took 1,548.87 ms median (1,304.04–1,883.05), or 72.76% median of the paired elapsed times. Subtracting that statement leaves 495.96–704.95 ms per transaction. That arithmetic is not a prediction: commit time and other work can change too. The event insert alone took 137.71–174.87 ms, above the entire 50 ms writer budget. Sharing search text alone leaves per-event writes to address.

The comparison did not exercise append-time reselection or its independent-copy fallback, measure unrelated-writer latency, or establish performance on fragmented histories or at 512 MiB. No activation follows from these results.

### Search ownership proposal, 2026-12-22

**Evaluate one search document per immutable V2 message cell, with one occurrence per indexed session appearance.** Keep the current copy as the control. This is a proposal for review, not permission to change storage or ranking.

The [fork copier](../../src/config/sessions/session-fork-projection-copy.ts) inserts both occurrence identities and complete FTS documents. Indexing a shared cell `(block_id, seq)` once could remove repeated tokenization and postings. External content alone still indexes each occurrence. A pointer to the parent's mutable projection would break independent edits and purge. Raw spans are not search membership: [rebuild](../../src/config/sessions/session-transcript-projection-rebuild.ts) selects a visible path through the tree.

Keep the logical window, message identity, effective timestamp and insertion order with each occurrence. The [search worker](../../src/config/sessions/session-transcript-search.worker.ts) uses row identity for recent ordering and its bounded scan. [Gateway recall](../../src/gateway/server-methods/sessions-search-recall.ts) sorts authorized hits and deduplicates by session key, session ID and message ID. A parent and child may both match. Preserve scope and authorization, snippets, match lines, substring search, truncation and excluded-archive counts; never limit physical documents first and then expand them into hits.

**Ranking is observable even outside the fork.** A disposable test used the current V2 preparation, creation and async search workers, not the Gateway RPC. Session A contained five messages: one matching token, two matches plus two other tokens, then three single-token nonmatches. Session B held two 14-token nonmatches. Search was restricted to A with limits of one and two. Forking B through the shared path changed neither A nor its two matches. A separate query confirmed both B and its child were searchable.

| Indexed occurrences            | One-token hit | Four-token hit | First hit      |
| ------------------------------ | ------------: | -------------: | -------------- |
| Before fork: 7 rows, 36 tokens |      1.176004 |       1.156404 | One-token hit  |
| After fork: 9 rows, 64 tokens  |      1.694245 |       1.722546 | Four-token hit |

The top hit reversed at both limits. Independent BM25 calculations reproduced all four scores. The [SQLite adapter](../../src/infra/database-engine/sqlite-full-text.ts) ranks against the physical FTS corpus. With only seven physical documents, joining hits to nine occurrences after ranking cannot recover the new scores. Neither matching document was duplicated. The probe establishes the current behavior, not a working replacement ranker.

**Preserve today's scores with occurrence weights.** A separate disposable SQLite model stored the text once per shared document. It weighted the global document count, total token count and each query phrase's document frequency by the number of indexed occurrences. It used the individual document's token length and phrase frequency for scoring, then applied session visibility, ordering and limits to occurrences. This reproduced the reversal above, including the scores of the unchanged session. A private copy can be a separate document with weight one. Unlike fork-neutral ranking, the model does not need to infer historical revision identity to preserve the contribution of each private copy.

Across 24 synthetic snapshots and 236 queries, all 22,887 per-hit scores matched native SQLite exactly. The model compared 8,064 pages at limits 1, 2 and 25, including empty and restricted session sets, native snippets, repeated terms, prefixes, punctuation, uneven sharing and divergent edits. It used the [query policy](../../src/config/sessions/session-transcript-search-policy.ts) and SQLite adapter, not the Gateway's access or pagination machinery. These checks do not establish full Unicode or substring parity, access revocation, crash or recovery behavior.

**Reject position scans on the search path.** An in-memory worker reused the incident fixture's 13,614 messages (117,798,697 bytes) and made six complete children. The mapped version added 13,614 occurrence rows and updated 13,614 weights per child instead of inserting another 13,614 FTS documents and 19,611,961 token positions. In this model the median write took 17.54 ms versus 748.64 ms for native FTS copying. This omits durable commit, transcript metadata, projection and lifecycle work. It is not a Gateway estimate.

One parent-scoped, single-term query returned the first ten hits plus one for truncation. All strategies matched native IDs and scores. Five warm samples per strategy followed a separate first sample. Times are median / maximum in milliseconds. The two common terms each matched 13,608 parent messages.

| Term frequency                   |   Native copies | Count positions on read | Precomputed document counts |
| -------------------------------- | --------------: | ----------------------: | --------------------------: |
| Once in one message              |   0.067 / 0.071 |           0.045 / 0.050 |               0.012 / 0.015 |
| Once per matching message        | 168.71 / 176.04 |           17.77 / 19.35 |               13.49 / 15.20 |
| 1,439 times per matching message | 406.90 / 419.88 |     4,263.36 / 4,349.15 |               21.24 / 34.67 |

Scanning 19,581,912 matching positions made the repeated term 10.48 times slower than native. Deriving 43,655 document–term counts and document lengths in bulk took 7.07 seconds once. The fixture is unusually repetitive. These single-term timings do not establish phrase or prefix performance.

**Do not tokenize twice on append.** A separate in-memory worker compared one native SQLite FTS insert per transaction with the same insert plus a one-message scratch FTS index. The latter used the same tokenizer, read counts from `fts5vocab` and stored each term's frequency and the document length. All 564,750 document–term counts and 4,914 lengths matched the control, including empty, accented and punctuation-only inputs. The extra indexing was slower in all 32 warm pairs.

Microseconds per indexed message, median of eight paired group means after a separate first group. The worker alternated which method ran first. These are indexing costs, not end-to-end session append times.

| Input                | Messages per group | Native | With scratch index and counts | Ratio |
| -------------------- | -----------------: | -----: | ----------------------------: | ----: |
| Short text           |                400 |  22.63 |                         92.58 | 4.09× |
| Repeated term        |                100 |  74.34 |                        170.48 | 2.29× |
| High vocabulary      |                 40 | 753.08 |                      2,198.89 | 2.92× |
| Tokenizer edge cases |                  6 |  14.81 |                         58.98 | 3.98× |

**Search ranges can preserve occurrence order.** Another disposable worker compared physical FTS copies with ranges of consecutive indexed documents. Each range kept the first logical message position and the first search insertion ordinal separately: editing an old message can put its new search row last. The model cut by message position, assigned child ordinals in source insertion order and derived document weights from overlapping ranges. A full 13,614-message fork inserted one range. After 128 scattered private edits, a 12,000-message cut needed 257 ranges. Neither fork inserted shared-index documents.

Across 25 snapshots, the model matched 137,166 ordered occurrences, 65,776 document weights and 750 modeled pages against the physical control. It covered uneven cuts, private edits, visibility filtering, the 2,000-hit window, two rollbacks and both deletion orders. The last purge left no search documents. This used short synthetic text and dense message positions. It checked membership and ordering, not a combined ranker, Gateway authorization, recovery or latency. The cleanup check scanned the modeled index; it is not a production purge strategy.

**Use SQLite's existing counts and phrase scores, 2026-12-23.** The isolated [ranker](../../src/config/sessions/session-transcript-occurrence-rank.ts) reads document lengths and corpus totals from FTS5's [document size and averages records](https://www.sqlite.org/fts5.html#data_structures). It does not index text twice or export a row per matching token. It counts each indexed document once plus its extra appearances in the supplied ranges. If average length and all phrase weights are unchanged, SQLite can rank directly. Otherwise the ranker recovers the integer phrase frequency from a scaled `bm25` score and checks that only that integer reproduces the score. A single phrase can stay inside SQL ordering and limits. Multiple phrases can require a score map for all selected documents.

The [differential tests](../../src/config/sessions/session-transcript-occurrence-rank.test.ts) use the transcript index writer and deletion trigger. They compare scores against physical copies, including the unrelated fork that changes the winner at limit one, overlapping ranges, prefix matches, a private edit, rollback and deletion. The ranker depends on SQLite's FTS5 record format, BM25 constants and floating-point behavior. It rejects unsupported counts or ambiguous frequencies rather than silently changing scores. This is not a portability proof or an active search path.

An in-memory Node 26.15.1 / SQLite 3.54.1 worker compared the first 11 parent results ordered by score then descending row ID on the same 13,614-message fixture. Six children took either the full history or prefixes of 13,614, 105, 7,756, 7, 1 and 13,609 messages. The worker alternated the physical and shared queries, with one first pair and five warm pairs per query and layout. All 72 pairs matched on IDs and scores. These are search-only medians in milliseconds, not Gateway timings.

- Full copies: the common term went from 22.82 to 12.31 and the prefix from 841.28 to 425.67. The rare term rose from 0.24 to 0.85. The narrow two-term query took 3.47 versus 3.49.
- Uneven copies: the prefix went from 563.64 to 451.67, but the common term rose from 19.46 to 76.68 and the broad two-term query from 365.83 to 529.79. The latter still scored 13,608 selected documents. Do not accept these regressions for rollout.

Keep the existing index. The benchmark supplied the ranges and their totals before timing. It did not exercise durable ownership, authorization, snippets, restore or Gateway latency. Search ranges must follow the indexed branch, not every raw transcript span. Maintain lengths at initial indexing, not by walking the entire prefix at fork time. A production change still needs bounded search work on uneven histories and separate measurements of the remaining event and projection writes.

**Evaluate fork-neutral relevance separately.** Keep today's scores and ordering as the storage baseline. In the experiment, forking B without adding new messages should leave A's scores and first hit unchanged at both limits. A query matching the inherited text must still find each authorized session independently. Do not merge separately authored messages just because their text matches.

Before accepting different results, define which appearances count as the same inherited message across V1 and V2 copies, what changes when one sibling edits it, and how restore preserves that distinction when it allocates new cells. Compare scores, ordering and truncation against the baseline. A storage optimization alone does not authorize a change in ranking.

**Disposable ranking evaluation.** Across 223 searches over 142 synthetic SQLite snapshots, the control reproduced all four measured scores above. Counting each proven inherited revision once kept the original scores and first hit after the fork, with nine occurrences backed by seven documents. The model still returned the parent and child separately when both were authorized. This tested a proposed policy, not Gateway permissions, actual archive recovery or latency.

Physical cell IDs lost that distinction after private copies and logical restore. Grouping by text or message ID merged independent messages. A neutral policy needs reliable revision identity across copies and recovery, with independent edits creating new revisions. Count unknown legacy origins separately rather than guessing. One shared BM25 corpus cannot guarantee unchanged V1 scores when V2 weighting changes. Keep current ranking until the mixed-store behavior and storage design are accepted.

**Lifetime follows indexed occurrences, not the originating session or just the last hot span.** [Deferred replacement](../../src/config/sessions/session-transcript-search.test.ts) hides stale rows until reconciliation. A rewrite may release its old cell sooner. Move append, fork, branch rebuild, rewrite and truncation together with reconciliation and purge. Keep cold exports self-contained: [restore](../../src/config/sessions/session-cold-storage-records.ts) recreates private V2 cells and must reconnect their search entries without the original store.

Before a material change, obtain [storage design acceptance](../reference/database-schemas/storage-changes.md#review-checkpoint-for-material-changes) and search and lifecycle review. Require differential results for unequal fork counts, mixed formats, authorization loss, the 2,000-occurrence scan boundary, sibling edits, both purge orders, interrupted restore and independent backup recovery. Require zero inherited FTS document and posting inserts, then remeasure the remaining per-event metadata costs. Keep V1 and PostgreSQL behavior unchanged. No migration or rollout is part of this proposal.

### Shared views experiment, 2026-12-23

**Reject the global views for first-turn reads.** The isolated D-89 build shared a frozen, dense, initially indexed V2 message block ending immediately before a completed compaction. It sealed the event and identity metadata, active positions, facts and search document range once. Each child held a block reference, its header, the checkpoint and its private tail. This tested an eligible path, not arbitrary cuts or incremental history assembly. It did not change V1 or migrate an existing database.

Across six 13,616-event Gateway forks the storage checks found zero copied inherited message payloads, search text, message metadata, identities, active rows or facts in the child ranges. The physical-copy version had duplicated 117,798,697 indexed text bytes per child. The candidate avoided 706,792,182 such bytes across six children. This is text input avoided, not a file-size delta. After the first turn each child had two private search documents, eight private active rows and 13,623 logical events. The original benchmark remains the physical control. A separate audit checked both the logical counts and the zero private-row counts over the inherited range. An initial teardown check wrongly expected four private rows; both control layouts also write five non-message bookkeeping events.

The targeted typecheck and 27 worker tests passed, including child search, independent append, rollback, parent purge and last-owner cleanup. The range audit passed all five Gateway smoke cases. The incident comparison **failed**: all six V1 fork requests exceeded the 20-second client timeout, so the combined independence check could not run to completion. All six V2 samples reached the expected provider request, exactly once and with the same 15,428 bytes. Host load was high and variable. These are candidate observations, not a paired speedup or a production estimate.

- V2 first process: 1,440.15 ms fork, 11,289.57 ms from the first turn to the provider request, 12,729.90 ms combined.
- Five warm V2 samples: 890.50 ms median fork and 1,040.66 ms nearest-rank p95. The first-request leg grew from 13,023.65 to 28,284.46 ms. Combined median was 20,592.42 ms and p95 was 29,268.66 ms. The earlier payload-only candidate measured 3,437.29 ms combined in a separate run.

SQLite materialized entire logical relations for small joins. On a disposable four-child snapshot, selecting the same four entries through the identity, facts and navigation joins took median 202.39, 273.62 and 1,137.26 ms respectively. Direct primary-key reads inside the resolved block returned identical values in under 0.1 ms for each of these queries (five alternating warm pairs). This isolates a source of excess work, not all first-turn latency. It does not prove that a different reader will meet the Gateway budget.

The experiment changed 14 source and test files beyond the previous V2 candidate. It needed ownership transfer at purge and special handling for search order, read snapshots and physical index hints. The tested source is preserved separately, not enabled on the integration branch. The follow-up selector and filtered search draft was not measured. Before revisiting this design, prove a bounded read of the retained context and private tail that does not grow with the number of siblings. Do not treat the avoided search text as sufficient reason to ship.

### Count-once search and block-keyed rows, 2026-12-23

**Copy-on-write is still viable.** Three isolated experiments used public commit messages, public docs and synthetic transcripts. They changed no runtime source, live search or stored data.

**Search usefulness did not measurably change.** The test indexed 15,000 commit bodies in 412 topic sessions and 10,085 docs sections in 725. Each query took one to three words from a title and looked for that title's body, with 500 queries per length. It compared today's physical copies with native SQLite ranking over one document per shared message. With 48 uneven forks of six commit sessions, the first result changed for 6, 7 and 8 of 500 queries. The target reached the first ten distinct results at the same rate: 48.8%, 75.6% and 96.0% today versus 48.6%, 75.8% and 96.0%. With 50 full copies of one session, 73, 68 and 36 first results changed and target rates stayed within 1.2 points. Docs results were similar. These are title-derived searches with one known answer, not real chat queries.

**Repeated copies are the larger usefulness problem.** In the same 48-fork case, a full page of ten two-word hits held 5.3 distinct messages under either ranking. The target appeared on 305 of 500 raw pages today, 306 with count-once and 379 when copies of one message were grouped. Grouping is a separate product change.

**Count-once removed the custom ranker's regression.** In memory, with the earlier uneven cuts, native ranking over shared documents was within 0.01 ms or faster than physical copies in every measured scope. The common term took 11.89 versus 12.31 ms in the parent and 13.62 versus 47.48 ms across all rows. Six forks reduced the search index from 497 MB to 139 MB. These timings omit permissions, session mapping, snippets and Gateway work.

**The first-prompt delay was the view layout.** A traced isolated Gateway spent 6,750 of 7,589 ms before the second child's provider request in 101 statements over the D-89 views. Replaying 69 recorded reads returned identical rows in every layout. Median totals:

| Layout                                       |  2 forks |   8 forks |  32 forks | 128 forks |
| -------------------------------------------- | -------: | --------: | --------: | --------: |
| D-89 views                                   | 7,758 ms | 18,557 ms | 60,125 ms |   not run |
| One wide block-keyed table                   | 3,689 ms |  4,364 ms |  6,026 ms |   not run |
| Existing narrow tables keyed by shared block |   356 ms |    390 ms |    382 ms |    430 ms |
| Physical copies                              |   268 ms |           |           |           |

The narrow layout keeps the current tables and indexes. Shared rows use a block ID in place of a session ID, and each session maps to a few ranges. Optional joins resolve the block before the row. The replay rewrote recorded SQL with inlined values and fresh planner statistics. The 8, 32 and 128-fork cases added synthetic siblings. It is not an integrated Gateway result.

**Fork selection is the main remaining fork cost.** One warm fork on a quieter host took 370 ms. About 256 ms elapsed while the selector read and checked all 13,616 parent events. A bounded selector could bring this shape under 250 ms, but that is a projection.

Next, integrate the block-keyed rows, count-once ranking and a bounded selector in the isolated candidate. Require the real Gateway comparison, zero copied inherited text, flat first-prompt time across siblings, and the existing deletion, authorization, restore and rollback checks. V1 and independently restored copies still count separately.

### Shared rows candidate, 2026-12-23

**The isolated candidate meets the fork target.** The clean comparison used one 13,616-event parent per format, one cold pair and eight alternating warm pairs on the real Gateway. All 19 checks passed, including the exact prompt for every child. Load average was 3.7 at the start and 8.9 at the end. OS caches were uncontrolled.

| Warm median (p95), ms |         V1 copy |   Shared rows |
| --------------------- | --------------: | ------------: |
| Fork request          | 17,826 (20,022) |      81 (117) |
| First model request   |   1,425 (2,095) | 1,014 (1,114) |
| Fork to model request | 19,200 (22,117) | 1,122 (1,231) |

The cold pair took 23.1 and 4.7 seconds from fork to model request. Each V1 child stored 2.8 MB of inherited message data, 117.8 MB of search text and 13,622 active rows. Each shared child stored no inherited message data or search text and seven active rows.

**Layout.** A fork stores ranges that point at its parent's rows in the existing transcript tables. This replaces the separate payload cells and spans. The transcript tables require a real session as owner, so a shared block ID was not possible without new tables. When an owner is deleted, its rows move to a surviving fork first. An edit takes only the affected events out of sharing. If the owner is edited, a surviving fork takes the old version. Neighbouring ranges with the same owner join again.

**Reads.** One query layer maps transcript reads to the owning rows. It must bind each read to one session. Earlier forms scanned every session and took 17 to 21 seconds per statement at incident size. A reader that bypassed the layer dropped inherited context from the prompt without an error. Comparing optimized reads with plain views at full size gave identical rows. One flagged difference was an evaluation error in the plain query, checked independently. The query lint rejects production code that opens a plain handle on transcript tables or names them in raw SQL. Code that needs stored rows is listed with its reason. Row IDs name stored rows, so the shared reader refuses them.

**Selection.** The fork point is read from the newest rows, widening only when needed. Across 160 generated histories, all 139 shared cuts matched the full planner. Labels, branch summaries, leaf controls and unknown events use the independent copy.

**Search.** A shared message is indexed and ranked once. Results show one hit and list up to 50 other forks the caller can access.

**Edits, 2026-12-24.** The first candidate had a correctness bug. Rewinding a chat or rebuilding its search data could remove active rows that forks still used. Archiving a fork also dropped inherited search text. A comparison test found the first bug. It applies random turns, forks, edits, rewinds, rebuilds, retries and deletes to shared forks and full copies, then compares every session. It failed on 35 of 60 histories before the fix and on none of 300 after it.

Writer hold on a captured store with a 13,616-event parent and six forks, five runs each:

| Operation                      | Median ms | Slowest ms |
| ------------------------------ | --------: | ---------: |
| Edit one inherited message     |        17 |         34 |
| Edit one shared parent message |        24 |         25 |
| Rewind a fork 50 messages      |        19 |         27 |
| Rewind a fork to message 6,000 |       136 |        149 |
| Rebuild a fork, longest step   |       173 |        203 |
| Delete the parent              |       460 |        469 |
| Delete a fork                  |       1.5 |        2.7 |

Editing an inherited message previously held the writer for 3.2 to 4.6 seconds. A repeat of the Gateway comparison measured 85 ms (165) to fork and 1,204 ms (2,014) to the first model request, against 22,321 and 24,093 ms for V1. Load average rose from 4.1 to 12.4 during that run.

The lint also found two repair gaps. Doctor planned transcript repairs from a fork's own rows, so its safety check always refused them. Removing an orphaned parent failed while a fork used its rows. Both now use complete history or hand rows over first.

Remaining costs and risks:

- Deleting a large parent still copies its rows to one fork in a single transaction.
- A PostgreSQL port refuses a database with shared forks. It loses nothing, but these stores cannot move yet.
- V1 and migrated histories, downgrade, concurrent writer latency and a 512 MiB shared history remain unproven. The 512 MiB V1 test took 105 and 98 seconds on the baseline and 105 and 89 seconds here, against a 120-second limit.

## Decision log

- **2026-12-20, agreed:** establish a passing behavioral baseline before changing storage. Explore bulk copy and temporary sessions independently.
- **2026-12-21, agreed:** keep the external engine test opt-in. Keep the compaction-boundary repair independent of storage work.
- **2026-12-21, proposed:** promote only history that a fork needs. Preserve a direct path for ordinary sessions. Decide the physical layout after testing deletion and reader costs.
- **2026-12-21, research:** a parent-window pointer fails the cascade probe. Prototype independent blocks and direct range ownership first. No change to purge semantics is authorized.
- **2026-12-22, agreed:** configuration opts new transcripts into V2. Leave existing transcripts in their original format. Preserve the option of a later migration without building one now. Establish the V1 differential baseline before prototyping V2; review evidence before production work.
- **2026-12-22, research:** require independently verifiable logical coverage. A missing physical payload must not look like a valid shorter history. No production storage change follows from the prototype alone.
- **2026-12-22, measured:** ordered range reads avoided the join sort in the synthetic worker. Retain the independent-copy control and require an integrated comparison before enabling V2.
- **2026-12-22, scoped maintainer decision:** build one vertical path on an unmerged integration branch. Use `session.transcriptStorage` to select new V1 or V2 histories for evaluation. Keep existing data in place. Test through real production entry points with disposable state. Extract reusable boundaries and split the change for landing only after the path works. Require broader review before shipping; this decision does not authorize migration, a version bump, changed retention or deployment.
- **2026-12-22, agreed:** select the fast Gateway fork's snapshot atomically during child creation. Use the existing writer transaction so parent progress does not invalidate the fork. Keep the existing `forkFrom` rules without a long-lived snapshot pin or a new handshake.
- **2026-12-22, agreed for evaluation:** assess fork-neutral relevance as a separate product change. Test counting inherited messages once for ranking while retaining per-session results and permissions. Changed search results require separate acceptance.
- **2026-12-22, measured:** the revised Gateway still missed both latency targets. Search ranges preserved occurrence order in isolation. Counting term positions at query time and indexing each message twice at write time both moved substantial work to other operations. Neither approach is proposed for rollout.
- **2026-12-23, measured:** the isolated SQLite ranker preserved tested scores using existing FTS5 statistics. Uneven copies still regressed broad searches. No shared-index layout or change to production search follows from this result.
- **2026-12-23, agreed (D-89):** extend the isolated V2 candidate to share search documents, event metadata and active projections. Measure the end-to-end value and implementation cost. Preserve the physical-copy control, independent tails, search relevance, access and deletion semantics. This is not approval for live use, a migration, a reader-floor change, merge or rollout.
- **2026-12-23, measured (D-89):** set aside the shared-view candidate. It eliminated inherited copies on the tested path but moved the cost to the first request, triggering the stop condition.
- **2026-12-23, agreed:** search order may change for copy-on-write forks if results stay useful. Show concrete differences, and keep forks fast and space efficient. This does not authorize live search changes, migration or rollout.
- **2026-12-23, measured:** count-once ranking preserved usefulness in the public-text test. Block-keyed rows kept replayed first-prompt reads nearly flat through 128 forks. Neither is integrated.
- **2026-12-23, agreed:** build the shared-row candidate in isolation with count-once ranking and a bounded fork-point read. Group copies of one message into one search result that lists other forks the caller can access. No merge, migration or rollout is approved.
- **2026-12-23, measured:** the candidate meets the 250 ms fork target on the incident fixture. Editing inherited history and the reader guard remain open.
- **2026-12-24, agreed:** copy only the changed events when a fork edits shared history, and lint for readers that bypass the shared query layer. Update the delete-snapshot test to use a normally opened database and keep its one-statement rule.
- **2026-12-24, measured:** both changes are in the isolated candidate. The storage and search review is the next gate. No merge, migration or rollout is approved.
