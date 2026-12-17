---
summary: "OpenClaw database locations, schema versions, integrity checks, and downgrade recovery"
read_when:
  - Diagnosing a newer database schema error
  - Checking database compatibility before an update or downgrade
  - Proposing a SQLite or persistent-store change
  - Preparing storage operations for another database backend
  - Recovering a database for an older OpenClaw release
title: "Database schemas"
---

OpenClaw stores control-plane state in the shared state database and agent data in one database per agent. SQLite is the default; shared state and agent stores also support the [PostgreSQL engine](/reference/database-engines). SQLite schema migrations run forward when a database opens. Doctor supports owner-supplied consecutive forward migrations for PostgreSQL state and agent schemas, with exact predecessor backups. Older OpenClaw builds refuse databases written by a newer schema.

Linux [durable background exec](/gateway/background-process) stores its restart
ownership facts in the first-use `durable_background_processes` shared-state table.
See [durable process storage](/reference/database-schemas/layout#durable-background-processes)
for fields, retention, and upgrade behavior.

For runtime contributors, start with
[database access in workers](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/worker-access.md): execution
owners, admission once per load, scoped write receipts, memory-only final
authority guards, and session actors. The
[migration inventory](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/worker-access-inventory.md)
records remaining main-thread call sites and the ratchet that prevents growth.

PostgreSQL shared-state generation requires PostgreSQL 16+, preserves lazy feature
fragments, and keeps engine schema versions in lockstep. See
[shared-state schema generation](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/storage-changes.md#shared-state-postgresql-schema-generation)
for catalog equivalence and the portable v22 identity columns.

The Gateway process owns shared and agent databases and their state. Local client
private identities, token caches, and native socket secrets have a separate owner
at `<resolved-client-root>/client/credentials.sqlite`, even with a PostgreSQL or
remote Gateway. The active native app routes authenticated requests to bounded local operations;
app-absent clients acquire exclusive local custody for each operation. See
[local client credentials](/reference/database-schemas/versioning#local-client-credentials).
Its workers and native handles share that ownership. Committed write receipts
invalidate in-process row caches before their next use; a cache without complete
writer coverage must use a direct read instead. Runtime reads do not probe foreign
commits with `PRAGMA data_version`, version observations, or foreign-observation
scopes. SQLite statements outside an open read transaction already see committed
data. A single-statement read needs no explicit transaction; multi-statement reads
keep a transaction when their results require one consistent snapshot.
CLI, Doctor, cron, and plugin child processes must route mutations through the
Gateway or acquire exclusive ownership while it is stopped. First admission,
migration, repair, and final live-authority checks retain their existing owners.

Admitted updater mutation guards read current recovery rows directly rather than
starting a synchronous snapshot subprocess for every effect. Explicit
artifact-preserving inspection still uses private snapshots. Initial recovery
admission, finalization checks, executor authority, and refusal of newly committed
recovery remain unchanged; no recovery decision is cached across an await.

Before Doctor's pre-repair capture admits live SQLite reads, maintenance reuses
the source content revision while the database, WAL, and journal file identities,
sizes, and nanosecond modification/change timestamps remain unchanged. Capture
checks still evaluate current custody, quarantine, and update admission each time;
the final metadata observation invalidates cached rows even when a write happens
during revision selection. Changed source files require a fresh revision and ledger read. Backup ordering,
stored bytes, schemas, and rollback behavior are unchanged.

Agent deletion status is loaded on first admission and retained per agent in the
physical shared database's process-owned facts. Journal writers publish pending,
completed, and removed status at commit through the existing worker fact transport;
rollback preserves the previous status. Session admission reuses this fact and the
deletion owner's queue closure instead of reading the journal on every turn.
Unrelated first-use feature tables do not invalidate these per-agent row facts or
cancel admitted runs. Journal changes and database retirement still revoke authority.
Synchronous runtime guards reuse the same committed fact rather than copying the
shared database for each check. Guards inside a native transaction still read
that transaction's current journal, including its uncommitted changes.
Restart loads persisted tombstones again. Destructive cleanup retains its current
journal-authority checks; schema, retention, and update behavior are unchanged.

Once Gateway startup holds exclusive state ownership, it inspects the previous
Gateway lease directly in a read-only worker instead of copying the shared
database. Fresh or unverifiable owners still prevent startup; Doctor's schema
repair admission keeps its private snapshot on SQLite. PostgreSQL maintenance
inspects the lease through an admitted state reader without a file snapshot.
Synchronous CLI startup diagnostics also read the current lease directly when
the exact SQLite database has a verified live owner. This bounded read does not
copy the database. Ordinary artifact-preserving shared-state inspection also
reads directly and read-only when that database has a verified live owner;
offline inspection retains private copies to avoid creating or changing sidecars.
After Doctor's backup boundary admits native maintenance reads, its checks reuse
that held custody and read shared state directly, including legacy-state discovery
and transcript inspection. Pre-admission inspection and recovery retain private copies.
Admitted in-process readers reuse the owner's published path custody without
filesystem identity polling. Owner loss, release, and maintenance clear that fact;
CLI and worker readers without local custody still verify the persisted owner.
Outside admitted maintenance, explicit frozen inspection scopes, including `openclaw update status`, and Doctor's
schema repair admission still use private snapshots.

Borrowed worker transactions obtain their initial host grant before `BEGIN
IMMEDIATE`; writes with domain or publication facts still revalidate those facts
at commit. Transcript-index preflight and sweep instead admit one bounded derived
maintenance effect before attempting a nonblocking `BEGIN IMMEDIATE`. They reread
all source rows inside that transaction and make no host requests while holding
the writer lock. Contention returns pending work to the existing yielding drain,
which obtains fresh grants on its next attempt. The final grant linearizes this
internal maintenance against subsequent revocation; it is never retained across
asynchronous work or a lock wait. Schemas, stored formats, retention, permissions,
and update behavior are unchanged.

Update-history workers bound commit-admission waits to one second. On timeout,
the transaction rolls back before the same worker command retries, preserving
FIFO ordering and rereading the current rows. Fresh admission waits outside
`BEGIN IMMEDIATE`, leaving the serving Gateway's writer free while the updater
host is busy. Authority refusals and uncertain rollback outcomes are not retried;
required update and recovery records retain their existing durability.

Channel-identity writes use the same one-second admission budget at transaction
entry and commit, with at most three attempts. Entry admission waits before
`BEGIN`; a commit timeout rolls back before retrying with fresh authority and
current rows. Exhaustion names the failed operation and directs the operator to
`openclaw gateway status --deep` before retrying. Final commit authorization stays
inside the transaction until the remaining authority owners can transfer their checks.

Database-fact readers do not contact the host inside a transaction. Missing writer
registrations or unpublished facts remain unknown until the transaction closes;
schema readers retain their conservative snapshot validation. The next read
outside the transaction can refresh those facts through the existing owner.

Native SQLite initialization reads the loaded library's version and extension
capability in one query before admitting real state databases. Auth-profile
readers install their lock-wait timeout at connection open.
Before Gateway runtime history is read, the schema owner migrates a captured
canonical database containing only recognized native bootstrap tables. It copies
the credentials into the local store before retiring their shared tables.
Independent native sources remain unchanged; ordinary startup does not repair
historical installations without migration custody.
Quarantine decision readers and writers set their existing lock-wait timeout at connection
open. The quarantine store's format and each target's decision are loaded once
per physical store. Record and clear operations publish the committed decision
through the existing in-process admission facts, including absence, so ordinary
guards do not repeat the durable lookup. Explicit Doctor inspection reads disk,
and recorded refusals still validate their file generation. Quarantine rows retain
their pathname scope, and aliases still share physical format, schema, and integrity facts.
The persisted schema, WAL safety, and recovery behavior are unchanged.

Agent database opens apply private file and directory modes. Warm reads and writes
reuse the open connection without inspecting or repairing those modes again;
permission drift is repaired on the next open or by explicit maintenance. Retained
operations also reuse their admitted file identity. A replacement after admission
does not redirect that operation to the replacement file; the next admission or
open detects it through the database lifecycle owner. Commit authority checks and
Doctor's explicit verification remain in place.

Fresh agent databases install the current canonical schema directly, without
running legacy migration discovery or repairing indexes that were just created.
The schema owner reads ownership and version inside the write transaction, so
concurrent initializers cannot replace another agent's claim while waiting for the lock.
After the creation transaction commits, the schema owner publishes the admitted
catalog and canonical-validation facts for later opens and workers. Tracked DDL
and rollback still invalidate those facts; existing databases retain their first
admission and migration checks. Connection lock timeouts are assigned through
the shared per-handle owner so repeated setup does not repeat the PRAGMA.
Schemas, stored bytes, and upgrade or downgrade behavior are unchanged.

Chat input actors reuse their native owner’s admitted physical identity and
canonical location, without queuing another writer reservation just to acquire
the actor. Cold owners still prepare their database identity first. Captured
session reads constrain the same physical file; actual input writes retain FIFO
admission and current authority checks.

Managed writes publish committed facts before their public observers. Private
receipts distinguish explicit absence from incomplete coverage and preserve known
commits independently of reply delivery. See
[committed facts and completeness](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/worker-access.md#committed-facts-and-completeness)
for ordering, rollback, and the writer families that still retain native guards.

SQLite format, schema-version, required-index, and table-existence validation
runs once per physical database per process load. Startup and runtime opens
never run integrity scans. A regular
`<database>.seal` file can carry admitted facts across clean restarts: the owner
writes it after a successful `TRUNCATE` checkpoint and native close, and unlinks
it before the next write. Startup reuses it only when its checksum, schema
identity, device, inode, stable birthtime, size, and nanosecond modification time
match, journals are absent or empty, and full verification is at most seven days
old. A hit skips startup snapshot, readiness, and schema inspection. The plain
checksum-protected write needs no rename or fsync protocol; an incomplete or
rejected seal falls back to bounded schema admission, and integrity
verification waits for Doctor or `openclaw doctor --full-integrity-check`.

Admitted physical facts are shared with all workers and handles for the process
lifetime. Final close retires row caches, write receipts, and pathname bindings;
explicitly process-lived schema and quarantine facts remain with the
physical file descriptor. Reopen reuses them without validation SQL after identifying
the file. A clean-close seal carries validated facts across process restarts.
File identity uses volume, inode, and stable
birthtime captured once with `fstat` on the retained admission descriptor, not SQL.
Admission lookups and established borrowers reuse those shared facts without
checking the pathname again. Shared-state handle lookups, including lease storage
preparation, do not enter a schema read scope. Actual cached reads retain their
schema and row-revision admission. Native open and reopen still identify replacement
files, and creation witnesses retain their physical file check. A replaced or
restored file needs fresh admission. Migration and repair owners validate their
changes and publish new facts after successful DDL settlement. Doctor
migrations and repairs run quick integrity with full checks of affected tables;
automatic callers (Gateway startup, systemd activation, and update admission)
run no integrity scan. Explicit verification and recovery retain full checks,
and observed corruption still revokes admission.
Silent corruption with unchanged metadata is outside the seal's guarantee and
is caught by normal SQLite access or the next explicit verification. See
[clean-close seal and integrity checks](/reference/database-schemas/integrity-and-recovery#integrity-checks)
for the crash argument, verification interval, and maintenance behavior.

Shared-state and agent read-only connections reuse bounded prepared statements
under their native connection lifecycle. Prepared-statement reuse alone does not
retain query results. Schema-fact lookups use the process's admitted facts without
SQL. Writer receipts invalidate cached row results across connections without
querying `data_version`, `schema_version`, `user_version`, or the catalog again.
Current-row authority checks remain at their effect boundaries. Cached rows inside
an active SQLite snapshot use that snapshot's identity and the connection's local
mutation revision. They never carry a current committed-write revision or become
reusable after the snapshot ends. Autocommit caches use the owning writer's receipts.
Closing a connection clears its prepared statements and row caches. Confirmed close
retains the physical database's completed validation facts for later opens in the
same process. Explicit retirement closes the host identity descriptor only after
all sibling native handles have drained, preserving their POSIX locks.

Shared-state commands, including sandbox registry reads, load their registered domain directly. The remaining command
runtime loads only when an operation needs it, so workers serving registered
operations alone do not retain unrelated command modules. Preparation still
finishes before synchronous database execution; writer admission and receipts
stay with their existing owners.

The shared-state reader pool keeps its first worker warm for the normal handle
idle timeout. Surplus readers initially retire after 30 seconds idle and restart on demand.
When demand returns within five minutes of that retirement, one replacement
reader stays warm for up to 90 idle seconds to avoid repeated startup work.
Retirement uses the pool's existing task and native-resource settlement so an
active read or retained lease is not interrupted.

On Linux, transcript and shared-state SQLite readers sample `/proc/thread-self/io` at entry
and completion. An operation that incurs at least 64 MiB of kernel-accounted
storage reads emits one `heavy SQLite reader operation` warning through the
existing logger, including `operation`, `readBytes`, `elapsedMs`, and worker IDs.
`workerScript` names the bundled script, and Linux `nativeThreadId`, when available,
matches the task under `/proc/<pid>/task/`; Node's `threadId` is a separate identity.
The context retains the last transaction's existing session/row diagnostics,
the outer `readerOperation`, and the agent ID for transcript workers. Nested
owners share the outer measurement rather than counting the bytes twice.
These are physical reads charged to the executing thread across the whole
operation (including preparation), not logical SQLite bytes or per-file totals;
page-cache hits contribute zero. Completed and failed operations are measured;
a forcibly terminated worker cannot report its unfinished operation. Missing
procfs accounting and non-Linux platforms leave diagnostics unchanged. No
configuration, persistent counters, or background summary timer is added.

If a shared-state writer worker is lost, its logical leases retire even while
idle. Retirement joins dispatched commands but does not wait for external
callback bodies, allowing agent lease cleanup to reach its existing recovery
path. An uncertain write remains `outcome-unknown`; recovery never replays it or
claims that it rolled back.

Durable usage refreshes publish rollups in bounded transactions instead of one
writer request per transcript. A batch flushes after 50 transcripts, 1 MiB of
prepared payload, or one second of scanning, checked between whole transcripts;
one large transcript may exceed the byte or time limit. Refresh completion always
flushes the remaining batch. Fresh checkpoints remain untouched, and a failed or
canceled scan leaves uncommitted derived totals for the next refresh. Persisted
rollups, partitions, schemas, and report totals keep their existing format.

Transcript history and search lanes use the same 30-second surplus timeout and
90-second warm timeout for one recurring burst worker. Each lane keeps one worker
until its existing five-minute idle retirement, which waits for logical reader
leases to be released. Surplus
retirement preserves those leases and waits for active tasks; a later concurrent
read starts another worker on demand.

Canonical auth reads pass a compact projection of the live owner's schema facts
(user version and the two auth table classifications) to the isolated child. The
child reads current credential rows through its bounded native reader pool without
repeating connection setup or schema admission on each request. Retained readers
are bound to the request's admitted physical identity; the parent joins child
cleanup before database deletion. Cold, snapshot, and artifact-preserving reads
still admit their own database; owner DDL invalidates the next projection, and a
replacement physical file cannot borrow the previous file's reader or facts.

Synchronous plugin discovery inside workers likewise borrows the existing
shared-state reader pool. Each pass reads current rows, while the native reader
and its admission survive until worker cleanup or idle expiry. Main-thread
one-shot reads and artifact-preserving snapshots keep their scoped lifetimes.

Worker dispatch carries snapshots prepared by the admission owner when it publishes
facts or writer custody. Unchanged requests reuse the registry revision without
scanning every database or rebuilding fact maps. Shared revocation cells still
invalidate transferred facts immediately; retirement removes the published snapshot.
This changes no schema, stored bytes, or update behavior.

Shared-state content-version checks reuse the physical database's admitted version
facts across open handles and workers. Ordinary commits, transactions, and closing
one of several connections do not force another marker read. The migration owner publishes replacement
facts with its committed schema. Observed DDL without replacement facts expires
the content-version admission: an unchanged catalog shape does not prove that the
`config_machine_state` marker survived. The next owner lookup validates it once,
and later opens reuse the result. A historical snapshot keeps its own marker facts;
publication requires a positive match with the current committed admission. Each
caller still applies its published-version floor. Schema versions, stored bytes,
and upgrade or downgrade behavior are unchanged.

New agent readers reuse the process's schema admission. Shared-state worker reads
consume writer-invalidated cache facts or current rows without a freshness probe.
Point transcript statistics, mutation clocks, pending-archive checks, and
hot/cold watermarks use a single statement's snapshot; composite reads retain
their read transaction, and hot transcript reads reuse an existing transaction
without a nested savepoint. Yielding write admission restores its temporary busy
timeout once, immediately after acquiring the write transaction, and carries an
inherited lock deadline without rereading the connection's timeout. FIFO,
lock-wait budgets, schemas, stored data, and update behavior are unchanged.

Activity-summary batches read metadata, ancestry, and bounded messages in one
native snapshot. Transcript appends fold an existing window's recency into their
final mutation-watermark write; rejected duplicates still record attempt recency.
Connections retain their owner-set busy timeout and skip unchanged assignments.
The audit writer retains the earliest expiry and skips empty pruning until it is
due, invalidating that fact on rollback or maintenance. Audit retention, transcript
timestamp semantics, schemas, and update behavior are unchanged.

The admitted catalog includes index names and trigger definitions alongside tables.
Stored-session validation consumes these definitions without another catalog scan.
First required-index admission shares the schema contract reader's batched metadata snapshot
instead of querying each table and index separately. Shadowed PRAGMA names retain
native inspection during that validation. Authorization, initial drift detection,
transactional repair, and integrity checks remain with their existing owners.
First-use schema owners skip additive DDL only when all their tables and indexes
are present in the published facts. Missing objects use the existing installation
transaction, which publishes the new schema facts on commit; rollback cannot
publish a schema that did not commit. Admission publications use the active
connection’s transaction state and the store’s shared publication anchor, so
PostgreSQL transactions also defer facts until commit and discard them on rollback.
Ordinary connection replacement and data
commits do not repeat schema validation. Schemas, stored bytes, and update behavior
are unchanged.

Audit lifecycle bindings, node-worker launch companions, worker placement moves,
skill-library and worker-environment preparation, goal receipts, Board preparation,
and memory origin/provenance preparation reuse these admitted objects even on
their first use of a warm connection. Redundant DDL would revoke retained profile
authority, so an existing table is not recreated just to prepare a store. Retired
memory triggers are removed only when present; imported memory rows still receive
their existing provenance backfill. Private update and Windows workspace lease
owners likewise create their table only when missing. No schema version, stored
shape, upgrade, or downgrade behavior changes.

Shared-state bootstrap checks native table options once after installing the
canonical schema. When every ordinary table is already STRICT, it skips legacy
STRICT rebuild planning and duplicate schema installation. Existing non-STRICT
tables still use the transactional migration, and final canonical table and index
validation remains mandatory. Doctor's explicit repair and version refusal are
unchanged; this changes no stored format or upgrade/downgrade contract.

Admitted schema facts survive data-only transaction settlement. Committed write
receipts invalidate cached row facts. A settled write releases its receipt fence
even when an independent read cursor remains open on the same connection. Active
write cursors and explicit transactions retain their fence until settlement.
Rejected writer discovery leaves no native mutation depth behind, so a later
committed write still invalidates cached rows.
This changes no schema, stored data, or update behavior. Transaction-local views of
schema facts end with their SQLite snapshot; the next transaction consumes the
process's published facts without repeating validation.

Progress-card writes reuse the transaction's admitted table facts. The schema owner creates the lazy table only when it is absent and publishes the committed facts for every handle and worker. A rolled-back installation remains absent until the next normal installation transaction. Stored cards, revision tombstones, schema versions, and upgrade or downgrade behavior are unchanged.

The agent-database execution owner retains up to four idle physical-agent executors in least-recently-used order. Borrowing an executor refreshes its independent idle timeout (30 minutes in the Gateway, 30 seconds in CLI processes so Doctor maintenance is not left waiting on an idle lease); a fifth idle executor evicts the least recently used one. Configuration changes to the agent roster or storage paths leave existing executors to expire normally. Already-admitted work retains its original physical store; new requests resolve the current configuration. Explicit database closure and Gateway shutdown still revoke and drain the existing lifecycle resources. This changes no schema, stored bytes, or update behavior.

Creating an agent database at an admitted absent path revokes the previous file's
retained validation before worker preparation. A recreated file cannot borrow that
proof even if Linux reuses its inode. Ordinary reopen still reuses live proof,
and fresh stores keep their session certification. Receipt identifiers survive
worker transfers so alias publication revokes superseded proof while preserving
acknowledged copies. Later revocation still refuses publication. Schemas, stored
bytes, and update behavior are unchanged.

Retaining an already-open agent handle holds its lifetime without querying SQLite. Writer receipts invalidate its cached row facts; schema facts come from process-wide admission. Session readiness invalidates its clean-store decision when the owning writer changes the store.

The agent ID and role in `schema_meta` describe the physical store's fixed schema
owner. Creation and migration validate and publish these facts for every handle
and worker; ordinary commits do not require another ownership-metadata read.
Observed DDL without owner-published replacement metadata expires that admission,
even when the recreated table has the same definition: its primary row must be
validated once by the next owner lookup. Historical metadata stays with its
snapshot until positively matched to current committed admission. External row
edits do not reassign an admitted store. Live session permissions, lease ownership,
and caller authority retain their current-row checks. Dynamic authorizers retain
native metadata reads. This changes no schema, stored bytes, or update behavior.

Registry discovery reuses successful migration checks for the admitted schema
generation. The minute retention sweep reads deletion history in a worker and
shares one matcher across its agent stores; live deletion status and lifecycle
commit guards still apply. Cron registry retention validates the complete listing
in its reader worker and returns only cron-run entries to the Gateway; ordinary
session metadata stays in the worker. Legacy watch-marker discovery uses an indexed prefix
range. Retention continues as rows age, even without writes; schema, upgrade, and
retention policies are unchanged.

Session row-facts reads reuse an admitted continuation's existing transaction
instead of nesting a savepoint. Reads without an active transaction still open
one so entry metadata, board presence, and transcript watermarks share a snapshot.
Board presence travels in the exact-entry query, including its single-key error
fallback, instead of a separate Board read.

Placement projections read placement, move, pending-result, journal, and environment
facts in one statement per bounded batch. Batches share the existing read
transaction; journal and result-claim checks consume those same snapshot facts.
Optional columns come from admitted schema facts and refresh with that owner.

Placement retirement checks the inventory once at startup, then checks only IDs
changed by placement receipts or session identity mutations. Clean idle passes
perform no retirement reads. Unknown evidence and failed cleanup remain pending
for the existing minute sweep. Config, store topology, and uncertain session
storage publications request a fresh inventory scan. Retirement predicates and
remote environment teardown keep their existing authority checks.

Skills discovery shares installed-plugin inventory facts across the workspaces in
one worker scan. Each new scan starts with a fresh plugin cache, so installed
plugin changes remain visible without rereading the same index for every agent.

Shared-state read operations retain their admission revision through their
synchronous domain read. ACP metadata reuses at most 128 rows per connection
under that revision; writer receipts, schema changes, and close
invalidate reuse. Transactions and pinned or authorizer-controlled reads still
query SQLite. Supplied shared-state writers reuse their selected handle and check
ownership after `BEGIN`, without a duplicate pre-transaction row read or schema
validation.
Stored bytes, schemas, permissions, and update behavior are unchanged.

Exact entry and participant readers retain their last result at the admitted
connection revision. Repeated reads reuse those facts until an owning writer's
receipt, rollback, schema change, or connection retirement invalidates them.
Session revision guards and maintenance snapshots retain their mutation and
snapshot predicates; transaction entry, rollback, and settlement retain their
existing invalidation without foreign-commit probing.
No schema, stored bytes, permissions, or update behavior change.
Returned entries and participant identities remain caller-owned. Transcript
watermark reads select the hot generation and the retained cold or hot sequence
in one statement; hot-only readers keep their existing meaning. These query
changes preserve schemas, stored bytes, live authority, and update behavior.

Display-history readers resolve selected activity anchors by session and event ID,
retaining the sequence fence inside the same read snapshot. These point lookups
use the existing primary key and require no schema or data migration.

Session entry writes batch their saved snapshot fields in one upsert, preserving
per-field revision triggers and rollback.

Entry replacement snapshots carry the transcript watermark alongside the existing
window facts. Metadata writers return that token with their entry postimage;
a transcript mutation in the same transaction supplies its newer committed token.
Publication does not scan the transcript again. Exact message rewrites likewise
return the generation minted by their writer. Detached edits still compare their
prepared payload with the current row before writing. Schemas, stored bytes,
retention, permissions, and update behavior are unchanged.

Primary-session key policy, external-supervision ownership, and the machine-owned
TTS preference path are loaded once for the physical database and shared across
handles and workers. Their owning writers publish committed replacements;
unrelated writes do not invalidate these facts. The Gateway owns runtime writes.
Other processes must use that owner or run while it is stopped, except established
updater handoff, restart-sentinel, and update-finalization writers, which retain their
own lifecycle fences. Ownership claims require exclusive offline custody. Explicit
ownership inspection and Doctor still read the database, and live lifecycle and lease checks
remain at effect boundaries. Cached policy facts do not grant database admission
or continuation authority. Main-key writer publications carry a host revision, so
workers can retain an absent publication without polling after unrelated writes.
Nested workers forward only the host completeness they actually received. The shared
generation layout keeps write receipts in slot 5 and host-publication completeness
in slot 6; these independent witnesses never share a counter.
Present main-key values are data facts: unrelated DDL cannot retire a committed
config postimage. A missing policy row stays with the connection's read revision
until the schema owner's seed or canonical writer makes the policy available.
Uncertain rollback can discard a data fact and require one repair read before reuse.

Concurrent Windows handoff initializers share the existing writer admission lock
until private file publication finishes, preserving the single-link file check
without quarantining another initializer's in-progress publication.

The Mentions Inbox retains its committed head through the same physical owner.
An unchanged head skips snapshot worker dispatch. A changed or uncertain mutation
reads the head and retained sources in one atomic query before resuming its FIFO;
an unknown write outcome never authorizes replay. Session-entry mutation generations
live in JavaScript beside their connection. TEMP triggers observe exact session
and participant writes, and rollback invalidates generations without selecting a
TEMP counter row. Auth-profile readers use admitted catalog facts for tables,
views, and absence instead of querying the catalog for each read. These changes
preserve schemas, stored bytes, durability, retention, permissions, and update behavior.

The device-pair notifier retains an empty subscriber and delivery-receipt state
for its service lifetime, so idle scheduled scans do not reread both stores.
Its own writes across Gateway and agent registries invalidate that fact, including
uncertain outcomes, and service restart reloads it. Active notifications retain
their current subscription checks and delivery receipts; persisted subscriptions
and receipt retention are unchanged.

The Gateway does not schedule full-database scans. Startup reuses recent
clean-close seals or takes bounded schema admission; it never runs or queues an
integrity scan. Doctor and explicit verification retain full checks. See [integrity admission and Doctor maintenance](/reference/database-schemas/integrity-and-recovery#integrity-checks)
for the seven-day verification interval and operator-requested verification.

Gateway startup and restart checks admit only configured agent database targets.
Retained stores for unconfigured agents remain untouched for Doctor to inspect.
An incompatible secondary agent database refuses that agent's sessions with
`openclaw doctor --fix` guidance, without blocking healthy agents or restarting
the Gateway. Shared-state and required system-agent checks remain strict.

Two mechanisms back that contract. CI runs
`scripts/check-native-state-schema-version.mjs`, which fails the build when the
Swift and TypeScript state-database contracts declare different schema versions.
[`openclaw doctor --fix`](/cli/doctor) owns file-to-SQLite migrations and records a
receipt for each one in the shared `migration_runs` and `migration_sources` tables.

Execution step receipts are separate from these persisted import receipts.
A step blocked by an earlier refusal includes optional `originatingRefusal`
fields `stepId`, `code`, and `message` naming the first failure. See
[legacy state migration](/cli/doctor/state-migrations) for how to resolve it.

This page is an index. The reference is documented on focused pages, one per
reader job. Open the page that matches your task and stay there.

| Page                                                                                                                                               | Read it when                                                                                             |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [Database engines](/reference/database-engines)                                                                                                    | Selecting PostgreSQL, understanding SQLite anchors, or observing statements and worker requests.         |
| [Database layout](/reference/database-schemas/layout)                                                                                              | The two database roles, their on-disk paths, and the tables behind individual features.                  |
| [Versioning contract](/reference/database-schemas/versioning)                                                                                      | How schema versions are recorded, when a bump is required, and how updaters cross one.                   |
| [Per-person and companion storage](/reference/database-schemas/personal-data)                                                                      | Personal GitHub connections, personal model accounts, and Apple companion delivery journals.             |
| [Storage changes and release preflight](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/storage-changes.md) | Preparing for another backend, the material-change review checkpoint, and `openclaw database preflight`. |
| [Database access in workers](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/worker-access.md)              | Moving runtime reads and writes off the Gateway main thread while preserving their owners.               |
| [Database code change rules](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/code-change-rules.md)          | Changing SQL, database workers, transactions, integrity checks, or DB-backed caches.                     |
| [Worker migration inventory](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/worker-access-inventory.md)    | Reproducing the synchronous-access inventory and choosing the next migration.                            |
| [Agent schema history](/reference/database-schemas/agent-schema-history)                                                                           | Per-agent database schema versions, their changes, and their first releases.                             |
| [State schema history](/reference/database-schemas/state-schema-history)                                                                           | Shared state database schema versions, their changes, and their first releases.                          |
| [Integrity, troubleshooting, and recovery](/reference/database-schemas/integrity-and-recovery)                                                     | Integrity checks, common database errors, and the supported downgrade recovery path.                     |

## Selective session dependency recovery

Use `openclaw database restore-session-dependencies --input <directory> --sha256 <request-sha256>` only while the Gateway is stopped. The command acquires exclusive local state custody and refuses a serving owner. It repairs an existing session's selected skill revision and repository checkpoint without restoring the full database.

The private input directory contains:

- `request.json`: version 1, `sourceSha256`, current canonical `profileId`, `agentId`, `sessionKey`, exact `sessionId`, `skillId`, `skillRevision`, and `workspaceId`.
- `shared.sqlite`: a closed single-file current-schema capture; no WAL, SHM, or journal companions.
- `skill-revision/`: the selected immutable library tree, including `SKILL.md`.
- `workspace.git/`: the selected checkpoint store with its original `refs/openclaw/worker-results/...` ref.

The request checksum selects the request bytes; its source checksum selects the database capture. Skill and checkpoint content must match their recorded content hashes. Existing session IDs and dependency pins must still match. The current profile catalog must already resolve the historical skill owner to the selected canonical profile: the command never imports identities or merges profiles from history.

This command accepts profile-owned, nonremoved skill entries. Team-owned skills, removed entries, and historical fork formats are not silently converted. Mirrored recovery restores checkpoint contents, not optional GitHub publication companion metadata.

For a retained repository, add `retained: { "expectedSha256": "<sha256>" }` to the sealed request and include `expected.sqlite`: a closed current-schema capture of the destination taken while offline. Both images must use the current state schema. The expected image selects complete current environment, placement, and workspace records (or their absence); changed live records refuse repair. The source must have no unfinished workspace result, placement move, or running session tool operation. Its profile must match current configuration.

Retained repair restores exact resource custody, not execution authority. It keeps the original disk receipt and workspace epoch, advances the placement generation, clears turn claims and worker credentials, and sets retained runtime readiness to false. It never recreates node pairing, roles, or grants. Ordinary explicit wake must revalidate the provider receipt, current paired node, and current runtime. A disk-only source may have no checkpoint artifact; it never falls back to a stale mirrored checkpoint. A successful retained repair changes the expected records, so inspect and seal a new destination image before another repair.

Missing skills return as private, disabled entries. Existing permissions, current revisions, credentials, roles, and defaults are never restored or overwritten. Current profile and skill ownership are rechecked before artifact publication and inside the database transaction; a foreign or reassigned owner is refused without publishing new artifacts. Immutable artifacts publish before database pointers; a later database conflict may leave verified, unreachable artifacts, so the same request can be retried. Conflicting rows or checkpoint stores are refused rather than replaced. No setup script or worker is executed.

## Related

- [Backups](/install/backups) — archives, per-database snapshots, scheduling, and offsite copies for the databases described here
- [Updating](/install/updating) — updating safely, including the verified backup to take before a schema bump, and the rollback strategy
- [Doctor](/gateway/doctor) — the repair and migration tool that fixes stale config/state and reports health problems
- [`openclaw doctor`](/cli/doctor) — CLI reference for the command that runs those migrations
- [`openclaw update`](/cli/update) — CLI reference for the updater that preflights schema support

## Where each section moved

Every section heading from the previous single-page version keeps its anchor
here, so an existing link such as
`/reference/database-schemas#schema-bumps-and-older-updaters` still resolves. Each entry points at the
page that now holds the content.

- <a id="database-layout" />[Database layout](/reference/database-schemas/layout#database-layout)
- <a id="plugin-state-listing-index" />[Plugin state listing index](/reference/database-schemas/layout#plugin-state-listing-index)
- <a id="mentions-inbox" />[Mentions Inbox](/reference/database-schemas/layout#mentions-inbox)
- <a id="acp-replay-accounting" />[ACP replay accounting](/reference/database-schemas/layout#acp-replay-accounting)
- <a id="meeting-transcript-tables" />[Meeting transcript tables](/reference/database-schemas/layout#meeting-transcript-tables)
- <a id="meeting_transcript_sessions" />[`meeting_transcript_sessions`](/reference/database-schemas/layout#meeting_transcript_sessions)
- <a id="meeting_transcript_utterances" />[`meeting_transcript_utterances`](/reference/database-schemas/layout#meeting_transcript_utterances)
- <a id="meeting_transcript_summaries" />[`meeting_transcript_summaries`](/reference/database-schemas/layout#meeting_transcript_summaries)
- <a id="update-run-ledger" />[Update run ledger](/reference/database-schemas/layout#update-run-ledger)
- <a id="cloud-repository-workspaces" />[Cloud repository workspaces](/reference/database-schemas/layout#cloud-repository-workspaces)
- <a id="versioning-contract" />[Versioning contract](/reference/database-schemas/versioning#versioning-contract)
- <a id="schema-bumps-and-older-updaters" />[Schema bumps and older updaters](/reference/database-schemas/versioning#schema-bumps-and-older-updaters)
- <a id="profile-owned-skill-library" />[Profile-owned skill library](/reference/database-schemas/versioning#profile-owned-skill-library)
- <a id="personal-github-connections-and-publication" />[Personal GitHub connections and publication](/reference/database-schemas/personal-data#personal-github-connections-and-publication)
- <a id="personal-model-accounts" />[Personal model accounts](/reference/database-schemas/personal-data#personal-model-accounts)
- <a id="apple-companion-delivery-journals" />[Apple companion delivery journals](/reference/database-schemas/personal-data#apple-companion-delivery-journals)
- <a id="preparing-for-another-database-backend" />[Preparing for another database backend](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/storage-changes.md#preparing-for-another-database-backend)
- <a id="keep-operations-at-the-owning-store" />[Keep operations at the owning store](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/storage-changes.md#keep-operations-at-the-owning-store)
- <a id="preserve-the-data-and-concurrency-contracts" />[Preserve the data and concurrency contracts](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/storage-changes.md#preserve-the-data-and-concurrency-contracts)
- <a id="keep-engine-specific-capabilities-owned" />[Keep engine-specific capabilities owned](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/storage-changes.md#keep-engine-specific-capabilities-owned)
- <a id="review-checkpoint-for-material-changes" />[Review checkpoint for material changes](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/storage-changes.md#review-checkpoint-for-material-changes)
- <a id="preflight-a-target-release" />[Preflight a target release](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/storage-changes.md#preflight-a-target-release)
  - <a id="preflight-an-explicit-agent-copy" />[Preflight an explicit agent copy](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/storage-changes.md#preflight-an-explicit-agent-copy)
- <a id="agent-schema-history" />[Agent schema history](/reference/database-schemas/agent-schema-history#agent-schema-history)
- <a id="creator-namespace-migration" />[Creator namespace migration](/reference/database-schemas/agent-schema-history#creator-namespace-migration)
- <a id="participant-identity-migration" />[Participant identity migration](/reference/database-schemas/agent-schema-history#participant-identity-migration)
- <a id="state-schema-history" />[State schema history](/reference/database-schemas/state-schema-history#state-schema-history)
- <a id="state-schema-21" />[State schema 21](/reference/database-schemas/state-schema-history#state-schema-21)
- <a id="state-schema-16" />[State schema 16](/reference/database-schemas/state-schema-history#state-schema-16)
- <a id="state-schema-15" />[State schema 15](/reference/database-schemas/state-schema-history#state-schema-15)
- <a id="state-schema-13" />[State schema 13](/reference/database-schemas/state-schema-history#state-schema-13)
- <a id="state-schema-11" />[State schema 11](/reference/database-schemas/state-schema-history#state-schema-11)
- <a id="state-schema-9" />[State schema 9](/reference/database-schemas/state-schema-history#state-schema-9)
- <a id="integrity-checks" />[Integrity checks](/reference/database-schemas/integrity-and-recovery#integrity-checks)
- <a id="troubleshooting" />[Troubleshooting](/reference/database-schemas/integrity-and-recovery#troubleshooting)
- <a id="why-you-cannot-go-back-after-updating-to-2026.7.2" /><a id="why-you-cannot-go-back-after-updating-to-2026-7-2" />[Why you cannot go back after updating to 2026.7.2](/reference/database-schemas/integrity-and-recovery#why-you-cannot-go-back-after-updating-to-2026-7-2)
- <a id="the-gateway-refuses-to-start-with-a-newer-schema-version-error" />[The Gateway refuses to start with a newer schema version error](/reference/database-schemas/integrity-and-recovery#the-gateway-refuses-to-start-with-a-newer-schema-version-error)
- <a id="a-database-is-quarantined-after-integrity-verification-failed" />[A database is quarantined after integrity verification failed](/reference/database-schemas/integrity-and-recovery#a-database-is-quarantined-after-integrity-verification-failed)
- <a id="downgrades-are-unsupported" />[Downgrades are unsupported](/reference/database-schemas/integrity-and-recovery#downgrades-are-unsupported)
- <a id="example-state-schema-21-to-20" />[Example: state schema 21 to 20](/reference/database-schemas/integrity-and-recovery#example-state-schema-21-to-20)
- <a id="example-state-schema-13-to-12" />[Example: state schema 13 to 12](/reference/database-schemas/integrity-and-recovery#example-state-schema-13-to-12)
- <a id="example-state-schema-12-to-11" />[Example: state schema 12 to 11](/reference/database-schemas/integrity-and-recovery#example-state-schema-12-to-11)
- <a id="example-state-schema-11-to-10" />[Example: state schema 11 to 10](/reference/database-schemas/integrity-and-recovery#example-state-schema-11-to-10)
- <a id="example-state-schema-10-to-9" />[Example: state schema 10 to 9](/reference/database-schemas/integrity-and-recovery#example-state-schema-10-to-9)
- <a id="example-state-schema-9-to-8" />[Example: state schema 9 to 8](/reference/database-schemas/integrity-and-recovery#example-state-schema-9-to-8)
- <a id="example-state-schema-7-to-6" />[Example: state schema 7 to 6](/reference/database-schemas/integrity-and-recovery#example-state-schema-7-to-6)
- <a id="example-agent-schema-17-to-16" />[Example: agent schema 17 to 16](/reference/database-schemas/integrity-and-recovery#example-agent-schema-17-to-16)
- <a id="downgrade-recovery" />[Downgrade recovery](/reference/database-schemas/integrity-and-recovery#downgrade-recovery)
