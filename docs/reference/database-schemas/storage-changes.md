---
doc-schema-version: 1
summary: "Proposing a persistent-store change, the review checkpoint, and preflighting a target release"
read_when:
  - "Proposing a SQLite or persistent-store change, or another database backend"
  - "Preflighting a copied state database against a target release before activation"
title: "Storage changes and release preflight"
---

Runtime changes use the [existing worker owner](/reference/database-schemas/worker-access),
with Kysely for ordinary queries. Raw SQL is reserved for schema, migrations,
bootstrap, or a justified primitive owned by the engine. Prepare asynchronous
inputs before entering a write transaction; its callback must stay synchronous.
Use SQLite autocommit for a complete single-statement operation through
`runSqliteSingleStatementSync`; PostgreSQL writes retain the adapter's
`runTransaction` custody. Related reads that require a consistent snapshot stay
in one read transaction. Do not replace SQL-side projections that bound large
payloads with full-value loading and TypeScript assembly.

Cache changes require complete writer receipt coverage, scoped to the affected
data. Load once and consume committed postimages or invalidations rather than
adding freshness queries. [Authority publication](/reference/database-schemas/worker-access#final-authority-without-sql)
is a separate owner contract: a data receipt alone never grants permission.

## Agent JSON predicate columns

[Agent schema 26](/reference/database-schemas/agent-schema-history#json-predicate-columns)
implements the agent-store portion of the
[accepted column-promotion design](https://github.com/openclaw/openclaw/issues/169254).
The JSON remains canonical. Each writer derives its query columns in TypeScript
and commits them with the JSON in one statement; the session actor reuses that
derivation. Session-node and outbox predicates use stored columns. SQLite
transcript predicates use stored classifications when available and otherwise
derive them in the existing SQL query before predicate filters, counts, and
`LIMIT`. Reads do not persist these derived values.

The versioned migration eagerly backfills session-node and existing outbox rows,
but leaves transcript classification lazy. SQLite can still check retained rows
while adding columns to STRICT tables. It publishes both schema markers after the
required migration work. Classification preserves
first-member lookups, legacy last-member transcript navigation, SQLite integer-cast
semantics, malformed-row handling, payload bytes, and existing retention rules.
Schema admission and Doctor remain the only migration owners. Optional outbox
storage stays lazy.

New transcript payload writes and canonical payload rewrites materialize the
predicate fields; metadata-only updates and byte-preserving copies do not. There
is no background convergence job or new schema version. Existing beta stores with
materialized predicates remain valid. SQLite-to-PostgreSQL ports normalize
unclassified transcript predicates from payloads already being transferred, so
PostgreSQL reads stored columns. Added text and integer fields translate to
PostgreSQL text with C collation and bigint; supporting engines share the schema
version and must supply their equivalent forward migration.

SQL projections that bound large payloads before transfer stay in SQL. Current
writer-authority comparisons retain their existing implementation. Lazy transcript
classification removes that eager backfill from candidate-side migration; other
upgrade work and later transcript queries can still scale with retained data.
First-upgrade proof measures time per database and across many-agent hosts.
Older binaries refuse the new schema; recovery restores a verified pre-migration
backup and its matching binary.

<a id="canonical-writer-validation" />

## Session writer validation

The per-agent session writer owns row validity under the single Gateway writer
contract. Schema 25 removes trigger-driven pending bookkeeping from validated
writes and validates the exact serialized row before persisting it. Offline
migration and repair retain explicit pending work and invalidate session-validation
receipts; they never reuse readiness to admit unvalidated imports.

Unknown persisted and imported session entries admit optional numeric metadata, including spawn
depth, usage counters, timestamps, and costs, before typed consumers use it.
Wrong types and non-finite values stop admission with a repair diagnostic rather
than being coerced or discarded. Existing snooze normalization keeps its own
deadline policy, and extensible plugin and nested payload contracts are unchanged.
With the Gateway stopped, `openclaw doctor --fix` converts supported legacy
numeric strings; spawn depth requires a nonnegative decimal integer. Unusable
values remain available for offline repair or restoration. This uses the existing
backed-up Doctor path and requires no schema-version change. Trusted internal
projections and writes reuse admitted numeric fields without revalidating them.
Doctor commits converted archive, activity, and run-timing query columns with the
repaired JSON in the same transaction, preserving unrelated indexed facts.

The pending table remains derived and stores no authority or copied payloads.
Migration validates the prior schema, retires its validation triggers, queues all
existing nodes, and clears the old session-validation receipt atomically with version
publication. This performs one startup pass proportional to the session inventory
without rewriting session or transcript payloads. Ordinary writes avoid the
pending lookup, post-write validation read, marker deletion, and validity update.
FIFO admission, effect-boundary authority, retention, and durability stay with
their existing owners. Other processes must route writes through the Gateway or
hold offline maintenance custody while it is stopped.

Older binaries refuse the new schema. Recovery restores the verified pre-upgrade
backup with its matching binary; a package-only rollback cannot reverse the
migration. See the [schema 25 history](/reference/database-schemas/agent-schema-history#canonical-writer-validation)
for migration, admission, and rollback details.

## Preparing for another database backend

Commit receipts are process-local publication evidence, not a persistent format.
The shared receipt/completeness contract changes neither schema versions nor
stored bytes, retention, backup, or rollback policy. Existing published updaters
need no receipt migration. A confirmed write remains committed if a notification
or result delivery fails; recovery reconciles through its original owner instead
of repeating the write. See
[committed facts and completeness](/reference/database-schemas/worker-access#committed-facts-and-completeness).

SQLite remains the default. PostgreSQL supports remote persistence for one
Gateway on the [qualified runtime](/gateway/postgresql#support-matrix);
multiple active Gateways would require a separate ownership and coordination
design. A shared database alone does not make process-local writer queues,
session lifecycles, or host-owned leases safe across Gateway instances.

### Shared-state PostgreSQL schema generation

`pnpm db:postgres:gen` regenerates the committed eager schema, named lazy
fragments, dependency manifest, and portability reports in
`src/state/postgres-schema.generated/`. `pnpm db:postgres:check` verifies their
freshness and the generator's unit contracts. PostgreSQL **16 or newer** is
required for `IS JSON`; the conformance job currently uses PostgreSQL 17.
The detailed JSON diagnostic report stays in memory by default. An explicit
`pnpm db:postgres:gen --out <diagnostic-directory>` exports it alongside the
generated files; `portability-report.json` is not a tracked artifact.

The canonical SQLite schema and feature-local DDL remain authoritative. The
feature declarations in `src/state/openclaw-state-feature-schema.ts` supply both
the SQLite ensures and the generator. Their DDL providers preserve existing
SQLite statement bytes and first-use timing, including the profile owner's two
installation phases. The manifest lists each fragment's tables, indexes, and
fragment dependencies. `activation` distinguishes first-use fragments from
version-additive fragments: a fresh bootstrap or version migration installs the
latter, while an existing same-version store leaves them to its feature owner.
A PostgreSQL owner installs dependencies first, then the
fragment's tables and indexes, then its foreign keys, in the same transaction.
In particular, `user_background_images` depends on `user_profiles`; its cascading
foreign key is retained and installed only after both tables exist. Generating a
fragment does not activate PostgreSQL shared-state runtime support.

`state.postgres.sql` and each manifest `file` contain the single runtime form of
their state DDL. The generated `runtime.ts` module packages that same SQL with
fragment activation/dependencies and the expected catalog for the state owner;
it does not maintain a separate schema definition. They omit transaction wrappers and fixed schema qualification;
the owning connection supplies the namespace and transaction. The `agent.postgres.sql` artifact follows the same runtime-only convention.

### Local workspace manifest storage

Shared-state schema 35 stores each directory's sibling treap as one immutable
pack in `local_workspace_tree_packs`. An ordinary rowid table keeps the large
JSON TEXT payloads outside its unique 32-byte digest index. The BLOB primary key
also gives database ports their existing keyset pagination.
Each pack contains its records' existing entry facts, content and tree digests,
and links, plus a small child-pack digest array and sweep epoch. It contains no
filesystem stat identities. The treap shape and digest definitions remain
unchanged: a pack uses its sibling root's existing tree digest.
`local_workspace_projections.tree_root_digest`
selects the accepted tree, and `baseline_ref` retains its existing meaning.
`local_workspace_source_path_sets` shares digest-keyed, zstd-compressed source
path arrays through `source_paths_digest` on each projection. Both tables remain
in the existing shared-state database.

Tree reads fetch packs level by level with batched digest lookups inside the
existing read snapshot. Both engines return the stored record text and small
child-pack arrays; loading never recomputes digests. Missing roots or child packs
retain the reconstruction handoff. Reads reconstruct their own Maps without a
root cache.

`canonical_fingerprints` and `projection_fingerprints` are nullable BLOB columns
on the projection row. Each zstd format-v1 blob holds the target filesystem's
device, aligned tree digest, and file count, followed by fixed-width inode and
nanosecond ctime records in deterministic path order. Directories have no record.
A scan reuses a baseline file hash only when the entire blob validates against
the current tree, the device and path's inode/ctime match, and the size matches
the shared entry. A missing, malformed, stale, or misaligned blob supplies no
reuse. Inode comparison is necessary because renaming an ancestor directory can
leave its files' ctimes unchanged. The fingerprint and in-process hash memo share
a two-second racy-clean margin: ctime must predate scan or hash start by more than
two seconds. Recent fingerprint entries carry an unusable ctime sentinel, and
recent hashes do not enter the memo. A later scan hashes those files again before
recording reusable timestamps; a backwards clock step only increases hashing.
A scan shares its sorted path order between reuse and encoding. When the root
and every exact reusable fingerprint remain unchanged, it retains the stored
blob without encoding or compressing it again.

The read worker prepares the immutable tree before acceptance. The writer
inserts new packs and stamps reused packs in bounded short transactions.
Incremental edits prepare the edited directory pack and each ancestor pack;
this includes a surviving subtree promoted to a directory's root by deletion,
even when its records are unchanged. Replacing a tree already present inserts no packs. A large flat directory
rewrites its complete pack on an edit. Acceptance retains the
existing revision, baseline, lease, and registry checks, then publishes the root,
changed target fingerprint, and receipt together. Checkpoints retain the previous
and resulting roots needed by the existing reconciliation owner. No filesystem
work or full-tree replacement runs inside that acceptance transaction.

The schema migration performs DDL only. The reconciliation owner converts v31
rows and legacy full-document baselines online, one projection at a time, and
keeps the old inputs until root publication succeeds. Pending legacy receipts
retain their original identities through settlement. The v31 table stays until a
later schema bump can drop it after it is empty. The PostgreSQL generator derives
the same tables, columns, and first-use fragments from the canonical SQLite
schema; its state port descriptor retains the legacy conversion inputs.

Stored baseline decoding and materialization preserve the accepted inventory,
including directories now excluded from new workspace captures. Conversion
rebuilds and compares the saved reference before preparing immutable content.
A mismatch preserves the original rows and JSON, warns, and requests the existing
full-scan baseline repair. Recovery first rolls back any interrupted filesystem
apply. The repair replaces storage only when a workspace reproduces the exact
saved baseline reference; otherwise both workspaces and conversion inputs remain
intact for recovery.

DDL-only does not mean constant-time admission: SQLite validates existing rows
after adding a column to a STRICT table. The four nullable additions therefore
each scan the projection table. Migration keeps that validation and the declared
backup of changed schema and retained conversion inputs; older binaries refusing
schema 35 does not remove the rollback requirement.

Workspace maintenance advances `workspace.manifest.sweepEpoch` in the existing
`config_machine_state` owner, marks every accepted and pending checkpoint root
using reads of at most 256 rows, and deletes unreachable packs and path sets older
than the preceding epoch in bounded batches. SQLite releases each read between
pages so maintenance does not pin a checkpoint for the whole graph walk. Immutable
pack links and the epoch check protect publications between pages; deletion
rechecks the epoch in its writer transaction. Candidate pages exclude bounded
ranges of known-live indexed digests before reading epochs, avoiding large payload
overflow pages for live packs. Writers stamp the current epoch when preparing or
reusing content. A writer stalled for more than an epoch can lose
unaccepted packs. Preparation returns its sweep epoch; acceptance checks the
oldest preparation epoch inside the writer transaction and refuses an expired
preparation before publishing any root or checkpoint. Retry the session to
prepare the preserved live files again. This uses the existing retention window,
without reference counts or a new durable reservation.

A missing-pack load reconstructs the saved root from the projection or canonical
copy. The repair snapshot traverses surviving packs reachable from that saved
root, using their paths and directory membership only as selection hints. Normal
inventory reads still require every pack. Recovery scans current file content;
it does not substitute retained hashes for live bytes or search unrelated old
packs. After the ordinary candidates, one additional canonical candidate includes
paths from a completed projection scan. This retains accepted guest additions
outside initial admission and the current host index, while preserving the
ordinary canonical candidate when later guest names overlap unrelated host files.
Every candidate must still reproduce the exact saved root before metadata
replacement; partial scan results never supply candidate membership.
An intact pending-checkpoint result can also reconstruct the saved baseline
by reversing its authenticated delta in memory and verifying the saved tree digest.
Neither filesystem is changed by reconstruction. If no candidate reproduces the
saved digest, reconciliation reports both preserved paths and an inspection
command. It cannot safely invent a merge base or choose between divergent edits.

### PostgreSQL index ordering migrations

Explicit PostgreSQL index keys use native ordering for canonical NOT NULL and
primary-key columns, and for direct keys proven non-null by the index's own
`IS NOT NULL` predicate. Other nullable columns and expression keys retain SQLite's
`ASC NULLS FIRST` / `DESC NULLS LAST` placement. This lets default PostgreSQL
`ORDER BY` use non-null indexes without changing observable nullable ordering.
State schema 32, agent schema 34, Workboard schema 4, Logbook schema 2, and
Team Reports schema 2 introduced schema-nullability ordering. State schema 33,
agent schema 35, and Logbook schema 3 extend it to predicate-proven keys,
including equality-only indexes. Each migration rebuilds only changed indexes
through versioned schema admission under its existing advisory lock. Queries
that exclude null keys retain PostgreSQL's default ordering. Absent first-use fragments
stay absent. SQLite advances version metadata without changing canonical DDL.
Historical admission and backup descriptors retain the preceding index definitions;
rollback restores the verified pre-upgrade backup. Update and Doctor retain their
existing migration progress and recovery handling.

The worker-only `openclaw/plugin-sdk/database-engine-worker-runtime` helpers
`postgresIndexOrderingMigration` and `withLegacyPostgresIndexOrdering` let store
owners share that cutover and exact predecessor reconstruction for generated DDL.

State schema 34 records the default cron partition's existing opaque key in
`config_machine_state`. SQLite and PostgreSQL publish the binding in the existing
schema migration transaction without rewriting jobs, scratch, receipts, or history.
Partition discovery includes retained legacy run logs before their history import.
The binding survives state-directory moves and restored backups. If an older store
has already moved and its original default cannot be established, the Gateway
starts with cron paused and reports the available partitions. Run
`openclaw doctor --fix` interactively to select the default partition. Until that
selection, noninteractive Doctor preserves retired heartbeat settings and reports
the combined selection and migration step. Rollback restores the verified
pre-migration backup with its matching binary.

Agent schema 38 makes PostgreSQL full-text search tokenize like SQLite FTS5:
punctuation runs are replaced by spaces before `to_tsvector` and before the query
parser, so words inside dates, paths, and file names match. The stored `tsvector`
is maintained by a `<table>_search_sync` trigger instead of a generated column,
because PostgreSQL 16 cannot replace a generated expression in place and dropping
the column would move it out of the sealed catalog position. The migration drops
the generated expression in place, installs the trigger, and reparses existing
rows once for the transcript index and every persisted search extension. SQLite
advances version metadata only. Historical admission and backup descriptors keep
the generated column; rollback restores the verified pre-upgrade backup.

The transcript navigation CHECK keeps its JSON validation for present metadata.
Its PostgreSQL helper is strict, so absent metadata passes the CHECK without
calling the helper. A fixed `pg_catalog` search path avoids repeatedly parsing
the helper's CTE during unsuccessful SQL-function inlining attempts.
Agent schema 29 applies these attributes to existing PostgreSQL stores through
the migration owner without rewriting rows. Historical admission and rollback
preserve the predecessor function attributes.

For a manual state-schema check, run `psql` from the generated directory and
supply the transaction and chosen schema explicitly:

```sql
\set ON_ERROR_STOP on
BEGIN;
CREATE SCHEMA review_state;
SET LOCAL search_path = review_state;
SET LOCAL standard_conforming_strings = on;
\i state.postgres.sql
-- Include each desired fragment's manifest file, dependencies first.
\i fragment-user_profiles.postgres.sql
\i fragment-user_background_images.postgres.sql
COMMIT;
```

Use a disposable schema for this generation check; it does not configure runtime
engine selection or migrate an existing store.

Both engines use the same [shared-state schema version](/reference/database-schemas/state-schema-history). Every
future version change must supply both engines' forward migration and catalog
equivalence proof together. JSON stays canonical: a query/index projection is
derived once in TypeScript and committed in the same statement as its JSON.
See the [accepted design](https://github.com/openclaw/openclaw/issues/169254).

Schema 24 includes `state-v23-v24.postgres.sql`, generated from the migration
owner's retired index names and the canonical replacement index definitions.
It contains forward DDL only; the caller supplies the transaction, namespace,
and version publication. PostgreSQL conformance verifies the upgraded index
definitions against a fresh schema and preserves retained rows and local indexes.
Applying this artifact alone does not configure PostgreSQL runtime selection.

Schema 25 adds `state-v24-v25.postgres.sql`, a metadata-only forward migration
registered with the existing PostgreSQL engine owner. It updates the shared-state
version and content markers; the engine owner publishes its version in the same
transaction. The catalog and retained rows are unchanged. Version publication
fences older readers that would discard recovered subagent operator restrictions.
Conformance checks cover catalog equivalence and upgrading a retained state-24
database through the shared-state owner.

Generation refuses unsupported shared-state tables, columns, defaults, CHECKs,
indexes, and foreign keys with their exact source and reason. Text uses C
collation. Text length maps to `char_length`, byte length to `octet_length`, and
null-safe SQLite `IS` comparisons to `IS [NOT] DISTINCT FROM`. Supported GLOB
patterns use case-sensitive regular expressions with C collation; an unsupported
pattern or LIKE expression fails generation rather than changing case rules.
SQLite rowid aliases become identity columns: PostgreSQL adds a primary-key
index that SQLite does not report, and sequence allocation is not a rowid
compatibility promise. Data portability, including PostgreSQL's rejection of
NUL text, belongs to the separate port preflight.

The SQLite-only allow-list contains only these pure `instr(column, char(0)) = 0`
subpredicates: `node_worker_launches.{launch_id,environment_id,session_id,run_id,
result_json,error_text}` and `node_worker_turns.{turn_id,run_id,result_json,error_text}`.
**PostgreSQL text cannot hold NUL; the guard is enforced by the type.** All
surrounding length, JSON, and newline constraints remain CHECKs, preserving NULL
semantics. These are ten subpredicates; six CHECKs reported `instr` as their first
unsupported construct, while four more guards were hidden behind byte casts.

Schema 22 promotes the two ACP resume index expressions to columns. The single
metadata writer trims string identity values using the existing whitespace rules;
missing and non-string values become NULL. Migration preserves SQLite's first
duplicate-key behavior. Resume lookups compare the columns directly. JSON stays canonical; receipt
publication and cohort-cache lifetime are unchanged.

Approvals, cron receipts, execution decision facts, and Skill Workshop changes
use explicit unique `cursor_id` columns. Migration preserves the original rowid
values, including gaps; existing cursor wire formats and insertion-order ties
remain valid. Serialized writers assign `max(cursor_id) + 1` within their existing
transactions. The generator's `pendingPromotion` list is empty.

The CI **PostgreSQL conformance** job bootstraps the generated eager schema and
all fragments into an isolated schema on a real server, then compares every
table's columns, types, nullability, defaults, primary/unique keys, CHECK count,
index count, and foreign keys (including actions and deferrability) against the
SQLite catalog. All shared-state indexes are translated. Locally run
`pnpm db:postgres:gen --check-connection '<disposable PostgreSQL DSN>'`; the check
removes its isolated schema afterward. This proves DDL equivalence, not runtime
SQL/concurrency conformance or a choice of per-agent PostgreSQL topology.

`pnpm check:database-dialect-ratchet` keeps mechanical, design, and engine-maintenance counts shrink-only against the Git base by scanning only differing production `.ts`/`.mts`/`.sql` files under `src/`, `extensions/`, and `packages/` (excluding tests and fixtures); `--staged` reads the index, `--full-tree` reports totals, and the `sqliteStringSet` owner subset is reported within mechanical debt.
SQLite primitive owners listed in `SQLITE_PRIMITIVE_OWNERS` may grow engine-maintenance constructs, and consumers call them.
The inventory also classifies a few file-scoped constructs with no PostgreSQL SQL equivalent as owned engine maintenance; other constructs in those files stay counted. Knowledge's `extensions/knowledge/src/retrieval.ts` owns `fts5`, `temp-schema`, and `rowid` for its keyword index, a rebuildable cache in each Knowledge store's own `state.sqlite` that never opens the selected Gateway engine.
The lexical gate examines `.sql` files minus comments, all static parts of templates whose tag's final identifier ends in `sql` (case-insensitive), strings and untagged templates starting after whitespace and `(` with an uppercase SQL statement keyword, and the `orReplace`/`orIgnore`/`orAbort`/`orFail`/`orRollback` method calls; construct regexes remain case-insensitive, exclude SQL double-quoted text, require `name(` for functions, and require `PRAGMA <name>` or `pragma_<name>(` for `data_version`/`schema_version`/`user_version`.
Prose, fragments without a statement prefix, and substitutions are ignored, accepting under-counts for assembled SQL; both revisions use identical rules without type, symbol, import, or SQL token-role analysis, and runtime behavior and schemas are unchanged.

<a id="experimental-postgresql-engine-workboard-pilot" />

### PostgreSQL engine

`database.engine: "postgres"` selects PostgreSQL for every store with a registered
PostgreSQL schema: state, agent, Workboard, Logbook and Team Reports. Doctor
reports configured and observed engines and warns about mismatches and missing
capabilities. Local safety stores remain SQLite by design.
See [Database engines](/reference/database-engines) for SecretRef
configuration, isolation and durability, matched anchor/schema backups,
limitations, and engine-boundary observation. Missing secrets, connection failures,
and admission errors never fall back to SQLite. Existing SQLite workboard data
requires the supported offline `openclaw database port` flow before switching engines.

`pnpm db:postgres:gen --target workboard` generates the workboard DDL from its
SQLite schema; `pnpm db:postgres:check` verifies freshness. Admission installs the
tables and records the current store version in one transaction. Owners supply
consecutive forward migrations, each with its source and destination generated DDL.
The engine retains writer custody and rolls back all pending steps on failure,
including a result that differs from the generated destination;
newer versions and missing migrations refuse with recovery guidance. Catalog
fingerprints detect exact schema drift, while generated DDL hashes fence build
mismatches. A server-major change performs one scratch comparison using
PostgreSQL's own deparser before replacing the fingerprint. Opening a PostgreSQL anchor with the SQLite engine also
refuses; it never creates SQLite workboard tables in the anchor.

### Keep operations at the owning store

Session cleanup reads entry metadata and missing-transcript classifications in one
request to the existing history worker. The read transaction keeps each positive
classification with its deletion snapshot; transcripts containing messages need
no deletion snapshot. Preview and apply retain the selected physical database,
and the lifecycle writer rereads the entry and snapshot before deleting anything.
If a store first appears during reading, its native read receipt binds later
phases to that physical identity.
Concurrent appends or rewrites invalidate stale removal plans. The Gateway retains
caller authority, and released synchronous commit callbacks keep their native
transaction boundary. Explicit incognito selectors use committed memory actor
facts without opening a database. Schemas,
archived bytes, retention, and update behavior are unchanged.

Deferred transcript projection reconciliation publishes bounded active-event and
FTS chunks through the shared agent database worker. The host captures the
existing execution owner before scheduling, and revalidates it at each native
transaction and commit grant. Prepared generation claims, stored transcript
bytes, bounded append-only catch-up, and atomic final readiness remain unchanged.
A committed finalization returns its session change to the host for notification;
refused or rolled-back finalization publishes no readiness notification. Unknown
write outcomes are never replayed.

Restart recovery hands a cloned transcript's projection repair to the admitted
host after confirmed native commit, including when result delivery fails after
commit. If that owner retires, repair remains pending for the next admitted reader
without replacing the committed recovery outcome. A stale activity-summary commit predicate refuses the patch and lets its
host reader retry and repair; SQLite workers never schedule that maintenance.
Transcript bytes, session recovery rows, schemas, and update behavior are unchanged.

Global projection preflight and search readiness use the projection maintenance
owner's published readiness. Transactional TEMP triggers queue affected sessions
for appends, rewrites, projection publication, deletion, cold-storage moves, and raw
local SQL. A sibling-writer receipt or schema change restarts bounded admission;
local changes consume only the queued sessions. A bounded recursive key query
skips whole session ranges instead of scanning transcript rows, then a compound
read classifies the batch using the projection owner's readiness predicate.
Queue consumption and dirty-session publication are batched in the same
transaction. Each maintenance transaction examines at most 128 sessions and
deletes at most 512 orphan rows per projection table. A status request stops after 32 batches;
incomplete admission remains pending and the existing reconcile cadence resumes it.
Reconciliation yields between bounded batches until an ordered traversal completes,
then gives the observed pending backlog to the scheduler and awaits its rebuild.
It can rebuild that work even when concurrent writes prevent clean certification;
the owner retains traversal completion so another status caller cannot hide that
progress. Changes discovered afterward continue on the existing cadence, including
newer revisions of sessions that were already rebuilt.
Writer receipts invalidate readiness without resetting an in-progress cursor.
Maintenance reaches later keys before starting another pass, and only a full pass
at a stable owner revision can certify a clean store.
The planner consumes this owner's pending list.
Search keeps its hit read, host readiness exchange, and original-connection
revision check in one worker task while independent searches remain parallel.
A separate, bounded search lane keeps writable readiness checks from occupying
the workers serving committed history, reactions, and progress-card reads.
A changed hit snapshot keeps the indexing hint. Read-only
searches also retain their results with that conservative hint when writable
maintenance is unavailable.
After clean traversal commits, the owner publishes readiness with the physical
database's committed write token. Search consumes that fact before borrowing a
writer, without a TEMP-status query or write grants. Committed writes invalidate
readiness; idle writer retirement preserves it while another native reader retains
the database admission. Physical admission retirement discards it. No durable tables
or migration are added. Shipped synchronous
durable SDK callbacks and operator maintenance retain their native reconciliation
adapter; moving those callbacks to another thread requires a separate SDK cutover.
Their one-shot orphan cleanup retains ordered, indexed owner-set differences
rather than per-row membership probes. Incognito has no SQLite projections to
reconcile.

Per-session readiness polling uses the existing read-only transcript worker.
Readiness waits retain their original execution owner across lazy reader loading
and forward cancellation to queued reads. Re-admission after retirement waits for
the underlying database close, including native cleanup, to finish. A committed
finalization stays successful if retirement prevents any later orphan-sweep batch
from starting; the next preflight detects and removes any remaining derived rows.
Incognito uses the memory actor; native maintenance and deletion scopes keep
their existing owner.
Store shutdown joins accepted publication and planner lease cleanup; a newer
scheduled owner cannot be consumed by an older retired pass. Schemas, retention,
permissions, and update behavior are unchanged.

The transcript reconcile pool uses its bounded worker's FIFO queue. At a completed
session boundary, a planner yields when another reconcile operation is present,
so a large backlog does not monopolize the worker. Each resumed pass refreshes
its backlog in preflight; scheduling does not retain priority reservations.
Direct reconciliation awaits its observed backlog; Gateway startup runs that
maintenance after readiness, with cancellation tied to startup lifetime. The pool
retains one worker, and lease release tasks bypass backlog admission.

Deferred agent recovery reads deletion status through the shared-state worker.
Native preparation checks the current journal before transaction and commit
admission without reentering SQLite on the host. These checks belong to each
startup request; reusing the native actor for ordinary work does not retain them.
Committed deletion invalidates the captured pending admission before observers
run, while rollback and replacement admission owners remain unaffected. Startup
migration reads deletion status, retained paths, and registered owners once per
startup pass through the shared-state worker, preserving pending-versus-completed
cleanup diagnostics. A later startup reads fresh facts; an overlapping deletion
is enforced by database admission and cleanup owners without repeating discovery
between maintenance phases. No schema, retention, permission, or update migration
changes are required.

Callers should request domain operations, such as claiming a cron run or
appending a transcript report, from the store that owns the invariant. That
owner selects and decodes rows, validates current authority, commits changes,
and publishes the result. Avoid exposing a generic SQL callback to application
code or adding an asynchronous wrapper around an existing asynchronous facade.
The plugin KV API already has asynchronous methods over its SQLite owner.

Worker inference admission, terminal completion, cancellation, and restart
recovery execute in the shared-state worker. The inference owner registers
pending starts before awaiting persistence, retains accepted provider and native
work through cancellation, and keeps local settlement errors separate from the
worker protocol's terminal outcome. Each write keeps its synchronous transaction
and current-authority checks inside the worker admission boundary. The existing
terminal replay keys, JSON payloads, retention limits, schema, and restart
recovery policy remain unchanged.

Ordinary operator approval lookups, verdicts, expiry, and allow-once
consumption execute in the shared-state worker. Pending replay uses a per-session
view seeded in bounded read-worker pages and maintained by committed approval
receipts. Closing or replacing the database retires the view. Replay expires and publishes due
approvals before listing the pending set; the pending query excludes expired rows
without repeating that sweep. Lookups retain expiry, and both reads retain
corrupt-row repair transactions; history pages use the read-only worker. The
approval manager retains live authority and decision handoffs, checks
authority at transaction and commit admission, and joins accepted mutations before
retiring their local bindings. Startup orphan closure and pruning remain boot
admission operations. Stored bytes, schemas, retention, and update behavior are
unchanged.

Captured request authority survives worker waits and is rechecked before lookup,
verdict commit, reconciliation, and response publication. The store shares FIFO
admission across worker operations and the retained v2026.9.4 opaque SDK commit
guard. That explicitly selected compatibility family runs the same kernels in a
native transaction so a guard that uses SQLite never waits on its own worker's
writer lock. It is not a failure fallback. Removing this exception requires an SDK
contract that can require worker-safe guards. History remains on the read-only
worker, with full request checks outside its storage work. Legacy exec/plugin
read and resolution handlers carry the same original request authority through
expiry, prefix lookup, and verdict admission. An unknown verdict outcome gets one
readback under the original physical database admission and captured maintenance
and schema scopes without retrying the write. Replacing that owner
leaves the verdict uncertain even if the replacement contains matching approval
bytes; local settlement rechecks the original admission after readback. Settlement
retains auto-review provenance only from that operation's postcommit receipt and
preserves the unanswered no-route fallback contract. Runtime resolver IDs can be
shared or null; a matching row without a receipt cannot establish auto-review
provenance. Such a verdict stays locally uncertain, while a distinct device or
channel winner settles as an operator decision. A confirmed pending readback
clears an inconclusive attempt. Delayed reconciliation retains the original
database admission until that uncertainty is resolved. Retries recheck that owner
before work and at transaction/commit admission; a pending readback cannot clear
a replaced owner's fence. Cancellation still closes local executable authority
immediately when durable admission is refused.

Autonomous expiry rearms its existing timer after a definite worker overload or
unavailability refusal. The retry retains the original database, maintenance,
and schema owner and checks the unchanged deadline in the same CAS.
Later verdicts and reconciliation retain that pending entry's owner until local
settlement. They cannot adopt a replacement or redirect the write to another store.
Closing or replacing that owner stops the retry. Cleanup failures and uncertain
write outcomes do not authorize replay; ordinary corruption retains its existing
denial behavior.

Request config custody follows committed policy publications. Equivalent snapshots
and settings unrelated to approval auth or session routing preserve the request.
Until the request binds its approval's source session, the retained facts include
the whole agent roster and session store inventory. Once bound, it retains the
routing facts plus the stores that source resolves through, so adding, removing, or
re-storing an unrelated agent preserves it. Shared fixed stores keep their co-tenants,
and a retired source owner keeps the inventory its store discovery scans. Changes to
retained facts permanently revoke the request, including a change restored before
the next worker check. Handler completion releases its publication
listener; worker commit checks consume the retained revocation fact without loading
config, profiles, or session rows. Native-compatible requests retain the same
publication fence in addition to their synchronous SDK guard.

Bundled in-process agent callers still compose opaque guards from their run,
profile, and receipt authority owners. Those native-compatible carriers and custom
guards that synchronously read placement, tool, or environment state require a
separate owner migration before the complete approval flow is free of parent-thread SQL.
That migration must prepare authority through those owners and retain live commit
checks; it must not treat internal agent identity as WebSocket authority or drop
the external SDK guard contract.

Worker environment inventory is a committed, revisioned projection owned by its
store. Startup hydrates through the read-only worker scope; runtime mutations use
the shared-state SQLite worker broker and re-read environment, credential, and
placement authority inside the committing transaction. The broker rechecks live
caller authority before commit, and the store fences changed authority until
committed facts are installed. Environment reads remain available when the worker
proves that the environment record is unchanged except for its error text and update
timestamp; credential reads independently require the complete credential row to be
unchanged, so credential-only commits fence credential reads without fencing environment
reads. Transfer capabilities keep their separate authority and lifetime checks.
Attachment reads remain available during unrelated
metadata commits only when the worker proves that the complete attachment record
is unchanged, including the activity timestamp used by idle-cleanup guards.
Replacement and closure retain their publication fence. Binding-only attachment
reads can continue during the activity-touch command, which changes no ownership
fields. Timestamp-sensitive reads retain the activity fence for idle cleanup.
Activity recording warns on persistence failure without failing an authorized request.
List and keyed inventory reads use the projection.

Bound worker execution identities and delegated approval checks prepare selected placement
facts asynchronously through the existing placement reader. Retained checks
consume the placement owner's live claim incarnation without issuing SQLite
queries. Authority-changing placement kernels publish their existing postimages
at the outer commit before observers; nested rollback discards those changes.
Release and readmission cannot revive an earlier capability, even with identical
claim fields. Compatible draining and retained local claims keep their authority,
while database replacement, restart clearing, or an uncertain transaction owner
revokes it. ACK, workspace metadata, and bundle updates do not independently
revoke claims. Other placement reads, mutations, and their exact in-database checks retain
their existing transaction boundary; moving those mutations and internal opaque
approval carriers to workers remains separate work. External opaque SDK guards,
stored rows, schemas, permissions, and update behavior are unchanged.

Worker binding captures the complete original session target before preparing its
claim authority. The bound identity and transcript capability retain that same
store, lifecycle revision, and writer identity. Source validation still uses the
session accessor's synchronous row check; moving that separate owner to prepared
async custody remains follow-up work. The retained placement claim checks do not
repeat the placement row read inside that source guard.

Placement activation and prepared-environment consumption retain their existing
synchronous atomic parent transactions. Node pairing uses its existing write
worker and carries inventory changes in its committed receipt. All three publish
fields already prepared by their transactions through the same inventory owner,
before observers and without another SQLite read. Revisions reserved at commit
admission preserve newer publications when a delayed worker reply supplies the
rest of the committed row. Retention reads bounded pages
in a read-only worker, applies the existing demand policy, and deletes only exact,
still-unreferenced observations in the write worker. Shutdown joins accepted writes;
stored rows, schemas, retention policy, configuration, and update behavior are unchanged.

Gateway maintenance owns global plugin-state expiry in the shared-state worker.
The sweep samples expiry time inside its admitted write transaction and deletes
at most 1,024 rows. Writer waits leave the Gateway event loop available, while
the captured maintenance scope and database lifecycle still authorize the operation.
Gateway shutdown joins admitted maintenance work; expiry, storage formats, and
update behavior are unchanged.

Task retention also runs in the shared-state worker. Maintenance keeps its existing
task selection, sweep time, and cron-history limits, then rechecks each selected
task inside the admitted transaction. Cron overflow selections retain their original
partition and ranking facts across asynchronous preparation; changed rows wait for
the next sweep. Before deleting overflow, the worker checks its current partition
rank inside the write transaction, since a changed peer can bring an unchanged row
back within the history limit. The read worker prepares the exact row and a
fingerprint; the write worker verifies that source before mutation and rechecks
live authority before commit. A compact native commit receipt preserves the known
outcome if result delivery fails, without replaying the write or carrying task
payloads through the commit channel. Deletes remove the task, delivery state, and
execution-owner metadata together; cleanup-deadline stamps preserve delivery and
activity timestamps. Committed receipts update resident indexes and activity before
observer events, while newer task publications supersede stale replies. Deferred
flow effects retain their existing bounded retries after a cleanup stamp. A known
cancellation commit needs only projection repair; uncertain writes are not replayed.
Shutdown joins accepted work. Retention policy, schema, and update behavior are unchanged.

Warm profile checks read existing email, provider, and Gateway-owner identities
without writer admission. Missing identities and display-name changes recheck
their authoritative rows inside the existing write transaction. Exec authorization
commits batch pending requests in order through the shared-state worker; unchanged
policy snapshots require no write transaction. Changed batches reread policy and
agent-deletion fences before committing, and execution rechecks current authority
against the captured database owner. SQLite write contention stays on the worker
for these commits. Transaction diagnostics report slow native admission and
transaction holds. Schema initialization,
durability, migration, and update behavior are unchanged.

Sandbox registry lists, point lookups, backend/scope runtime IDs, and browser
registry reads execute in the shared-state read worker. CLI management and
runtime provisioning await the same domain APIs. Reads retain inherited snapshot
and disposable-source scopes, preserve read-only and missing-state behavior, and
join native reader cleanup before returning. Doctor imports legacy registry rows
through the shared-state writer, with host transaction and commit admission under
the captured maintenance scope. Imports retain sequential per-row transactions,
existing-row precedence, and sharded-before-monolithic ordering; source cleanup
waits for durable acknowledgement. Container registry updates, completion, and
removal execute through the same writer, preserving captured inputs, immutable
fields, update/remove ordering, and removal-intent guards. Docker and Podman use
the existing pending/ready state for one-time setup; interrupted setup retains
its container and data and cannot be reused as ready. Legacy entries without a
readiness marker keep their existing behavior. Browser writes, reservation/lock
primitives, removal-intent admission, and currentness callbacks retain their
existing synchronous owners. Existing records need no schema or data migration,
and retention is unchanged.

Shared-state writes serialize through `BEGIN IMMEDIATE` on their actual database.
The waiting job keeps its FIFO position and capacity reservation. SQLite admission
retains its busy budget; only admission retries, never an admitted write. The host
rechecks current authority during preparation, before native execution, and at the
same operation's transaction and commit grants. Cancellation before native
execution joins accepted work without replaying the command.

Startup, schema mutation, and offline maintenance share one removable process-owner
sidecar. On Unix it lives under the selected state directory's temporary storage;
on Windows it uses the user's OpenClaw locks directory. Ordinary database access
checks that owner for conflicting maintenance without acquiring another lock.
Workers obtain schema authority from their live host operation; serialized paths
and environment selectors grant no authority. Normal release removes the owner
sidecar. Ordinary state writes create no separate coordination database.

The broker admits up to 128 outstanding requests per worker. A busy worker does
not consume another worker's request capacity. Count-only overflow waits in
FIFO order for up to 10 seconds; queued and retained input across all workers
shares a 256 MiB byte budget.
Byte, message, and store limits continue to refuse immediately. Oversized streamed
inputs still require immediately available admission instead of retaining the
complete input in the waiting queue. Admission timeout
or host drain rejects waiting requests before dispatch; caller cancellation
releases a waiting request, while dispatched writes retain their native outcome.
Maintenance scopes continue to drain accepted work. A rate-limited warning reports
admission queue depth and wait time. Node and Bun brokers created with the admitted
native-close capability use two to eight worker threads based on available CPUs;
Bun brokers created without it retain one worker per store actor for their lifetime.

Legacy native host writers service the same job's admission port
between short native `BEGIN IMMEDIATE` attempts, including path aliases. This lets the
worker finish while the host is inside a synchronous native caller. Successful
worker execution settles its native transaction before result framing; the broker retains operation admission and transport
credits through the complete result. Unsettled native work retains custody until
worker exit. The same per-job port services bounded result frames while a native
host writer waits. The broker receives the complete outcome, joins required worker
exit, and reports cleanup
separately without discarding that outcome or replaying the write. Incomplete
result delivery retains its existing unknown-outcome handling. Final publication
and follower dispatch run after synchronous native wait servicing returns.
Preparation refusals retain that port through terminal cleanup replies too.
The shared-state owner retires the exact unavailable actor after accepted callbacks
finish across all clients sharing it, so the next call opens a usable actor without
retrying the prior write.
Nested callbacks return their completed outcomes while further commands on the
failed actor refuse without waiting for the enclosing callback to close itself.
Retirement cleanup failures retain existing retry custody and report separately
from the completed outcome.
Native host writers, Gateway lifecycle ownership, and source-handle
preparation retain their existing owners. Schemas, retention, and update behavior
are unchanged.

Outbound queue enqueue writes execute in the shared-state worker. The host captures
stored JSON custody and its state context before waiting, while the existing
transaction owner preserves namespace conflicts, exact preparation comparisons,
and atomic media-stage consumption. A complete enqueue result remains authoritative
through later worker cleanup. Recorded transaction rollback preserves ordinary
media cleanup and best-effort live sending. When execution may have occurred but no publication
result is available, recovery retains queue custody and staged media; best-effort
sending does not fall back to an independent live send. Native settlement alone
is not evidence that a rejected command did not commit. Random insertion without
a media stage keeps its single upsert inside the same tracked transaction, so an
observed full rollback supplies authoritative nonpublication evidence. Other
rejections without that evidence remain unconfirmed outcomes. Recovery
owns terminal audit publication while custody is retained. Media preparation and
callbacks stay on the host. Media stage creation, cancellation, pruning, stable
preparation checkpoints, and other queue mutations retain their existing owners.
Schemas, retention, and update behavior are unchanged.

Managed outgoing image metadata lookups and cleanup inventories read through the
shared-state worker, retaining their writable, creating database-open behavior.
Typed columns, ordering, cleanup claims, and original-media references are unchanged.
Downloads retain ticket or owner authorization and current transcript membership;
verified descriptors and post-render thumbnail checks remain in place. Inserts,
message-commit promotion, and cleanup claim/deletion transactions also run in that
worker. Promotion reserves its records synchronously at transcript commit, then
the transcript owner joins the accepted work before publication or release. Each
record retains its transaction and replay behavior, including partial promotion.
Cleanup cannot overtake an accepted promotion of the same record. Native commit
receipts survive a lost ordinary reply; an unknown insert outcome retains its
original bytes without accepting a revoked channel result. The channel read owner
settles the original descriptor together with metadata custody, preserving file
identity checks. Cleanup retains the insert's captured database admission; retirement
preserves committed bytes without accepting the result or adopting a replacement store.
Schemas, retention, and update behavior are unchanged. Doctor
imports and native session metadata reads keep their existing owners.

Delivery queue maintenance expires tombstones and reads media custody in the
shared-state worker. Stage expiry retains its existing transaction and unfinished
delivery inventory, including retained migration media. Gateway shutdown joins an
accepted queue sweep through filesystem cleanup, and replacement maintenance waits
for earlier cleanup generations. Each sweep keeps its captured state directory.
Queue and staging formats, retention limits, writable database preparation, and
update behavior are unchanged; send admission and settlement retain their owners.

Personal repository publication options scan receipts in the shared-state worker.
The reader validates every matching pending receipt in the existing timestamp and
request-ID order, retaining only the latest status. Title and body content remain
in the worker; older corrupt receipts still fail the read. Options recheck current
caller and session authority after waiting, then consult the shared publication
owner. Prepared personal account status rechecks its current generation and
account without repeating network verification. Empty repository results retain
the non-repository workspace owner's fallback. Database-open behavior, publication
writes, schemas, and retention are unchanged.

Shared GitHub publication options and status read committed receipts through the
independent read worker when the admitted native database still matches its
physical path. They retain the source owner and recheck session and workspace
authority after waiting, without copying the live database for each observation.
Cold sources and unavailable or replaced native paths retain artifact-preserving
snapshot preparation. Schema, permissions, and update behavior are unchanged.

Project recents consume profile-scoped, recency-ordered candidates from the Gateway's
session-row projection, including archived rows, until eight distinct results are found.
Committed receipts maintain the creator index; uncertain metadata uses the existing
worker admission. Ordinary recents do not reconstruct a combined session store.
Observed checkout requests still consume the broader prepared metadata selection.
The existing selection owner maintains
physical-store and sentinel precedence through committed row and topology publications;
listings do not reread or rebuild the durable session stores. Recent-project ties retain
physical-store and SQLite binary key order. Incognito entries remain with the
memory actor and never enter the durable resident selection.
Other combined-store listings use the existing session-transcript worker.
Federation captures physical targets,
options, and a transferable environment before waiting, preserving normalized
keys, ordering, and admission diagnostics; unavailable reads remain errors.
The Gateway resolves current profile aliases and disclosure
scope after preparation. The history owner retains every selected durable store
through the batch; store close revokes the pending listing instead of
letting it reopen a later store generation. Resident row topology prepares retained-deletion
and registered-owner facts together in one deferred read transaction in the existing
shared-state worker. Combined-store discovery and every query scope consume that same
snapshot; unavailable deletion history remains conservative. The projection retains its
original source lifetime and rechecks configuration and publication epochs after waiting.
Synchronous consumers use prepared topology; pending refreshes do not revoke PR subscriptions.
Incognito reads use committed memory actor facts; physical durable-store
resolution retains its existing owner. Checkout-deletion reference checks and
final exact-row authority checks remain synchronous; prepared listings do not
grant deletion or session authority. Schemas, retention, and update behavior are unchanged.

Worker-placement session evidence moves durable target inventory and bounded
identity reads to that same session-transcript worker. Target discovery requests
registry rows only when ownership depends on them; cold reads use the existing
shared-state fixed-read worker and host registry memo. Native read failures become
unavailability only after reader cleanup and worker retirement settle. Discovery captures
configured paths, legacy sibling families, and environment before waiting; unknown
physical owners retain conservative close custody until their readers retire.
Closing an agent, path, or matching root revokes pending discovery. Missing reads
do not create databases, and current evidence takes precedence over unknown and
absent evidence. Incognito evidence comes from its memory actor.

Subagent recovery checks session identity and execution ownership through that
read worker. Each check acquires finite reader custody against its captured
physical source and returns only the fields used by recovery policy. The native
handle retains one last-key projection under the existing connection revision;
writer receipts, rollback, and file replacement invalidate reuse.
Incognito checks use committed memory actor facts.
Missing stores remain missing: interrupted-run bookkeeping and requester settlement
continue with child effects suppressed, and a newly appearing store invalidates
the captured absence.

Session signals, transcript failure reports, and Browser cleanup claims carry
those restrictions through their existing native write admission. The worker
checks the source revision again after the host grant; caller authority remains
live through admission. Accepted writes and claimed cleanup retain their original
settlement owners. The change adds no persistent projection, schema, retention
rule, or update migration.

A retained, already-admitted native reader can continue its committed session
admission for one worker request. The database owner binds that continuation to
the live source connection, physical file, policy, and readiness. Missing or revoked
continuations retain strict fresh-reader validation; the worker does not publish
borrowed admission into its reader cache. Malformed rows retain their existing
per-row uncertainty within a valid continuation. Placement retirement still uses
its existing live placement, claim, and environment checks; this read migration
changes no destructive-retirement permission, schema, retention, or update behavior.

Session-row placement display facts use the shared-state fixed-read worker. Each
batch reads placement, move, pending workspace result, and environment facts from
one committed snapshot. Resident rows refresh after owner publications; archived
pages and private exact reads prepare only selected rows. Presentation consumes
prepared facts without reopening SQLite, and host-only conflict payloads remain
bound to the captured placement generation, environment, epoch, or retained
workspace-result claim. Placement mutations, authority checks, schema, retention,
and update behavior keep their existing owners and contracts.

Observed-project discovery and the CLI's lossless worktree cleanup result read
managed worktree registry records through the shared-state worker. The read
captures its database before waiting and preserves record ordering, cleanup
outcomes, removed records, and the existing creating-open behavior. It does not
inspect checkouts or reconcile lifecycle state. Creation, removal, restoration,
run leases, and cloned-project deletion checks retain their existing owners;
these observational reads do not establish that a checkout is unreferenced.
Provisioned snapshot path ledgers, file-state metadata, and individual binary
chunks also read through that worker. Removal and restoration await the data and
retain their current guards after those waits. Missing and malformed metadata,
chunk ordering, schema, snapshot writes, and recovery policy are unchanged;
these data reads do not move the entire cleanup or restoration flow off-thread.

Profile enumeration for user lists, session-member pickers, and human-mention
directories runs in the same shared-state worker. Ordered profile metadata,
tombstones, emails, and verified GitHub handles retain their existing query owner;
avatar bytes are not part of enumeration. Mention directory preparation respects
the existing profile-version invalidation, then evaluates current requester,
session, and role policy and publishes the RPC response in one synchronous step.
Prepared directory rows are descriptive
facts, never permission or current alias authority. Project recents prepare aliases
from the committed profile catalog and retain live merge-authority checks across
their disclosure waits. Profile creation,
display-name and role changes, explicit avatar uploads, identity merges, and final
identity/permission lookups keep their existing native owners.

Chat startup prepares its requester from the profile catalog retained by the
session projection. Metadata reads the current merge head after preparation
waits and rejects a changed client identity or retired physical database. A
missing catalog leaves optional metadata unavailable without opening SQLite.
Legacy email clients resolve their alias through the canonical profile owner,
reusing its committed email bindings when resident and its existing profile
transaction otherwise.
Committed creation updates the same resident catalog before profile observers,
including retained reconciliation when result delivery fails. Other profile
mutation and authorization paths retain their existing owners. Schema, migration,
update, and retention behavior are unchanged.

Post-login Tailscale avatar adoption reads and conditionally writes through the
shared-state worker. Its transaction follows the current merge target and preserves
every non-null avatar, including an explicit empty upload. Committed descriptors
update the existing profile catalog before observers run; later edits and merges
published by the host profile owner remain authoritative. The catalog retains its
existing process-local freshness contract. Uncertain result delivery retains a fixed read-only
reconciliation of the original physical source through close, without replaying
the mutation or converting the original error into success. Failed reconciliation
or reader retirement remains owned by store close for retry. Profile schema,
avatar bytes, fetch limits, and final identity and permission checks are unchanged.

Subagent registry mutations use one row owner, including registration, cancellation,
replacement, completion, requester wakes, and recovery. Per-row FIFO admission
precedes synchronous planning against immutable published values; multi-row plans
admit their sorted keys together. The worker compares digests of the stored payload
and indexed ownership columns before writing, then returns acknowledged versions.
Conflicting writes refresh authoritative rows through the read worker and replan up
to three times. Genuine execution, cancellation, and requester-cohort ownership
loss remains an explicit rejection.

Only committed postimages become resident rows. Runtime custody follows the same
execution across metadata publications, while actual execution replacement revokes
it. Recovery after an in-process Gateway replacement acquires a new runtime
incarnation under row admission without changing the durable execution generation.
Eligible terminal session-state events share the row transaction. Unknown write
outcomes fence affected rows until restoration from the store; they never authorize replay.
The digest requires no new column, schema migration, or updater behavior, and also
detects writes from older processes that cannot maintain a new revision column.

New subagent runs record the spawning requester's restart source in
`requesterOperatorSource` inside `subagent_runs.payload_json`. It uses the same
bounded recovery-source codec as queued inputs; unavailable sources are not
stored. After a Gateway restart, completion recovery re-admits that source under
current policy, so the woken parent turn has the requester's original scopes, and
the turn's own admission still checks session access. A refused source leaves the
result unbound, the same as any other failed recovery. Rows without the field
(older runs) use the recorded session principal, otherwise the System write
baseline, never admin. This adds no table, column, index, schema version, or
backfill. Older builds ignore the field and apply the fallback they use for rows
they write themselves; the retired `operatorRecoverySource` field stays ignored.

Private requester-settle wakes retain `privateInput` (the dispatch run ID and raw
prompt) inside their existing `subagent_runs.payload_json` wake state before
Gateway dispatch. The same row transition owns retries; this adds no table,
column, index, schema version, or scheduler. Accepted input can be transformed by
transcript hooks or reduced to a hash/outcome receipt, so it cannot reconstruct
the original raw request. Later descendant delivery and findings updates must
not change that request under its existing idempotency key.

The field is optional and needs no backfill. Wakes already dispatched by an older
build retain their existing strict input comparison: if the original raw prompt
cannot be reconstructed, a mismatch remains a refusal, never permission to
replace accepted input. Older builds ignore the field and may discard it when
writing wake state; rollback therefore loses this retry guarantee without
changing transcript bytes or requiring reverse migration. Upgrading again
cannot recover raw bytes already discarded by an older writer.

The prompt has the same private scope as the existing child findings. It is
retained only with the pending wake, removed when the wake settles or is
cancelled, and cleared when its retry identity resets. New yield generations
replace the wake. Each member of a frozen batch retains the shared wake value,
so temporary storage grows with prompt size times the number of batch members;
there is no extra payload read or write transaction. Registry deletion removes
it with the row. Current requester, cohort, store, and execution authority still
revalidate before dispatch; the saved prompt grants no authority.

An ordinary follow-up to a completed child creates a new task and execution while
retaining the completed row's pending parent delivery and receipt. The same row
transaction fences the predecessor's session effects; its exact execution and
requester custody still own announcement retries. Each turn reads its own transcript
result and uses its own announcement idempotency key. Paused continuation and steer
replacement retain their same-task adoption semantics. No schema migration or
updater change is required.

Provisional cancellation claims keep registration pending until their owner releases
or confirms them. Existing persistence notifications wake the wait; work cancellation,
Gateway drain, and database retirement dispose its subscriptions. A released claim
permits a fresh guarded descriptor write after known refusal or supersession, without
recreating the subagent run. A confirmed Stop can retire an old failure callback; this does
not treat the registration's own publication error as a completed takeover.
Launch and failure handoffs use the same claim wait. Cleanup rechecks live
authority at session dispatch and each attachment filesystem mutation. An
already-started context rollback is joined once; cancellation does not replay it.
Definitive dispatch removal remains with the cancellation owner and does not
wait on its own claim.
Scheduler removal closes its callback work scope to wake claim waits, joins
admitted work, and then runs preparation disposal in a fresh cleanup scope.
The callback retains its first start and admitted cleanup promises, so scheduler
retries repeat only failure settlement, preserving the original dispatch error.

Registration withholds its launch descriptor until persistence is acknowledged.
The native subagent registry first persists the queued intent without a descriptor,
then publishes the descriptor under the same captured run, generation, session,
and database authority. If descriptor publication fails or its outcome is unknown,
local launch stays withheld and the durable intent, session, prepared context,
and attachments remain available for restart reconciliation. Restoration settles
a descriptorless queued run without launching it again.

Failed registration clears the durable launch descriptor before publishing the
terminal native execution and completion facts. Settlement retains its original
error and terminal timestamp across registry-only retries. A newer run generation,
confirmed Stop, or lost database owner prevents a late write from replacing the
current owner. Unknown writes are not replayed. Cleanup rechecks session ownership
and retained cancellation claims before changing prepared resources. No separate
Tasks record or managed flow participates in admission or settlement.

Update-check telemetry reads its cached response and retained session-creation
count through the shared-state worker. Successful responses use the existing
machine-state transaction, which preserves a newer persisted response. The CLI
awaits preview reads, and Gateway maintenance joins accepted checks through
persistence before shutdown retires shared state. Consent, payload fields,
request policy, cache periods, and the bounded in-memory retry state are unchanged.
Cold CLI plugin-inventory preparation remains with the plugin metadata owner.

Plugin conversation standing approvals load and upsert in the shared-state worker.
Core publishes an always-allow grant only after durable completion, serializes cache
fills with grant publication, and joins admitted binding operations before lifecycle
reset clears the cache. Requests recheck conversation ownership after storage waits.
Approval scope, one-use decisions, channel binding APIs, and Doctor imports are unchanged.

Copilot SDK session bindings use these worker-backed data operations. The harness
serializes binding reads, writes, and in-memory publication per OpenClaw session;
reset and shutdown join admitted binding work and deferred compaction cleanup.
Failed persistence retains the existing in-memory fallback. Binding formats,
compatibility checks, namespace limits, and expiry remain unchanged.

Hosted official plugin-catalog snapshots read and write in the shared-state worker.
Missing-state reads do not create a database. The existing write transaction rereads
the current snapshot before checking signed-feed sequence and payload consistency.
The hosted loader receives the same monotonicity error type, so rejected writes
retain the accepted snapshot. Marketplace refresh awaits persistence before clearing
its catalog cache and applying the result to the Gateway. Feed verification, expired
snapshot visibility, install authority, and the stored representation are unchanged.

Web Push subscription reads, VAPID identity, approval-delivery receipts, recovery,
and expired-target cleanup run in the shared-state worker. Normal paired browser
mutations also run there with authority retained by the WebSocket request owner.
The worker resolves current profile bindings on its transaction connection, while
host admission checks retained client, scope, request, and shared-auth state.
Selected-account mismatches keep the original error and execution-phase details.

Opaque request callbacks retain the native mutation kernels required by the tagged
SDK contract. Their full callback runs at the native write boundary. This family
is selected before storage begins; worker failures never redirect to native SQL.
Its remaining migration belongs to the actual in-process resolver, session, and
run authority producers. Accepted ordinary RPCs keep their reconnect behavior.

Gateway handlers and notification senders await storage results; receipt preparation
returns the committed target IDs before final recipient and approval checks. A private
FIFO scope orders subscription mutations with the final subscription read, synchronous
policy checks, and send start. The scope ends before awaiting provider completion;
slow network delivery does not block registration. The scope uses the existing worker
request and byte limits for its separate bounded waiting interval and joins shared-state close.
Expired-target cleanup still compares the sent registration, and concurrent VAPID
initialization returns the first committed identity. Read-only identity lookup does
not create missing state. Existing tables, additive schema preparation, Doctor
imports, retention, and notification payloads are unchanged. Pairing, profile,
user-preference, and visibility checks outside transaction admission retain their
separate synchronous owners.

Asynchronous mutable cron-store loads run in the shared-state worker, including
the existing retired-job deletion and runtime-authority repairs. The connection-bound
load kernel preserves their separate transactions, partition keys, and fingerprints.
Completed repair facts invalidate host scheduler snapshots before the load settles,
including when a later load stage fails. A snapshot retains the host revision captured
before loading; intervening writes leave it stale for the next load. An unavailable
worker result or a failed load without a reported repair also invalidates the cached
revision without replaying the operation. Error causes used by Doctor diagnostics
cross the same closed-field error graph, without changing ordinary broker errors.
Unguarded cron saves without transaction hooks also execute in that worker, using the same
connection-bound kernels as native hook-bearing transactions. Full replacement,
runtime-only updates, quarantine changes, and changed-row merges retain their
existing transaction boundaries. Save results publish committed or uncertain
invalidation before settlement. Internal service callers receive an operation-bound
revision; intervening host writes leave the returned snapshot conservatively stale.
Evicted revision entries fall back to the existing global publication sequence,
and stale save receipts use a negative marker that cannot match a current revision.
Public save signatures and return values are unchanged. Service add, update,
declaration convergence, and removal use the existing retained-outcome worker
admission. Callback functions stay with the caller; only prepared changes and
receipt facts enter the worker. Enabled schedulers retain full replacement and
atomic quarantine, while passive writers retain changed-row merges. The native
transaction fences full replacements against the originally loaded definition and
runtime rows, and independently rechecks authority sidecars. Runtime-only saves
cannot certify newer definitions against an older service snapshot. It applies
receipt retirement and owner fences with the job change, and retains its result
before commit. Private drafts
become visible only after confirmed native commit and settlement; a missing reply
does not replay the mutation. One-use creator grants retain their original
issuer and scope for repeated live checks without redeeming the token again.
Effectful caller preconditions execute once, and their observed target is checked
again by the native transaction. A refused job or receipt mutation invalidates
the scheduler's cached observation before another edit; a foreign receipt owner
can finish without publishing a local revision. Unchanged declaration validation
does not mark a user mutation as committed. Ordinary removal deletes scratch in
that same transaction. Agent-roster compensation retains its separate scratch-cleanup
boundary until the roster outcome is known. Doctor metadata callbacks, synchronous
diagnostic reads, and full creator-session/harness currentness predicates retain
their existing owners and remain separate caller-migration work.

Ordinary scratch and heartbeat-proposal writes use that same Cron worker. Job
existence and scratch revision are checked in one transaction; guarded service
writes also bind the current job definition and retain live caller authority at
transaction and commit admission. Only an actual scratch write marks its business
completion receipt. Unset tombstones, byte limits, source provenance and uncertain
outcome handling are unchanged. Doctor's migration and compensation keep the same
synchronous kernel. Ordinary scratch reads use the shared-state reader, with job
definition and scratch in one joined statement snapshot. The service rejects a changed
definition, and the Gateway rechecks the caller before returning private content.
Scratch reads and writes reuse the original projection's creation-time fallback
for legacy rows missing that metadata; finite persisted values always win.
Heartbeat preflight awaits scratch before selecting its session and pending events.
First-use schema opening still belongs to the shared mutable worker; Doctor's
named maintenance readers remain synchronous. This changes no schema, retention
policy, public API or installed-updater contract.

Stream state, source retirement, loss counters, and external failure updates also
use the retained-outcome Cron worker. The transaction rereads the target row and
its runtime authority, preserves grant projections, and checks logical source
ownership before changing source-qualified state. Counters remain monotonic across
source replacement. The host captures its physical store, service generation, and
default-agent resolver before waiting for the service lock, then checks them at
transaction and commit admission. Shutdown can still retire its stream source.
External failures retain the existing policy and do not terminalize a run receipt.
After a known commit, the host joins the history attempt under that original source
before publishing the finished event and alert. A lost ordinary reply does not skip
those effects or replay the write; uncertain outcomes do not publish. A committed
source retirement carries its exact identity through an operation failure so the
stream owner can finish its conditional status write without replaying retirement.
The original failure is still reported, and the final write retains its source checks.
No stored format, public method, or retention policy changes.

Skipped-run outcomes, startup catch-up planning, and reservation cleanup use the
same worker and synchronous row kernel. Native transactions combine current row
markers and receipts with host activity and exact local reservation facts; the
host rechecks those facts before granting commit. Startup receipt cleanup and
deferred schedule comparisons remain atomic and preserve stored row order for
staggering. Manual, scheduled, and startup cleanup keep their distinct missing-row
and marker predicates. Captured caller and storage authority survive queue waits;
committed completion can finish across a scheduler restart in the same store,
without admitting new work for the retired generation. Cleanup retries require a
known non-commit, and later startup cleanup cannot replay an earlier committed or
uncertain reservation write. A committed skip keeps its original history attribution
and notification default even if routing changes before completion; captured absence
cannot adopt a newly configured recipient. Transport availability and alert-cycle
checks still run at delivery and settlement. The synchronous service writer is removed; native
transaction kernels remain inside their existing storage owners. Schemas, stored
bytes, public contracts, retention, and installed-updater behavior are unchanged.

Cron recovery observes each batch in one shared-state read-worker snapshot. Healthy
live receipts need no writer admission. A missing receipt table uses its existing
writable first-use initializer before observation resumes. Process liveness and
local receipt ownership remain with the host; observation never grants repair
authority.

Each necessary repair runs in its own shared-state worker transaction, rereading
the exact receipt, job markers, and Cron history. The host supplies current routing
policy and revalidates database, scheduler, cancellation, and receipt ownership at
transaction and commit admission. It retains the serialized outcome before granting
commit; a matching compact native commit receipt certifies publication even if the
ordinary worker reply is lost. Notification intents carry delivery facts without
execution payloads. The host sends them only after commit and native settlement.
Schedule maintenance and settled alert delivery use that same retained-outcome owner.
Maintenance reads active receipts and updates unowned jobs in the worker, with host
reservations and active-job facts prepared under the transaction and checked again
before commit. Alert results update only the exact run, alert timestamp, and
notification identity while delivery remains unsettled. Committed maintenance rows
and notifications publish once even when the ordinary worker reply is lost.

Startup, timer recovery, foreign-receipt monitoring, and settlement waiters use this
same owner under the existing partition lock. If a later repair candidate fails or
the generation retires, earlier committed interruptions still publish after reloading,
before new scheduling work. Retired timer batches join reservation cleanup and release only
the execution slots they acquired. Schemas, retention, and update behavior are
unchanged; guarded saves and execution authority checks retain their existing owners.
Foreign-receipt monitoring reconciles recorded run ownership and settlement; it
does not probe SQLite versions or authorize another process to write live Gateway
databases.

Read-only Cron inspection runs its native open, row decoding, and close in a
bounded worker task. Ordinary cold reads and artifact-preserving cold reads keep
all SQLite execution off the caller thread. Artifact preservation uses the
existing snapshot owner. The parent owns staging before dispatch and waits for
the source-copy child and reader worker to exit before retiring the staging token
and removing copied bytes. Missing databases remain absent, legacy layouts
are not migrated, and Doctor retains its existing schema checks and errors.
Failed worker retirement or snapshot removal remains registered with the existing
state lifecycle owner, so store-owner cleanup can retry that same resource without
replaying the read or releasing its pins prematurely.

Direct Cron execution checks await the same read worker before dispatching a
payload, sending a webhook, or publishing a script result. The worker reads the
active receipt, current job, and requested agent-deletion facts in one read
transaction. Each check retains the run's original database context, bypasses
inherited discovery snapshots, and rechecks cancellation and the active marker
before the effect. A reopened database cannot replace a retired run context.
Missing receipt storage refuses execution without creating tables. Synchronous
message-action and message-source guards retain their existing current-read
owner; these finite awaited checks do not replace those later effect guards.

Doctor awaits quarantined Cron rows through the shared-state read worker. The
existing query order and payload decoder remain with the Cron store; captured
source ownership, inherited snapshots, schema errors, and missing-database
behavior come from the existing reader. Observing quarantine never creates or
migrates storage. Standalone quarantine registration captures its original source
and serializes the recovery records before awaiting the existing Cron writer.
Doctor waits for that registration before archiving a legacy quarantine file;
refusal or an uncertain write outcome leaves the file available for recovery.
The same synchronous batch kernel remains inside full-store repair transactions.
Legacy sequence ordering, first recovery timestamps, record identities, and
retention are unchanged. Other Doctor fingerprint and metadata transaction hooks
retain their native owner.

iMessage outbound receipt recovery reads the external Messages SQLite database
through the shared worker broker. Its plugin owns the read-only GUID queries;
each recovery operation retains its read-only connection through polling and
joins worker cleanup before the send publishes its receipt. Numeric message IDs and the latest matching sent message keep their existing recovery
rules, including the five-second polling deadline. The same plugin-owned worker
reads iMessage's local startup watermark and finishes cleanup before the transport
check and watch subscription. Empty databases retain the pre-first-row cursor;
unavailable databases retain the existing fallback. Conversation-binding queries
also use their plugin-owned worker.

iMessage persisted echo reads, writes, and failed-send cleanup use the plugin-state
worker. Sends await provisional echo persistence before transport and cleanup
before reporting failure. Inbound echo matching awaits persisted facts before
choosing whether to dispatch. Recovery cursor writes use the async keyed store
and the selected state engine. The plugin serializes its cursor updates and
preserves the greatest admitted row for each account and database. Cursor keys
hash that pair so they work on PostgreSQL; legacy keys are adopted once.
Durable ingress joins each cursor update before admitting the next row and joins
admitted work on shutdown. Existing namespaces, stored values, expiry, and best-effort failure
policies remain unchanged.

The iMessage reply cache also hydrates and persists through worker-backed keyed
stores. Its owner allocates short IDs in memory without yielding and serializes
counter, eviction, and entry writes; callers join persistence before completion.
A successfully read counter remains available if later entry hydration fails.
The shared action dispatcher awaits async conversation matching and cold
hydration before entering the action, including the first action after a restart. Existing cache
namespaces, record shapes, TTLs, limits, and best-effort failure policy are unchanged.

Discord presence cooldown reads, claims, and conditional rollback use the shared
state worker. The listener rechecks current policy and Gateway generation after
storage waits, queues greetings only after a durable claim, and joins admitted
work and rollback during provider shutdown, including work detached by reconnect.
The same namespace, eight-hour expiry, and capacity policy remain in use. Discord
thread binding restoration at channel-manager creation, provider startup, and
registered subagent hooks uses the shared state worker. Concurrent cold reads share
one load; a synchronous compatibility caller that initializes or mutates the
registry while that load is pending keeps its newer state. Provider startup stops
acquired binding managers when startup is cancelled or reconciliation fails. Snapshot writes and
public synchronous binding APIs retain their synchronous owner and completion
contract. Moving those writes requires preserving immediate unbind persistence
and preventing older writes from recreating removed bindings; row comparison
tokens alone do not identify an absent binding incarnation.

Agent creation provenance displayed by the agents CLI, Gateway roster, and local
TUI is read by the shared-state worker. JSON CLI output reads only its configured
agent IDs; tree and Gateway output retain full ordered enumeration and enum
validation. Cold reads retain database creation and feature schema initialization.
Provenance recording and retirement deletion execute through the shared-state
writer. Synchronous incarnation checks and final-effect guards remain with their
lifecycle owners; collection and retention are unchanged.
Incarnation checks read current committed rows without joining a worker's writer
lock or inheriting a discovery snapshot. They do not create state or initialize
schema: absent optional provenance remains empty, while a missing mandatory
deletion journal or malformed state refuses authority. Writers retain schema
initialization.

Memory-host event appends and bounded journal reads execute on the shared state
worker. The plugin-state owner allocates the sequence, rereads the cursor and
retained tail, writes both rows, and applies retention in one synchronous write
transaction on that worker. Caller event fields are serialized before admission;
the owner adds the sequence while preserving the existing stored JSON and keys.
Reads use the existing-only worker path and do not create a missing database.
Public event helpers and exports await durable completion. Cursor eviction,
namespace-wide append ordering, sibling row budgets, and rollback remain unchanged.

Matrix's live sync cache loads and persists through the shared-state worker. The
client factory awaits the loaded cursor and clean-shutdown facts before publishing
the client, so startup's replay decision sees the previous completed shutdown.
The SDK's synchronous cursor getter stays memory-only. Complete cache reads, writes,
and deletion serialize by storage root within the process. Chunk writes still publish
metadata before deleting the previous generation; deletion, flush, and quiescence
join the same persistence owner. Cache-load failures remain visible on persistence,
and the existing version, namespaces, digest validation, debounce, and host floor
are unchanged. Matrix storage-root selection, initial metadata, crypto-state scoring,
and startup imports also use worker-backed keyed stores. Selection preserves the
claimed primary-root shortcut and same-device token-rotation rules; archived
roots remain excluded. Metadata comparisons preserve concurrent token claims and
device updates. Imports finish before archival, and failed archival preserves
completed imports and unrelated files. Device backfill remains nonblocking at startup;
monitor retirement cancels and joins it before releasing storage. Hosts without
data-only comparison support retain the existing native metadata and import decisions
under the declared plugin API floor. Worker failures never select that fallback.
Monitor bot-account discovery awaits selected credential reads after authentication,
then checks cancellation before acquiring the client or installing handlers. Each
identity uses one observed credential and the shared account-readiness rules; no
namespace scan or new bulk-read capability is required.
Approval actor and reaction approver lists resolve from account configuration without
reading credentials; native delivery eligibility still checks enabled and configured
account readiness. Synchronous public account readiness and package auth-presence checks
retain their separate SDK contracts.

Node-host launch and turn journals execute on the same shared-state worker.
A supervisor shares one admission and settlement owner across both journals,
so an unknown turn outcome also fences physical completion and capacity publication.
Launch admission retains its separate observation and admission transactions;
process inspection remains outside SQLite, and admission rereads the observed
owner before adoption. Turn claims read their physical owner in the insertion
transaction, and physical settlement closes unfinished turns atomically.
Supervisor cancellation closes local admission before waiting for the journal.
Ordered, bounded result processing joins turn persistence before publishing a
physical outcome or releasing its slot. Shutdown joins accepted journal work
and native settlement; failed cleanup remains retryable, and unknown write
outcomes cannot release ownership. Schema, receipt retention, and update
migrations are unchanged. Prepared-workspace persistence and the synchronous
plugin workspace-acquisition contract retain their existing owners. Node-host
stdout consumption uses native pipe backpressure while persistence waits;
the existing pre-journal aggregate limit and individual frame limit are unchanged.
Consumption failure requests the existing adapter stop and joins native completion.
An unconfirmed native wait joins accepted result persistence, rejects late frames,
and leaves physical cleanup with its existing deferred owner.

Reef registration binding reads, reservations, finalization, release, and setup-session
persistence use the shared-state worker. Their existing comparison contracts
remain unchanged. Keys and migration guards, trust edits, review decisions and
capacity changes, cursor advances, and rejection reservation/completion now use
complete synchronous worker operations. Each command reads authoritative rows
and applies its whole change in one transaction. These operations share the
existing writer FIFO, quotas, TTLs, and accepted-work settlement. A lost response
does not permit replay.

Audit appends and ordered event groups recover expired staged entries, link
predecessors, enforce the retained suffix, and advance the head in the same
transaction. A still-live legacy append lease is refused without mutation;
pending and garbage records remain readable after upgrade and rollback. Audit
reads observe the head and retained entries in one worker operation. The audit
format, cryptography, retention window, schema, and update behavior are unchanged.

Cursor operations validate the bound identity and monotonically advance the row
inside the worker. The inbox awaits persistence before publishing its cursor and
joins admitted writes on shutdown. Review insertion and eviction of the selected
completed record commit together; decisions return the request they changed.
Stored bindings, cursor JSON, review digests, ordering, capacity, and expiry remain
unchanged.

Outbound preparation commits the proposal and reads current peer/review facts in
one command. After external guard classification, finalization commits the audit
event group plus either review state or the exact delivery binding. Final relay
initiation checks an in-process receipt. Sanctioned mutations invalidate receipt
authority before they queue; online foreign database writers are unsupported.
This path adds no freshness or schema probes between operation steps. External
guard and transport work remain outside SQLite transactions.

Bundled Reef requires the current host's operation capability. Its former
older-host native adapters are removed; worker errors propagate to the caller.
Stored registration JSON, reservation expiry, namespace limits, and Doctor imports
remain unchanged.

Reef delivered-message markers use the shared-state worker for lookup and atomic
insert-if-absent confirmation on current hosts. The inbound flow awaits ingress,
then durable confirmation, then relay acknowledgment. Capacity failures keep the
entry parked for retry without evicting live markers. The existing marker JSON,
expiry, namespace and plugin-wide limits are unchanged. These markers retain
their existing owner alongside the compound operations above.

Reef replay claims, renewals, completion, consumption, release, and reads use the
shared-state worker. The replay owner preserves invocation order through durable
settlement and local claim publication; conflicted mutations revalidate the current
claim and reuse prepared completion bytes. Inbound processing joins admitted
heartbeat renewals before returning. Existing-row refusal paths still renew the
stored TTL, and an expired claim remains usable by its matching owner until a
successor replaces it. Stored JSON, encryption, quotas, and retention are unchanged.
The current host supplies both comparison methods. Worker failures never fall
back to a native callback, and domain validation errors surface directly.

Plugin BLOB mutations execute in the shared-state worker with the existing physical
byte and row quotas, namespace eviction, and atomic expiry-metadata claims.
Registration reserves captured-input capacity in the existing broker before copying
bytes or awaiting actor preparation. Dispatch takes over that reservation, and drain
revokes pending preparation and joins its settlement without replaying a write.
Their reads use the retained read-only source owner, preserving snapshot selection,
missing-store behavior, and open-versus-read error classification. An interrupted
read without an authoritative receipt remains unobserved; it is never treated as
proof that no query ran or as a missing entry. Primary, acceptance, and cleanup
errors remain in the same error graph. Plugin callers await durable results, and
Diffs joins background cleanup before its service stops. The schema, stored bytes,
TTL backup rules, and update/migration path are unchanged.

Gateway client device-token reads, writes, and clearing run in the shared-state
worker, including origin-bound tokens. Callers capture the state environment,
input, and admission before waiting. The token owner keeps its existing codecs,
comparison fences, and transactions. Read-only clients retain artifact-preserving
reads and never create missing state. Reconnect waits for accepted persistence,
and client shutdown drains it before returning; supplied cancellation and owner
guards are checked again at worker admission. Device identity creation and the
compound pairing recovery transaction retain their existing owners. Fresh token
mutations acquire and release lifecycle custody on the same worker as token-data SQL.
One-shot calls initialize that actor during request preparation, before starting
the RPC timeout, without reading or caching token facts.

ClickClack discussion generation reservations and pending-open recovery records
use the shared-state worker. Generation mutations compare the current row and
serialize through settlement; an old finalizer cannot clear a replacement
generation. Channel creation awaits durable quarantine and rechecks the live
account and active session after storage waits. Service stop closes admission
and joins accepted operations, including work that has not yet reached the
channel mutation queue; restart awaits that drain. Existing generation JSON,
namespace limits, retention, and binding/tombstone finalization order are unchanged.
The declared 2026.9.4 host floor retains uninterrupted native mutations only when
comparison methods are absent, until the minimum host guarantees them. Worker
failures never select that compatibility path. Binding storage, revocations,
and synchronous visibility retain their separate owners.

Read-only workspace setup and attestation snapshots execute in the retained
shared-state read worker. Alias resolution and the associated rows share one
read transaction. Bootstrap preparation and Doctor readiness await that result;
inspection does not create missing state or register aliases. Selected snapshots
and artifact-preserving scopes keep their existing lifetime and cleanup owner.
Generic composite preparation and borrowed-source backup retain their native
owners. Attestation refreshes use the shared-state writer's native SQLite
transactions, with live host
checks at transaction and commit admission. Every observation retains its durable
timestamp so the 24-hour disappearance guard survives restart; unchanged generated
hashes reuse the transaction's stored rows. Mutable workspace reads, setup writes,
and Doctor alias repair keep their existing transaction owners. Schemas,
retention, and update behavior are unchanged.

MCP grant preparation reads exec approval policy through the independent shared-state
read worker. The policy owner captures the original database path before yielding
and keeps legacy-file migration checks, normalization, denial results, and
warning throttling on the host. The reader preserves inherited snapshots and joins
accepted reads before disposable source cleanup. Missing stores stay absent, and
worker failures never retry through host SQLite. Execution-authorization callbacks
consume the current policy from in-process committed write publications, seeded
by the existing authorization worker operation. Pending or unknown policy writes
fail closed at execution; completed writes replace the policy before the next
execution check. The callbacks no longer open or query a native reader. Policy
mutation, restore, and initialization keep their existing worker owners; Doctor
retains its synchronous maintenance transaction.

Use Kysely for ordinary queries and mutations. The current
`getNodeSqliteKysely` facade compiles queries; `executeSqliteQuerySync` runs them
on the supplied `node:sqlite` connection. Calling Kysely's asynchronous
`execute` method on that facade is an error. Query compilation with another
dialect can identify syntax dependencies, but does not prove driver behavior,
isolation, or database compatibility.

Progress cards remain durable session state under their existing agent-database
owner. Native subagent execution, completion delivery, and cancellation are owned
by the subagent registry; they no longer require task or flow projections. Status
reads use native run state rather than restoring a shared Tasks registry.

Terminal subagent cancellation prepares retained child-session rows in the
shared-state read worker, retries after registry publication changes, and applies current
live runs last. Each synchronous decision retains the original database admission.
Refused writes leave the last committed projection intact. Cold reads retain
acknowledged row changes until their first full snapshot, and restoration from the store
replaces those facts under the same database owner. Returned records cannot
mutate immutable resident rows.
The progress observer uses its existing live-run owner, matching the admission
and generation checks that already require a live entry.
Inspection links prepare their configuration through the existing asynchronous
config reader. Delivery rechecks its claim after that wait, then resolves the link
from the captured config during its synchronous send decision.

Artifact scope resolution preserves session-key and run-ID precedence and checks
retained request authority, current runtime configuration, and session visibility
after awaited preparation. Request-owned cancellation and revocation stop
downstream work; ordinary reconnects retain their admitted request authority.
Artifact session metadata and final download authority retain their existing owners.

Offline `status --json --all` checks for existing built-in memory data through
memory-core's retrieval worker before constructing a memory manager. The check
retains current and shipped table recognition, missing-store behavior, and
best-effort read failures without creating or migrating a database. Custom memory
slots and explicitly configured memory retain their existing selection paths.
This moves only the presence check; memory-manager diagnostics keep their own
lifecycle and execution contracts.

Gateway, embedded, and TUI session lists use resident materialized rows and the
subagent registry's owner-maintained memory snapshot. Each durable session store
is hydrated when first admitted, replaced, or reintroduced; departing stores lose
their projected rows. Committed owner publications mark affected identities dirty,
and bounded refresh batches yield through the shared session-list work budget.
Clean list, describe, and event snapshot reads execute no SQLite statements.
Refreshing a dirty row may use the existing exact-key readers for its cold facts;
requests never rebuild the combined store or reload the subagent registry.
External workers publish committed changes through their owning bridge. After
projection readiness, selection, authorization, and presentation use the current
caller identity in one synchronous boundary.

Native agent registration joins worker settlement before publishing topology.
A witnessed commit invalidates retained discovery even after a temporary schema
scope ends, while publication still checks the original physical database owner.
An unknown outcome invalidates pending facts without inventing a commit receipt
or replaying registration.

MCP catalogs prepare required session metadata before deciding whether a session
preview is available. The preview pairs committed model-lock metadata with the
current sharing identity. Grant, execution, and Gateway checks run again after
awaited work, including when returning a cached catalog. These changes require no
schema, configuration, retention, or update migration.

Cold compact subagent inventory loads through the shared-state read-only worker
before projection readiness. Its resident snapshot belongs to the physical
database generation, so publications from temporary maintenance scopes do not
discard it. Registry replacement and restoration replace the snapshot; named
writes patch it. Close, replacement, and first database creation invalidate old
facts, and publications accepted during a pending read take precedence over its
reply. Private database snapshots never populate the live database's resident facts.

Controlled-run listing selects the latest visible child generations before
hydrating their physical payload IDs. Descendant counts use compact facts;
yielded-child execution and prompt-result readers retain scoped session reads
that include retained generations.
Collector waits subscribe before preparing selected payloads. Their consuming
frame reselects current ownership and completion together, so unrelated
publications cannot postpone an elapsed deadline. Cancellation joins the pending
read before releasing listeners. Optional history child hints may be omitted
after an ordinary query failure settles; admission, cancellation, and cleanup
failures still propagate. Storage repair, schemas, retention, and update behavior
remain unchanged.

Approval audience discovery also prepares compact subagent lineage before
registration. Stored parent links retain their existing session reader, including
incognito routing. An unavailable optional registry query preserves live-memory
lineage and stored-parent fallback; admission, cancellation, and cleanup failures
still propagate. Registration rechecks current authority after preparation and
at write admission.

Gateway `session.members.list` and `session.members.listEvidence` read full
membership rows and current session metadata together in one SQLite snapshot on
the projection worker lane. They do not queue a second session read behind
transcript history. Both methods recheck the exact session instance and current
management rights after the snapshot settles, including ownership changes made
through released synchronous SDK writers without complete resident publication. Member ordering, actor evidence, and
missing-database behavior are unchanged. Incognito membership and metadata use
committed memory actor facts; the durable synchronous session-store facade
retains its existing compatibility contract. Profile and
creator catalogs and membership writes retain their existing execution paths.
There is no schema, configuration, retention, or update migration.

Watched upstream-session discovery runs its existing single-query snapshot and
row decoding in the shared-state worker. The monitor awaits that snapshot and
checks its stop signal before using it. Catalog grouping, duplicate-watcher
suppression, ambiguous-agent filtering, and best-effort failures stay unchanged.
Single-link reads and their immediately guarded writes retain their synchronous
owner until their complete freshness and mutation boundary moves together.

Onboarding recommendation reads use the shared read-only worker owner, preserving
no-create behavior and independent lifetime from the Gateway's writable actor.
All five mutations run in the shared-state worker. Each mutation retains
its workspace key and existing compare-and-update transaction; an answered offer
cannot be reopened by a delayed scan, and a stale checkpoint cannot overwrite a
changed offer. The wizard awaits selected-set persistence before installation,
checkpoints each completed skill install, and records official plugin outcomes
only after configuration is saved. Recommendation CLI commands await persistence
before reporting success. Each worker owner retains its pending operations through
native cleanup; the stored format and retention rules are unchanged.

Gateway user-preference RPCs and Talk appearance reads resolve merged profile IDs
and access preferences in the shared-state worker. Preference writes keep profile
resolution, quota validation, and mutation in one synchronous write transaction;
Gateway replies and changed events follow completion. Profile merge and consent
updates retain their connection-bound kernels. Web Push browser settings use the
same preference workers while holding subscription snapshot custody through
preference completion. Request and profile authority are rechecked after awaits
and at transaction and commit admission; replies and preference-change events
follow guarded completion. Device subscription mutations keep their deferred
start after snapshot preparation.

Background upload and removal replies use the asset metadata and preference
already committed by their worker transaction, without reading either row again.
The existing profile, expected-value, quota, and commit-authority checks remain.

The shared read-only worker owner retains inherited snapshot and disposable-source
scopes until the task acknowledges native reader cleanup. Fixed reads share two execution workers
with the existing pending-task and captured-input byte limits. Successful reads
reuse their worker and native reader on Node and Bun, checking
physical file identity and schema admission on each read. Results are never cached.
Path-specific retirement joins acknowledged reader cleanup in every worker before
releasing file custody. Private snapshot readers still close before task completion.
A completed reply retains its worker slot until acceptance.
Node and Bun with the native-close capability close individual readers after
30 minutes without use and can keep workers after targeted cleanup. Bun without
that capability delegates the same idle interval to worker retirement and joins
worker exit when a reader closes or is replaced, including private snapshots and
host-requested cleanup. A healthy read alone does not retire its worker.
Long-lived pool hosts select SQLite and await the native-close decision through
the existing library owner before creating pools. Workers inherit the current
decision at creation; an early worker remains conservative for its lifetime,
while replacement workers inherit the completed decision.
Failed replies and cancelled tasks retire their exact worker without stopping
unrelated reads. Whole-cache close drains accepted resources, including any remaining
avatar settlement reads, before retiring the shared pool. A failed resource drain
retains that pool for store-owner cleanup retry. Native handles stay open, so the
close releases its read seal; each retry seals reads again before draining.
A failed native retirement keeps the seal, and so does a replacement file
published at that path before the retry. Path-specific close drains only
operations admitted for that database.
A best-effort quarantine read preserves the domain result, but unconfirmed
quarantine reader cleanup also requires worker retirement before source release.
Its original failures remain available if that retirement fails. Once validated,
a quarantine decision remains a refusal even when its reader fails to close;
the integrity error retains the cleanup failure as its cause.
Ordinary fixed reads observe independently committed database
state, even when an unrelated cached native cursor still sees an older snapshot.
The cached writer stays open and retained through read settlement; its captured
physical identity is checked before and after the reader opens and on result
acceptance. Its read pin exposes no database: ordinary fixed reads do not query,
back up, join, or end that connection's transaction. Snapshot borrowing keeps its
native-transaction refusal. Explicitly selected snapshots keep their original private source.
Fixed worker reads that preserve artifacts from a closed source retain their
private ownership tokens in one shared staging child, separate from copy and query
workers. Each private query reader also holds a token read lease through its native
close, so staging-child failure cannot remove bytes under an active query. Cleanup
awaits token retirement before removing copied bytes; failed close and unacknowledged
cleanup retain custody. Allocation uses the existing reclamation rules.
After acknowledged staging-process exit, the same inspector and exclusive token
locks reconcile retirement before a replacement session releases the retained bytes.
Artifact-preserving fixed reads over a cached native source also use that token
owner. They retain
the original source connection and backup owner, recheck authority around awaited
preparation, and join token cleanup before releasing the source borrow. This moves
token SQLite work, not the native backup or the reader's callback SQL.
Generic composite callbacks and already-open native source backups retain their
existing snapshot owner.
These preparation paths can still execute main-thread SQLite. The published SDK
preparation helpers also retain their synchronous `cleanup()` contract.
A copied-state error is returned
to that reader without becoming a confirmed failure of the live cache; native
access and transaction owners retain their own version checks, failure latching,
and corruption eviction. Failed read cleanup remains registered for store-owner
retry; source snapshots and pins stay owned until task cleanup, including required
worker termination, is acknowledged. Maintenance scopes join admitted reads before
their resource, reference, and handle cleanup phases.
A cached reader records shared maintenance ownership only after the worker enters
its schema-validated query callback, including when that query later fails.
Startup and schema refusals do not transfer ownership.

Node-host configuration loads for connection, runner startup, and node-only status
use the same independent read-only worker. Both readers preserve missing-store
noncreation and existing JSON, metadata, and configuration validation. They capture
the selected state environment before waiting and recheck retired-file refusal on
that original root before accepting the worker reply. Managed nodes retain the
shared existing-schema scope without taking over schema repair. Configuration
replacement retains its synchronous transaction owner.

First-use session-group registration runs in the shared-state worker. Existing
categories return without writer admission; missing names are rechecked inside
the synchronous transaction that allocates their position and inserts them.
Session creation and patch callers await registration before publishing a groups
invalidation. Both preserve the durable session result and warn when catalog
bookkeeping fails. Patches also refresh only the catalog on uncertain outcomes;
retrying the same category assignment repairs a missing registration. Catalog
reads and other mutations, defaults, and sidebar ordering retain their owners.

The host captures the database path, state environment, and current admission
before awaited work. The shared worker owns its underlying connection and schema
opening, with Gateway schema authority granted by its live host operation.
Classified database errors survive transport, and store close joins worker
operations and native cleanup. Cold subagent-registry restoration reads through
the shared-state read-only worker before installing its resident snapshot.
Asynchronous runtime-configuration preparation also reads Template consent provenance
in the shared-state worker; the synchronous configuration loader retains its
existing compatibility path.

Dynamic model resolution awaits persisted auth-profile reads. Agent-local and
legacy shared credentials use the isolated read-only child, so reads can coexist
with the agent database's memory publication worker. Selected snapshots retain
their owned private source. Relocated shared credentials
and selected personal accounts use the shared-state worker. Missing
stores remain missing. Bounded transfer frames preserve complete credential
rows without an aggregate size limit. Reader cleanup settles before the result
reaches model preparation; host-owned overlays and migration checks retain
captured persisted facts and revalidate after cleanup. A recorded refusal on an unreadable inherited agent store
does not hide healthy local credentials; selected-store failures still propagate.
Credential mutations and synchronous SDK readers retain their existing owners.

Bounded CLI and provider-setup auth scopes prepare shared ownership and portable
credentials through the same shared-state worker before invoking their callback.
Each scope reads fresh credentials and retains its original state root across
preparation. Database close or a shared ownership change prevents delayed scope
entry. Nested and concurrent scopes keep separate read-through views; OAuth
refresh material remains with its existing owner.

Embedded-run lazy entry loading prepares pinned library descriptions through the
shared read-only worker owner. Each uncached load captures its library pin values
and state context before workspace preparation and publishes combined entries only after
both preparations and current-owner checks finish. Database close invalidates
pending preparation even when the library entries are cached. Workspace source
changes during preparation retry the in-flight load; completed cached entries
remain stable, and concurrent loads retain the first complete publication.
Workspace filtering still precedes appended library pins; workspace-only loads omit them. Workspace
plugin discovery retains its existing synchronous metadata path. Schemas,
retention, and update behavior are unchanged.

MCP OAuth storage reads, pending callback lookup, and requester counts run in
workers. Read-only operations retain the captured store and the caller's snapshot
and artifact-preserving scope through the shared-state read owner. Its existing
worker pool owns queue admission, and store close joins accepted reads and
worker cleanup. Provider creation prepares the redirect facts required by the
SDK's synchronous metadata getters; credential and discovery callbacks await
fresh storage reads. An earlier read cannot replace metadata acknowledged by a
later write. If a write reports an error after a possible commit, the provider
requires an acknowledged read before serving metadata again. Login callbacks
recheck their current lifecycle after awaited reads. Status and inventory reads
do not create state. Runtime lease acquisition, verification, renewal, release,
and bounded mutations run in workers under the original captured context.
Transactions reread the exact lease and obtain live caller authority before
writing and committing. Token callbacks lock cancellation at commit admission
and report saved credentials only after acknowledgement. Store close drains
accepted lease work before releasing its exact owner; an uncertain write retains
the lease barrier. Native maintenance and Doctor keep their existing owners.
Lease verification releases each read snapshot before waiting for host admission,
then rereads the exact unexpired owner from current committed state. Host scheduling
does not pin the WAL; writes and renewals retain their transaction-held checks.
Schemas, retention, durability, and update behavior are unchanged.

MCP Events retains a non-secret authorization incarnation from the same OAuth
credential owner. Existing OAuth JSON rows gain `authorizationId` through the
leased writer when first observed by an event consumer; no new table or schema
version is introduced. Successful token refresh preserves the ID. Logout,
current-token terminal rejection, and authorization-code replacement retire it.
The writer fences retained observations before granting commit and publishes
only non-secret lifetime facts through native commit receipts. Known rollback
restores the previous observation; unknown settlement remains unavailable until
the database lifecycle is retired. Fresh read-worker observations detect
credential changes made outside this process. No lease spans a subscription
request or its synchronous webhook verification. These facts authorize neither
tool execution nor a replacement account: event admission still requires the
original Automation and caller authority. Remove event jobs before downgrading
to a runtime without this lifetime contract, and verify target-release database
compatibility. Removing jobs cannot reverse a schema upgrade; an incompatible
target requires restoration of a compatible pre-upgrade backup.

Auth-profile-backed event sources use private `authorizationLifetimes` metadata
in their existing credential JSON rows. Only explicitly observed profile IDs are
enrolled, through credential-preserving worker transactions. Missing-profile
incarnations remain as non-secret selection tombstones so a local override or
removal followed by identical-byte reconnection cannot revive an inherited
subscription. Explicit upserts replace the incarnation; the refresh owner
carries continuity through its existing claim, settlement, rollback, and peer
inheritance operations. Incoming serialized metadata cannot grant continuity.
Canonical reads bypass the runtime row cache; final synchronous guards consume
the credential writer's token-free publication. This adds no credential store,
table, scheduler, or credential-bearing run history.

Doctor imports retired MCP OAuth JSON through the same shared-state worker.
The host retains exclusive maintenance ownership, the retired runtime's file lock,
and the original source claim while the worker reads receipts, atomically imports
credentials with their receipt, and records source removal. Existing SQLite
credentials and explicit logout retain precedence. A definite pre-commit failure
restores the source; an uncertain import keeps the Doctor claim for receipt
verification on the next run, without replaying the write. A confirmed commit
retains its result even when delivery fails, and reports that failure. Published
updaters still invoke the same Doctor repair path; no schema or stored format changes.

Requester MCP setup reads its sorted authorization set in one current read-worker
operation. The worker decodes selected rows in caller order and returns only
status facts; each message still observes current storage before runtime reuse.
No schema, stored format, migration, or updater behavior changes.

Model-context reads and session transcript preparation use the session-transcript
worker with separate bounded queues. Background preparation cannot occupy the
foreground context queue. Foreground history and model-context pools each use up
to eight read-only workers, each capped at half the host computation budget
(rounded up). A single-CPU host keeps one worker in each pool. Each worker
retains its own SQLite connections and snapshots; writer admission and final
snapshot validation preserve ordered reads. Database closure joins every reader
in the pool, and idle retirement releases their retained state. Background
maintenance, exports, and SQLite writers keep their existing capacity. No schema,
stored format, or update migration changes are required.
Session exports read events, statistics, and session
classification from one read-only SQLite snapshot, then prepare text and
provenance off the Gateway thread. Conversation and tool text retain their stored
content without secret masking. Reset-recall metadata crosses the worker boundary
with the prepared content. Failed index rebuilds
preserve the published index and retained retry state.
Chunk preparation from captured session text uses the existing local workspace
queue without a durable write lease. File and multimodal preparation retain that
lease, as do all cache, index, and publication mutations. Those mutations recheck
current ownership and session tombstones after awaited preparation.
Incognito transcript reads use the memory actor. Archive materialization and
caller-owned transcript observers retain their existing local execution. Index publication and
restoration remain with their existing database and lifecycle owners.
Cold memory exports restore through the host's existing transcript owner only
after a read reports cold storage; hot exports add no host SQLite reads.
Unreadable stored transcripts, worker admission, and transport failures
preserve the published index and retry state. Startup checks batch transcript
statistics and use the transcript mutation watermark, so same-size rewrites are
detected independently of session activity. The memory source hash carries this
revision alongside its content hash; source modification times retain activity
for temporal ranking. Legacy source hashes refresh once without rebuilding
unchanged chunks. Transcript export hashes and provenance stay unchanged.
The existing chunking revision
triggers a one-time rebuild to repair
previously indexed reset boundaries. Rebuilds reuse cached embeddings when
available and retain the existing atomic publication path.

Branch listing uses the same worker entrypoint with its own bounded background
queue, separate from history and model-context reads. The worker reads one
read-only SQLite snapshot and computes branch summaries; only compact results
return to the Gateway. Both isolates reuse bounded compact caches only while the
physical database identity and transcript watermark match. The Gateway checks
cached summaries before restoration and shares in-flight reads only for the same
database claim, session lifecycle, and transcript watermark. A cache miss reads
in the transcript worker first; only a cold-storage response enters the existing
archive-worker restoration owner. Each caller rejects results after database or
session ownership changes and receives its own summary objects. Incognito
branches use the memory actor. Stored rows, schemas, and
update behavior are unchanged.

The [accepted Tasks and TaskFlow removal](https://github.com/openclaw/openclaw/pull/156532#issuecomment-5798987497)
removes the runtime APIs without changing the shared-state or agent database schema.
The existing `task_runs`, `task_delivery_state`, and `flow_runs` definitions,
columns, and indexes remain unchanged. Non-Cron Task and TaskFlow rows remain
untouched and unused by the runtime; no replacement ledger receives their data.
Cron owns only the `runtime = 'cron'` rows in `task_runs` and preserves its
history and quiet-result bounds. Native Codex pending assignments use metadata
in the existing parent binding. The plugin-owned
[Doctor migration](/gateway/doctor/config-migrations#native-codex-recovery-after-tasks-removal)
reads a shared SQLite snapshot and imports eligible owner-stamped native recovery
facts and terminal results into that metadata. Its per-source Task ID marker
commits with the assignment and survives acknowledgement, native rotation, clear,
and reset; source Task rows remain byte-identical. Unstamped or ambiguous records
remain available for operator recovery with a recoverable warning.
Cron receipts remain the execution and recovery authority; history never authorizes
launch or adoption. Independent audit events and decision facts retain their owners.
Task/flow lifecycle joins and writes remain retired. This migration adds no
runtime Task reader, replacement ledger, or SQL schema change.

Existing asynchronous config observation, recovery health records, and config
audit appends run their SQLite work on this same actor. Each operation retains
its captured database and current admission rather than superseding other
observations. Health writes carry the exact persisted facts from their original
read and compare them inside the write transaction. They merge only the selected
path's changed fields when those facts still match; a failed read cannot supply
an authoritative comparison basis. Other paths and untouched JSON fields remain
unchanged. Audit appends retain the same redaction, insertion ordering, scope
limits, and atomic insertion-and-pruning transaction.

Prepared recovery keeps its originally selected candidate instead of rerunning
the planner at apply. The file effect rechecks the original source bytes and
physical identity, caller authority, and current database admission before each
rename attempt. A changed source refuses the write. Ordinary post-file metadata
retirement uses the existing best-effort failure policy; ownership and
maintenance refusals still propagate. Doctor uses the committed result to reread
the changed file. Unavailable health metadata retains the existing backup-based
planning fallback. Health metadata remains best-effort; the file and health row
are not one atomic transaction. Synchronous config readers and writers keep
their existing APIs; config parsing, validation, and plugin preparation retain
their own execution paths.

GitHub OAuth reconciliation loads persisted config through the asynchronous config
owner. A runtime-config replacement or changed OAuth record during the read leaves
the pending outcome for a later reconciliation. Health comparisons use conditional
writes against every original raw field, including nulls; audit appends read their
sequence and retention count together within the existing write transaction.
Each new operation uses current rows or facts invalidated by owning-writer receipts.
These changes preserve
schemas, retention, synchronous cold-load compatibility, and update behavior.

Gateway, direct-server, and standalone asynchronous config snapshots share the
same validation, materialization, and plugin metadata preparation owners. Metadata
reads use the existing asynchronous state reader without a host-supplied adapter.
Unobserved snapshots preserve source artifacts through metadata completion;
config writes retain their live source authority and runtime activation owner.
Missing-file defaults still load plugin metadata only when those defaults need it.
This routing changes no schema, persisted representation, or publication authority.

Meeting transcript identity, descriptor, notes, summary, utterance, and export-ownership reads use
the shared-state worker. Typed commands call the existing synchronous query
kernels, preserve complete stored results and library error fields, and retain
first-use schema creation. Compound enumeration, matching, and library reads
use one deferred read snapshot, keeping their queries coherent with concurrent
capture writes. Schema creation finishes before the
read transaction, and domain errors are translated after it settles. Store
close drains these reads before closing their worker connection. Export-ownership
queries return the existing ordered row facts; filesystem case, artifact identity,
and hash checks stay with the export owner. Pending and manifest writes retain
their existing transactions. Capture utterance
appends also run their existing deduplication, sequence allocation, and insertion
transaction on that worker. The capture records accepted speech before preparing
its immutable input, preserves its order, and retains authority through native
settlement. Terminal notes and failed-start restoration wait for accepted appends;
terminal callbacks cannot admit new speech. Summary publication checks the captured
input revision, prior notes, and speech sequence in the same worker transaction as
the summary write. The host retains live summary-generation, caller, and abort
checks at transaction and commit admission; stale results preserve prior notes.
Bounded transcript tool list and show
queries execute on the same worker. Standard UTC date strings parse there; other date
formats request the caller's native parser through retained preparation, preserving
temporary skill timezones. A timezone change during such a read rejects the result
instead of mixing interpretations. The query retains its ordering, payload limits,
and synchronous statement snapshot. Session metadata, pending-export markers, and
manifest updates also run in the existing worker. Preparation captures the physical
database and serialized metadata before yielding; the write transaction rechecks
the normalized selector and expected input revision while preserving admitted ID
origin. Export bookkeeping retains the actual export lease through native
settlement, including unknown outcomes, and validates that lease inside its write
transaction. Pending markers commit before filesystem changes, and manifest updates
settle before success returns. Meeting export snapshots now run in the existing
shared-state reader, retaining one private snapshot through bounded chunk
consumption and cleanup. Artifact publication uses private staging and the guarded
filesystem copy owner; it retains the prior best-effort file and parent-directory
sync policy. This temporarily requires one additional artifact-sized copy. Host
lease primitives remain the final live-authority guard before file mutation.

Transcript artifact ownership recovery streams raw utterances in sequence order
through the shared-state worker and returns the SHA-256 digest of their normalized JSONL.
Metadata and summary reads keep their existing separate timing; this does not
create an atomic snapshot across them. Artifact replacement, manifest repair,
and export leases retain their existing owners.

SQLite worker transport preserves complete result values. Results within the
64 MiB inline reply budget keep their existing reply path; larger results are
serialized once and transferred in 8 MiB frames. The original operation retains
its worker until the complete result and cleanup are acknowledged, including
during shutdown. Framing does not paginate or repeat the database query, truncate
results, or change request and queue budgets. Callers still materialize their
complete result in memory.

Worker execute inputs also use bounded frames when necessary. Commands up to
64 MiB can queue and retain their full serialized-byte charge within the shared
256 MiB aggregate budget. Larger commands require immediate admission to an idle
worker and reserve a 32 MiB transport window through settlement. Otherwise,
admission returns the existing overload error without queuing the value or
executing any part of it.
Only complete validated input reaches the backend. The transport queue remains
bounded; an active complete input or result still requires its materialized memory.

Acquire a connection once for an operation and pass that exact connection
through its transactional helpers. SQLite write callbacks remain synchronous:
finish asynchronous planning first, then reread authoritative rows after write
admission. Publish live session changes and other dependent effects only after
the durable write succeeds. A future network-backed owner must preserve that
ordering while awaiting its driver.

The existing per-thread database owners retain reusable live connections for
30 minutes after their last use. Retained consumers, active borrows, and transactions
postpone idle retirement. Incognito has no SQLite connection: the memory actor
retains its state until session or owner close, expiry, or process exit. Agent handles no longer retire solely
because another agent opens a database. Idle retirement preserves WAL checkpoint
and lease cleanup; explicit shutdown, deletion, quarantine, and replacement keep
their existing close and revocation paths. Reuse preserves read admission and
owning-writer invalidation, without changing schemas, stored retention, or update
behavior. The idle window is an internal constant, not a configuration option.

Agent database handles and executors hold a lease that Doctor maintenance waits
for, and no owner can tell an idle holder in another process that an update is
waiting. CLI processes therefore retire an unused agent handle, executor, or
session reclamation Worker 30 seconds after its last use; the Gateway (including
the bare `openclaw` TUI entry) and embedders that install no process role keep
the 30-minute window. Borrowed handles, open transactions, and an executor's
pinned Worker handle keep their lease until the work settles.

Explicit artifact-preserving inspections, private snapshots, and extension-enabled or nested
transaction reads retain their isolated connection and cleanup contracts.

Read-only callbacks made while a cached agent writer holds a transaction use a
separate read-only companion connection. Each call rereads committed rows and
checks the current schema, agent owner, and physical file identity. The companion
retains prepared statements, never an authorization result or an open read
transaction. On connections whose owner enables statement caching, schema-version
checks reuse the prepared `PRAGMA user_version` statement but read its current
value on every call. Authorizer changes, database replacement, and close retain
the existing statement-cache invalidation rules.
Session validation belongs to the admitted physical database:
first admission requires full proof, then the schema-21 pending-key projection
records changes independently of connection lifetime. Startup and initial Gateway
authorization of an unadmitted reader use the existing mutation worker for pending
validation and recheck live authority after awaiting it. Concurrent runtime readers
on the same native database owner share its active validation drain. Each waiter
retains its own lifecycle claim and rechecks physical ownership and session-validation proof
afterward; completion or failure removes the shared drain. Startup's scoped workers
retain their own batch lifecycle. Schemas, stored data, and update behavior are unchanged.
Native readers preserve
their existing main-key admission and raw-row parser behavior; each new reader
checks pending keys without rescanning unrelated certified entries. Synchronous commit guards still read committed
rows. See [incremental session validation](/reference/database-schemas/agent-schema-history#incremental-canonical-session-validation)
for migration and rollback behavior. The companion retires with its writer's
native close, disposal, or replacement, including eviction and update cleanup.
Cold session search retains one read-only connection while synchronously listing
entries and checking their current visibility. Unscoped role-filtered searches
group exact metadata reads per physical store, retaining failures in the original
key order. Each group uses the exact reader's cold-admission snapshot; warm groups
retain ordinary committed reads. Incognito checks use committed memory actor facts.
The entry accessor closes the connection before transcript search, including on
errors; inherited async callbacks fall back to ordinary fresh reads. Prepared
metadata stays within the synchronous request and never caches visibility decisions.
Other cold readers outside the history worker, including
extension-capable readers, remain one-shot; incognito reads use the memory actor.

SQLite and Git worker replies transfer owned byte buffers to the caller; shared
or partial views are copied into an exact owned buffer before transfer.

The history worker retains up to 64 read-only connections across requests, rechecking
schema, agent owner, and physical file identity before reuse. Every request keeps
its own snapshot and current admission checks. Switching databases reuses their
connections; admitting another retained connection evicts the least recently used
one. Missing databases consume no retained slot. The parent keeps custody of all
retained targets. History and search lanes retire surplus workers after 30 seconds
idle while preserving logical reader leases; subsequent reads reopen connections
on demand. The last worker retires after five minutes without pending reads or
retained leases. Database cleanup revokes admission and joins native worker exit
before closing the database. Cold restoration carries the request's same
authority through queue waits and its native commit, so a revoked read cannot
restore rows after database cleanup. These lifetimes change no schema or
migration requirement.

RPC and HTTP history pages, cursor deltas, recent messages, and exact message lookups prepare their
physical target asynchronously and read cold-archive metadata through that same
retained history worker only after a typed cold read requires restoration. Hot
reads keep the atomic reader's existing cold check without a metadata preflight.
Initial metadata
checks share only in-flight work; every queued restoration rereads the metadata
after earlier cold operations settle. The existing restoration owner still
verifies and materializes the archive and retains the 24-hour hot-history cooldown.
Write-side callers keep their existing native metadata preparation and writer
admission rather than competing for foreground history capacity. Cold maintenance
inventory and mutation control SQL also remain with their current owners.

Correlated conversation replies retain their original store and state environment
while waiting for write admission. Capture rechecks the live reply claim and
session lifecycle before recording a replayable reply. Cancellation or a changed
session leaves the message for ordinary inbound dispatch. The durable reply is
recorded before its optional side audit artifact and before completing the waiter;
an audit failure does not discard an already recorded reply.

Outbound queue work captures its state root and external-supervisor mode before
asynchronous preparation. Enqueue, media custody, claims, completion and cleanup
retain that context; SDK reconnect requests capture it before waiting for Gateway
admission or loading the delivery runtime. A recovery root applies to an existing
queue entry, while fresh sends use their selected default root. This context stays
internal and is not added to durable payloads or plugin callback inputs.

Gateway lifecycle notices retain their original shared-state directory and
supervisor mode through asynchronous modifying hooks, media staging, and queue
publication. Immediate delivery, settlement, and retry recovery use that same
captured context. Startup carries it through the sentinel read, revision-checked
cleanup, enqueue, and delivery; public plugin send arguments cannot select this
private context. Runtime retry services and delayed startup callbacks capture
their state at registration and retain it across retries, session lookups, and
update-ledger writes. Current configuration and delivery authority are still
checked when each retry runs.

Standalone session-delivery queue operations run in the shared-state worker.
Producers, recovery, generated-media preparation, and the retry scheduler carry
one captured database context through enqueue, retry bookkeeping, and settlement.
The scheduler stops admission and joins its reads and active drains before the
database closes. Queue payloads retain their JSON serialization boundary before
worker transport. Native subagent admission and settlement retain their own
registry lifecycle boundary. Outbound dead-letter health counts use
the existing grouped-count kernel in the shared-state worker. Health collection
captures its original worker admission before awaiting configuration and other
health work; cached health replies await the count while retaining cached ingress
pressure.

Outbound ACK settlement also runs in that worker. It captures the selected state
root and options before admission, preserves exact attempt ownership checks,
and returns committed media paths before host cleanup. A lost worker reply
fails the ACK without replaying it or inferring success from an absent row;
pre-send best-effort fallback therefore cannot authorize a provider send after
an unacknowledged settlement. Media stays available for existing orphan cleanup.
Other outbound queue operations and media custody remain separate migration work.
Schemas, retained receipts, update behavior, and cleanup policy are unchanged.

Completed same-session `sessions_send` replies use the existing outbound queue
table under `outbound-session-generation-v1`. Each result retains its original
route and exact agent, session store, session key, physical session ID, and
nullable lifecycle revision. Ordinary subsequent turns do not supersede these
rows. Live delivery and recovery prepare generation facts through the session
owner and check them immediately before dispatch; reset, deletion, or replacement
rejects an undispatched result. Already-dispatched sends keep the existing
confirmed or uncertain settlement rules. This queue does not preserve unfinished
model execution or an in-memory completion observer across restart.

The namespace isolates these rows from older readers without changing database
schema versions or disabling ordinary queues. Its media uses `g1-`-prefixed names
under the existing spool owner, limits, and cleanup policy. Older readers leave
those files alone, including unfinished stage files; their cleanup resumes on a
supporting version. A full state backup includes these artifacts, while a
database-only backup still excludes media. Existing snapshot sanitization removes
pending delivery rows, so backup restoration does not resume these replies and
unreferenced media remains subject to orphan cleanup. An in-place restart or
downgrade/reopen retains queue custody. The recorded store and media paths remain
exact; moving raw state does not rewrite delivery bindings.

Queued channel-owner finals use `outbound-command-owner-v1` and `c1-` media names
under the same queue and spool owners. Their pending-final completion carries only
the command owner's opaque authorization reference. Recovery
resolves that original reference through the command-owner policy and checks its
current authority at adapter I/O. Missing, corrupt, or retired references cannot
send; an unavailable read or stale process capture retains retry custody. Returned
best-effort failures use the same settlement path as thrown failures.

Older executors ignore this namespace and its media; they cannot silently omit the
authorization check. Owner-bound session markers are transport-only: queued
payloads own recovery, and a crash before queue admission cannot replay bare text
without its original authority. Existing unbound finals retain their replay policy.
This adds no database schema version or authority store. The schema-19 admission
fence and backup-only downgrade contract still apply; schema-19 readers predating
this queue format cannot send its rows. They may settle an unrecognized session
marker as an uncertainty notice, so delivery after a downgrade and later upgrade
is not guaranteed. Backup sanitization and exact-path bindings follow the
generation queue contract above.

Configured `commands.ownerAllowFrom` owners use a version-2 reference in the same
completion field. The existing `operator.channelPolicy` machine-state row retains
one UUID and a fingerprint of the nonempty allowlist, never its raw identities.
Entries are trimmed, deduplicated, and sorted before fingerprinting; reordering
does not revoke membership. Empty or absent lists retain no configured-owner fact.
The existing pre-publication transaction retires the reference on membership changes,
including removal and restoration. Role and channel-link changes alone do not retire it.
Recovery checks the original reference against that row and the active policy,
then retains the state owner's mutation fence through adapter I/O. No person link,
new table, or schema bump is introduced. Activation records the policy even while
schema publication is deferred; the reader issues references only under published
state schema 19, without requiring another config activation. Older schema-19 policy writers replace this JSON row without the
new field; re-upgrade issues a fresh reference and cannot revive an old grant.
This reuses the existing key deliberately: a separate key ignored by older writers
could revive pre-downgrade custody after an unrecorded removal and restoration.
Older native authority readers compare the whole policy JSON and deny access while
the additional field is present; their own startup publication removes it before
serving that policy and retires linked-owner references too. With no configured
owners, the previous JSON shape is unchanged.
Older queue readers reject the unfamiliar reference version instead of sending.

Outbound lookup, attempt reservation, failure transitions, and restoration run
through the existing shared-state worker alongside enqueue, producer claims, and
ACK. Executable namespaces share stable-intent conflict checks and pending-order
inventory; each mutation retains the entry's namespace and exact attempt owner.

Outbound producer claims and lease renewals run in the shared-state worker. The
existing write transaction rereads the pending row, exact owner, and expiry on
the executing worker. Callers await claim publication; lease stop joins accepted
renewals before cancellation cleanup or acknowledgement can retire custody. An
unavailable claim result leaves its row and media with recovery rather than
replaying the mutation or starting a provider send. The lease period, heartbeat,
retry budget, namespaces, stored payloads, and update behavior are unchanged.
The final provider-dispatch fence and queue settlement retain their existing owners.

Pending outbound failure settlement runs in the shared-state worker with the
captured entry bytes and state context. Its existing exact-row and optional
claim checks decide settlement before cleanup facts return to the host. Only a
confirmed failure releases media; a lost worker reply never triggers a replay
or infers success from an absent row. Unguarded calls still validate terminal
entries before storage opens, and unmatched guarded claims remain no-ops.

Conversation sends, turns, and queue completion retain their logical agent and
physical store while waiting for agent write admission. Retry validation reads
existing operations without recreating them; the queue owner records custody
before transport I/O and reconciles accepted outcomes on that same store. New
conversation bindings reread source policy from the original store after route
preparation and retain the destination owner through the final authority check.

Board mutations, snapshots, and widget document reads expose asynchronous
contracts. Ordinary disk data mutations run their existing synchronous kernels on the
per-agent worker connection, shared with other admitted domains.
Inputs are captured before queued work, and the caller's current authority is
checked at transaction entry and commit. Committed session changes return to the
existing host publisher before the result is exposed; rollback publishes nothing,
and unknown outcomes conservatively invalidate the exact original session without
replaying the write. Gateway callers await persistence before publishing board
changes or replies. Existing-session preflight, source-handle acquisition,
schema/bootstrap/migration, cold `hasBoard` projection, and board reads retain
their own durable contracts. Incognito Board reads and writes use the memory actor.
HTML widget capability actions and protected publication run in the store's immediate
continuation after its authoritative read and current ticket, session, and grant checks.
Database ownership is released before awaiting external work; no Promise handoff separates
the final authorization from its use. Board and progress-card writes capture their physical
database and state environment before joining the shared agent writer queue. Cold opens
use its asynchronous integrity admission, and request authority is checked again before
schema setup and mutation. A changed route, closed request, or revoked session cannot
publish a queued write. SQLite kernels remain synchronous inside their native transactions, with existing
revision, grant, session-existence, and transaction semantics.

Progress-card GET resolves its captured session store through the existing target
preparation owner and reads the card on the session transcript worker. Reads do
not create missing databases or unused card tables. The same worker custody joins
native cleanup and rejects retired owners; Gateway authorization is rechecked
before returning a delayed card. Incognito reads use the memory actor.
Progress-card writes and reset clears keep their existing transaction owners.

MCP App pinning retains its existing source-interaction checks. A delayed adapter must
revalidate that source authority at its actual write admission; checking view registration
alone cannot replace the supported asynchronous interaction policy.
The SQLite owner refreshes that policy after cold-open preparation while holding the
destination writer admission. A revoked source downgrades the pin to read-only and removes
its declared tools before the synchronous write. Request authority is checked again after
the policy wait, so cancellation cannot persist even a downgraded pin. Retiring the admitted
database during that wait refuses the operation without reopening it.

Backup outcome recording and freshness reads expose asynchronous operations from
the shared-state owner. Archive, SQLite snapshot, and Git backup commands await
recording before reporting completion; a recording failure remains a warning and
does not change the backup result. Status and Doctor await freshness before
formatting it. Outcome recording executes its insertion-and-pruning transaction
in the shared-state worker, preserving the 200-row limit and leaving absent
databases absent. Freshness reads use the shared-state read-only worker and remain
non-creating; the Gateway computes the summary from the returned ledger rows.

Explicit session deletion, lifecycle-artifact cleanup, and history disk-budget
eviction prepare their plans inside the session writer queue. When the parent database handle is cold, its
existing asynchronous admission owner runs the full integrity and foreign-key
checks in a read-only child, moving those full checks off the main thread while
retaining that queue position. A supplied caller guard is rechecked before the open
resumes into index repair, schema work, or registration, and before that caller
uses the admitted handle. Coalesced callers retain their own guards. History
eviction also uses this admission when reopening after archive materialization,
then rereads candidate protection before preparing reclamation.

Artifact cleanup resolves session paths only when its file inventory contains
candidate transcript, compaction checkpoint, or trajectory files. Prompt-reference
projection runs only when prompt blobs exist. Age, exclusion, and containment
checks still govern every removal.

Automatic session-entry maintenance first uses the owner's receipt-updated
unarchived count and store-scoped age facts. Writes below the existing cap high-water mark skip
candidate and protection-key reads until pruning or dashboard archiving could
change an entry. A plan records the next age boundary and a 30-minute recheck
deadline under the current age policy. Every maintenance entry point rejects
expired facts, including inline replacement and lifecycle writes that have no
maintenance timer. Ordinary entry writes only tighten the age boundary; entry-cache
revision changes and unrelated external commits do not discard it. Backdated
replacements, archive restores, imports, and Doctor rewrites invalidate it
explicitly. Rollback and connection replacement also discard reuse. Key-inherent
protection does not keep an old primary or external conversation permanently due.
Already-aged entries with dynamic protection wait for the next age boundary or
periodic recheck instead of requiring fresh planning on every write.

Age-fact refreshes use prepared ordered timestamp checks and dashboard key
ranges across every agent namespace in a shared store. Activity checks reuse
the maximum of the recorded activity fields and stop when later
timestamps cannot improve the next deadline. Uncertified rows retain the key
decoder's alias handling; older maintenance readers without the pending
projection keep the full row path. Fresh ordinary stores avoid a full timestamp
projection; dashboard and recent-activity-heavy stores can still require scans.
Archived or protected index prefixes can also add work. Existing count and
invalid-row queries remain separate costs; this is not a constant-work guarantee
for every maintenance pass.

The shared worker connection owns age facts and retains the planning snapshot
before write admission. Applying the plan revalidates selected rows under
the writer lane. Committed entry receipts carry activity changes to that owner before row
observers run; native-compatible writes publish through the same post-commit
boundary. The scheduler coalesces these changes and acknowledges only the batch
consumed by the worker, preserving newer backdates, restores, and inserts across
asynchronous settlement. Delivery settlement retains the count and advances the
deadline from its receipt, so a young store below capacity skips planning and its
empty write transaction. No-op plans retain the database lease check without
discarding age facts after unrelated writes. Rolled-back planning does not publish a fact.

The host retains coalescing, the one-second write quiet window, bounded rejection
backoff, and timers. Its owner binds the physical database path and executor
lifecycle, and retires through asynchronous database-resource cleanup. It needs
no host SQLite handle. The kick wakes at the earlier age boundary or 30-minute
recheck deadline; ordinary writes do not postpone it. Planning reads protection
keys only when age or cap candidates exist. Archives and final deletion retain
post-writer lifecycle checks. Retention rules, cap buffering, forced cleanup,
and active-work, ancestor, and lifecycle protection remain unchanged. No schema
or migration change is required.

Session deletion checks its target and current authority inside the deletion
transaction. A missing or changed target returns the existing entry-mismatch
result while preserving archives already committed by the deletion. Exact
metadata-only deletion with an expected entry uses the admitted session writer,
without a separate planning read or archive worker. Cron run alias cleanup uses
that path and keeps the stable session's transcript. Native-session participants,
pending-delivery protection, and lease-loss refusal remain in the lifecycle owner.
The transaction passes its validated rows to deletion instead of reading them again.
Deletion planning uses a read snapshot on the admitted agent worker, including
historical-generation planning and rechecks. Empty transcript plans use that
writer for removal without starting a reclamation worker. Nonempty transcripts
retain archive extraction and reclamation before publication; pending-archive
recovery, retention, and final authority checks are unchanged.

Prepared session-store updates, entry replacements, and lifecycle upserts use
the same admission for cold snapshot reads and actual commits, retaining their
existing writer position. Warm update callbacks remain direct. Result-only
no-op commits do not reopen a disposed handle. Native deletion and archive
preparation still run outside the writer; the subsequent commit rechecks its
native owner's authority after any awaited admission.

Session-bound plugin-state operations and worker workspace recovery reprepare
session facts once in a short read snapshot if a concurrent commit interrupts
their revision check. Unrelated session writes do not invalidate the operation.
The snapshot ends before the host grant or recovery callback; both paths still
reject changed ownership facts, a replaced database source, or revoked authority.
Mutation guards and plugin-state comparisons retain their existing conflicts;
no write is replayed. Schemas, stored data, public SDK contracts, and update
behavior are unchanged.

Subagent cancellation preparation can reuse a borrowed native database generation
after its initialization and registration publication finish. It retains the exact
physical source and live owner while reading session facts, without queuing an
empty write behind unrelated sessions. Pending publication for the selected
session still settles before its generation is checked. Cold preparation and
terminal publication keep their existing writer admission; this changes no
schema, stored data, retention, or update behavior.

Synchronous session generation checks (delivery, subagent control, cron roots, and
memory audiences) remain available during a pending entry publication only when the
committing worker proves, from the committed previous and current rows, that the
publication keeps that session's ID and lifecycle revision. Created, deleted,
archived, and membership-invalidated rows carry no such proof, and publication
paths that do not supply it keep the existing fence. Owners that prepare a
generation read still join every pending publication for the session, so effect
ordering is unchanged. Sharing, membership, and incognito reads are unchanged.
This changes no schema, stored data, or update behavior.

Automatic entry maintenance captures its policy at writer admission. Metadata
planning and planner statistics updates use the existing agent database executor;
after cold native admission, row preparation runs outside the writer and archive
queues. Only a pass with retention candidates requests protected session identities,
after rolling back candidate discovery and before
a fresh planning transaction. The parent captures those identities under the
writer. Protection includes runtime providers, active work, and active lifecycle
mutations. At write admission, the parent refreshes active keys and live protection
without discarding the prepared candidates. The write transaction rereads selected
rows, transcript versions, and active ancestry, then rejects only candidates that
changed or became protected. The parent still rejects policy or protection changes
after admission and before commit. Unrelated activity during planning can therefore
commit without another planning pass; entry receipts update retained age hints.
Changed candidates roll back that planning pass before a fresh pass begins. Bounded
finalization preserves changed entries and publishes removals only for committed
entries. Transcript sizing and empty-transcript validation run on archive workers;
planner statistics retain the existing deletion threshold and bounded analysis.
After worker analysis commits, an existing parent connection reloads its planner
statistics locally without rescanning tables; this remains necessary until its
query owners move to workers.
Compound projection and replacement transactions keep their synchronous kernels.
Candidate-only preservation providers, prepared native deletion hooks,
commit-authorization joins, archive publication bookkeeping, and repository/worktree
cleanup retain their existing parent-side owners. Incognito uses the memory actor
and has no cold-storage or page-reclamation work.

Session creation initializes its transcript header and replaces its entry
in one agent-worker command and transaction. Failed creation rolls both back;
committed receipts publish lifecycle facts before entry notifications and follow-up
registration. Lost replies retain the native commit receipt and never replay the
write. Existing partial-header state remains readable and recoverable. Alias
adoption retains its separate header initialization and native deletion rollback
composition. Pending-archive recovery still follows the replacement receipt after
writer release. Stored formats, schemas, retention, and update behavior are unchanged.

Fresh creation carries its initial absent-target snapshot into that replacement
command instead of preparing the same target again. The writer still checks the
target and any label claim in its transaction, preserving a competing creation
committed during preparation. Existing entries and alias adoption retain their
replacement snapshots.

Session reclamation keeps its deletion transaction on a worker connection.
The worker opens its database under the session writer, then releases that writer
while any required first full integrity and foreign-key checks run on the same
connection. Unrelated session writes can continue during those checks. Workers
can borrow the Gateway's remembered verification for the same physical agent
database under live write admission. The worker reacquires the writer and
revalidates current authority before index repair, schema work, or deletion.
The process retains at most one validated reclamation worker connection and lease per physical store,
with a 30-minute idle retirement. Each deletion keeps its own transaction, retained
parent claim, numbered write admission, and current-authority checks in its own
async context. The worker clears operation buffers and acknowledges transaction
settlement before the parent publishes committed removals and releases that
operation's writer admission. Later requests reuse the connection only for the
same physical database and shared-state owner; every request checks its live lease.
Ordinary reclamation's refused admission or commit requests leave an already admitted worker reusable only
after confirmed rollback, with an open retained connection and current parent
authority. The caller still receives its refusal; no mutation is replayed. Native
failures and uncertain settlement still retire the worker. Retirement logs include
the reason, last operation kind, age, operation count, and worker thread ID.
Session-validation scopes retain their existing native failure and drainage contract.

During Doctor maintenance, session mutation and worker-close jobs retain the
original operation's maintenance admission through asynchronous work and cleanup.
The worker validates its actor, operation, and shared database; the host rechecks
current authority at transaction and commit grants. Revocation prevents later
writes. Accepted work remains owned until its result settles or native exit is
joined; a confirmed mutation stays successful if only subsequent cleanup fails.

Deletion, quarantine, maintenance scopes, root retirement, and shutdown
revoke reuse and join native worker exit before releasing the database owner. Pending
commit requests are rejected before synchronous close can wait on their writer lock.
Requests still waiting in the shared archive queue drop their callback before releasing
their retained claim, so retirement does not wait for unrelated queued work. Surviving
requests keep FIFO order. Once admitted, an operation retains custody through physical
settlement even if its request is revoked. Schemas, retention, and update behavior are unchanged.
Crash cleanup can release only the exact admitted lease receipt, after native exit;
uncertain cleanup remains an error and never causes mutation replay. The parent
adopts newly established integrity verification only after operation cleanup and
while its database claim remains current. These connection lifetimes are documented in the
[accepted reclamation design](https://github.com/openclaw/openclaw/pull/140897#issuecomment-5647899202).

Pressure sweeps and explicit deletion reuse one archive worker across successful operation
scopes. The shared archive queue admits each materialization or publication separately;
every request opens a fresh read-only database and closes its database and file handles
before acknowledging completion. No archive database connection or lease survives
between requests. Each victim still commits and publishes before the next victim is
deleted. A preparation or publication failure retires the worker and joins its native
exit before returning the existing error. Scope completion refuses further work under
that scope while retaining a healthy idle worker. Database retirement revokes queued
requests, drains dispatched work, and joins native exit. The process keeps at most one
reusable archive worker; scopes in the same state directory transfer it with fresh
authority. Different state directories and unhealthy workers require native exit
before replacement. Five minutes without archive work retires the idle worker and
releases its loaded heap. Only actual work renews that deadline; empty scope
preparation does not. Admission racing retirement joins native exit before creating
a replacement, and an open archive scope remains usable afterward.
Cold mutations share that archive worker through a private operation port. Each
mutation retains its own live writer admission and commit checks, closes its agent
database, source readers, and shared-state database, then acknowledges cleanup on
the same port as its result. Cleanup uncertainty retires the worker and joins native
exit before returning an error. No native connection or lease survives between
mutations. Cold preparation still uses a separate one-shot worker, and cold
maintenance retains its existing page reclamation.

History eviction prepares its deletion snapshot in that archive worker's existing
materialization request. The final reclamation transaction rereads durable references,
recency, and the complete snapshot; host grants recheck live session admissions and
the captured physical database. Archive publication keeps that same source fence.
A concurrent update after materialization is resolved by that final transaction,
and a refusal still joins worker cleanup. Retention policy, archive selection,
schemas, and update behavior are unchanged.

Deletion snapshots select the window, rewrite generation, transcript and trajectory
tails, and parent-stream count in one statement. Missing windows still retain their
orphan-child comparisons. Atomic reset also reuses progress-card metadata already
read inside its write transaction, preserving revision tombstones and numeric
validation. Neither change retains facts across operations or weakens current-row
predicates.

Single-candidate reference checks narrow which node metadata reaches JavaScript.
Rows with optional historical references still use the shared entry parser, and
ambiguous SQLite text or JSON retains the full read path. Each check reads current rows
in its existing planning phase or deletion transaction; no reference cache is introduced.

Disk-budget cleanup rechecks protection after archive materialization. A candidate
already excluded by that fresh protection set is canceled before worker admission
and is not counted as reclaimed. After releasing its lifecycle holds, cleanup
remeasures physical usage before considering another candidate, so space freed by
a peer does not cause unnecessary eviction. Every admitted worker still performs
current-owner and schema checks; integrity reuse follows the Gateway-lifetime
policy described in [Integrity checks](/reference/database-schemas/integrity-and-recovery#integrity-checks).

Archive publication and cascading deletion remain atomic. Before COMMIT, the
worker publishes its authorization request in shared memory and waits for the
parent's current owner check. Synchronous writers service that request at the shared
SQLite transaction boundary between short lock-admission attempts, in the reclamation
owner's captured async context. This includes session entries, delivery records, and
first-use board and Goal schema transactions. Registration uses the open connection's
native database location, so other connections and reopened handles share admission.
Only admission is retried; transaction callbacks and mutations are never replayed.
The original lock-admission deadline is retained. After granting approval,
the parent synchronously joins transaction settlement before allowing owner retirement;
that mandatory join cannot be abandoned at the append deadline.

Periodic incremental vacuum uses the same write-admission boundary, so it can
service reclamation approval before taking the writer lock. Each connection starts
with eight-page units and adjusts toward a 25 ms hold target, growing at most twice
per unit up to 512 pages. The scheduling estimate expires with the connection.
Periodic maintenance retains its 512-page total budget per tick, reacquiring
admission between units; passive checkpoints remain outside the write transaction.

The WAL owner supplies one checkpoint-before-vacuum operation for periodic,
reclamation, and archive maintenance. An incomplete checkpoint skips vacuum.
Each unit releases at most 512 pages and uses zero busy timeout for online lock
admission; checkpoint frame copying itself is not bounded by that page limit.
Archive pruning drains its initially observed free pages in these units and stops
before deleting archives when checkpointing is incomplete. Its outcome records
completion, checkpoint facts, and physical bytes before and after. Budget cleanup
remains deferred until the checkpoint owner reports completion, preserving retained
data instead of adding writes behind a pinned WAL.

Checkpoint ordering uses a private monotonic observation shared by the host and
its workers; health timestamps remain wall-clock diagnostics. Post-commit page
maintenance also waits for the parent's commit-settlement check to release its
writer lock. Child transaction settlement and parent check release are distinct
facts in the existing commit gate; failed release cannot acknowledge success.

Archive pruning retains its maintenance reader and execution lifetimes while each page-reclamation unit
acquires and releases the physical writer separately. Each archive removal acquires
archive admission before its physical writer and releases both after the item settles.
Foreground session writes and cold history restoration in unrelated stores can run
between reclamation units. Durable archive metadata reads
use the existing history worker; conditional deletions, legacy file removal, and
page reclamation use the agent database execution broker.
The host captures the physical file before
waiting and rechecks the original path alias and live authority before effects
and at worker admission. Each write joins native settlement without replaying a
dispatched mutation. Host connection eviction does not redirect work or require
a synchronous database reopen. Incognito uses the memory actor and has no archive
files or SQLite pages to reclaim. Explicit Doctor/cleanup scopes retain their
native owner.

Removal of stored archives holds archive admission and one writer section through
selection, derived-file removal, and conditional row deletion. It rechecks pressure,
authority, and the selected published row before deleting the stored recovery copy. A failed
admission or changed row preserves that copy and stops the current
cleanup attempt. Legacy file removal checks exact normalized filename ownership,
stats the file, and unlinks it in one synchronous worker write transaction. It
preserves files owned by published or unpublished rows and holds the SQLite writer
lock through unlink. Since file removal cannot roll back, the host grants commit
immediately before unlink; no-effect outcomes also require current commit authority.
Native settlement finishes before the item writer is released. Filesystem inventory
and successive page drains run outside both archive admission and the item writer.
Aggregate pruning diagnostics report the whole operation separately from actual
writer waits.
Archive order, retention policy, schemas, and update behavior are unchanged.

History-only disk-budget eviction does not trigger the bulk session-entry planner
statistics refresh. It removes old generations without changing session-entry
cardinality; transcript readers keep their session-scoped index paths. Actual
archived-entry deletions retain the existing bulk refresh threshold. This avoids
a whole-database analysis holding the writer after a large history-only pass.

Worker retirement preserves the original operation failure without reporting it
again as a cleanup failure. A successfully retired execution owner is released for
later requests; genuine native-close and lease-cleanup failures retain their
existing retry custody. The next admitted agent operation retries that cleanup
before opening a replacement generation, so transient lifecycle contention does
not permanently disable history eviction. Cleanup rechecks the original database
identity and request authority; it never replays the failed operation. Explicit
resource revocation remains terminal. Schemas, retention, and update behavior are unchanged.

The Gateway keeps up to four idle agent database workers ready for reuse.
If an eviction fails, the warning identifies the affected agent. Its worker
no longer counts toward the four reusable slots. The same owner keeps the
failed generation and lease until cleanup succeeds.

A failed close can retire a shared SQLite worker. The other agents on that
worker reopen their databases on the next request. Agents on surviving
workers keep their prepared databases without retrying the failed cleanup.

Successful pooled-agent close relays its recorded WAL checkpoint after native and
lease cleanup settle. The original generation and physical database identities
fence that observation, and the budget owner releases deferral only for a newer
completed checkpoint.

Usage-cache rollup writes, pruning, and refresh-lock changes use the same async
agent-database admission. A cold mutation waits for the existing integrity worker;
its compare-and-set transaction remains synchronous on the admitted connection.
Refresh completion and cleanup await persistence. Operations capture their resolved
database path before admission, and refresh-lock release retains that path and its
original environment when the caller's directory or environment changes. Doctor reports rejected
pruning operations before continuing to the next agent.

Usage-cache decoding, report folding, transcript inventory, and refresh scanning
run in the existing session-transcript worker. Foreground reports use a separate
bounded worker lane; background refreshes use shared compute admission. Reports
return compact results, and refreshes send prepared UTF-8 compare-and-set values
to the existing host writer. Selected reports read only their requested cache
keys, and refreshes decode only selected transcripts. Read-only operations do not
create or register missing databases and retain the empty-cache fallback for
transient SQLite failures. Refresh-lock status reads do not wait for the writer
queue.

The host retains refresh locks, current write authority, and pricing context.
Incognito usage reads committed memory actor facts and allocates no database
worker; its namespace is never reopened as a database.
Cancellation and database closure join native worker work, accepted host effects,
and refresh-lock cleanup before releasing custody. Pruning retains only the current
bounded snapshot batch on the host until its transaction settles, releasing the
ordinary writer between batches. Each obsolete row and its partitions remain
atomic; interrupted cleanup rediscovers remaining rows on the next refresh.
Cache formats, schemas,
retention, and update behavior are unchanged.

Shared-state database drainage also joins resources registered while an earlier
resource is closing. Native retirement waits for those resources; failed cleanup
remains owned for a later explicit retry.
Maintenance cleanup joins work started by earlier cleanup phases before closing
the resources it uses. The broker joins every client's accepted commands and native
close; shared-state owners await that result without a second adoption protocol.

Memory managers admit writes on their exact borrowed agent connection. Provider
calls and source preparation run before admission; generated-cache and source
writes recheck their generation, revision, and source predicates after waiting.
Full reindex publication attaches, replaces, and detaches the completed shadow
inside one synchronous admitted operation. Manager close drains accepted syncs
through provider preparation and final writes before releasing the borrow.

Workspace lease claims retain a comparison bound to the original physical state
database and a unique owner identity. After worker settlement, failed acquisition
replies and failed cleanup retain bounded in-memory receipts for conditional
release before another writer enters. Recovery never replays the task, deletes a
replacement lease, or redirects cleanup to another database. Live and unknown
owners retain the existing stale-lock checks. Receipt expiry only discards local
recovery metadata; stored lock fields, retention, and schema versions are unchanged.

Native hook relay bridge persistence runs in the shared-state worker. Publication
and renewal request the live host's current-registration check inside their write
transaction. The bridge retains accepted operations through native settlement;
unregistering joins them before token-owned removal and listener closure. Pruning
keeps PID liveness checks on the host, then compares each complete candidate with
the authoritative row in the worker transaction before deletion. Reads retain
existing-only admission, and all stages of a prune use the captured database
context. The cold hook CLI retains its separate read-only locator worker.

Browser tab reads and mutations use the shared-state worker, including alias
bootstrap, dashboard Stop intents, and board-event reconciliation. Reads of the
existing `browser.session-tabs` namespace do not create missing state. Mutations
use worker comparisons and publish process-local aliases only after acceptance;
only explicit comparison conflicts are recomputed. Private per-tab admission
keeps the final ownership read and synchronous close dispatch ordered with local
mutations, and releases before the network response. An unidentified Playwright
close briefly joins dashboard mutations while preserving its empty-store fallback;
ordinary tab activity remains independent. Service shutdown joins accepted tab
operations and reconciliation, and replaced runtimes cannot publish late aliases.
Stored records, bounds, and update behavior are unchanged; no migration or
operator action is required.

Selected library resources read cold pin descriptions and eligible manifests
through the shared read-only worker. Resource preparation retains its captured
state root and admission through both reads and file preparation, preserving
snapshot scopes, selected revision bytes, hidden-pin omission, and the first
resource failure. Synchronous discovery and borrowed-database readers keep their
existing contracts. This changes no schema, migration, or persistent data.

### Memory chunk path index retirement

The maintainer accepted this index-only design on 2026-10-04. The per-agent
memory store retires `idx_memory_index_chunks_path(path)` and retains
`idx_memory_index_chunks_path_source(path, source)`, whose leftmost prefix also
serves path-only lookups. Chunk rows remain authoritative for this derived index;
logical identities, FTS and revision triggers, recall metadata, provenance, and
vector publication keep their existing owners and atomicity.

Fresh agent schemas and SDK memory bootstrap omit the path-only index.
On update, the SDK's existing writable memory initialization drops it after
validating and converting any legacy storage. Frozen predecessor validation still
accepts the historical index. Current-version required-index repair does not
recreate it; read-only admission accepts its presence or absence. An existing
agent database that never initializes memory can retain it. There is no per-query
cleanup, new admission owner, schema-version bump, or installed-updater change.

Each replaced chunk avoids one redundant index deletion and insertion; SQL
statement counts in source replacement stay unchanged. Synthetic component
measurements with 15,183 chunks saved 183 4-KiB pages (749,568 bytes) and 753,960
WAL bytes (0.32%) during full delete/reinsert with chunk FTS and revision triggers.
Vector, provenance, and recall writes were excluded, so this is not an end-to-end
estimate or a wall-time speedup claim. Dropping the index makes its pages reusable;
it does not promise immediate physical file shrinkage or run `VACUUM`.
Downgrade or binary rollback can safely recreate the older runtime's index without
row conversion; re-upgrade retires it again when memory initializes. A rolled-back
enclosing schema transaction restores the index with the rest of that transaction.

### Preserve the data and concurrency contracts

Transcript turn predicates acquire the latest assistant only when they need it.
Assistant replay and predicate lookups inspect navigation metadata before loading
the matching message body, so unrelated compressed tool results stay compressed
inside the write transaction. Session-row updates and transcript appends retain
their atomic commit and current-authority checks. Agent-store write diagnostics
name the domain operation. Stored bytes, schemas, durability, and update behavior
are unchanged; existing stores need no migration.

Async device identity loads use the shared-state worker. A first creator runs
the existing identity owner before database bootstrap, so pending legacy identity
files still prevent creation. Read-only loads do not create a missing database
or change its artifacts. Existing Ed25519 keys, first-writer convergence,
permissions, and Doctor's migration and repair authority remain unchanged.
Process identity caches retain their existing database-path and identity-key
scope; warm cached values need no database operation. Schemas and update behavior
are unchanged; no migration or operator action is required.

Skill Workshop change-feed reads and writes and skill usage reads and writes
execute in the existing shared-state worker. The retired proposal tables have no
runtime worker operations; Doctor reads them once in its one-shot export before
dropping them. See the
[proposal retirement](/reference/database-schemas/state-schema-history#skill-workshop-proposal-retirement-state-schema-20-same-version).

Cron receipt execution identity binding runs in the shared-state worker. Its
transaction rereads the exact live receipt owner and rechecks the caller's current
execution authority before mutation and commit. The caller captures one database
context and awaits settlement before releasing that authority. New runs bind the
receipt, not a Tasks record or flow. Task and flow lifecycle bindings and joins
are retired. Independent audit events and decision facts remain under their
existing owners and retention policies.
Receipt metadata remains provenance only; collection settings, mismatch reporting,
and receipt authority are unchanged.

Doctor's local device-token inventory executes in the shared-state worker. The
detector awaits its result and preserves role ordering, malformed-row omission,
and best-effort diagnostic behavior. Lint keeps this read in its private active
state view and joins worker cleanup before retiring that snapshot; source-path
legacy-file checks retain their separate environment. Device identity creation
retains its existing owner.

Device pairing lists and lookups execute in the shared-state read-only workers.
Owning-writer receipts invalidate the pairing snapshot cache across workers.
CLI pairing mutations route through the Gateway or hold exclusive offline ownership.
Workers project lists and node identity bindings;
the Gateway installs bindings against the pairing revision without reopening
SQLite. A lookup or receipt at a newer revision marks the published set incomplete
but keeps other devices' bindings; only a full list replaces the set.
Historical inspection snapshots never publish live node authority.

The pairing owner stores its monotonically increasing publication revision in
`config_machine_state` under `devicePairing.revision`. Each paired-device write
increments that row in the same transaction and carries the returned revision in
its commit receipt. Pending-only and bootstrap writes leave it unchanged. An
absent revision row means revision zero until the first paired-device write;
existing databases need no schema migration. Exact lookups read only the keyed
device and this revision in one statement, without loading pending requests or
hashing all paired records. Full lists retain their complete snapshot, and connection authorization
still looks up the device after awaited pairing work.

Pairing, approval, role-token, bootstrap, and node-surface mutations execute in
the shared-state writer. Each synchronous transaction reads the authoritative
rows and obtains current host policy or connection admission before mutation and
again before commit. Commit receipts publish the revision and changed node
bindings before callers continue; uncertain outcomes are not replayed. Pending
mutations leave published bindings usable because stored rows stay authoritative
until commit and the next binding read installs the committed receipt. Node
prompt preparation refreshes the published facts, and Web Push retains pairing
and subscription admission through network start, releasing both before provider
completion. APNs registration checks pairing in its worker transaction and
revalidates the exact live node connection through the same broker admission.

The cutover changes no schema, persisted record representation, config, retention,
or update behavior. Doctor/import transactions keep their synchronous maintenance
owner; regular CLI pairing uses the same worker operations as the Gateway.

An adapter must make these contracts explicit and verify them against a real
database:

| Contract           | Required behavior                                                                                                                                                                                                                   |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Store identity     | Keep global and per-agent ownership, incognito lifetime, quarantine, and disposal explicit. Filesystem paths currently participate in admission and registry identity; replacing a path with a connection string is not sufficient. |
| Read consistency   | Define whether each operation needs one snapshot or a fresh authoritative reread. Keep ordered, bounded queries and batch enrichment inside that consistency boundary.                                                              |
| Conditional writes | Preserve exact revision, session generation, writer claim, and lease-owner predicates. A stale or refused mutation must not publish a success result or alter live state.                                                           |
| Stored payloads    | Preserve serialized transcript and record text where byte identity, replay, or exact JSON comparison is part of the contract. Keep derived query projections separate.                                                              |
| Scalar decoding    | Decode driver values at the store boundary, including counts, integer ranges, nullable booleans, timestamps, JSON, and binary bytes. Match TypeScript declarations to observed driver values.                                       |
| Failure and retry  | Define which failures permit retry of the whole operation. Keep external effects outside a retried transaction, and revalidate authority after awaited work.                                                                        |

Kysely's TypeScript types do not convert driver results; the driver determines
runtime values. See [Kysely data types](https://kysely.dev/docs/recipes/data-types).
PostgreSQL transactions must use one acquired client, and its default Read
Committed isolation can give successive statements different snapshots. An
adapter therefore needs operation-specific isolation and retry decisions, not
a mechanical replacement of `BEGIN IMMEDIATE`. See
[node-postgres transactions](https://node-postgres.com/features/transactions)
and [PostgreSQL isolation](https://www.postgresql.org/docs/current/transaction-iso.html).

Do not automatically convert stored JSON text to `jsonb`: PostgreSQL's
`jsonb` representation changes whitespace, object-key order, and duplicate-key
handling. A searchable `jsonb` projection would need an explicit design and
migration decision. See [PostgreSQL JSON types](https://www.postgresql.org/docs/current/datatype-json.html).

Cross-store session handoffs preserve every retained generation, its lineage,
transcript bytes, physical sequence numbers, and recorded event identities,
including effective ownership of duplicate-prevention records. Accepted inputs and completion receipts
use their existing repair owners: queued input becomes interrupted, cancellation
and consumed-event references survive, and final destination receipts retain
precedence over retryable attempts. Boards, progress cards, heartbeat outcomes,
suggestions, participant history, and retained ACP provenance use the logical-node
repair owner and its existing revision and identity precedence. These copies
transfer no live execution or membership authority. Source cleanup verifies the physical source and a complete
destination receipt captured in the copy transaction before deleting each copied
generation. An unchanged in-process writer revision reuses that verified receipt;
a changed or unsettled writer revision requires exact revalidation, including input
and rewrite-watermark facts. Exact
node-artifact fingerprints protect source and destination state through entry
removal. Source deletion checks these node payloads only at entry boundaries;
historical-generation cleanup keeps its generation-only checks. In-place
key migrations preserve cold archives when the database and archive directory stay
the same; archive manifests remain part of their guarded source snapshot. Older exact
imports could retain a transcript without its identity rows. History readers
recognize that unindexed prefix and recover display navigation from the stored
events, including after later appends; they never reconstruct write authority or
ownership of duplicate-prevention records from JSON. The first new append uses the verified projection
cursor under the existing write authority, so continuation preserves the imported
conversation. A full transcript replacement retires that read path by creating a
new stored generation.

### Keep engine-specific capabilities owned

The native-close lifecycle design was accepted by the maintainer on 2026-09-29.
The existing SQLite runtime/library-selection owner publishes one internal fact,
`explicitSqliteCloseReleasesNativeResources`. Node supplies `true` without a check.
After library selection, long-lived Gateway, node, and worker hosts that own SQLite
pools on macOS and Linux explicitly await one process-wide promise for a builtins-only
check worker before creating pools. Short CLI paths do not run the check.
Retained live statements exercise ordinary,
non-reentrant close and disposal against private WAL databases, checking native
resource release while an unrelated connection remains usable. The result and its
diagnostic reason propagate through the existing worker environment-data handoff.
Before initialization settles, per-operation consumers receive a conservative
undecided result without sealing the global decision. Later reads and close paths
can use the completed fact. Gateway startup diagnostics distinguish `decided: true` and
the check's reason from this undecided fallback. Errors, timeouts, and unsupported
WAL settle conservatively. Conservative decisions do not await check cleanup;
background cleanup leaves the worker and its five-second deadline unreferenced.
A passing check awaits the same bounded worker join before accepting success.
Only a confirmed exit permits deletion of the check's private directory. An
unconfirmed exit retains that directory, unreferences the worker, and emits one
`SQLITE_CLOSE_PROBE_CLEANUP` warning naming the retained path.
Windows Bun does not run the check and stays conservative
until a Windows conformance run qualifies it. Workers inherit the decision at
creation and keep it for their lifetime, including conservative workers created
before the decision; later workers inherit the completed result.

Each writer broker snapshots placement, native-stop acknowledgement, and retirement
policy together from this fact at construction. An early conservative broker keeps
its original topology and lifecycle even when initialization later succeeds; a
one-time `SQLITE_EARLY_TOPOLOGY` warning records that case. Brokers created with the capability use the
existing two-to-eight-worker pool, release confirmed
closed actors without stopping unrelated actors, and reuse workers after successful
targeted reader or transcript-discovery cleanup. Conservative runtimes retain
dedicated writers and native-exit cleanup. Both policies preserve queue and client
limits, alias custody, generation fencing, failed or active-operation rotation,
and settlement of writes with unknown outcomes. A capability result cannot turn a
real cleanup failure into success. Library selection, TypeScript loaders, native
worker-exit joins, and unrelated Bun compatibility rules retain their own owners.

This changes no schema, on-disk format, retention, or persistent configuration.
There is no saved capability flag or migration to reverse. The installed updater
runs unchanged; each new long-lived pool host selects its library and capability
again after upgrade, downgrade, or rollback. Short CLI paths remain conservative
without checking. An inconclusive optimization check preserves the
supported runtime's conservative behavior without blocking startup or relaxing
runtime and SQLite safety floors. The implementing PR records runtime conformance,
both lifecycle policies, and same-head performance comparisons; this decision alone
makes no performance claim.

The WAL checkpoint owner executes checkpoints for runtime maintenance, idle-reader
inspection, Doctor compaction, and duplicate-agent recovery. Runtime maintenance
retains its health observations and partial-checkpoint reporting; offline
maintenance still refuses busy truncation before compaction or recovery proceeds.
WAL frame observations remain with the WAL owner; row-cache invalidation uses
in-process write receipts and does not issue a foreign-commit probe.
This ownership cut changes no schema, stored bytes, admission, or update behavior.

Each WAL connection owns a scheduler scope for checkpoint ticks and bounded
reclamation. Orderly database retirement stops timer admission and joins accepted
maintenance before the final checkpoint and native close. Shared connections
retire maintenance only when their final native reference is released; closing
one worker actor does not stop a sibling's maintenance. Synchronous exit and
failed-open cleanup remain best-effort cancellation paths. The deprecated
synchronous debug-capture store keeps that same close contract.
Checkpoint modes, write admission, stored bytes, and reclamation limits are
unchanged. Updates require no schema or configuration migration; the new process
reconstructs its connection-owned schedules from the existing database owners.

Keep SQLite FTS5/BM25, vector tables, JSON table-valued queries, attached shadow
databases, WAL maintenance, integrity checks, and backup implementations behind
the memory or database lifecycle owner. PostgreSQL supplies its own search and
matched-backup behavior; see [database engines](/reference/database-engines).
Schema, retention, migration, and multi-host changes still use the review
checkpoint below.

Prepared node-workspace registration, binding, mutation completion, and retirement
run in the same shared-state worker as the node launch journal. Existing-only
reads do not create a database or run schema opening. Filesystem preparation and
workspace serialization stay on the host; writes recheck cancellation and host
ownership at transaction admission. Retiring rows remain cleanup-only after a
lost mutation permit, and successful overlays return only after durable
completion. Retention fences legacy synchronous acquisitions while awaiting the
retirement tombstone, then preserves the existing path checks before removal.
The deprecated public synchronous workspace capability retains its read path;
internal callers and bundled plugins use its async companion. Table shape,
identifiers, transaction boundaries, and retained recovery state are unchanged.

Session membership, participant display facts, and category membership are prepared
in the existing session read worker and retained by the session-row projection.
Store admission acquires a compact snapshot; committed session publications refresh
exact keys and fence delayed results. List and broadcast readers reuse these facts
without querying membership tables or transferring full session rows per viewer.
Committed cache and membership facts settle before resident row projections refresh;
ordinary observers run afterward, so even an earlier registered broadcaster sees
current sharing policy and revocations while display rows are still dirty. Rolled-back
savepoint changes never reach either phase. The group catalog similarly
publishes its ordered snapshot from the shared-state worker. These projections do
not authorize writes: live caller admission and transaction-held session and
cross-store catalog checks remain with the mutation owners. Incognito membership
and category facts belong to the memory actor. Schema, stored bytes, retention,
and update behavior are unchanged.

Upstream session monitoring uses its scheduler scope to cancel future checks and
join accepted work. Session reads use the existing read worker; event recording
and marker settlement revalidate the idle session at transaction and commit
admission. The shared-state worker compares the complete scanned upstream link
before advancing its marker or removing a missing source. Durable event insertion
or deduplication still precedes marker settlement. Failed event recording leaves
the marker available for the next check. Schemas, stored bytes, retention, provider
contracts, and update behavior are unchanged; no migration is required.

## Trajectory payload compression

The trajectory writer worker prepares Brotli quality 3 payloads before its
existing transaction. Values of at least 1 KiB compress only when they save
at least 64 bytes and 10%; values larger than 256 KiB remain text. New rows store
a codec marker and exact logical UTF-8 size alongside compressed bytes. Bounded
decoding preserves original strings without JSON reserialization. Narrow SQL
projections decode inside SQLite so diagnostics do not transfer full event bodies.

The schema migration keeps old text rows intact and replaces the retention index
expression with `COALESCE(event_utf8_bytes, octet_length(event_json))`. This keeps
retention indexed and leaves logical history limits unchanged. There is no eager
conversion or new worker request. Native PostgreSQL uses raw JSON text and TOAST;
engine ports decode compressed SQLite rows before copying them. See
[trajectory payload storage](/reference/database-schemas/agent-schema-history#trajectory-payload-storage)
for migration and rollback details.

## Trajectory retention covering index

The accepted trajectory retention design keeps stored runtime events in the
per-agent store and replaces its derived `idx_agent_trajectory_runtime_run`
index with `(session_id, run_id, created_at, octet_length(event_json))`. The
retention read worker aggregates directly from that covering index, outside the
append transaction. No materialized event-size staging, summary table, trigger,
counter, second index, or new persistence owner is introduced.

Writable database admission atomically repairs the same-name index through the
required-index owner, with its existing integrity checks. This is an index-only
change at agent schema 24; no schema-version bump or event conversion is required.
The one-time rebuild reads retained trajectory rows and builds the replacement
once inside a savepoint; rollback restores the old index on failure. Gateway
startup defers that repair to its agent preparation worker after the listener
binds. Later event writes maintain the byte-length expression,
including null run IDs. Older same-version writable owners can rebuild their
prior partial index on downgrade or binary rollback without changing event rows.
Strict read-only validation may require that writable repair before reopening.

Retention keeps the 14-day age rule, whole-run eviction, current-session exemption,
512 MiB default global budget, JSONL separator accounting, and existing database
encoding semantics. Per-session trimming still measures UTF-8 bytes. Appends
serialize events before writer admission and commit independently of global
cleanup. First-use and hourly cleanup uses one lifecycle-owned reader and deletion
transactions bounded to 16 runs and 10 MiB, allowing one oversized complete run.
Deletion revalidates only the selected batch under writer admission: run identity,
newest timestamp, bytes, event count, and the protected session. The read worker
aggregates run summaries once per sweep. A native-owner cursor drains that snapshot
in bounded batches; selection and sorting run before the deletion transaction.

The retention owner holds mutation receipts only for the active sweep. Committed
appends publish their retained session's run summaries, including per-session trims.
Session metadata patches advance only the receipt's committed mutation counter
after all patch-owned writes. They preserve trajectory rows and reuse the sweep's
prepared run summaries without another aggregate. Owner-revision and lease checks
still apply before accepting that metadata-only receipt.
The owner replaces affected snapshot sessions with these receipts, so writes that
overlap snapshot creation are neither lost nor counted twice. Its byte and expiry
facts settle each batch without waiting for a write-free read. No receipts are
published after a rollback. The owning writer's receipts and connection-local
mutation counts invalidate facts affected by other writes. Incomplete coverage
requires a new read-worker snapshot, never a writer-held scan or a foreign-commit
probe. One refresh is allowed per sweep; another leaves cleanup due on the next
append. Committed deletions survive refreshes. A shared lease fence invalidates
receipts on cancellation or owner release; native connection replacement cannot
reuse them. Nested synchronous appends defer cleanup until an independent append.

This in-memory receipt and conservative-refresh design was accepted by the
maintainer on 2026-10-05. Permissions, durability, schemas, retained-row policy,
and update behavior are unchanged. WAL checkpoint scheduling remains with the
existing maintenance owner.

A synthetic 241,697-event fixture measured the aggregate at 31–40 ms versus
407–453 ms with the staged query, with all 3,836 groups equal. The replacement
index occupied 7,712,768 bytes versus 6,598,656 bytes for the old partial index,
about 1.06 MiB more. A warm 320-row insert/rollback probe was roughly 0.7 ms for
both shapes, excluding commit, cache eviction, and checkpoint amplification.
These are component measurements, not production throughput or end-to-end hold
guarantees. Regression proof captures the retention read's aggregate plan, requires
covering access without temporary grouping or table-body reads, asserts retained
events for null and named runs, and opens a populated old-index fixture through
database admission without changing its version or rows.

## Talk voice-session lookup indexes

The voice-session lookup change keeps the existing `cache_entries` JSON bodies
and table shape. Two partial expression indexes contain only valid JSON records
whose status is `open`: one indexes agent, session key, and origin for legacy
client inference; the other indexes update time for stale recovery. Malformed
JSON and closed records do not enter either index. JSON expressions are guarded
individually, so unrelated cache values need not contain JSON.

This is an index-only change under the storage review checkpoint. Writable
admission installs or repairs the indexes through the required-index owner;
existing records need no Doctor conversion or schema-version bump. Initial
installation scans the cache table once. Subsequent writes maintain index entries
only while a voice record is open. Older same-version readers ignore the additive
indexes; upgrade, downgrade, and rollback preserve record bytes and retention.

Legacy inference and stale candidate decoding run in the existing agent history
reader. Recovery rechecks the cutoff inside the close transaction, so a concurrent
resume is not closed from an earlier snapshot. Synchronous tool policy retains at
most 128 compact voice facts per native connection, invalidated by the admitted
schema, owning-writer receipts, or local mutation revision. Transactions and
pinned or authorizer-controlled reads do not reuse those facts. Closing the native
connection retires its cache. Confirmation capability remains available to bound
consults after call closure, independently of the open-state check.

## Session usage overview projection

Session usage retains its derived cache in the existing `cache_entries` owner.
The `session-cost-usage-rollup-v3` scope holds the versioned transcript checkpoint
and untimestamped contribution. The adjacent `session-cost-usage-projection-v2`
scope stores UTC-month partitions containing quarter-hour session and model
aggregates. The checkpoint and affected partitions commit atomically. This
replaces the previous whole-history per-event cache body; no tables, indexes,
or database schema version change. Incognito sessions retain their existing
process-local, nonpersistent cache and create no month partitions. Projection
version 2 packs sparse quarters into monthly compressed bodies; version 1 daily
rows are ignored and replaced by the normal resumable refresh, without a schema
migration. Checkpoint and partition replacement remain atomic.

Projection envelope version 3 encodes the source as a JSON string before the
month separator, so PostgreSQL text never receives the former NUL separator. Older `v1` cache
rows remain inactive and rebuild from transcripts. Database port removes only
those retired partitions from its private source copy before verification;
other cache scopes, including durable voice sessions, remain unchanged.

Usage-bearing transcript publications schedule advancement through the existing
usage worker queue. Each dirty session waits for 30 seconds without another
usage publication or an active agent turn. Its oldest pending change survives
back-to-back turns: after five minutes, it becomes eligible even during an active
turn. This bounds coalescing delay; an existing refresh, retry backoff, scanning,
and draining the ordinary writer queue still take additional time.
A turn starting during a refresh may overlap its already-admitted bounded batch.
User and metadata rows join the next usage scan. Exact cost reads flush and await
pending publication batches, bypassing the idle delay. Reports use their separate
reader lane and wait up to 10 seconds for freshness before serving committed
partial or stale totals. Goal budgets and provider billing limits
use their own current accounting, independently of this display projection.
Shutdown cancels pending delays without flushing; committed transcripts remain
the source of truth. Startup and topology changes backfill in bounded batches,
yielding between batches. Cache writes wait outside the agent writer FIFO until
foreground work drains, then commit a bounded batch. Restart rediscovers
unfinished sessions from their committed checkpoints.
Refresh or cleanup failures still warn.
After in-process DDL, worker admission publishes its validated schema even if a
retained reader adopted another wrapper of the previous shared receipt while it
was pending. The received schema and physical database proof must remain valid;
JavaScript wrapper identity does not establish a newer schema revision.
Append-only refreshes resume after the checkpoint sequence and decode each new
page once. The transcript owner's existing rewrite watermark invalidates the
checkpoint after a rewrite; branch changes rebuild from the visible ancestry.
The Gateway serializes refreshes with a process-local reservation rather than
durable cache-lock writes. Usage-only writes do not invalidate session facts. The refresh worker also retains a
bounded, receipt-covered working set of transcript statistics and rollup inputs.
An unchanged receipt reuses the statistics (including generation and cold state)
and skips unchanged calculations. Successful writes carry their checkpoint and
partition inputs forward; transcript writes invalidate statistics, and rollup
writes or pruning invalidate rollup inputs. Worker retirement discards the working
set. Reports keep their independent read snapshots. A concurrent repair during a
refresh can defer correction to the next refresh; it does not require another
metadata comparison on the ordinary background path.
Full refreshes transfer stale row snapshots in bounded batches under that
reservation, then submit one prune request. Deletion still matches each observed
row's checkpoint and update timestamp. Targeted refreshes do not prune other keys.
Selected month deletion uses bounded key batches in the existing rollup write
transaction.
Doctor owns cleanup of retired cache scopes, so ordinary refreshes do not repeat
legacy deletions. Retired rows may remain until `openclaw doctor --fix` runs.
Deletion, transcript rewind or branch changes, and pricing revisions rebuild
through the same owner. SQL and single-agent aggregation run in workers.
Cross-agent reports fold worker summaries in global session order on the Gateway
to preserve floating-point addition. Reports reuse completed results only while
their transcript, usage, session metadata,
visibility, profile, and configuration revisions remain current.

The `session-cost-usage-quarters-v1` scope stores a report-only numeric
companion of every month partition: per quarter-hour totals with cost parts,
message counts, latency count/sum/min/max/p95 and first/last offsets, plus
per-quarter model and tool tables, in two typed sections (unsigned 32-bit and
float64) with a small JSON header. It uses the partition's key and is written in
the same writer transaction with the same `updated_at`; every partition deletion,
replacement, month removal and prune deletes it too. Readers count a quarter row
only while a partition with the same key and `updated_at` exists, so a partition
rewritten by an older build never pairs with a stale summary. No table, index or
schema version changes; older builds ignore the scope, so rollback needs no
migration.

The `session-cost-usage-fork-recount` scope holds one row per agent database
(key `inherited-history-v1`) recording that a one-time recount of forked
sessions finished. Earlier builds charged a fork again for the history it
copied from its source. Until the row exists, each full usage refresh finds,
with one read per agent database that joins each session to its first event by
primary key, forks with intact warm transcripts whose headers list
`inheritedThrough`. This includes sessions archived in place. The normal rollup
write replaces each fork's month partitions and usage rows, including rows
owned by transcript appends. Appends committed during the recount rejoin the
chain in the same write.

Fork recounts keep the refresh's file and time budget; forks beyond a batch
travel with the batches that continue it. The row is written once the batch
that recounts the last listed fork has scanned and committed all of its files,
before it prunes stale rollups. A failure or cancellation before that point
leaves the row absent, and the next full refresh lists and recounts every fork
again with the same result; a failure while pruning keeps it.
Other targeted refreshes neither recount nor write it. Once the row exists,
refreshes check only that key.

PostgreSQL agent databases keep no usage rows, so the recount replaces only the
fork's rollup and month partitions. Deleted and cold-stored sessions and JSONL
transcripts keep their stored totals. No table, index or schema version changes.
Older builds ignore the completion row. If a downgrade inflates totals again,
the row prevents another automatic recount on upgrade.

The Usage overview (`sessions.usage` with `projection: "overview"`) and the
`usage.cost` summary read rollup envelopes and quarter rows only. One worker pass
per agent folds them column by column per family and report day in the requested
time zone and returns packed rows in a shared, immutable buffer; no bucket JSON is
parsed and no hashes are checked on this path, and the former cumulative report
byte allowance no longer applies to it. The Gateway keeps the packed rows in its
report snapshot, selects and re-checks visible sessions, and a compute worker
expands those rows and runs the shared overview aggregation, returning only the
page, selected rows and aggregates.
Quarter grain is exact for zones whose offsets and transitions fall on quarter
hours (including +05:30, +05:45 and DST changes). Daily latency carries no p95. On
SQLite, the report and per-session p95 are read from the transcript at request time;
the stored quarter p95 is read only when the transcript has no timed turn for the range
or row. Ranges or zones that split a quarter with activity report
`aggregate-boundary` for the overview; `usage.cost` replays those transcripts
within its bounded allowance. Overview and summary freshness compare the checkpoint
with the session window's last mutation time and rewrite generation instead of
transcript statistics. Session detail reads keep using the month partitions.

Upgraded installs have partitions without quarter rows. The usage refresh owner
finds partitions without a paired quarter row with one anti-join, derives the
rows from the stored partitions (no transcript scan) in its bounded batches, and
inserts each row only while the partition header it decoded is still current.
The work is idempotent and resumes after a restart.

Overview reports return recorded aggregates immediately and request background
refresh for missing or stale instances. Cost summaries first let pending transcript
publications land, then request missing or stale instances, wait up to 10 seconds
inside the 15-second RPC budget, and read once more. Incomplete coverage remains
explicit in cache status. Cost RPC-owned refresh work is cancelled when the response
is sent; publication-owned updates retain their own lifetime. Archived JSONL
transcripts resolve through the same read cache as session detail reads and count
in both reports.

Refresh discovery limits its selected files before reading their statistics.
SQLite statistics use fixed-tail keyset pages and release native custody between
pages, so cancellation can stop the next read. Cold archives use their recorded
statistics. Unchanged checkpoints skip those pages entirely; appended transcripts
count only the suffix. Pacing uses kernel-accounted reads when available, with
bounded scalar-page estimates otherwise. Rewrites during a paged recount discard
the incomplete result; a later publication retries it.

Transcripts remain authoritative; the projection changes neither retention nor
billing data. Exact partial-quarter ranges and arithmetic that cannot be
represented by the aggregate use canonical transcript reads. Partial backfill
remains visible in the existing cache-status fields. An older implementation
ignores the new representation's version and reconstructs its prior cache from
transcripts, so rollback needs no reverse data migration.

## Background exec notification obligations

The exec completion owner stores `pendingExecNotifications` in the existing
private session-row JSON when an eligible process becomes backgrounded. Each
unique registry process-instance ID retains the public process ID, owning session ID and lifecycle revision, Gateway
incarnation, start time, a generic command label, and the existing completion
policy and route. Arguments, environment, output, operating-system handles, approvals,
and execution authority are not persisted.

This additive field needs no schema migration or index. The existing session
writer commits it; startup filters the private fact in SQL and reads only matching
session-list projections in pages of 64 through the existing worker after store
admission. Unrelated entry payloads and saved prompts stay in SQLite. Storage grows
with pending background completions. The notification uses current session
admission and a stable source-turn identity; it cannot re-run the command. The
fact remains until transcript adoption, explicit cancellation/removal, reset,
archive, or rejection by current notification policy. Incognito sessions do not
persist obligations. Normal session deletion removes the field with its row.

Older binaries ignore this field and do not recover its notifications; a later
upgrade can report the pending unknown outcome. Rollback does not alter history,
execute commands, or require a database restore. The maintainer-authorized
restart-continuity repair accepts this narrowly scoped durability change; owner
and separate-Gateway-process tests cover lifecycle cleanup and restart handoff.

## Plugin session notice delivery owner

A channel notice that a loaded plugin posts with `runtime.system.postSessionNotice`
stores one more `deliveryCompletion` variant in the existing
`delivery_queue_entries.entry_json`: `{ kind: "plugin-notice", pluginId }`. It names
the posting plugin and nothing else. Core callers that are not loaded plugins
store no completion, as before.

Before any channel I/O, restart recovery's existing owner step checks that this
plugin is loaded, enabled, and not revoked in the active plugin registry. If it is,
the intent replays as usual. Otherwise the owner logs the reason, and recovery
settles the intent without sending through its existing owner-rejection path,
which records a failed delivery audit with no result. The notice uses the existing completion retention under the
`plugin-notice:` intent prefix (24 hours, 2,000 receipts). A retry with the same
key therefore finds the kept receipt and does not send again.

There is no table, column, index, or schema-version change, and existing rows are
not rewritten. The installed updater runs first and is unaffected. Older readers
(checked against `v2026.10.9`) route an unknown completion kind to the
conversation owner. That owner has no agent or operation ID for this row, so the
transition throws, recovery records "delivery owner state unavailable", and the
row fails without sending until its retry budget moves it to failed. A downgrade
therefore never sends a pending plugin notice; an upgrade does not resume one
that an older reader already failed.

## Memory index batch revisions

Agent schema 31 removes the six row revision triggers on `memory_index_sources`
and `memory_index_chunks`. The publication and Forget writers advance
`memory_index_state.revision` once inside each transaction that changes the
index, including source refresh, replacement, deletion, reset, shadow publication,
and purge. Readers cannot observe committed index rows with a previous revision;
rollback discards both the row changes and the revision advance. Revision values
identify index changes, not the number of affected rows.

The migration does not rewrite memory content, embeddings, source identities, or
the current revision. SQLite and PostgreSQL advance together. PostgreSQL also
retires the two obsolete revision trigger functions, while retaining vector and
full-text projection triggers. Historical admission and rollback keep the old
trigger definitions. Fresh and shadow memory stores use the same writer-owned
revision contract.

The declared SQLite backup covers the source and chunk tables and schema metadata.
Other retained tables and planner statistics stay unchanged. Older binaries
require the verified pre-upgrade backup and matching schema; manually lowering
version markers cannot restore their revision-update contract.

## Active transcript event facts

Agent schema 41 adds `session_transcript_active_event_facts`, keyed by session
and transcript sequence. The table starts empty. It stores the transcript
writer's exact serialized byte count, including the separator, and its guarded
dependency navigation projection. A missing row means unknown; `{}` means a
known non-candidate. Readers use the existing payload expression only for
missing facts and never populate the table.

The transcript projection writer owns the facts in the same transaction as
active-row insertion or replacement. Payload and eligibility changes replace
or clear the facts. The foreign key to the active row cascades deletion through
branch retirement, reset, compaction, and session deletion. SQLite uses
`STRICT, WITHOUT ROWID`; PostgreSQL carries the same key and foreign key.
Transcripts remain authoritative, with unchanged retention and admission limits.
Engine porting omits these derived facts because payload encoding and stored
predicate materialization can change. The destination starts with missing facts
and uses its normal fallback; porting does not force a facts backfill.

The version migration creates only this empty table and updates schema metadata.
It does not alter, scan, backfill, index, or copy existing transcript or active
rows. Its declared SQLite scoped backup retains `schema_meta`, the prior SQLite user
version, and the new table's absence. The 40-to-41 crossing uses the established
schema-only admission policy, then checks the new empty table and its foreign
key at migration finalization. Existing foreign keys are unchanged and are not
rescanned for this step. Crossings from schema 38 or 39 retain schema-only
preflight and global foreign-key validation at finalization. Explicit full
integrity checks retain their existing coverage.
Whole-upgrade timing must
distinguish this version phase from any separate maintenance or update backup.
PostgreSQL keeps its existing exact-predecessor backup owner; this declaration
does not narrow that engine's backup scope.

After readiness and restart recovery, the Gateway's idle maintenance scheduler
backfills historical SQLite facts in its existing agent database worker. It
waits for the existing startup-methods barrier to admit recovered inputs, then
for the RestartRecovery lane to empty before each batch. It
prioritizes sessions updated within seven days, largest active path first, then
older sessions by size, and finishes each session before advancing. Background
writer admission waits for the foreground FIFO to drain; active runs and other
background work do not prevent progress. The delay after each batch is at least
250 ms and twenty times its admitted publication execution, including worker
preparation and reply delivery and bounded below by the native transaction duration.
Waiting behind foreground work is excluded. Index-only discovery receives the same
execution-time charge. Lock contention doubles a
separate backoff up to five seconds; a clean batch resets it. One worker client
serves the pass and closes on completion or cancellation. Drain cancels pending work and permits only an already
admitted bounded transaction to settle. This work never runs during database
open, migration, or readiness.

A foreground operation arriving after background admission can wait for its whole
publication, including preparation and reply delivery. An indivisible cold payload
read, commit, or runtime pause can exceed the soft time budget; the following delay
limits average writer duty, not the duration of an individual foreground wait.

Each transaction reads the current active rows and derives facts with the same
helpers as ordinary writers. Cold, rebuilding, and malformed rows retain their
fallback. Derived-only fills preserve session snapshot tokens while advancing
database-wide write tracking; actual transcript mutations retain their normal
session invalidation. Progress comes from the companion primary key: restart scans bounded
active identity ranges but does not reread covered payloads. No progress table,
schema change, or new setting is introduced. Progress logs report filled and
skipped rows, visited sessions, payload bytes, maximum native batch and admitted
execution durations, and lock contention. A completed pass can leave skipped rows or rows invalidated behind
its cursor unknown; ordinary writers or the next restart can cover them.

PostgreSQL keeps ordinary writer population and the existing fallback. Its
background pass reports that it is unsupported: SQLite's immediate transaction
excludes concurrent payload changes, whereas PostgreSQL would require a separately
validated source-row locking protocol.

Older binaries refuse agent41 stores: their writers cannot keep these facts
current, so an additive-table reader exception is unsafe. With writers stopped,
the candidate CLI restores the verified scoped migration backup using
`openclaw database restore-migration-backup`, removing the companion table and
restoring both version markers before the matching older build opens the store.
This version phase does not rewrite transcripts; the scoped restore leaves
those canonical rows and other undeclared tables intact. It is not a general
rollback for other migrations or external effects.

## Session member access levels

Agent schema 44 adds a nullable `session_members.access` column. A value of
`read`, `suggest`, or `send` records the most an invited person may do in a
shared session. Null means no level was ever set; existing memberships keep
null, and readers treat it exactly as they treated membership before this
version. The membership writer is the only writer. It sets the level inside the
same sharing-worker transaction as other membership changes and publishes the
change through the existing session collaboration facts. The session actor's
member snapshot carries the same value.

The version migration adds the column with a `CHECK` constraint and touches no
other table. Validating the constraint can scan the existing rows once; they
are all null, and `session_members` holds one row per invited person per
session. There is no rewrite, backfill, or new index.
The declared scoped migration backup covers `session_members` and the version
markers. Older binaries refuse an agent44 store. To go back, stop writers and
restore the verified scoped backup with
`openclaw database restore-migration-backup` before the matching older build
opens the store.

## Participate child constraints within agent schema 44

Participant limits extend the existing private session-entry and subagent-run
JSON payloads within agent schema 44. They add no table, database, index,
dependency, backfill, or schema-version bump. Existing rows are not rewritten.
Upgrade cost is normal lazy decoding plus a bounded source lookup for each new
participant child turn or completion admission.

A participant's child session entry owns a sticky `delegatedOperatorSource`: the
original recovery source, whose snapshot holds the participation ceiling. The
ceiling records the original invitation key and participant, the source agent,
incarnation, creator and root, and the captured tool and permission limits. The optional `execPolicy` keeps
exact security and ask floors for child execution, including allowlist-miss
denial and mandatory approval that a permission label cannot represent. Its
optional `denyMisses` constraint keeps denied misses closed when current policy
also requires approval for every allowed command. Reset and entry replacement
preserve it. The original invited parent stays turn-local. Native spawn also
marks the existing host-owned subagent run record with `requiresCompletionAuthority`. That
record and the private completion capability survive loss of the child row; they
require a matching child envelope instead of reading absence as unrestricted
owner work. Registry retirement follows the existing completion and cleanup
retention. Public session and subagent projections do not expose these fields.

Every new child turn, restart input, or completion re-admits the original
principal against the current invitation and role, then intersects the stored
limits. Removed or read-only membership refuses new work and cancels matching
queued descendant inputs through the membership writer. No invitation epoch is
stored: a reinvitation may admit retained children under their original limits
and the current grant. Collectors keep recorded outcomes after a restart but do
not regain execution or owner completion authority from them.

Nothing writes these fields until a role admits invited participants, so a
store written only by builds without participant admission never contains them.
Schema 44 readers that predate these fields ignore the child envelope. Before
enabling participant children, upgrade every reader of a store to a build that
understands them, and do not roll back to an older schema-44 build while such
obligations remain: finish or discard them first, or restore a pre-feature
backup. Older released schema readers keep their existing newer-schema refusal.

## Review checkpoint for material changes

An explicit maintainer repair-and-land request covers internal scheduling,
database admission, and lifecycle implementation decisions. The implementer
owns design selection, risk assessment, and verification. Describe the design
and its evidence in the PR; do not require a separate approval for each
implementation decision within that scope.

Before changing public contracts, schemas, durability, retention, or permissions,
open or link a maintainer discussion and record acceptance of the design. A
schema-version bump always needs acceptance, but keeping the numeric version
unchanged does not exempt a change to these contracts:

- a table, dedicated database, durable projection, persisted cache, index, or other schema representation
- which data is the source of truth, derived, reconstructible, retained, deleted, exported, or visible after restart
- user-visible persistence semantics, including a second interpretation of existing durable data
- upgrade, downgrade, rollback, retention, compaction, or corruption-recovery contracts
- durability, reader consistency, or permission boundaries

Internal transaction boundaries, writer admission, locking, and lifecycle
mechanics are engineering decisions within an authorized repair when they
preserve those contracts. Prove FIFO ordering, current authority after awaited
work, integrity checks, publication fencing, and settlement of write-capable
work. Assess performance and storage costs as part of that verification.

Every migration PR states its upgrade cost on the largest known deployment.
List each statement that touches an existing table (rebuild, `INSERT … SELECT`,
backfill, index build, integrity-check scope) with that table's size, plus the
backup scope. Migrations finish before the Gateway serves requests, so a large
table rewritten in one transaction keeps the Gateway offline until it finishes.
Prefer changes that leave existing rows untouched, and declare a table-scoped
backup instead of a full-file copy. A rewrite of a large table needs a measured
duration at that size and explicit acceptance.

A Doctor or recovery repair that removes only invalid or unreachable rows (for
example rows whose referenced parent row is missing) is also an engineering
decision within an authorized repair. It must take a verified backup first,
report what it removed, and leave valid data untouched. Record the repair, its
backup and its upgrade-compatibility proof in the PR; no separate design
acceptance is required. Changing which valid data is retained or deleted still
needs acceptance.

When separate acceptance is required, the discussion should identify the owning store and lifecycle, the problem being solved, alternatives that avoid new persistence, source versus derived data, schema and upgrade/downgrade behavior, retention and deletion behavior, concurrency and recovery invariants, performance/storage impact, rollback plan, and validation limits. The implementing PR must link that accepted decision.

The checkpoint normally does not apply to a read-only query that preserves existing semantics, a bounded query-plan improvement with no material write/disk tradeoff, routine maintenance of an existing approved schema, or tests, generated baselines, and documentation that only follow an already accepted design. A mechanical migration or repair still links the decision that approved its persistent contract.

For an urgent data-loss, security, or recovery fix, a maintainer may authorize a narrowly scoped exception before implementation. The appropriate public or private review record must capture the reason, temporary scope, rollback and validation plan, and any follow-up needed for the full design decision. The exception accelerates the design record; it does not waive review before merge.

## Preflight a target release

Before activating or rolling back a release, run that target release's CLI against one explicit copied state database:

```bash
openclaw database preflight <copied-state.sqlite> --json
```

The command does not read the default state directory or mutate the supplied file. It opens the supplied consolidated file as immutable/read-only, compares the target release's own schema contract, and reports one status:

- `exact`: the copied database matches the target release's runtime schema. Feature-local tables that are intentionally absent until first use do not require repair.
- `startup-repairable`: the numeric version matches and a runtime-owned additive difference remains; startup needs a write to converge the shape.
- `migration-required`: the database is older than the target release.
- `incompatible`: the database is newer, or its same-version shape has blocking drift such as an unexpected column.
- `indeterminate`: the file, integrity metadata, or ownership metadata could not be verified.

JSON output is identified by `schema: "openclaw.state-schema-preflight.v1"`.

Use a SQLite online backup or another WAL-aware snapshot produced while the source is safely coordinated. The resulting preflight input must be one consolidated file with no sibling `-wal`, `-shm`, or `-journal`; sidecars make the result `indeterminate`. Do not copy only the main `.sqlite` file from an active WAL database. Preflight the exact runtime that will be activated; a package version or numeric schema version alone does not prove same-version shape compatibility.

Diagnostic paths that prepare their own private read-only snapshots use the size-derived child-process budget described under [Integrity checks](/reference/database-schemas#integrity-checks).

### Preflight an explicit agent copy

Runtimes that provide the agent reader also support:

```bash
openclaw database preflight-agent <copied-agent.sqlite> --agent-id main --json
```

Use the exact normalized agent ID and a resolved, non-symlink regular-file path. This command
validates integrity, both schema version markers, schema shape, and agent ownership
through that release's maintenance reader, without creating, registering, migrating,
or repairing any store. The supplied file must be consolidated with no WAL, SHM,
or journal siblings. JSON uses `openclaw.agent-schema-preflight.v1`; only `exact`
is compatibility proof. Other outcomes exit nonzero and require no writes.

Shared-state preflight cannot validate agent databases. Older retained payloads
without `preflight-agent` remain unsupported; installing a newer CLI elsewhere
does not make those payloads compatible. Runtime/package identity and serving
health are separate checks from database compatibility. A successful read-only
preflight does not authorize checkpoint replay or replacement of live databases.

## Files from before PR workspace adoption

Adopting an ordinary unbound conversation into a managed PR workspace records one
private `priorWorkspace` relation in the existing session `entry_json`. It binds
the adopted worktree ID and session incarnation to the original admitted source,
its file root, and the transcript generation/sequence boundary observed before
binding. The existing session writer commits this relation with the new workspace.
Canonical transcript rewrites carry the boundary forward using surviving event
identities and their committed positions, in the same transaction or incognito
actor mutation. Maintenance rewrites that re-append later messages under new IDs
(tool-result truncation, thinking-replay repair, context-engine maintenance and
endpoint compaction) give each copy the side of the message it supersedes.
Removing the boundary event does not change a surviving message's
file source. Deliberately removed messages remain unavailable; unresolved source
provenance never falls back to the current workspace.
No files, credentials, permissions, or transcript payloads are copied.

Current session access and filesystem containment still authorize every read.
Only a valid persisted message from before that boundary selects the original
live files, through read-only preview, download, or relative-asset reads. Public
and plugin session projections omit the relation. Same-incarnation updates retain
it; detaching the workspace or rotating through the public session writer clears
it. Session deletion removes only the relation and the session-owned workspace;
the original source remains with its original owner. There is no snapshot or
additional retention policy, database, table, or schema-version change.

Newly adopted workspaces require the existing file source descriptor (worktree ID
and lookup roots) as a compare-only precondition for edits, in addition to the
unchanged content hash. Earlier
editors cannot write to a different same-name file, even with identical bytes.
Older runtimes do not implement message-qualified prior-file access or this new
adoption behavior; original files remain in their source without migration.

## Scheduled run parent receipts

A scheduled run whose job is linked to a parent conversation and runs as a
child (`isolated` or `current` session target) executes in its own hidden
`:run:` row. The run resolves its memory audience through its admitted parent,
but sessions it spawns walk their spawn lineage to the run row, which is not the
parent. Cron run preparation therefore records one private
`scheduledMemoryParent` relation in that row's existing `entry_json`: the
parent's session key, session ID, lifecycle revision (when the link recorded
one), and the occurrence's admitted owner bit.

- **Writer:** only the cron run-continuation write that prepares the `:run:`
  row, once per attempt, before the agent runs. A retried attempt whose
  occurrence has no parent clears it. In-session runs execute on their parent's
  own row and detached runs have no parent, so neither records one.
- **Not settable elsewhere:** `sessions.create` and `sessions.patch` are closed
  schemas without this field, spawn parameters never reach it, and the plugin
  session-store API strips it from reads and writes. The slot key is reserved.
- **Reader:** memory-audience resolution follows the receipt only from a
  spawned session's lineage, and only when both the spawn and the occurrence
  were owner-attributed. The parent hop must still match the recorded session
  ID and lifecycle revision, so a parent reset or replacement denies the
  spawned session. Every other combination resolves from the run row exactly
  as before.
- **Lifetime:** the relation lives as long as the run row: cron removes the
  row once the run and its spawned sessions settle, and otherwise session
  maintenance prunes it after `cron.sessionRetention` (24 hours by default).
  Reset, rollover, and carry-over never copy it; rotating the row through the
  public session writer clears it.
- **Upgrade:** existing run rows and sessions spawned before the upgrade carry
  no receipt and an earlier non-owner spawn bit, so they keep resolving from
  the run row. The next occurrence of an existing linked job records the
  receipt.
- **Downgrade:** older Gateways keep the unknown optional field but ignore it.
  A session spawned after this change already recorded the occurrence's owner
  bit, so until its run row expires it resolves from the run row's copied chat
  type: owner-private for a direct-chat parent, without the parent-reset
  check. Sessions spawned by the older Gateway behave as before this change.

There is no SQL migration, table, column, index, or schema-version change.

## Fork conversation scope

A session forked through the Gateway from a channel group or channel session
(channel `/fork`, a Control UI fork, `sessions.create` with `fork`, or a fork of
such a fork) records the room it belongs to inside its existing core-owned fork
source: `forkSource.conversationScope = { channel, kind: "group" | "channel", id }`
in `session_nodes.entry_json`. It is room identity only, never a sender, account,
or resolved permission. Scheduled runs owned by the fork read it to apply the
room's tool policy, the same way the room's own session applies it from its key.

- **Writer:** only the shared fork-source builder, used by every fork writer
  (Gateway forks, "Fork from here", parent/thread forks and actor-memory forks),
  once, when it creates the fork's `forkSource`. The value comes from the room the parent's key names, otherwise
  from the parent's own recorded room. Forks of direct or main sessions record
  none. An existing fork keeps its recorded source.
- **Not settable elsewhere:** `sessions.create` and `sessions.patch` params do
  not accept it, and `forkSource` is already a reserved plugin slot key. A plugin
  projection stored under a top-level `conversationScope` slot is unaffected and
  is never read as a room.
- **Readers:** scheduled-run tool policy (including sandbox stream admission),
  for an owner session whose key names no group. Session list rows keep exposing only `sessionKey`, `sessionId`, and
  `entryId` of `forkSource`. Doctor repairs that rebuild `forkSource` from its
  SQL columns carry the room over from `entry_json`.
- **Lifetime:** reset and rollover keep it with the rest of the fork source;
  deleting the session removes it.
- **Upgrade:** forks created before this change carry no room and keep their
  earlier behavior. There is no backfill.
- **Downgrade:** older Gateways keep the unknown optional field but ignore it,
  so scheduled runs in those forks behave as before this change.

There is no SQL migration, table, column, index, or schema-version change.
