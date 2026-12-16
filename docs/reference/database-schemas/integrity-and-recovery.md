---
doc-schema-version: 1
summary: "Integrity checks, common database errors, and the supported downgrade recovery path"
read_when:
  - "Diagnosing a quarantined database or a Gateway that refuses to start"
  - "Recovering a database for an older OpenClaw release"
title: "Integrity, troubleshooting, and recovery"
---

## Gateway database ownership

Gateway process owns every OpenClaw database and its state. In-process writer receipts invalidate cached rows across workers and handles; use direct reads when cache cannot be covered. Never add runtime foreign-commit probes (`PRAGMA data_version`, version observations, foreign-observation scopes); remove when touched. Outside writers, including CLI, Doctor, cron, plugin children: must use Gateway or hold exclusive ownership while Gateway stopped. Preserve live-authority checks at effect boundaries and consistent snapshots for multi-statement reads.

Process lock guards consume retained custody and immediate in-process revocation.
The heartbeat worker verifies lock bytes and physical identity; manual removal or
replacement is detected on its next observation, not by reopening both sidecars
at every effect. Peers cannot reclaim a live process's exclusive-create lock.
Overdue verification refuses work until asynchronous renewal recovers, without
synchronous filesystem recovery on the Gateway thread. Offline schema custody
and selected-path alias checks retain their separate physical checks.
Native handle and recorded-lease cleanup prepare a fresh worker observation of
their captured owner before choosing ordinary settlement or loss recovery.

Shared-state SQLite workers load operation handlers by domain on first use. A
session operation does not initialize unrelated cron, secrets, transcript, or
update handlers. The worker backend still owns database handles, write admission,
and cleanup; lazy loading changes code residency, not database ownership.

On Windows, path casing and extended-length prefixes do not create separate
maintenance owners. An "undergoing offline maintenance" error identifies another
process holding state. An "Internal state ownership error" instead means the
current command lost its maintenance scope; retry the command and report the
error if it persists.

## Chat history projection recovery

If a session fails with `Active transcript bounded message page is incomplete`
or a send after `/reset` reports a `UNIQUE constraint failed` error for
`session_transcript_active_events.message_position`, update OpenClaw and restart
the Gateway. Startup maintenance rebuilds the affected index from the durable
chat history when rows are missing anywhere in the index or positions exceed the saved bounds.
The rebuild preserves stored events and healthy sessions. Cold-archived sessions
must be restored before this maintenance can rebuild their projection.

## Integrity checks

Admission validates SQLite format, schema, required indexes, and required
integrity once per physical database per process load, unless it can reuse a
matching clean-close seal. The process shares physical facts with all handles
and worker isolates, including after final native close. Descriptor custody retains
only facts explicitly marked for the process lifetime; row caches, active generations,
and pathname bindings retire on final close. Reopens identify the physical file and
reuse its facts without validation SQL. Seals provide reuse across process restarts. Current ownership, live write authority,
row-cache freshness, and durable quarantine refusals remain separate checks.
A seal never overrides a recorded corruption refusal. This includes
quarantine-store format checks; existing indexed durable quarantine-row guards
still observe recorded corruption. Share schema-version and table-existence
facts too, across opens, scopes, requests, and idle close. Never add repeated
format checks; remove them when touched. Identify replacement files by volume,
inode, and birthtime with `fstat`, not SQL. Migration/repair owners publish new
facts after their DDL. Doctor migrations, repairs, and explicit verification retain
their required checks; ordinary current-schema opens follow the policy below.

Cold shared-state readiness readers adopt the seal's catalog before consuming
its completed validation facts. Startup's `database-readiness` diagnostics report
`statePreflightMs` and `agentPreflightMs` separately; the existing schema counters
cover agent inspections only. `stateSealCount`, `stateIntegrityCheckCount`, and
`stateIntegrityMs` distinguish reuse from a required state integrity and foreign-key
check. State preflight time also includes reader startup, schema and ownership
inspection, target registry reads, and cleanup.

When startup requires full verification of current-schema shared state, the
runtime open can reuse the inspection process result for that start. Reuse
requires the same physical database, unchanged database and journal metadata,
the same schema cookie, and compatible SQLite and validation policy. If any of
these checks fails, runtime admission verifies the store again.

Any rejected clean-close seal takes bounded admission on an otherwise current
agent database; its rejection reason is diagnostic, not evidence of corruption.
The writable owner repairs canonical
non-unique indexes transactionally, verifies the touched tables, and validates
the whole schema before admission. Unique-index changes, pending column repairs,
and other noncanonical schema differences retain the full gate. Explicit FULL
checks and corruption refusals are unchanged. Ordinary runtime and Doctor/update
opens record `deferred/pending`, log repaired index names, and leave full verification
owed without minting a verification timestamp or clean-close seal. Gateway startup
can defer verification only for an exact read-ready schema with a live background
verifier; pending schema/index repair retains foreground verification.

Agent version-only upgrades check only the relations declared by the pending
steps. They do not scan unchanged session tables for startup-additive repairs
that the version phase does not run. Historical rebuilds and ordinary additive
convergence retain their affected-table FULL checks. The Gateway startup owner
still runs whole-file verification in a background worker after preparation.

Any lease release without a confirmed close revokes the file's admission facts,
so the next open runs schema admission again. A dead owner's reclaim then
republishes the completed full-verification timestamp, so no new whole-file
scan is owed; a live owner's unconfirmed release drops it, with a warning. This
relies on SQLite's crash consistency: agent connections use WAL
(rollback journal on network volumes) with `synchronous = NORMAL`, so a killed
process loses at most uncommitted work and never damages committed pages.

Full admission can also repair a missing or drifted canonical unique index that
backs a foreign key. Physical integrity checks run first. If SQLite then reports
an exact foreign-key schema mismatch and the repair plan restores a canonical
unique index on that parent table, the owner repairs the indexes transactionally
and repeats the complete required integrity check before admission. Duplicate
parent keys, actual orphaned children, and unresolved schema mismatches refuse
admission and roll back the repair. A successful QUICK check still does not mint
a FULL verification receipt.

On Linux, macOS, and Windows, a separate process, such as a CLI `agent exec` run while the Gateway
holds the same agent database, reuses the Gateway's completed admission. The peer
must hold a lease on the exact path, have finished admission, still match its
recorded PID and start time, and carry the same lease provenance (host, boot,
platform, build, and file inode; Linux also binds its PID namespace), so a file replaced at that path is checked again.
Aliases, unfinished admissions, and missing lease provenance cannot lend a
peer's proof; a current-schema opener instead uses bounded admission. Dead leases
are reclaimed without revoking this process's
admitted physical-file facts: SQLite WAL recovery handles interrupted writes.
A cold open without a matching seal uses bounded header/schema admission and
leaves full verification to Gateway startup or explicit Doctor verification.
Missing or mismatched dead-owner provenance does not establish corruption.

Native worker loss still revokes its generation and authority. Reopening or
refreshing a retained connection after lifecycle revocation uses
bounded admission for a current schema. It does not run a whole-file quick or
full check or mint a verification receipt or clean-close seal. Optional timing
and diagnostic collection do not change this policy. Recorded corruption still
refuses admission, and
migrations, noncanonical schema changes, and explicit FULL verification retain
their checks. Older crash-recovery quick receipts remain readable until their
existing expiry; new crash admissions do not create them.

When native retirement revokes a completed background verification, the next
runtime admission schedules a new background check. A completed attempt cannot
stand in for revoked proof. Pending and inconclusive attempts remain shared to
avoid repeated scans on worker churn. Successful verification publishes through
the admitted writer and supplies the existing clean-close seal. Runtime-admitted
stores retain their physical database and Gateway lifetime checks independently
of the configured startup roster; configuration-selected startup stores also
retain their configuration-change checks.

The borrowing process never checked the file itself, so if it closes last it
leaves the next opener to verify instead of writing a seal. Live-peer provenance
still binds macOS `kern.bootsessionuuid` or Windows `LastBootUpTime`; unknown
provenance cannot lend a live peer's admission.

Shared-state fast-path admission on Linux, macOS, and Windows trusts a live Gateway that owns the
exact file: after startup admission and listening, its owner lease publishes
provenance binding the host, boot, platform, build, and inode, plus Linux's PID namespace. A different
process with matching provenance and a live owner PID/start time skips only its
whole-file integrity scan; schema, version, and legacy-repair checks still run,
and the borrower records no verification or clean-close seal. Corruption can
still surface through normal SQLite access, Doctor, explicit verification, and
the next startup without a reusable seal.

Independent read-only subprocesses do not share the Gateway's writer invalidations.
Their local admission facts retire at final native close, even while the pooled
process remains alive. Canonical auth reads can reuse the owner's compact schema
projection. Paced page-cache readers keep their facts while their native handle
remains open across steps.

Each owned database can have a regular file named `<database>.seal` beside it,
for example `openclaw.sqlite.seal`. The database admission owner writes this file
after the final accepted writer settles, a `TRUNCATE` checkpoint completes, and
the native database closes successfully. Failed or unfinished cleanup cannot
publish a seal. During Gateway shutdown, the state owner drains shared-state
resources before releasing the Gateway owner lease. The lease deletion is the
final write and its connection checkpoints and closes before publishing the
seal. If update staging created the ledger while the Gateway was running, the
lease connection checks that this canonical addition is the only catalog change
before carrying forward the existing verification. The seal contains the
admitted schema and integrity facts, a
schema identity, the time and kind of the accepted verification, and the final
physical file metadata. A recovery-quick receipt remains distinct from a full
verification. The seal is reconstructible verification metadata, not database state
or a backup.

Shutdown publishes seals during database close, before process exit. A slow close
step's diagnostic grace does not skip later retirement: shutdown awaits its actual
settlement, bounded by the process watchdog. A watchdog report of no pending steps
does not establish successful close; a rejected step can leave later steps unrun.

During shutdown, idle session-reader pools retire without their normal warm-cache
delay. Accepted reads and writes settle through their existing owners before the
last writer closes. A reader that fails to retire retains its cleanup custody;
it cannot cause an incomplete checkpoint to be recorded as a clean close.

Completed memory index schema receipts remain valid across native closes in the
same process, even if the restart seal is missing. They remain scoped to the
physical database and the cache, FTS, and tokenizer settings that were validated.
Changed settings, other in-process DDL, explicit revocation, or file replacement
require ordinary memory schema admission. Owner-controlled FTS and vector
replacements republish the receipt after commit when they preserve the admitted
table contracts. Rollback cannot publish a replacement receipt.

A fresh process must load a valid clean-close seal to reuse those completed
receipts. A missing or invalid seal takes the ordinary memory schema admission
path; an unchanged compatible seal avoids repeated memory schema setup and the
resulting agent schema refresh. An unclean shutdown leaves full verification to
startup's background owner; ordinary current-schema admission remains bounded.
Imported-row backfills still run, and completed data repair is reused only for
the same write receipt.

At startup, admission accepts the seal only when its JSON parses, its short
checksum matches, and all of the following match the current database: device,
inode, stable birthtime, byte size, nanosecond modification time, and schema
identity. Metadata comes from the owner's retained file descriptor through
`fstat`, not a database query. Before publishing or reusing a seal, the owner compares
the catalog’s schema cookie with the checkpointed file header on that descriptor.
A remaining mismatch leaves the next reader to admit the current catalog.
SQLite can also create its own
`sqlite_stat1` table during planner maintenance. Admission tracks `ANALYZE` and
write-capable `PRAGMA optimize` calls so a clean close can seal that catalog.
WAL and rollback-journal files must be absent or empty. The accepted verification
must be no more than seven days old; clean
close and seal reuse do not advance that timestamp. On Linux, where Node can
substitute change time for unavailable birthtime, the existing physical-file
identity policy uses a stable unknown birthtime value.

Seal identity records the loaded SQLite version, source ID and compile options,
the Node/Bun runtime versions, the database family's schema version and canonical
SQL definitions, and the admission policy revision. Reuse compares the schema,
policy, and compile features. Only `COMPILER=...` is excluded from compile options:
it identifies the compiler, not a SQLite feature. Runtime versions and SQLite
version/source IDs do not invalidate otherwise compatible proof. The existing
native library safety and capability admission still runs. Unknown SQLite identity
disables seal reuse. Admitted facts identify agent
and shared-state databases, including databases at custom paths. A shared-state
schema change does not invalidate an unchanged agent database's seal, or vice versa.
Unclassified or mixed admission facts conservatively depend on both schemas.
For a recognized same-version additive shared-state schema transition, OpenClaw
can reuse the prior full integrity verification when the checkpointed file and
catalog still match the clean-close seal. Startup validates the catalog against
the new schema and applies the additive changes through the schema owner. An
unknown transition or an invalid seal follows the normal foreground verification
path. A recovery-quick receipt cannot supply this full verification.

