---
title: Scoped plugin receipts proposal
summary: "Two independent proposals for sharing one task outcome or replaying missed alerts from one scheduled job"
read_when:
  - Reviewing plugin access to task results or scheduled alerts
  - Assessing retention and recovery costs for plugin receipts
---

# Scoped plugin receipts proposal

**Status: proposed, not accepted.** The names below describe possible host capabilities, not available APIs. Neither proposal changes defaults. Each needs separate SDK and security owner approval and a [storage decision](/reference/database-schemas/storage-changes#review-checkpoint-for-material-changes) before implementation.

A plugin might need to show “Export ready” after a worker resumes, or recover “Stock low” after a subscriber reconnects. Neither task requires reading the conversation or running the job again.

## Who can see what

The target owner would explicitly approve a plugin, authenticated requester, destination, purpose and allowed output fields **before capture**. No global grants. Bind that grant to the host, plugin installation, exact target and its incarnation, plus either one logical task or one job and subscriber. No wildcards, ownership transfer or access to earlier output.

The host would supply optional versioned capabilities, not accept caller assertions of identity. IDs select records; they grant nothing. The admission owner must revalidate the original grant and live access before each capture, write, retry, read, disclosure and acknowledgment. Serialize changes with revocation. Reject calls through closed handles. After restart, admit a fresh handle only against the same still-valid grant.

On revocation, deletion, replacement or loss of access, deny immediately and purge affected receipts. A new grant starts empty, even with identical names. Never revive a retired grant after restore. If identity, continuity or authority cannot be verified, return the same unavailable response as for an unknown target, without counts or text.

Allow only owner-approved plain text from a designated output field. Redact before storage and check again before release. Omit unsafe or oversized text in full and mark it withheld. Never copy transcripts, tool output, raw logs or error details. Limits below count UTF-8 bytes after redaction.

## A. Read one task result

`getCurrentExecution` intentionally returns execution identity for plugin-owned sessions. `native.collect` covers eligible children. `waitForRun` is not a retained record of success. Extending any of these to read arbitrary sessions would change its trust boundary.

Instead, `getTaskResult` would read one approved task, even in a session the plugin does not own. The task owner would bind the logical task to the exact session generation and follow only recorded continuation links across resume and restart. Never select the latest run in a session.

- Before the task owner commits a terminal outcome, return pending. A yield, attempt ending or wait timeout is not completion.
- At final commit, save at most one approved result of **4,096 bytes** with the terminal status. Reject stale attempts. Repeated reads return the committed outcome, not a later execution. Missing text does not imply failure or success.
- Expire with the existing task record or earlier on grant loss. Do not extend retention, reconstruct missing results or treat missing state as success.

## B. Replay one job’s alerts

`cron_changed` is transient. `cron.runs` gives scoped history for a live job. Delivery receipts describe delivery, not which alerts each subscriber has processed. Polling history cannot recover that distinction.

The scheduler would record each approved alert once per subscription at alert commit. Assign a stable opaque receipt ID and a commit sequence. Enforce uniqueness by subscription, job incarnation and source alert identity. A retry of the same event must not enqueue it again, even after acknowledgment. Never rerun a job to fill a gap.

- `scheduledAlerts.pending` would return unacknowledged receipts oldest first, up to **100 per job and subscriber**, with at most **2,048 bytes** of text each. Reads do not consume. Keep at most 100, for at most **24 hours from original commit**, never refreshed by retries.
- Expire due rows before reads and inserts. On overflow, evict the oldest. Delete dropped text and report separate cumulative overflow and expiry counts with a sequence watermark for the active subscription, even on an empty page. Missing or unreliable state is unavailable, not an empty queue.
- `scheduledAlerts.ack` would acknowledge one exact receipt for that subscriber. Atomically erase its text and record settlement before replying. Repeat acknowledgments succeed without changing another receipt. Keep text-free IDs for both acknowledged and evicted alerts until the original deadline, then report expired for verifiable expired IDs. Reject unknown or mismatched IDs. Reject source retries past the deadline using the immutable original commit time.

Delivery is at least once within those bounds. A consumer should persist its effect with the receipt ID or pass that ID as an idempotency key, then acknowledge. A crash before acknowledgment can repeat delivery. A lost acknowledgment response is safe to retry. The host cannot promise exactly-once external effects.

## Storage and rollback

The Gateway would own persistence through existing database workers, not plugin files. Keep A with task state and B with scheduler state. Commit each receipt with its source event or use a durable handoff in the source transaction. Never expose an uncommitted result. If atomic capture is impossible, report a capture gap rather than infer an outcome or retry the work.

A costs one bounded write per approved task. B adds writes per subscriber, acknowledgment and cleanup, up to 204,800 text bytes per pair plus indexes and metadata. Settlement IDs grow with throughput. Require a finite admission quota for subscriptions and daily events before enabling B. Refuse excess capture visibly rather than discard deduplication state. Keeping everything in memory would cost less but lose receipts on restart.

For either design, use a versioned forward migration for SQLite and PostgreSQL with verified predecessor backups. Start empty and disabled. No backfill. Update schema inventories and Doctor recovery together. On failure, keep the capability unavailable. To roll back, disable capture and reads, invalidate grants and purge receipts. Older builds must refuse newer schemas. For downgrade, stop writers and restore a verified compatible backup under exclusive custody. Warn about loss of intervening writes. Require fresh approval after restore and discard restored receipts before serving.

## Acceptance criteria

Use synthetic data only. These are future checks, not test results.

- **A:** Yield, restart and resume a non-owned approved task. Read only its committed outcome after completion. A later task in the same session cannot change it. Pruning removes access.
- **B:** Disconnect two subscribers. Replay 101 alerts, observe one overflow and 100 ordered receipts. Acknowledge twice for one subscriber across a crash. Verify text removal, no duplicate insert and independent replay for the other subscriber. At 24 hours verify explicit expiry.
- **Both:** Exercise exact and over-limit multibyte output, redaction failure, revoked access during commit and read, changed requester, plugin reinstall, target recreation, reapproval, failed migration and backup restore. No old text or authority may cross a boundary.
