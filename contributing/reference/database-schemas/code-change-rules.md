---
doc-schema-version: 1
summary: "Rules for code that touches SQL, database workers, transactions, integrity checks, or DB-backed caches"
read_when:
  - Changing SQL, database workers, or transactions
  - Adding an integrity check or a DB-backed cache
title: "Database code change rules"
---

Shared-state read producers hand over commands that remain unchanged until completion.
Fresh selectors and registry-owned immutable topology need no transport copy or
immutability scan. A producer borrowing mutable arrays, records, or configuration
captures them before handing the command to the reader; native worker messaging
still serializes the command. Capture before lazy snapshot preparation can yield.

- Read transcript tables through `getTranscriptKysely`, which includes history a fork shares with its parent. The Kysely lint rejects plain handles and raw SQL on those tables; allow stored-row access only with a reason.
- Kysely for ordinary SQLite; raw SQL only for schema, migrations, bootstrap, justified primitives. Write transactions synchronous: plan async work first, reread authoritative rows, then write; no Promise or `await` in transaction callbacks.
- Database access: worker threads (read-only worker scope, SQLite writer broker), never Gateway main thread; main thread only awaits results and installs published facts. Exceptions: boot admission, migrations, Doctor/CLI one-shots, lock primitives. Existing main-thread access = legacy: never add more; migrate what you touch.
- SQLite format/schema/integrity/index/table checks: once per physical DB per process load, shared across workers/handles; never add repeats, remove when touched. Startup runs no integrity scan; Doctor/explicit verification keep checks. [Lifecycle](https://docs.openclaw.ai/reference/database-schemas/integrity-and-recovery#integrity-checks).
- Declare same-version session columns in `STARTUP_ADDITIVE_AGENT_COLUMN_DEFINITIONS`; regression coverage must prove every installed column is in admission facts. Runtime, startup, and update never run `integrity_check`, `quick_check`, or whole-file `foreign_key_check` on a live database.
- Gateway owns every DB/state; writer receipts invalidate caches, uncovered reads stay direct. No foreign-commit probes; remove when touched. Outside writers use Gateway or exclusive offline custody. Keep live authority/snapshots; [contract](https://docs.openclaw.ai/reference/database-schemas/integrity-and-recovery#gateway-database-ownership).

[Database access in workers](worker-access.md) describes the worker owners these rules apply to.