Application versions, commit IDs, and build IDs do not invalidate seals for otherwise
compatible storage stacks. Maintainers must advance the policy revision for code-only
migrations, validation rules, or serialized admission fact changes. SQLite identity
comes from the existing native library probe, including shared or custom libraries;
it is not inferred from the application's version or Node's advertised SQLite version.
Same-version session columns are admission prerequisites, not optional reader
projections. Declare them in `STARTUP_ADDITIVE_AGENT_COLUMN_DEFINITIONS`: the
same declarations drive installation, pending-repair detection, and saved-catalog
admission. Seal loading checks the saved catalog for these columns before publishing
any completed-validation facts. Absent feature-local tables remain absent.
An existing table missing a required column cannot reuse its seal, even when
the schema version is unchanged.

Startup keeps each affected agent unavailable until its writable admission owner
installs the columns under existing maintenance authority and publishes the
committed schema facts. Session preparation and readers run afterward; a cold
reader refuses pending additive repairs before preparing session queries.
Same-schema managed activations rely on this ordering even when no version
crossing invokes Doctor. Do not add an independent reader migration or controller
SQL repair. Regression coverage must prove that every column installed by the
same-version installer is represented in admission facts. A complete prior-build
catalog retains seal reuse without validation SQL; adding requirements alone does
not invalidate seals whose catalogs already satisfy them.

Legacy seals containing only a combined identity hash remain reusable when that
hash matches the current runtime/library tuple. A mismatch takes bounded admission
for a current agent schema and leaves full
verification to the startup owner. The next clean close writes decomposed identity
components, so later
runtime/library-only updates reuse the original full-verification timestamp. Managed drain followed by an
interrupt uses ordinary close and can publish a seal once its writers settle.
Forced termination before successful close cannot certify the database.

Agent clean-close receipt messages name the agent. An intermediate `active-leases`
receipt can precede that same agent's final `written` receipt: idle retained database
handles still hold leases even when no agent work is running. The final handle must
release its lease after checkpoint and native close before certifying the seal.
An `active-leases` receipt means this handle closed; peers prevent seal publication,
not the close itself. Its message includes the first blocking lease's ID, process ID,
and kind. Structured fields also include its path, process start time, and opened time.
Each worker coalesces unchanged outcomes for its 128 most recently observed database
paths. Changed outcomes or blocking leases still log after commit; rollback cannot suppress the next
committed receipt. This diagnostic history does not change handle retention or seal checks.
At the next admission, `no-proof` means no seal was found. Rejected seals
report `malformed-proof`, `expired-proof`, `file-mismatch`, or `journal-present`;
incompatible identities report `feature-mismatch`, `schema-mismatch`, or
`policy-mismatch`. A simultaneous runtime change cannot mask those mismatches.
Legacy seals report `identity-mismatch` when their combined identity differs.

Shared-state startup reports the admission owner's refusal as
`stateIntegrityReason` on `cli.bootstrap.admission.database-readiness` whenever
it runs integrity verification. `schema-mismatch` can follow a clean shutdown:
canonical SQL changes change the seal identity even when the numeric schema
version stays unchanged. Outside recognized additive transitions, the first
startup under that schema verifies the database. A successful runtime open and
clean close publishes compatible proof for subsequent restarts. Read-only
preflight does not reseal the database, so repeating preflight alone repeats
verification.
`startup-not-ready` means no refusal was recorded but reusable startup admission
was unavailable; `maintenance` identifies explicit maintenance inspection.
These diagnostics do not weaken integrity checks or change the seal lifetime.

### Version migrations keep full verification

An agent database version migration rewrites only the relations it declares and
checks them individually (`integrity_check` on the schema catalog and each declared table,
plus `foreign_key_check` for each). The untouched pages of the same physical file
keep their last full-verification time. When a seal is rejected only because its
schema identity changed, and its saved catalog's `user_version` is older than the
build's agent schema version, admission still records `schema-mismatch` and rejects the
saved catalog and validation facts, but publishes the seal's full-verification time.
All other seal preconditions still apply: checksum, file metadata from the retained
descriptor, empty WAL and rollback journal, a full (not quick) verification, matching
integrity policy and SQLite compile features, and the seven-day limit. The published
value is the original verification time, so the seven-day limit still runs from the
last full check. The next clean close writes a current-schema seal with that same
time. A replaced file, a non-empty journal, an expired or quick-only verification,
a policy or feature change, or a missing seal (for example after a crash) leaves full
verification owed.

Doctor's version prelude revokes cached facts before it checks the live source. It
keeps a current full verification through that revocation, and its own pre-migration
check still runs. A failed version step revokes admission, and restoring a scoped
migration backup revokes the restored file's admission, so neither keeps the earlier
time. Restoring a full-file backup replaces the physical file, which needs fresh
admission. Same-version catalog changes (additive columns or indexes without a
version step) and same-version Doctor repairs do not keep it; the Gateway's background
check still runs after them.

Accepted edge case: a migration that changes a table without declaring it leaves
damage in that table unchecked until the next full verification. A start whose seal
is more than seven days past that verification owes one.

Worker admission checks current authority after lease cleanup and before opening
the native agent database. A refusal at that boundary releases its unopened lease
without revoking an earlier clean-close seal. Once native opening begins, failed
or uncertain cleanup still invalidates proof. Shutdown cancellation alone is not
evidence that a previously sealed database needs another full scan.

Existing-file integrity and schema preparation may be shared by current callers.
Every preparation effect still requires a live caller; cancellation cannot leave
authority behind after its last caller departs. A successor joins any pending
initial native open before reusing preparation or replacing a refused worker.

A matching seal supplies the previously admitted facts without copying or
inspecting the database again for startup state snapshots, readiness, schema
preflight, or integrity verification. It also avoids a post-ready verification
scan. Without a reusable seal, Gateway startup admits an exact current agent
schema through SQLite's native recovery, schema/owner checks, and bounded
page-count/freelist-count sanity checks. It then runs full integrity and foreign-key
verification in a read-only child at low OS process priority, with at most two
background scans at once. Runtime admission uses that same Gateway owner when
it accepts a physical file without a full-verification receipt.
Readiness, session reads, and ordinary writes do not wait for that scan. Startup
that requires schema/index repair has no background verifier and retains its
foreground check, including when it reuses an already open connection. Requests
waiting for writable preparation receive a retryable verification/preparation-in-progress
response after one second; the Gateway's preparation continues independently.
Killing a writer, changing the file externally, changing its
schema identity, or restoring a different physical file prevents seal reuse.
The seven-day limit is checked on admission; it does not introduce a daily
runtime scan or a new timer. Already admitted physical databases do not queue
another post-ready integrity scan. The Gateway retains completed and inconclusive
attempts by shared-state scope and physical file, so replacing a worker does not
restart a scan. Replacing the physical file creates a new verification obligation;
Doctor and explicit verification remain available.

Doctor, update, and other ordinary agent-database callers use bounded admission
for a current schema regardless of a missing, expired, malformed, or mismatched
seal, lease history, or lifecycle revocation. Canonical non-unique indexes can be
repaired under this admission. The default QUICK maintenance policy does not add
a whole-file scan on reopen. Admission records `deferred` / `pending`, without a
full-verification receipt or seal. A running Gateway schedules the owed verification;
standalone callers leave it to the next Gateway startup. Explicit FULL verification,
pending migrations, and noncanonical
schema changes retain their required checks. Required scans from synchronous agent
openers run in the integrity child; diagnostics report worker time rather than
`integrityCheckSyncMs`.

Bounded admission is not a full integrity verdict and cannot publish a
clean-close seal. A successful background check publishes the actual verification
time through the physical database owner. Proven corruption immediately revokes
that owner's admission, refuses subsequent writes and reads, reports the agent as
failed in readiness/status, and records a durable quarantine decision. Stop the
Gateway and run `openclaw doctor --fix` before retrying. The quarantine survives
later file writes and restarts until Doctor clears it after verification. A
cancelled or inconclusive scan logs its failure and supplies no verification or
seal; it does not declare corruption or retry on every reopen. The next Gateway
startup or explicit verification can try again. Shutdown cancels and joins the
native reader. SQLite's full check has no resumable cursor in the current binding:
an interrupted check must restart from the beginning. Low process priority is not
an I/O bandwidth limit; the bounded concurrency and inspection deadline do not
provide page-level pacing or resumability.

Background verification releases its own reader when a checkpoint is blocked and
the WAL exceeds both twice the main database size and 64 MiB. The checkpoint
owner publishes this byte-pressure fact; repeated blocked warnings alone do not
cancel verification. Cancellation joins the native child and leaves verification
inconclusive, without a seal or a corruption refusal. Foreground reads and writes
continue. This reclaims a maintenance reader; it is not a WAL size cap and does
not end user or external readers.

This policy accepts the interval between bounded admission and a background
corruption finding: previously untouched damaged pages can exist while ordinary
requests run. SQLite still detects malformed pages it accesses, and existing
recorded corruption never receives provisional admission. Schema migrations,
unique-index repairs, explicit verification, Doctor recovery, and update canaries retain
their foreground integrity gates. No schema or stored data format changes.

Before the first write after admission, the owner unlinks the seal. Explicit
maintenance also invalidates it before checkpointing or rewriting a database.
The seal is an allowed small sidecar, published only after successful close.
Acceptance is atomic: a partial payload cannot supply admitted facts.
Publication uses a plain file write with a checksum: it needs no temporary-file
rename or `fsync` protocol. A torn write fails parsing or checksum validation; a
current agent schema then
takes bounded admission and leaves full verification to startup. If a crash loses the unlink but preserves a database
write, nonempty WAL or changed file metadata rejects the old seal. If power loss
loses both unlink and the database write, the database remains at the sealed
state and that seal is still correct.

This optimization deliberately cannot detect silent corruption that preserves
all compared metadata. SQLite may detect it during normal use; otherwise the
next full verification catches it. The seven-day admission interval bounds
reuse of old full-verification evidence; a runtime or SQLite patch update does not
add an early scan. The checksum protects the small seal
against incomplete writes; it is not a hash of the database contents.

Doctor migrations and repairs use the integrity policy below regardless of any
seal. Explicit copied-file verification, backup verification, Doctor recovery,
and compaction retain their full checks. Migration and repair owners validate before mutation, verify their
changes, and publish new admitted facts only after successful settlement. They
cannot reuse a seal for a changed schema. Backup and restore publish independent
SQLite files; their new physical identities require fresh admission even if an
old adjacent seal survives. The deployment controller delegates migration and
restore to these native update owners, so it does not independently preserve
or validate seals. No database schema change is required for this seal format.

After an agent schema migration, the schema owner registers the database while
its verified connection is still open. Later opens in the same Doctor process
can reuse that admission instead of repeating its full integrity scan. Migration
integrity coverage follows the policy below; recovery backups and restart seal
requirements remain unchanged. Standalone Doctor's version prelude revokes prior agent proof
before checking the live source, then preserves that receipt through its
committed version and additive schema phases. Only a full source verification
supplies full-verification facts; a quick migration leaves full verification
owed, except that a committed version step keeps an earlier full verification of the
same file (see [version migrations keep full verification](#version-migrations-keep-full-verification)).
Ordinary post-migration opens use bounded admission and leave the scan to
Gateway background verification. Updater backups verify private
images and do not supply a live full source receipt; inline quick migrations also
retain that verification obligation.
A separate Doctor invocation continues to inspect current bytes. These are
candidate-side changes; the installed updater still runs first
under its own version's behavior.

Before acquiring an agent maintenance lease, Doctor finishes recognized shared-state
repairs after preserving the original databases. This also applies when an update
only needs additive agent columns, with no agent schema-version migration. A
completed shared-state version phase can still leave publication draft columns or
startup columns in present lazy tables pending; Doctor completes those repairs
before lease and registry writes. Absent feature tables remain lazy, and unknown
schema drift refuses preparation before agent writes. These candidate-side repairs
do not change schema versions, retention, or the installed updater.

During a native agent migration commit, SQLite maintenance retains the shared-state
write lock. Its heartbeat waits for that fence instead of treating the blocked
renewal as lease loss. Before releasing the lock, maintenance renews the unchanged
owner and grant for the normal lease duration. A fence lasting longer than that
duration produces a Doctor warning; a replaced owner still refuses settlement.
Rollback releases the fence and restores ordinary expiry handling.

| When                                                                                             | Check                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Startup with a matching, recent clean-close seal                                                 | Match checksum, schema identity, file metadata, and empty journals; reuse admitted facts without startup or post-ready scans                                                                                                                                                      |
| Gateway agent startup with an exact read-ready schema and no reusable seal                       | Native WAL recovery, exact schema/owner and bounded header sanity before admission; full integrity and foreign-key checks in the background, with immediate refusal on proven corruption                                                                                          |
| Shared-state startup, agent startup requiring schema/index repair, migration, or update canary   | Retain foreground validation and required integrity checks                                                                                                                                                                                                                        |
| Ordinary current-schema agent open/refresh without reusable proof; only non-unique index repairs | Bounded schema/owner and header admission; record pending verification, publish no seal, and defer full verification to the Gateway's background check. Explicit FULL policy retains its scan in the integrity child                                                              |
| Same-process reopen or new worker                                                                | Reuse live file-bound admission, including bounded admission after `checkpoint-incomplete`; retain current ownership and durable quarantine-row checks. A changed identity or foreign writer prevents local proof reuse; current-schema admission remains bounded                 |
| Another live process already admitted the same file                                              | On Linux, macOS, and Windows, reuse that admission instead of a full scan when the peer's PID, start time, and lease provenance (including inode) still match; schema and index checks still run, and the borrower cannot publish a clean-close seal                              |
| Shared-state fast path while a live Gateway holds the file                                       | On Linux, macOS, and Windows, trust the live Gateway owner when PID, start time, and exact-file provenance match; skip only the integrity scan, retain schema, version, and legacy-repair checks, and never publish a clean-close seal                                            |
| Before a migration or other same-version repair                                                  | Run whole-database quick integrity, full integrity of affected tables, and existing foreign-key, role, schema, and index checks; an agent database version step checks only the schema catalog and its declared tables; `--full-integrity-check` requests full database integrity |
| After a migration or repair                                                                      | Verify changes and publish committed facts through the existing owner                                                                                                                                                                                                             |
| Explicit verification, Doctor recovery, and compaction                                           | Retain full checks before accepting or rewriting the database; ordinary Doctor migrations use the migration policy above                                                                                                                                                          |

The migration default does not compare every untouched index with its table.
An index/table mismatch outside the declared migration scope therefore needs
`--full-integrity-check` to be detected. Structural corruption still refuses
migration through the whole-database quick check, except in an agent database
version step: it reads only the schema catalog and the tables the step declares,
and corruption there refuses the step. Damage confined to an untouched agent table
does not hold a large store offline for a whole-file scan; a quick result never
publishes full-verification facts, so unless the source's earlier full verification
carries across the step (see
[version migrations keep full verification](#version-migrations-keep-full-verification)),
the next Gateway start runs the whole-database check in the background. Recorded corruption still requires full
verification before its quarantine is cleared. See
[migration integrity checks](/install/updating/implementation-background#migration-integrity-checks).

Within the same exclusive Doctor maintenance operation, a recovery-free raw
backup can supply the pre-mutation QUICK proof once: capture must compare the
private bytes with the source, and the source must remain unchanged until
migration admission. Pending writes or recovery data prevent reuse. The
transformed backup is verified independently, and touched tables still receive
scoped FULL checks after migration, followed by foreign-key checks. This does not
supply a runtime FULL receipt or change explicit `--full-integrity-check` behavior.
The optimization runs in the candidate; the installed updater retains its own
version's capture and verification behavior.

Canonical index repair checks each rebuilt table and its indexes once after
DDL, instead of scanning the whole database again. Its source integrity check
still follows the policy above, including a full scan when requested, and the
migration finalizer keeps its data and foreign-key checks. This changes
candidate-side Doctor and schema preparation; the installed updater still runs
first under its own version's behavior.

Once the schema is current, later Doctor admissions scope table integrity to
their own repair callback. Read-only admissions do not inherit historical
migration tables. Within one QUICK maintenance operation, passing table checks
reuse the existing physical write receipt until a write occurs. Transaction-local
checks also expire on row writes, DDL, or rollback and never authorize another
connection. This reuse is conservative: an unrelated write can require another
table check. Explicit FULL, foreign-key checks, private-image certification, and
rollback validation retain their existing coverage.

Gateway agent inspections share a five-second foreground wait. Unfinished stores
remain pending while the startup admission owner completes their inspection
and session/model preparation after the listener is ready. Other agents and the
Control UI can start in the meantime. Inspection starts during foreground
readiness and continues without an idle retry delay. Deferred writable admission
starts after Gateway sidecars are ready, with at most two databases opening
concurrently. Startup preparation uses temporary SQLite carriers and cold-open
queues, so agent integrity scans cannot hold plugin reads, durable channel intake,
or shared configuration reads behind them. Admission closes those native workers
before releasing write refusal, preserving their validated database facts. Later
agent opens share the ordinary two-carrier pool with plugins; shared state retains
one carrier. Each pool can lend one additional carrier to a retained runtime
generation during an update. Physical database ownership and the global store/input
budgets stay shared. Channels and accounts prepare independently;
pending channel starts remain tracked for shutdown while plugin services and
recovery continue. Agent-local session preparation then
runs with up to four agents concurrently. Only credential/model publication
and final admission are serialized, in the order agents finish session preparation;
a slow open or migration does not hold that publication turn. Readiness reports
pending required stores in
`agentDatabases` without failing the Gateway check; confirmed database failures
still fail readiness. The validation deadlines, dirty-close checks, and
clean-close seal requirements are unchanged; expiry of the foreground wait alone
never admits a store. Exact current agent schemas use bounded admission and
background verification as described above; required repairs still gate writes.
Chat metadata and model listings refresh when an agent finishes admission, so
they include newly recovered stores.
The shared HTTP error handler maps pending agent admission to `503 Service Unavailable`
with `Retry-After: 1` and `Cache-Control: no-store`, rather than an internal-error
response. Retry the request after that delay; the Gateway does not replay it or
hold it open while inspection finishes. Database inspection failures and ownership
mismatches remain failures requiring operator attention.
Update canaries retain foreground inspection and strict database readiness because
they do not activate background agent preparation.

Missing or changed required index definitions also defer an agent to that same
startup owner when no reusable clean-close seal covers the current file.
Foreground inspection compares schema metadata without rebuilding indexes.
After sidecars are ready,
the SQLite worker repairs the indexes atomically before admitting the agent.
That agent's session reads and writes remain unavailable; health, Control UI,
and admitted agents can proceed. The repair log names the rebuilt indexes and
elapsed time. Deferred preparation timing includes the repair; foreground
`sessions.admission` does not. Matching definitions are not rebuilt. A crash
before the repair commits rolls back its DDL, and the next startup detects the
remaining drift again. Physical corruption still requires explicit Doctor repair.

Within a live lifecycle, an admitted owner can still lend its revocable,
file-bound runtime proof to another handle when no foreign or unknown process
holds a writer lease. This includes reopening after the last local lease closes.
This proof does not require the persisted clean-close seal. Peer leases
with matching process ID and start time do not consume or block publication of
that seal; each handle retains its own lease until cleanup finishes.
Explicit invalidation revokes shared runtime proof as well as durable metadata,
including unsettled Worker cleanup. Reclaiming a dead lease alone does not revoke
these facts. A successful native close
with a reader-blocked checkpoint keeps verification unsealed and preserves live
runtime proof. A later last writer can certify that verification after a completed
checkpoint and native close; failed close or uncertain storage errors revoke both.
The first open in a new process requires matching clean-close metadata or
bounded current-schema admission. Idle close within the same process preserves
admitted facts.
Opening an existing agent file and its initial integrity and schema preparation
belong to the physical owner. Concurrent callers join that preparation;
cancelling one caller ends only its wait. Each caller must still pass its own
authority checks before using the prepared database. First-use creation retains
its caller's creation claim, and native worker loss still invalidates the old
generation's authority.
Cleanup workers and native agent execution workers borrow that proof under their
existing writer admission. Cleanup workers return admitted schema facts to the
Gateway after they finish;
bounded admission does not create a full-verification receipt.
Reclamation retains one Worker connection per database, so alternating agents
reuse their admitted handles. Requests still share the archive FIFO. Each Worker
retires after 30 idle minutes, on database close, or when idle under critical
memory pressure; failed cleanup retains its original lease until settlement.
Retirement revokes worker authority without requiring another whole-file scan.
During a one-way Gateway shutdown drain, idle native execution and retained
reclamation connections close immediately. Active executions close when their
final borrower releases them; active reclamation requests settle before closing.
Native snapshot staging cancels unfinished read-only copies before joining their
workers. Directory allocation and cleanup still settle under their original owner;
shutdown cancellation does not abandon accepted writes in other native workers.
Canonical shared-state close seals fresh admission and joins resource leases before
retiring their shared actor. Global broker retirement joins that same close first.
External cleanup can still be pending. Cancellation alone never certifies a
seal: the last lease must still complete its checkpoint and native close.
Restart recovery markers and reply cancellation precede background-service
joins, including scheduled continuation delivery. After a drain timeout, a process-owned
stop or external restart exits after accepted persistence, memory preparation,
and database close settle, without waiting for unrelated service teardown. The timeout
log records the remaining work counts. Database owners revoke abandoned resources,
join their accepted writes, and release their leases before certifying the seal;
an active or failed writer still prevents certification. Accepted auth usage, account
saves, mentions, worktree settlement, and sandbox removals join before database close,
including their preparation before acquiring a native writer. Scheduled deliveries retain
their Gateway owner so restart cancellation reaches their reply admissions.
Database retirement completes independently for each path. A database whose
resources have settled can publish its clean-close seal while another database
still owns pending work. Each path still joins its accepted writers, pending opens,
and WAL maintenance before native close. The selected root refuses fresh native
opens and new resource admission until every path settles, including failed closes;
accepted cleanup can still use its existing admitted connection.
Offline maintenance can release an already-owned lease after operation policy is
revoked while its original physical database custody remains held. That cleanup
authority does not admit new ordinary work or a replacement database.
After shutdown grace, cached native handles also retire through their normal idle
eviction path as soon as their final borrower releases them, unless dependent
resources remain for that path. The final borrower of a worker normally waits for
its native connection to close and its lease to release. During shutdown, the
worker defers native close to the database drain while transcript reconciliation
owns a read lease for the same database. If a reader blocked
that writer's checkpoint, shutdown can perform a separate writable checkpoint
on the same physical database after its readers drain. The reader does not
publish the seal. An incomplete checkpoint or failed close leaves the database
unsealed for normal admission at next startup.
Once restart marker persistence settles or times out, independent idle handles
do not wait for unrelated service teardown or the ordinary 30-minute idle window.
Accepted cleanup can reopen through normal admission, which invalidates the seal again.
Required subagent cleanup remains tracked by its Gateway during drain, including
child-session deletion, before database dependencies retire. Ordinary RPC
admission stays closed; cleanup retains its original Gateway and session generation.
Cleanup that needs another connection uses ordinary admission and invalidates
the seal before writing again. After a forced exit during a write, SQLite WAL
recovery and bounded admission
precede startup's background verification.
This changes no schema, update, or rollback contract.

Native execution workers reuse physical proof held by the admission owner, including
after final close, or load a matching seal after process restart. The receiving opener
checks the physical file identity and shared revocation cell. Final close releases
row caches and active generations, while physical proof remains in descriptor custody.
When native execution establishes the first runtime proof, it returns that proof
through its existing admission so later cleanup workers can reuse it without a
host SQLite open. The host accepts it only for the admitted physical file and
unchanged validation state; revocation during the open rejects the handoff.

Startup certifies each database without a session-validation receipt once,
including an empty session source with an empty pending-validation queue.
Successful session validation records `session_key_contract.canonical_ready`
in the final authorized batch transaction. This nullable `TEXT` column is added
on first certification without changing the schema version. Its receipt binds
the agent and physical file generation, including device and inode. Creation time
is included on platforms where Node distinguishes it from modification metadata.
On Linux, Node can report change time as birth time, so database identity uses a
stable unknown-creation value instead. Existing Linux receipts are recertified
once through the same validation owner; no schema migration is needed.
On later boots, unchanged empty and populated stores reuse that first proof and inspect
the pending queue; ordinary session writes still mark changed rows for
validation. Exact invalidation triggers remain required. Copies and replaced
files need their own first proof, even when their imported pending queue is empty.
The receipt does not certify physical integrity, replace the integrity policy
above, or override explicit process-local revocation. Older readers can
ignore the nullable column; backup and rollback retain its existing row lifetime.

Database replacement, quarantine, and failed admission discard applicable
verification. Ordinary native close can preserve it in the clean-close seal.
Doctor maintenance discards remembered runtime verification after
draining agent connections and before raw maintenance can run. Pending migrations
retain their required checks, and required-index repairs verify their result before
committing, then publish the new admitted facts. Ownership and current write
authority are never borrowed from the
integrity result.

Shared-state runtime opens and automatic startup preparation converge supported
schema additions and preserve atomic upgrades from older schema versions. A
newly added supported column receives its required content transformation in the
same transaction. Opens do not rerun historical row backfills for columns already
present when the application version changes. Run
`openclaw doctor --fix` during update maintenance to repair historical accounting
or legacy payload fields. A current-schema database that still contains the
retired `cron_run_logs` table requires Doctor before runtime can open it; Doctor
imports its retained history into the `runtime = 'cron'` rows of `task_runs`
atomically before removing the legacy table. This existing Doctor migration is
separate from Tasks runtime removal, which adds no data-copy or table-drop migration.
Shared-state integrity, schema, version, and ownership checks remain in place.

Schema compatibility preflight can read agent schema headers without a full integrity scan. For ordinary rollback-mode agent databases and complete WAL families, a read-only child reads the schema version and optional writer build in one fresh SQLite transaction, including committed WAL changes, without copying unrelated database contents. Its native connection and physical identity remain owned through close; cancellation and timeout wait for child closure. Parent-side diagnostics do not open or close the live agent file, preserving the parent's SQLite locks. As with the previous online-backup reader, native SQLite may update SHM read marks or rebuild existing SHM after a quiescent family reopens; the database and WAL contents remain unchanged. The Gateway carries successful header facts from admission to its later compatibility preflight only while the database, WAL, and rollback-journal files are unchanged. Changed or uncertain files are inspected again. Full readiness and writable admission retain their existing validation and fresh authority checks.

Shared-state schema preflight uses the same isolated reader when its caller
explicitly selects online inspection (`preserveSourceArtifacts: false`).
Version, schema shape, agent registry, and deletion-journal facts share one read
transaction without copying unrelated payloads. This permits SQLite SHM read
marks; it does not grant migration or repair authority. Default and explicit
artifact-preserving inspections retain their private snapshots, and an inherited
snapshot or Doctor admission keeps its existing owner.

Gateway startup reads the live shared-state database through read-only connections,
including WAL recovery after an unclean stop. Admission retains the physical database identity;
each synchronous operation uses its own SQLite read transaction. Config recovery,
plugin discovery, and schema checks do not copy the whole database or retain a
private image for the process lifetime. SQLite may create or update WAL/SHM
coordination files. This does not authorize stored-row writes, migrations, or
repair; the existing schema, ownership, and publication checks still apply.

A hot rollback journal on a DELETE-journal filesystem is the recovery exception.
SQLite must write to recover that journal before it can read ownership records.
Startup detects SQLite's recovery-required refusal and uses a private recovery
copy for admission and records that selection. After config validation and startup
guards pass, existing schema custody protects the ownership check and canonical
journal recovery. The source database and journal must still match the admitted
files. The copy is removed before startup continues. Healthy DELETE databases and
WAL databases use live readers. The exception does not authorize recovery writes
to externally owned source databases.

Current Gateway owner lease reads use the existing native read-only connection
even when the recorded owner is dead or unverifiable. Reading committed ownership
does not require write authority. A raw SQLite hot-journal recovery refusal keeps
the private recovery path; explicit artifact-preserving admission remains unchanged.

Private snapshots remain necessary for offline artifact-preserving inspection,
including incomplete WAL families and rollback journals requiring private recovery.
Those consumers keep source DB/WAL/SHM unchanged and release their private copy
when inspection drains. Immutable reads require a sealed source or a verified
private or explicit consolidated copy; they cannot read live WAL state.
`openclaw database preflight` performs the release-local shape comparison for an
explicit copied file.

Concurrent asynchronous requests for the same physical live database share one
snapshot operation. When the current runtime already owns an open SQLite
connection, that owner supplies SQLite's online backup instead of reopening or
copying the live database family. Each caller retains an independent cleanup
lease, and cancellation detaches only that caller while the shared operation and
remaining leases keep their original owner and cleanup authority.

Shared-state reads capture their source and lifecycle authority before queuing.
Read-only state inspections in one `doctor` or `update` process share a retained
private image while the source's main file and WAL are unchanged, instead of copying
the database for each schema, lease, or single-row read. Inside these processes a
one-shot child seeds the image, so no retained child outlives the read that needed
it. A commit, a replaced file, or a rollback journal retires the image, and the
process retires it before finishing. A failed removal of a retired image logs a
warning and stays with the exit retry and the Gateway sweep. The Gateway itself never
holds one.

An explicitly inherited snapshot keeps its original bytes. A fresh
artifact-preserving copy checks the admitted physical file key at each main-file
open and refuses changed identity rather than following a replacement. Requests
with different source identities do not share a preparation. Cached creation-time
metadata is not treated as a file-lifetime guarantee.

Fresh and inherited snapshot reads retain preparation, query, and cleanup under
one operation. A later retained request can service an earlier asynchronous
request without releasing its custody early. The existing spawn broker owns the
snapshot child independently of disposable Workers; losing a Worker does not
count as native child closure. Failed preparation still joins its original
cleanup, and unresolved cleanup keeps the original directory and admission
fenced. A cached native database that outlives its pathname continues to use its
exact owner's awaited backup; it does not gain synchronous retained progress.
These changes preserve schemas, stored bytes, retention, and update migrations.

Ordinary observed config loads, including runtime reload preparation, read pending
plugin migration obligations through the existing live shared-state reader or
worker rather than copying the database and WAL. Each read sees current committed
rows; it does not cache obligations or grant publication authority. Unobserved
inspection and inherited artifact-preserving scopes retain private snapshots.
For CLI plugin metadata (including `config validate` and plugin update inventory
and ownership), the snapshot child checks the exact database's recorded Gateway
or embedded-writer owner. A verified live process uses the existing online-backup
owner in one read transaction while writes continue. Native SQLite may update SHM
read marks; it does not change stored rows or the WAL. An absent, dead, or
unverifiable owner retains the artifact-preserving copy path. If a live writer
moves a complete WAL family (main, WAL, and index present) through every copy
attempt, that path takes one read transaction instead; only a live connection can
keep checkpointing, so the index is current and its 96-byte commit header stays
unchanged. Explicit inherited snapshots and offline maintenance/recovery remain
byte-neutral whenever no writer is active. Snapshot failures
remain errors with their original diagnostics; they never become empty inventory.
Migration publication rechecks the current generation inside the same native
write transaction that protects synchronous publication. Empty historical state
retains its schema, and absent state remains absent.

Runtime config publication, including model-catalog worker generations, also reads
Template consent provenance through the live shared-state reader instead of copying
the database and WAL for every generation. Each publication refreshes committed
provenance; config-digest checks, failure handling, and publication admission remain
unchanged. Explicit provenance inspection and inherited artifact-preserving scopes
still use private snapshots. Neither optimization changes schemas, stored records,
retention, or update migrations.

Live snapshots use SQLite's online-backup owner and a read transaction to pin
committed pages only during acquisition while writers continue. Integrity and
caller validation inspect the raw private image before journal normalization,
transforms, or compaction, so verification does not prolong the live read pin.
The final published image is checked separately. Native readers may update existing SHM
read marks, so artifact-preserving planning and Doctor scopes use raw copies
instead. A WAL copy captures main first, then a bounded WAL prefix, and verifies
both within the same pinned WAL generation. Appended frames are allowed; resets,
replacements, and changes to captured bytes require another attempt. SQLite
interprets committed frames in the private copy. Source SHM stays untouched.
Only raw copies reuse a scoped IPC child; native backups remain one-shot to avoid
Node 26 completion stalls with persistent IPC. Incomplete WAL families, rollback
crash residue, and artifact-preserving inspection retain private copying and recovery.
Existing WAL and rollback-journal files can coexist without write activity;
inspection copies and verifies both before SQLite recovers the private family.
It does not discard committed WAL pages, repair the source, or change plan identity.
Snapshot debug telemetry reports operation and owner,
main and WAL sizes, copied bytes, attempt, duration, and outcome.

Verified snapshot publication retains the original image digest through an owned
same-file transfer and verifies the final published bytes. Distinct physical copies
also receive their own byte comparison before publication. Moving a verified
snapshot into the original capture's payload directory preserves its digest without
rehashing the rename. Raw-image and output integrity checks, durable backup publication,
and recovery ownership remain intact.
Doctor's legacy transcript-label inspection uses stored navigation metadata to skip
expanding compressed events outside user and assistant messages. A detected repair
still reads the complete exact transcript and revalidates it before writing;
plaintext and older transcript stores retain their existing inspection behavior.

Standalone Doctor's original-state capture reuses the maintenance owner's exclusive
SQLite source custody instead of hashing live write generations before, after, and
at sealing. The captured image retains WAL recovery, integrity, and digest checks.
This manual recovery evidence never authorizes automatic rollback. Generic updater
rollback backups and PostgreSQL stores retain their source-generation checks.

Update validation reuses the prepared rehearsal databases for read-only checks.
The complete updater isolation markers and physical containment of the database
and its sidecars are required; external paths still use artifact-preserving
copies. Inspection write guards remain active, and the next check sees changes
made by the candidate's preceding migration step. Snapshot capacity errors report
the estimated bytes needed, currently available bytes, and whether the source
has live WAL sidecars. Free space or move the cache before retrying; a temporary
snapshot capacity failure does not require schema repair on the serving install.

Synchronous CLI snapshots also pause between source-change retries, so a brief
write burst does not exhaust all ten attempts immediately. These retries only
repeat private snapshot preparation; they do not resend Gateway commands.

Private snapshot files remain temporary artifacts: the creator registers cleanup
before copying and publishes the finished copy by rename. Graceful shutdown
drains existing shutdown owners and joins snapshot workers before cleanup. Cleanup
keeps every token until copied data is removed, so partial removal remains recoverable.
Large private payloads are truncated in steps of at most 64 MiB before unlinking.
Asynchronous cleanup awaits truncation on the same retained descriptor while
holding exclusive custody. This bounds the data released by one filesystem call
and avoids blocking the Gateway thread. It does not bound deferred filesystem
metadata work: btrfs can process delayed references in a later transaction commit.
Readers created after a runtime module reload retain the original snapshot cleanup
owner. Shutdown joins in-flight snapshot consumers across reloads, active readers
still prevent removal, and failed cleanup retains its custody.
When the native directory creator confirms that it refused an allocation before
creating a directory, the original staging-root error is reported and existing
snapshot lifetimes can still retire. Lost replies and incomplete cleanup retain
their original cleanup custody.
Each staging directory holds an open SQLite transaction as its lifetime token.
Cleanup obtains exclusive tokens for the parent and nested workers before removing
payloads, independent of PID namespaces. Worker admission checks the parent's
token; retirement is committed before handles close so a late worker cannot
restart it. Updaters retain legacy-compatible token handling for released workers.
Primary databases and backups are never removed by this owner.

New snapshots use an installation-specific namespace under the cache root,
derived from the resolved state-directory path. Delayed Gateway maintenance
reclaims abandoned snapshots there, starting after the startup reconnect window
and then hourly. The streaming scan yields between entries, so retained copies
do not starve later entries. Retirement requires 15 minutes without payload
activity plus exclusive ownership of every nested SQLite token.
Live readers and creators prevent deletion even when the files are old. A crash
or `SIGKILL` releases native locks, allowing a later pass to recover a leftover
journal and retire the incomplete copy. Maintenance reports removed bytes and
retained directories; missing tokens, unknown layouts and legacy workers are
retained for operator inspection.

The same pass also visits sibling `sqlite-<hash>` namespaces and
`openclaw-sqlite-readonly-v2-*` directories directly under the shared cache
parent. Earlier Doctor and triage runs, and older releases, staged copies there.
Those copies are retired only after 24 hours without activity anywhere in their
tree, because another installation may own them, and they still need exclusive
ownership of every nested token. Unreadable roots are counted as retained, and
namespace directories are never removed.

Copies without a lifetime token, pre-token legacy layouts, unknown layouts and
updater-owned temporary roots still require explicit offline operator
maintenance. Primary databases and published backups remain outside this sweep.
Deletion runs in the native worker, in steps of at most 64 MiB; delayed filesystem
metadata work can still affect other traffic on the same filesystem. Snapshot
allocation, fresh maintenance and rollback never invoke or await the sweep.

Schema-only agent inspections during Doctor and restart checks read metadata in
a child process, within one SQLite read transaction, without copying the whole
database. Empty files, rollback journals, incomplete WAL sidecars, and
owner-provided snapshots retain the private snapshot path. Without a reusable
seal, ordinary Gateway startup uses bounded admission for exact current agent
schemas and performs full integrity and foreign-key checks in the background.
Doctor and update canaries retain foreground verification.

Doctor also shares one private shared-state snapshot across a synchronous
workspace-alias check. The next check reads fresh state, so committed repairs are
visible without taking a separate snapshot for every configured workspace.

Destructive Doctor session migrations refuse when the shared-state database is
missing but its SQLite sidecars remain. Restore the matching database before
retrying; keep those sidecars intact. This refusal happens before importing or
archiving legacy session sources, including stores with canonical agent paths
that need no registry lookup.

Memory search and maintenance managers retain the per-agent publication worker
and its admitted schema, physical identity, and index facts. Acquisition does not
open a second main-thread reader. Worker lifetime and accepted writes drain with
the manager; explicit quarantine and disposal still revoke the database. Full
memory rebuilds use temporary shadow databases and publish their derived tables
in one worker transaction. Read-only admission and bundled status reads use the
retrieval worker without creating or migrating a missing database. The released
synchronous status API retains a lazily opened diagnostic reader.

Memory facts readers retain semantic-chunk presence and invalidated-source flags
under the persisted `memory_index_state.revision`. Each read still obtains the
revision, metadata, and vector rebuild marker in one statement; unchanged
revisions skip the corpus scans on both SQLite and PostgreSQL. Corpus writers,
including legacy embedding invalidation, advance the revision in the same
transaction. Transactional reads bypass the cache so a rollback cannot publish
speculative facts under a revision that a later commit reuses.

If nested rollback or savepoint cleanup fails, the transaction owner preserves the original failure, discards staged state and post-commit observers, and closes the connection. Catching that failure cannot resume writes on the abandoned handle. A later operation must acquire a fresh connection through its database owner. Doctor plugin-state imports retain earlier committed batches; an aborted batch cannot commit its prefix. Ordinary row refusals that successfully roll back their savepoint still commit the successful prefix for resumable imports.

The shared cache targets 64 handles, but live borrows, synchronous transactions, and incognito state are not evicted. After owners release them, the next new connection trims idle handles back to that target.

Concurrent runs normally share the cached writer for an agent database on the main thread. Workers and diagnostics can open additional connections to the same file; the connection count is operation-dependent. Primary agent connections set SQLite's busy timeout before use. A timeout cannot resolve a worker holding a write transaction while waiting for a blocked main thread: synchronous transcript appends do not join the asynchronous session write queue. Transaction callbacks must finish synchronously, and a competing writer must not depend on the main event loop to release its lock.

Session-scoped writes update their existing shared receipt counters without synchronously refreshing the host's scope registry when another session registers. A writer missing an affected scope, or holding a retired scope, conservatively invalidates database-wide receipt caches at settlement. Initial scope registration still uses the admission owner; live write-authority checks remain separate.

Periodic agent maintenance uses passive WAL checkpoints and bounded incremental vacuum. Checkpoints do not run inline on commits: a writer whose maintenance is delegated to a worker (the Gateway's agent and shared-state handles) disables SQLite's automatic checkpoint, and skips the 10-second checkpoint-only ticks; other connections to the same store, such as its worker connections, run those ticks inline beside the existing 30-minute periodic pass (passive checkpoint plus bounded incremental vacuum), which keeps the shared WAL backfilled without a main-thread round trip. Agent connections, including the native execution worker, disable automatic checkpoints and rely on these maintenance ticks so foreground commits do not inherit accumulated WAL checkpoint work. Other stores retain their configured inline threshold at the 64 MiB recycling limit when maintenance is not delegated. Session reclamation keeps deletion on a separate worker write connection and uses a passive checkpoint and bounded vacuum after commit; long deletion transactions can still contend with other writers. Full compaction belongs to offline Doctor maintenance. Run errors naming the Gateway state database retain a safe SQLite diagnosis; see [storage failure troubleshooting](/gateway/troubleshooting#agent-run-failed-with-a-storage-error).

After an admitted periodic PASSIVE checkpoint completes, the WAL owner makes one
zero-lock-wait TRUNCATE attempt if the observed WAL still exceeds its existing
64 MiB recycling limit. A concurrent reader or writer can defer recycling to the
next maintenance pass. The connection's busy timeout is restored afterward, and
the existing checkpoint health records the result. This does not change
durability, transaction contents, reader lifetimes, schemas, or history retention;
it never unlinks a live WAL. Upgrades need no state migration, and older binaries
can continue reading the same databases.

Quarantine decisions live only in a dedicated `openclaw-quarantine.sqlite` store, so they survive damage to the databases being quarantined.

Successful writable agent admission also preserves this store as evidence that
shared state previously existed, including for unconfigured external agent
databases. Losing shared state must not recreate unknown deletion history as
fresh state. The released quarantine schema retains its old integrity-receipt
table, but runtime no longer reads or writes those rows; clean-close proof lives
only in the adjacent seal files.

Native first-run state receives an empty deletion journal when the shared
catalog contains only native bootstrap tables and no existing agent history.
If an older installation omitted that journal, Doctor can migrate configured
agent stores whose integrity, ownership, and contents prove they contain only
initial schema and index metadata.

`doctor --fix` also automatically restores configured populated stores from the
published missing-journal regression. This requires a receipt that the whole
journal table was absent at reconstruction, plus the agent database's original
producer stamp: matching owner, equal positive creation/update timestamps, and
matching SQLite and metadata schema versions for these affected builds:

- Agent schema 24: `2026.9.7`, `2026.9.8`, `2026.9.9`, `2026.9.33`,
  `2026.10.1-beta.1`, `2026.10.1-beta.2`, and `2026.10.1`–`2026.10.4`.
- Agent schema 25: `2026.10.5-beta.1`–`2026.10.5-beta.4`.
- Agent schema 27: `2026.10.10-beta.1`.

This includes holds recorded by an earlier Doctor. Before restoration, Doctor
saves and verifies full SQLite backups of shared state (including reconstruction
receipts and run reports) and the selected agent databases, including their WAL
contents. Its warning names each restored store and backup path. The existing
agent restoration owner revalidates the selected configured paths before
releasing their holds; normal migrations then prepare them for Gateway startup.
Repeating Doctor after successful restoration does not restore or back up these stores again.

Reserved system agents (`openclaw` and `crestodian`) cannot be deleted, so journal
reconstruction no longer creates deletion-recovery holds for them. `doctor --fix`
reconciles existing reserved holds, including the quarantine receipts left by
2026.10.5, only when the canonical store's path and internal agent identity match,
its integrity is healthy, and no deletion row remains. It first preserves verified
full backups of the agent store and shared recovery records, releases only that
hold, and lets normal migrations advance the store. Other holds retain their
existing restoration rules. Until repair succeeds, startup degrades an unmigrated
held store with a warning naming `openclaw doctor --fix` instead of failing the
whole Gateway.

This policy accepts the small risk of resurrecting data from a lost pending
deletion when the entire journal disappeared. A missing-table observation is
not proof that no journal ever existed. Present-but-incomplete journals,
unrecognized versions, rewritten producer stamps, unconfigured stores, and
stores with current deletion records retain their holds and explicit recovery
guidance. Doctor reports failure when a remaining hold prevents a required agent
from starting.

Native integrity-worker errors retain the original name and message and append bounded Node `code` and SQLite `errcode` values from up to eight cause-chain nodes. These diagnostics do not change the verdict: I/O failures remain inconclusive, while integrity checks distinguish proven corruption from transient failures. A generic `disk I/O error` (`errcode=10`) does not establish disk exhaustion.

Terminal agent-open recovery still performs full verification in a separate
native process before clearing its latch. Ordinary asynchronous integrity
admission uses its existing worker; neither path repeats an advisory scan after
cached admission. The retired advisory IPC verifier and its generation-bound
reconfirmation path are not separate integrity owners.

Agent database maintenance fences other writers with a 60-second lease in the shared state database. A dedicated worker renews that lease during synchronous integrity scans and migration phases. Maintenance still checks the exact persisted owner before mutations and commit, and stops if the heartbeat fails or ownership expires or changes. Finishing or cancelling maintenance stops renewal before releasing the lease; process death leaves at most the remaining lease duration.

SQLite lock contention retries at 25 ms intervals within the lease acquisition
budget or the heartbeat's durable expiry. Agent execution admission also retries
contention before entering application work, for up to two seconds after its first
failed preparation settles. An exhausted retry returns the contention error and
leaves admission available for the next request. Shutdown still revokes admission;
completed or entered application work is never replayed. Doctor's plugin session
repair warning includes the nested lease-loss cause when maintenance cannot settle.

Before draining heartbeats for a file capture, each state-lease owner attempts a final ordinary renewal. Capture remains bounded by the shortest durable expiry read after drainage; it cannot renew while files are excluded or revive an expired owner.

Asynchronous agent-database admission runs the first full-file integrity check in a read-only child process when that check is outside a write transaction. Later ordinary opens reuse remembered verification. Ordinary Doctor maintenance carries its requested QUICK or FULL policy into both synchronous and asynchronous admission; QUICK never supplies a later runtime FULL receipt. Explicit recovery and compaction retain FULL checks. The connection and owning scope remain held until the native reader closes; cancellation and timeout wait for process exit. Schema changes, index repairs, and compaction retain their synchronous phases.

An agent maintenance lease reuses one integrity-check process across its queued
checks. Each request opens and closes its own database, reads fresh file identity,
and rechecks the current maintenance owner. Results and database handles are never
cached between requests. Failures retire the process before the caller resumes,
and the lease joins all queued checks and the child before releasing ownership.
For reused children, worker lifetime timing measures each request through native
database close; one-shot checks include process exit.

The integrity child allows SQLite to cache up to about 64 MiB of database pages
while checking indexes and foreign keys. SQLite allocates those pages as needed,
and the cache ends when that database closes; retained Gateway connections keep their
existing cache settings. Full integrity and foreign-key checks still run.

Explicit session-maintenance finalization uses this asynchronous admission if its writable handle was evicted during archive or deletion preparation. It keeps its place in the session writer queue and rechecks maintenance and deletion authority before committing. Automatic maintenance retires when its original handle closes instead of reopening it.

The integrity child and both asynchronous and synchronous read-only snapshot workers share a size-derived lifetime budget. It includes a five-minute startup and shutdown allowance, then budgets four file-sized IO passes with tenfold headroom below the 32 MiB/s reference rate for older disks. A verified raw copy reads the source and writes a private file, then compares both; other inspection modes use the same conservative allowance. Sizing includes the main database, WAL, SHM, and rollback journal.

A 2 GiB database gets 2,860 seconds, and workers finish as soon as their work completes. The size-derived allowance has only the runtime's timer-representability ceiling. Budgets above the startup allowance are logged once per call at debug level with the operation, path, measured size, and applied budget. If the snapshot worker cannot stat the source, it uses the startup allowance and lets the child report the underlying error.

Update schema inspection and candidate snapshots use this same allowance as an inactivity watchdog. Larger caller budgets remain available, and observed private-copy progress renews the deadline. See [How updates run](/cli/update/how-updates-run).

Live snapshots use the online-backup worker. Artifact-preserving scopes and synchronous snapshot copies keep source bytes unchanged, including WAL coordination state.

Without a reusable seal, full startup readiness checks agent ownership,
integrity, foreign keys, and schema in one fresh read-only transaction in a
disposable child. Complete WAL families, closed WAL databases without sidecars,
and rollback-mode databases without journals do not need a full private copy.
Live Gateway admission lets SQLite create empty WAL coordination files; it still
performs the full integrity check when no reusable seal exists.
Empty files, partial WAL families, rollback recovery, and artifact-preserving
scopes retain private snapshot inspection. The parent waits
for native close before accepting the result or releasing its scope. The source
database and WAL remain unchanged; native WAL readers may update SHM read marks.
Admission before the migration lease and the fresh check before migration writes
remain separate, with no cached readiness result shared between them.

### Startup on multi-agent hosts

Startup and Gateway agent listing share the configured-plus-reserved agent roster.
Existing native databases for reserved system agents (`openclaw` and `crestodian`)
receive inspection and deferred session preparation without an `agents.entries`
entry. Registered databases that no configured or reserved agent owns remain
skipped; use Doctor to inspect their retained data.

Foreground startup agent-database checks and session startup maintenance are
limited to two databases at a time. Each inspection's
size-derived foreground allowance starts when its scheduled inspection begins, so waiting for a
slot does not consume it. For example, a 267.5 MiB database without sidecars gets
635 seconds. These concurrency and budget improvements precede the background
startup recovery described here; installed releases can have shorter budgets
and different concurrency.

Stopping the Gateway cancels its startup inspection and writable preparation.
Long integrity reads run in disposable subprocesses so shutdown can stop the read
without waiting for a full database scan. The database owner joins the reader's
exit before releasing its handle and lease. Cancelling startup does not certify
the unchecked database; the next start still requires normal admission.

Session startup certification reuses up to two worker threads for databases that
need fresh session-validation proof. Valid receipts retain their existing fast path. Each
certification task has fresh admission, its own commit gate, and full session
validation. The parent's close request closes the task's database handles and
leases. Task completion carries that cleanup and releases the thread for another
database; the parent holds writer admission until completion. If native cleanup
is uncertain, writer admission and cleanup custody remain held until execution ends.

During startup, reaching the inspection's foreground deadline records pending
preparation and marks that agent **degraded** while the Gateway continues with healthy agents.
Its database remains excluded from automatic migration and ordinary writes until
admission completes.
Session and agent write RPCs targeting a preparing agent return a retryable startup-unavailable
error before handler work begins. The reference Gateway client waits by retrying
that refused request with the same request ID and input, within its original
deadline and cancellation signal. Expiry or cancellation stops retries; no write
remains parked at the server. Clients without this retry behavior receive the
unavailable error immediately and can retry after preparation finishes.
TUI and Control UI sends and new sessions use the shared five-minute startup
budget for their client-owned response deadline. Submitted chat messages keep
waiting when a retained pane is hidden. Stop, discard, or disposing the initiating
view cancels pending admission retries; unfinished new-session creation also
cancels when navigation retires its initiating view. SDK, native, and tool callers
retain their own deadlines.
Channel ingress and direct agent execution wait for existing preparation without
holding database or session locks, for up to five minutes plus one minute per
remaining two-agent inspection batch. Reads keep their existing readiness behavior,
and admitted requests do not join another agent's preparation.
Cron configuration and wake RPCs refuse preparing targets before writing.
Scheduled cron jobs for preparing agents retain queued custody without consuming running
slots or inheriting the foreground request timeout. Cron initialization continues while
those jobs observe readiness in the background. Admission completion wakes their queue;
healthy agents remain eligible. Service or Gateway shutdown cancels the readiness observation
and leaves those receipts queued for ordinary recovery.
The inspection continues in the background within
the same concurrency limit. Expiring either wait does not establish corruption.

For an existing SQLite database with the current schema and no pending schema or
index repair, the startup owner publishes read readiness after checking ownership,
configuration, and deletion status and preparing credentials and models. Session
reads can then use the existing read-only workers while full integrity inspection
continues to block writes. Other databases retain complete preparation before
serving requests. Shared-state database startup checks are unchanged.
Reads that require a mutation, such as restoring a cold transcript or reconciling
abandoned queued inputs, still wait for writable admission.

Each early read observes a committed SQLite snapshot, including committed WAL
pages, never an incomplete transaction or partially applied schema migration.
Readers still validate schema, ownership, canonical session rows, file identity,
and quarantine. Read readiness does not certify unchecked pages elsewhere in the
database and does not publish an integrity receipt. A failed inspection or retired
startup owner revokes read readiness. The Gateway clears writable refusal only
after integrity inspection, session validation, transcript preparation, and temporary
worker cleanup finish. When early-read admission ends, reads use the ordinary
database admission turn without consulting inspection state.

Operator `send` requests check admission before delivery even when they specify
only an `agentId` and omit `sessionKey`. Pending preparation returns a retryable
startup refusal. Failed inspection keeps refusing delivery with the recorded
repair guidance after startup work settles.

Deferred startup uses one contention policy for SQLite locks and typed worker
overload during deletion checks, opening (including required integrity checks),
session migration, and runtime publication, up to four attempts with cancellable
backoff. Each preparation retry checks deletion
status and the original database file identity again; migration retries retain the
completed opening, and publication retries do not repeat migration. Corruption,
incompatible schemas, changed file identities, and mixed cleanup failures remain
terminal. If contention persists through the retry budget, the agent remains
degraded with guidance to let competing work finish and restart the Gateway;
worker overload does not require Doctor or database repair. Deferred preflight
failures preserve their original refusal and recovery guidance. There is no
periodic or on-demand in-process admission
retry after exhaustion; a new Gateway startup retries admission. No schema or
configuration changes are required.

Startup deletion-journal checks use at most eight concurrent reads, so releasing
more than 128 agents from preparation readiness does not exhaust the shared
state-read pool. If other readers saturate that pool, startup retries only the
typed capacity rejection up to four attempts with cancellable backoff. Deletion
tombstones, genuine read failures, and exhausted retries still leave the agent
degraded. Gateway ownership and database identity are checked after waiting for
admission and before consuming the read result.

Configured ACP-only session stores follow the same deferred inspection and
session preparation path, including IDs from `acp.defaultAgent`,
`acp.allowedAgents`, and ACP runtime aliases. They do not require native auth or
model publications unless the ID also belongs to the configured agent roster.

Pending preparation does not produce a startup migration warning. Status and
Doctor derive failed inspection and preparation warnings from current agent
admission decisions, with the reason and repair guidance. Successful preparation
clears the agent's pending refusal without requiring a restart. Recovery discovery
and cron session maintenance exclude pending stores before acquiring their readers,
so healthy agents continue. Custom session-store selectors retain healthy sibling
databases when another physical database in the family is unavailable.
Cron retries after the admission owner publishes the
agent's availability; it does not log an admission failure while inspection is pending.
Database admission refusals do not schedule periodic sweeps of healthy stores.
Writes retain the typed, retryable inspection-pending response until preparation
completes. Eligible reads use their separate owner-published readiness; writes
never bypass the integrity gate.
New database opens wait for an available worker before selecting their execution
carrier, so a brief busy period on one worker does not bind them behind another
agent's full integrity scan. Existing per-actor command ordering is unchanged.
Genuine migration warnings remain recorded for the boot. This changes no stored state or update
migration behavior.

The initial startup pass reports fleet-wide legacy-session migration guidance.
Deferred preparation of one agent does not repeat that advisory scan across other
agents and retired stores. Its own schema, canonical-session, and ACP checks still
finish before writable admission; Doctor remains the repair owner.

Every 60 seconds while recovery is pending, `agent database startup preparation
still running` reports `agentId`, `phase`, `elapsedMs`, and `phaseElapsedMs`;
`publication-wait` also names `publishingAgentId`. Success (`agent database
recovered after background inspection and preparation`) and failure (`agent
database remains degraded`) include total `elapsedMs` and `phaseDurationsMs`.
Use the phase durations to distinguish inspection, activation, open/migration
permit waits, open, readiness, migration, publication wait, secrets, models, and
final publication. These are wall times, including scheduling delays, not CPU time;
progress warnings do not impose a deadline or prove corruption.

Inspect `openclaw gateway call agents.list --json` or Gateway logs for the affected
agent and reason. If the check fails, follow that reason's repair guidance; stop the Gateway
before running `openclaw doctor --fix` against the same state directory or
restoring the affected database from a verified backup. Restart after repair.
Gateway shutdown cancels and joins pending inspections and preparation before
releasing their owners. A result arriving during shutdown cannot readmit an agent.

Integrity-child timeout and incomplete-exit errors include `lastObservedPhase`:

| Value             | Last observation                                                                          |
| ----------------- | ----------------------------------------------------------------------------------------- |
| `starting`        | The parent has not received a child phase.                                                |
| `opening`         | The child announced file-identity checks and opening a read-only connection.              |
| `checking`        | The connection opened, and the child announced the full integrity and foreign-key checks. |
| `closing`         | The child announced connection cleanup after checking or an error.                        |
| `result-received` | The parent received a final result and is waiting for child closure.                      |

These phases describe messages the parent received, not the child's exact current location or native CPU time. `checking` does not distinguish the integrity check from the foreign-key check. A final result can report failure; phase messages never establish successful validation or release ownership.

Slow asynchronous agent-database opens include optional wall-time measurements:

| Field                       | Measured interval                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `integrityWorkerCheckMs`    | Full integrity and foreign-key checks inside the child, excluding opening and closing the connection.                                 |
| `integrityWorkerLifetimeMs` | Parent-observed time from forking the child through its close event, including startup, IPC, cleanup and event delivery.              |
| `integrityOutsideWorkerMs`  | The integrity gate's remaining time outside that child lifetime, including parent preparation, scheduling and admission revalidation. |

Missing measurements stay absent, including a child check killed before reporting
its duration. These fields are distinct from the calling driver's synchronous
`integrityCheckSyncMs` and `integrityOutsideCheckMs`. None measures CPU time or
isolates storage waiting. The parent still waits for child closure and revalidates
the database and current authority before admission continues.

Startup errors containing `state lease heartbeat did not become ready` include `phase=startup`, the settlement trigger (`timeout` or `message`), and the status observed before the parent marks failure. `status=starting` distinguishes readiness still pending from `status=lost`, where loss was already recorded. `elapsedMs` measures monotonic time since heartbeat startup began; `timeoutMs` is the startup wait budget, capped at 60 seconds and the latest confirmed durable lease expiry. The live state-lease owner renews during startup until the worker takes over, so a worker that starts slowly on a busy host can still become ready. Expired or replaced owners cannot renew, and host renewal never extends the 60-second startup cap. These fields do not establish why startup stalled or ownership was lost.

The heartbeat proves ownership, not migration progress. A live but stuck maintenance process can keep its lease; stop that process before retrying Doctor.

Lease expiry timers cap each wait at Node's maximum timer delay and recheck the
deadline before expiring ownership. A backward clock adjustment cannot turn a
long remaining lease into an immediate timeout during an update or Doctor run.
Renewal and durable ownership checks still use the recorded expiry; this changes
no stored data, schema, or backup and rollback behavior.

## btrfs and NOCOW

SQLite repeatedly rewrites database pages. On btrfs, copy-on-write can fragment
large stores and make checkpoints and fsync slow. New Linux SQLite stores request
`chattr +C` on their directory before creation, so database, WAL, and shared-memory
files inherit NOCOW. Missing tooling or unsupported permissions produce a warning;
the database still opens. NOCOW trades btrfs data checksums and compression for
in-place writes; SQLite's integrity checks still apply.

Doctor reports existing btrfs stores without NOCOW. Explicit `openclaw doctor --fix`
can rewrite them under its stopped-Gateway maintenance owner. The repair needs
`lsattr`, `chattr`, `fuser`, `getfacl`, `setfacl`, GNU `mv` with `--exchange` and `--no-copy`, and
free space of at least twice the SQLite file size. It sets NOCOW on the existing
directory for future files, takes verified WAL-aware SQLite backups, then streams
byte-identical copies of only the selected database and its `-wal`, `-shm`, and
`-journal` files into a private NOCOW staging directory. Ownership, modes, and
access ACLs are preserved in a batch. The directory's default ACLs and unrelated
files or subdirectories, including harness homes and migration backups, stay in
place. Copy hashes are checked before atomic file exchanges.

Before copying, Doctor checks `fuser` against a known open file and tries a scratch
file exchange in the store's parent, once per filesystem. The kernel and
filesystem must support `RENAME_EXCHANGE`; unsupported hosts leave stores in
place with a warning. Doctor checks for open SQLite files again immediately
before exchanging them. Byte-identical copies preserve a valid database family
even if the repair stops between file exchanges.

Doctor reports backup, copy, and exchange progress. On the next repair, it removes
uninstalled copies from its identity-marked staging directories, retains any
exchanged originals, and skips files that already have NOCOW. Unmarked backups
from older or unknown operations are never deleted automatically.

The official Debian trixie Docker image includes an exchange-capable GNU `mv`,
`fuser` (`psmisc`), `getfacl`/`setfacl` (`acl`), and `lsattr`/`chattr`
(`e2fsprogs`). The mounted state volume still needs kernel/filesystem support.
Older bookworm-based images lack the required tools; recreate the container
with a current image before retrying. Unsupported hosts still proceed with
updates using the existing stores.

After publication, Doctor re-records the identity of each destination database
it rewrites so `update cleanup` eligibility survives the rewrite. Recorded
migration recovery originals are untouched. The report names the directory
holding the original SQLite files and standalone WAL-aware snapshots. Keep it
until the updated Gateway has been verified; do not overwrite newer runtime
state with an old copy.

During a managed update (`OPENCLAW_UPDATE_IN_PROGRESS` is truthy), Doctor still
reports stores without NOCOW, but `--fix`/`--repair` defers the rewrite unless the
updater also sets `OPENCLAW_DOCTOR_SQLITE_NOCOW_REPAIR=1`. Without that request,
Doctor prints an explicit deferral note and leaves the store directories in
place. This updater-to-Doctor environment contract lets the updater account for
physical identity changes separately from schema migration. Operator runs outside
a managed update keep the normal explicit repair behavior.

Doctor drains its database handles, including pooled auth-profile readers for
all agent stores under the active state directory, and awaits its inspection
workers before the rewrite. It checks every regular file in each store directory
with bounded `fuser` batches so large directories fit the operating system's
argument limit. A refusal saying `store files are open (pids: …)` names the processes
reported by `fuser`. A refusal saying `fuser could not establish that all handles
are closed` includes the inspection error; check that `fuser` is installed and
can inspect processes through `/proc`. Both refusals leave the original store
in place, including when process inspection reports permission errors.

Missing tools skip repair with a note. Insufficient space, active Gateway
ownership, or failed pre-publication verification leave the previous store in
place. An uncertain exchange stops activation and names the retained recovery
path for inspection. No SQL schema migration is involved. The rewritten database
has a new physical identity (device/inode), so the next boot re-runs
session validation once instead of reusing the original identity receipt.

## Planner statistics maintenance

Shared-state and agent writers maintain SQLite planner statistics once during
each database's 30-minute WAL maintenance pass, after a successful checkpoint. They use
`PRAGMA analysis_limit=1000; PRAGMA optimize=0x10002;` under the existing writer
admission and transaction authority, with no busy wait. SQLite analyzes only
tables with missing or stale statistics, including tables this maintenance
connection has not queried. On supported SQLite versions before 3.46, the cached
native admission version selects bounded `ANALYZE main` because their optimizer
cannot discover all missing or stale statistics. Contention skips that attempt;
later periodic maintenance retries. Checkpoint-only ticks, database admission,
opens, and ordinary writes do not analyze tables. Vacuum continuation units do
not repeat the analysis. Shutdown joins accepted maintenance before native close.

Default periodic WAL maintenance starts 30–60 minutes after each connection opens,
then repeats every 30 minutes. The initial random offset spreads the first
statistics refresh across databases instead of concentrating it after a restart.
Checkpoint-only ticks and explicitly selected maintenance intervals keep their
existing deadlines.

The limit bounds sampling per index, not total work or elapsed time across the
database. Statistics are SQLite-owned, derived data: application records,
retention, and schema versions are unchanged. Updates and rollback require no
migration. Existing read snapshots remain intact. Newly opened readers use the
latest statistics; retained connections can keep older selectivity after later
refreshes until their normal retirement. Periodic agent maintenance covers growth
even when session retention has deleted nothing. Bulk session deletion retains
its separate bounded analysis to refresh estimates after shrinkage. Doctor's
stopped-writer same-version media repair uses the same statistics primitive.
Modern version migrations leave unrelated planner statistics unchanged.

## Historical import evidence

Doctor recognizes historical agent-schema-24 pending inputs with
`recovery_intent_json` and retains that exact nullable text column as archival
evidence. It changes queued rows to interrupted in the migration transaction;
input identities, serialized messages, cancellation state, and recovery envelopes
remain intact. Fresh databases do not acquire the retired column, and runtime
readers never use it to authorize replay. Other unexpected optional-table columns
and different declarations remain incompatible.

Historical image-project snapshots in shared schema 22 become the existing
non-repository `runtimePreparation` shape. The original serialized profile is
retained in `historicalProfileSnapshotJson`; it is evidence, not a second runtime
preparation owner. The conversion preserves environment identities, leases, epochs,
demand, expiry, consumption, and cleanup state. Conflicting or malformed preparation
rolls back rather than silently dropping the environment. Doctor also repairs the
data shape when a previous import already advanced the version markers.

The historical shared-schema-21 placement contract also permits active workers
whose repository preparation never completed. Doctor recognizes that exact table
shape, retains its existing `repository_preparation` column as nullable archival
text, and installs the current placement constraints. Incomplete preparations
become failed with a cleanup diagnostic; identities, rowids, environment references,
owner epochs, generations, claims, indexes, and triggers remain intact. A worker-owned
claim that cannot coexist with the failed state refuses the entire transaction
without advancing either schema marker. Doctor never clears such a claim to make
the row fit. Missing v21 predicate columns are derived from the retained JSON
before version publication. Unrecognized schema differences remain refused.

These imports reuse existing schema versions and maintenance/backup owners.
They do not install retained-disk authority or create new persistence tables.
Archival columns are absent from fresh schemas and follow their existing row
lifetimes; they are never runtime execution authority. The PostgreSQL port
descriptor does not cover these archival columns and refuses them before target
publication, including NULL-only columns. Keep stores with these archival columns
on SQLite; do not
drop their evidence or edit schema markers to force a cross-engine port.
Rollback requires the verified pre-migration backup and matching runtime, not
manual edits to the version markers.

## Troubleshooting

`SQLite read-only worker` failures append `code` and numeric SQLite `errcode` diagnostics when the underlying error supplies valid values, including through a bounded cause chain. Report the full code suffix when investigating a failure. Snapshot and integrity-child timeout errors include the applied budget and source file size; snapshot timeouts report an unknown size if the source stat failed. Integrity-child timeouts also retain `lastObservedPhase`. A generic `disk I/O error` or `SQLITE_IOERR` alone does not prove the disk is full.

Shared-state database admission also preserves native SQLite result codes across worker transport. Lease and managed-worktree provisioning diagnostics retain the underlying storage failure even when acquisition fails before a lease is created.

### A migrated agent remains unavailable with a serialization error

`DataCloneError` or `Cannot serialize catalog.read request field input.env` during
agent preparation indicates a worker request problem, not a failed SQLite
migration. Update OpenClaw and restart the Gateway. Repeating `doctor --fix`
cannot repair a request that contains a non-serializable value. Keep the operation
and field names from the diagnostic when reporting the problem; do not include
environment values or credentials.

### The state database is busy

Lease renewal and release use nonblocking write admission. A contended attempt
leaves retry and failure handling to the lease owner without logging a transaction
lock-wait warning. During a shared-state SQLite worker renewal, each host admission
check has a one-second deadline. A timeout rolls back the renewal and leaves the
last committed expiry in force. Automatic renewals retry while the lease is live.
Ordinary write waits and commit failures retain their diagnostics.

Wait for the other OpenClaw process to finish its database work, then retry the
command. `state-lifecycle` contention normally clears after startup, a write, or
maintenance finishes. `gateway-lifecycle` protects a running Gateway's ownership,
and `state-handles` protects open database connections; those can remain held
while the Gateway runs.

If contention persists, run `openclaw gateway status` with the same profile and
state-directory settings, and check for other OpenClaw processes using that state
directory. Stop the blocking Gateway through its service manager or original
terminal before retrying an operation that needs exclusive access. Prefer plain
status here: `--deep` adds database preflight. Doctor also needs state coordination,
so running it while the lock is held can fail with the same contention.

### Database paths cannot be compared

`Cannot determine whether database paths alias` means OpenClaw could not safely
compare paths that do not yet exist. Check permission to create and remove entries
under the nearest existing parent directory, then retry. Comparisons use bounded
filesystem checks: each missing suffix permits up to 8,192 UTF-16 code units, with
at most 32,768 forward filesystem observations. Simplify unusually long paths if
those limits are exceeded. Incomplete check cleanup never becomes a cached
path-identity result.

<a id="a-mount-probe-times-out-while-opening-a-local-database" />

### A mount check times out while opening a local database

On macOS, native filesystem inspection can confirm APFS after mount enumeration
times out. For a resolved database directory, OpenClaw then keeps WAL enabled
instead of attempting a rollback-mode transition that conflicts with other open
connections. Unknown filesystems, failed native inspection, and aliased paths
retain the conservative rollback policy. The existing rules for network and
cross-VM filesystems, including the refusal to write through SSHFS, still apply.

### A legacy Workshop index prevents shared-state reads

The `legacy-workshop-review-index` error requires `openclaw doctor --fix`.
Ordinary Gateway reads and automatic migration do not enter the legacy catalog
repair path. Healthy reads retain their prepared SQLite queries.

With OpenClaw 2026.9.4, run Doctor before retrying `openclaw update`: the installed
updater checks database integrity before it can launch the target version.

Doctor checks database versions and active owners before repairing the exact
known index. It restores catalog readability before loading dependent config
and plugin state, then continues its normal migration and verification flow.
The maintenance lease check can inspect a newer database without admitting it
for runtime use. Doctor still refuses its newer schema before repair and reports
the schema mismatch; a fresh, unverifiable Gateway owner still blocks maintenance.
After the inspection reader closes, failure to remove its private snapshot warns
and leaves cleanup to the snapshot owner; it does not block maintenance entry.
The readability repair preserves review rows and schema-version markers;
unrecognized damage and newer databases remain refused.

### The shared-state WAL keeps growing

The running Gateway records the result of its existing WAL maintenance pass,
normally every 30 minutes. `openclaw status --deep` and Doctor show a **SQLite
WAL** warning after two consecutive blocked checkpoints, or after one blocked
checkpoint when the WAL exceeds both twice the database size and the existing
64 MiB journal-size limit. Checkpoint errors warn immediately. A later complete
checkpoint clears the warning; a large WAL alone does not mean a checkpoint is
blocked. File-size observation failures are recorded and logged separately from
SQLite's completion result; they do not turn a completed checkpoint into a failure.

Non-quiet checkpoint logs use the same warning threshold, including explicit and
final-close checkpoints; a blocked checkpoint still returns an incomplete result.
Best-effort incremental vacuum quietly skips writer contention before its
transaction starts and retries on the next maintenance pass. Failures after
transaction entry retain their diagnostics.

Periodic maintenance yields before native work so the Gateway event loop can
continue. After yielding, it rechecks the same database owner, physical file,
and captured maintenance authority. Retirement cancels and joins pending work.
SQLite handles writer contention directly with a zero busy timeout; maintenance
does not wait on a separate coordination database. Explicit synchronous
checkpoint and close operations retain their synchronous contract. These changes
require no state migration.

Shared-state retirement, including an agent worker's shared-state borrow, uses a
zero busy timeout for its final checkpoint. Peer readers can keep their snapshot
and WAL without delaying retirement by the normal write timeout. Clean-close proof
still requires a completed checkpoint, native close, and empty journals.

The warning includes observed WAL and database sizes, checkpointed and total WAL
frames, the last observed complete checkpoint, the consecutive blocked count,
the observation time, and up to eight process-local active reader owners when
the blocking connection uses OpenClaw's tracked query helpers. Reader diagnostics
contain only the bounded operation label, main/worker owner kind, optional worker
actor id, age, and idle time; they never include SQL, bindings, or row contents.
SQLite can report `busy=0` for an incomplete PASSIVE checkpoint; fewer checkpointed
frames than total frames still records a blocked checkpoint. An absent reader list
means that the blocker is untracked or belongs to another process, not that no
reader exists.

Shared-state SQLite worker actors retire 30 minutes after their last real
operation, without an intermediate health probe. Retirement closes the native
database borrow before a later request opens a replacement actor. An actor that
returns from an operation with a tracked reader still active fails settlement
and retires immediately. A rare untracked native reader pin can remain until the
normal idle deadline; periodic WAL maintenance and pressure/capacity retirement
retain their existing owners.

At the broker's 64-client limit, new opens can retire an owner-confirmed idle
shared-state client before its normal deadline. Accepted scopes, pending commands,
maintenance clients, and clients from another runtime generation are protected.
Retirement joins native cleanup before admission resumes, and later use reopens
the retired client transparently. If no client is eligible, the capacity refusal
remains; the limit and stored data do not change.

Observations belong to the open database handle in the Gateway process. They
reset when that handle is replaced or the Gateway restarts. Status and Doctor
read the recorded observation through the existing status RPC; they do not run
a checkpoint or open a diagnostic database. Before the first observation, or
when an older Gateway supplies no observations, this warning is absent.

On Linux, periodic WAL maintenance checks the open sidecar identities with
asynchronous filesystem reads before dispatching maintenance. Slow metadata
writeback delays that check without blocking the Gateway event loop. Stopping
maintenance joins the check. A confirmed live sidecar mismatch still terminates
the process without SQLite cleanup, including when shutdown is waiting on the
check. Native close and replacement refuse while inspection is pending; idle eviction
retains its handle and lease until a later retry. Otherwise, a stopped owner
dispatches no further maintenance.

Reclamation workers await maintenance shutdown before settling native close.
A healthy inspection overlap therefore preserves shared runtime validation,
instead of forcing unrelated session reads through integrity re-admission.

If the warning persists, capture `openclaw status --deep` output and restart the
Gateway with `openclaw gateway restart`. Report the captured output
if the warning returns. Do not delete the WAL: it can contain committed data
that has not reached the main database file.

### Doctor reports orphan session windows

If `foreign_key_check` names `session_windows` referencing missing `session_nodes`,
stop the Gateway, run `openclaw doctor --fix`, then restart after repair. Only if
Doctor still cannot repair the offline database, preserve the database and WAL
and restore a verified backup. Doctor uses its existing exclusive maintenance
ownership; a managed Gateway may be stopped and restored, and an independently
running Gateway must release the state before repair can proceed.

For a current-schema agent database, Doctor first preserves a complete WAL-aware
copy in a private `openclaw-session-window-recovery-*` directory beside the database.
It then removes only windows whose referenced node is absent, with their dependent
transcript records and search entries. Windows belonging to existing nodes remain
unchanged. The report includes the backup path and removed-window count.

If an upgrade also needs a schema migration, Doctor runs this repair when an
orphan blocks its pre-migration backup, then retries the complete backup and its
integrity checks before allowing the migration to proceed.

The repair refuses unrelated foreign-key violations, checks integrity before
commit, and rolls back deletion if repair fails. Keep the backup private: it
contains the original orphan windows and any history they owned. No schema change
is required, and this repair does not identify the writer that created the orphans.

Fresh agent database admission re-verifies a cached integrity refusal in the
native verifier process. A clean result clears the old process-local refusal so a repaired database
does not remain blocked. Healthy admissions do not run this recovery check. This does
not clear startup ownership refusals or newer-schema errors, and Doctor retains
its exclusive maintenance requirements.

### Doctor reports orphan task delivery rows

If `foreign_key_check` names `task_delivery_state` referencing `task_runs`,
stop the Gateway and run `openclaw doctor --fix`. Doctor can recover this known
relation when the database is structurally intact and has no unrelated
foreign-key violations or unrecognized delivery-table schema or triggers.

Before removing any orphan rows, Doctor preserves a complete WAL-aware database
copy and a lossless row export in a private `openclaw-task-delivery-recovery-*`
directory beside the shared database. Its report names that directory. It contains:

- `database.sqlite`: the pre-repair database, including the orphan rows.
- `orphan-rows.jsonl`: the original delivery payload, with SQLite integers encoded
  as decimal strings to avoid precision loss.
- `manifest.json`: file hashes, row count, and preservation metadata.

Doctor removes only delivery rows whose task no longer exists, within the existing
repair transaction, and requires clean integrity and foreign-key checks before
commit. It does not fabricate tasks or replay deliveries. If preservation or a
later repair step fails, row removal rolls back and any recovery artifacts remain.
A manifest proves preservation, not that the repair committed; rerun Doctor to
verify completion.

Keep these files private: they can contain delivery destinations and other user
data. Retain them until the updated Gateway is verified and any needed payload
has been recovered. Do not overwrite newer runtime state with this original
copy. This recovery does not establish which writer created the orphan rows.

### Workboard orphaned card rows

With the Gateway stopped and Workboard enabled, `openclaw doctor --fix` backs up
the Workboard SQLite database (including committed WAL data), then removes only
supported child rows whose card is missing. Doctor prints the private backup path
and refuses repair if the database also has unrelated foreign-key violations.

### Why you cannot go back after updating to 2026.7.2

Every release through `v2026.7.1` used agent schema 1 and state schema 1. The 2026.7.2 release train (starting with `v2026.7.2-beta.1`) migrates your databases forward on first start. That migration is one-way: the data is rewritten into the newer schema, and installing an older OpenClaw afterwards does not undo it. The older build refuses to start with a `newer schema version` error that names the build that owns the database.

Some older packages omit schema metadata. The updater recognizes the schema-1
contract for plain 2026 stable releases through `2026.7.1` and checks it before
activation, including when updating from a local package tarball. An incompatible
target is refused while the current installation remains in place.

Downgrading the binary never downgrades the data. Use the managed recovery path
or restore the verified pre-update backup with its matching release. Retain
migration recovery originals until you have verified the upgrade; they do not
replace a complete backup. See [Downgrade](/install/updating#downgrade).

### The Gateway refuses to start with a newer schema version error

A newer OpenClaw build wrote your databases, and the running build is older. The error names the refusing install — release version, commit, and install root — plus the schema it supports and the schema it found.

Act on the install root, not the version. One release version string spans many `main` commits, schema levels, and same-version schema shapes, so two installs can both call themselves `2026.7.2` and still disagree about a database. A prerelease version may not exist on the `latest` npm tag at all: check `npm view openclaw dist-tags` before reinstalling, because the tag carrying the schema you need may be `beta`, and reinstalling from `latest` can move you further away.

When a Gateway runs from a linked source checkout, its status and schema-refusal diagnostics report the commit captured when `dist/` was built, not the checkout's current Git HEAD. If that build identity is unknown, rebuild the checkout (`pnpm build`) before concluding the version is wrong.

Open the database with a build that supports its schema, or point the older build at a separate `OPENCLAW_STATE_DIR`. Do not edit the database to silence the error.

Doctor, Gateway startup, update status, and offline `database preflight` prioritize
this version refusal even when the older build cannot read the newer catalog.
Install a compatible newer build, or restore the backup matching the older build;
`doctor --fix` cannot repair a newer schema. These refusals leave the database and
its SQLite sidecars unchanged, including during `update status --json`.

On macOS, `openclaw doctor --fix` also checks the running Gateway LaunchAgent.
If it uses the same profile, config file and state database, the refusal ends
with the exact command for the Gateway's own CLI, for example
`Run: /path/to/node /path/to/openclaw.mjs doctor --fix`. Doctor does not run
that CLI. If any of these checks fails, the refusal is unchanged.

Config reads also save health fingerprints to this database. If that write fails,
`Config health-state write failed` reports the first failure for that database
in the current process. Repeated identical failures are suppressed while writes
continue to be attempted. A different error, or a failure after a successful
health-state write, is reported again. Suppressing duplicates does not resolve
the underlying database error.

### A database is quarantined after integrity verification failed

A recorded corruption refusal makes opens fail fast instead of rescanning. Restore the database from a backup or repair it, then run `openclaw doctor --fix` to clear the quarantine record. Doctor reports an explicit error if the quarantine record itself cannot be cleared; rerun it until it reports clean.

### Client credentials are preserved before replacement

`client/credentials.sqlite` holds this host's private device identities and native
client tokens. If it fails SQLite integrity verification, credential-backed requests
are refused with an actionable repair message instead of repeating the raw integrity
error on every request. `openclaw doctor --fix` inspects the file read-only first.
With explicit repair approval (`--fix --yes`, or the interactive repair prompt),
Doctor moves the complete file set aside with a `.corrupt-<timestamp>` suffix,
writes a `.diagnostic.json` record beside it, and creates a fresh local store
bound to the existing shared database. The damaged bytes are never deleted or
edited.

Replacement creates new local identities, so clients on this host must pair again.
Pairing records for remote devices remain in the shared database. To roll back,
stop the Gateway, remove the replacement store, and rename the preserved files
back to their original names; the replacement's receipt is in the new store, not
in the preserved file. Without repair approval, Doctor leaves the damaged file
unchanged and reports the path and recovery command.

If an agent database cannot be repaired by `doctor --fix`, stop the Gateway, back up
the database and its SQLite sidecars, and run
`openclaw doctor --session-sqlite recover --session-sqlite-agent <id>` against the
same state/config. Recovery repairs supported index corruption or preserves the
damaged file set with a `.corrupt-<timestamp>` suffix. Restore a verified backup if
you need the previous sessions. See [SQLite maintenance](/cli/doctor/sqlite-maintenance).

Media migration uses the schema admission integrity check first. Healthy agent
databases do not repeat that full-file scan inside an immediate repair transaction.
A proven integrity failure still invokes Doctor's preserving index repair before
retrying admission. Startup diagnostics label schema admission, index repair, and
quarantine cleanup separately; stored data, schema versions, and update recovery
semantics are unchanged.

For shared-state or per-agent index-only corruption, `openclaw doctor --fix` is
the supported repair. Doctor requires every `integrity_check` finding to name missing,
non-unique, or incorrectly counted index entries, verifies the table data without
using the damaged indexes, and preserves the damaged database in an
`openclaw-index-recovery-*` directory beside it before running `REINDEX`.
It prints the backup path and a warning naming every rebuilt index, then requires
clean integrity and foreign-key checks before clearing quarantine. Table rows
are preserved. Page or b-tree damage, unreadable table data, and other integrity
failures remain a refusal: preserve the database and its WAL, then restore a
verified backup or use SQLite recovery. Runtime and startup never perform this
repair automatically.

FTS5-only `malformed inverted index` findings on canonical agent search tables
are also repairable. A Node upgrade or downgrade can change SQLite's `unicode61`
tokenization (for example, U+FFFE in SQLite 3.54), leaving intact content with an
incompatible derived index. Doctor preserves a backup and rebuilds only the
affected, schema-validated FTS tables in one
transaction. It verifies integrity and foreign keys before clearing quarantine;
session recovery uses this same repair instead of moving the database aside.
Unknown or changed FTS definitions and findings mixed with structural damage
are not eligible for this repair.

When required schema or index repair keeps Gateway startup in foreground
verification, startup makes one automatic FTS repair attempt per database per
process if every finding names a canonical, schema-validated FTS table. Under
exclusive writer custody, it uses the same pre-repair backup and transactional
rebuild as Doctor, then requires clean integrity and foreign-key checks before
admission. One warning names the agent, affected tables and row counts, SQLite
version, and backup. Status and Doctor retain this startup outcome. A failed backup
or rebuild, live foreign writer, unknown FTS definition, or mixed damage keeps the
database quarantined with the precise Doctor command.

An exact current schema takes bounded startup admission. Its later background
check treats malformed FTS indexes as corruption: it quarantines the database and
directs the operator to Doctor without rebuilding indexes or changing content.
Header and schema checks cannot recognize a tokenizer mismatch, and automatic
repair cannot borrow the exclusive pre-admission custody after runtime writes
have begun. Ordinary runtime opens do not attempt this repair. Stop the Gateway and run
`openclaw doctor --fix` with the Node version that will run the Gateway, then
restart it. Switching SQLite versions again may require another rebuild,
without changing stored content or the database schema.

Update rehearsal snapshots and update database backups do not repair these
indexes. When every finding names a canonical, schema-validated FTS table, they
copy the database unchanged. Rebuild through startup's required repair path or
offline Doctor under the runtime that will serve the database: a check under the
target SQLite can flag an index the previous runtime reads correctly. Such a
check is not recorded as a full verification.

<a id="downgrades-are-unsupported" />

<a id="example-state-schema-13-to-12" />
<a id="example-state-schema-12-to-11" />
<a id="example-state-schema-11-to-10" />
<a id="example-state-schema-10-to-9" />
<a id="example-state-schema-9-to-8" />
<a id="example-state-schema-7-to-6" />
<a id="example-agent-schema-17-to-16" />

## Downgrade recovery

Do not reverse migrations with SQL or lower `PRAGMA user_version`,
`schema_meta.schema_version`, or the config writer stamp. Those markers describe
persistent formats; editing them does not restore the older data contract.

Follow [Downgrade](/install/updating#downgrade) for the managed rollback path,
retained-originals limits, and restoring a verified pre-update backup. A complete
recovery point includes the matching package, config, shared state, and every
agent database. Keep writers stopped while activating restored state.

### Client credential cutover rollback

Before shared state schema 29, client private identities, cached tokens, and
native socket material live in the shared database. An automatic rollback to
that format restores the pre-upgrade shared database with those tables intact.
The older app ignores `client/credentials.sqlite`; do not copy its newer rows
back manually. Credentials issued between upgrade and rollback are lost and
affected clients must pair again.

On the next upgrade, Doctor checks the local migration receipt against the
restored shared source and rebuilds stale local credentials from that source.
A partial `copied` receipt never permits normal client access. Updated native
clients refuse a replaced shared source until the matching Doctor repairs the
binding. Older native clients refuse retired shared credential tables; update
the app instead of lowering schema markers. PostgreSQL recovery also restores
the local family captured by its engine-aware driver. Ordinary exported backups
omit the native socket secret and initialize it again on restore.

An independent native credential source is copied without changing its database,
permissions, journals, or directory contents. It receives no retirement marker,
so the old app can still read it after rollback. The local copy records the source
identity and content hash: an unchanged source preserves refreshed local tokens,
while a changed or restored source rebuilds the copy. Consumed legacy JSON claims
survive that rebuild, preventing revoked credentials from being reimported.
WAL-mode independent sources require the previous release's export or restore
workflow; the importer refuses them before opening SQLite rather than changing
their shared-memory files or ignoring committed WAL data.

### Example: state schema 21 to 20

Schema 21 derives meeting-transcript selectors and bounded delivery-retention
columns from canonical JSON. A schema-20 writer can change that JSON without
updating the derived columns, so package-only downgrade is unsafe and older
builds refuse the migrated database.

Stop writers and restore the verified pre-migration backup together with its
matching build. Keep the migrated database separately until recovery is verified;
restoring the backup loses captures and delivery-state changes recorded after
that backup and does not undo messages already sent. Never lower schema markers,
drop the new columns, or copy individual tables between the two databases.
