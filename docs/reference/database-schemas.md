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

OpenClaw stores control-plane state in one shared state database and agent data in one database per agent. SQLite is the default; shared state and agent stores also support the [PostgreSQL engine](/gateway/postgresql) (PostgreSQL 16 or newer). Client private identities and token caches stay in a separate local SQLite file, even with a PostgreSQL or remote Gateway: see [local client credentials](/reference/database-schemas/versioning#local-client-credentials).

Open the page that matches your task:

| Page                                                                                                                                               | Read it when                                                                                             |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [PostgreSQL operator guide](/gateway/postgresql)                                                                                                   | Selecting PostgreSQL, understanding SQLite anchors, or observing statements and worker requests.         |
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

If an error names a newer schema version, go to [troubleshooting](/reference/database-schemas/integrity-and-recovery#the-gateway-refuses-to-start-with-a-newer-schema-version-error).

## What to expect

- **Migrations run forward only.** Gateway startup migrates older SQLite and PostgreSQL stores in place, usually without a backup. `openclaw doctor --fix` runs the same migrations offline and backs up first. See [migration backups](/reference/database-schemas/versioning#declared-migration-backup-scopes). Older builds refuse databases they cannot read safely.
- **The Gateway owns its databases.** CLI, Doctor, cron, and plugin processes must send writes through the Gateway or hold exclusive ownership while it is stopped. Do not edit a database with external SQL while the Gateway runs.
- **Startup checks schemas, not integrity.** A Gateway start never runs or schedules a full-database scan. An explicit `openclaw doctor` run does a quick integrity check plus full checks of affected tables; startup and update migrations run targeted checks only. Run `openclaw doctor --full-integrity-check` for a full scan. See [integrity checks](/reference/database-schemas/integrity-and-recovery#integrity-checks).
- **One bad agent store does not stop the others.** An incompatible secondary agent database refuses that agent's sessions with `openclaw doctor --fix` guidance. Shared-state and required system-agent checks remain strict. Stores of agents you no longer configure are left for Doctor to inspect.
- **File permissions are set on open.** Agent databases get private file and directory modes when opened. If permissions drift, the next open or explicit maintenance repairs them.
- **Old `<database>.seal` files are ignored.** They come from an earlier release.
- **File imports leave receipts.** [`openclaw doctor --fix`](/cli/doctor) owns file-to-SQLite migrations and records each one in the shared `migration_runs` and `migration_sources` tables. A step blocked by an earlier refusal includes `originatingRefusal` with `stepId`, `code`, and `message` naming the first failure. See [legacy state migration](/cli/doctor/state-migrations).

If a channel-identity write keeps timing out, its error names the failed operation. Run `openclaw gateway status --deep` before retrying.

### Heavy read warnings on Linux

A transcript or shared-state read that causes at least 64 MiB of physical storage reads logs one `heavy SQLite reader operation` warning. It is not configurable. Page-cache hits count as zero, and a forcibly terminated worker cannot report its unfinished operation.

| Field                          | Meaning                                                      |
| ------------------------------ | ------------------------------------------------------------ |
| `operation`, `readerOperation` | The read and its outer operation.                            |
| `readBytes`, `elapsedMs`       | Bytes charged to the thread, preparation included, and time. |
| `workerScript`                 | The bundled worker script.                                   |
| `threadId`                     | Node's worker thread ID.                                     |
| `nativeThreadId`               | The Linux task ID under `/proc/<pid>/task/`, when available. |

The warning also carries the agent ID for transcript workers and the last transaction's session and row diagnostics.

## Selective session dependency recovery

Use this command to repair an existing session's selected skill revision and repository checkpoint without restoring the full database. Stop the Gateway first; the command refuses a serving owner.

```bash
openclaw database restore-session-dependencies --input <directory> --sha256 <request-sha256>
```

The private input directory contains:

- `request.json`: version 1, `sourceSha256`, current canonical `profileId`, `agentId`, `sessionKey`, exact `sessionId`, `skillId`, `skillRevision`, and `workspaceId`.
- `shared.sqlite`: a closed single-file current-schema capture, with no WAL, SHM, or journal companions.
- `skill-revision/`: the selected immutable library tree, including `SKILL.md`.
- `workspace.git/`: the selected checkpoint store with its original `refs/openclaw/worker-results/...` ref.

`--sha256` is the checksum of the request; `sourceSha256` is the checksum of the database capture. The command refuses the repair when:

- Skill or checkpoint content does not match its recorded hashes.
- The session ID or dependency pins have changed.
- The current profile catalog does not resolve the historical skill owner to the selected profile. The command never imports or merges profiles.
- The skill is team-owned or removed, or the capture uses a historical fork format.
- The destination holds conflicting rows or a conflicting checkpoint store.

Missing skills return as private, disabled entries. The command never restores or overwrites permissions, current revisions, credentials, roles, or defaults, and it runs no setup script or worker. Mirrored recovery restores checkpoint contents, not optional GitHub publication metadata. After a late database conflict, verified but unreferenced artifacts can remain; you can retry the same request.

### Retained repositories

For a retained repository, add `retained: { "expectedSha256": "<sha256>" }` to the request and include `expected.sqlite`, a closed capture of the destination taken while offline. Both images must use the current state schema.

- The repair is refused if the destination's environment, placement, or workspace records differ from `expected.sqlite`. The execution mode of a `failed` or `reclaimed` placement without a turn claim is not compared.
- The source must have no unfinished workspace result, placement move, or running session tool operation, and its profile must match current configuration.
- The repair keeps the original disk receipt and workspace epoch. It clears turn claims and worker credentials and marks the runtime not ready. It does not recreate node pairing, roles, or grants; wake the session to revalidate the provider, node, and runtime.
- A disk-only source may have no checkpoint artifact. The repair never falls back to a stale mirrored checkpoint.
- A successful repair changes the expected records. Capture and seal a new destination image before another repair.

## Changing a schema

This section is for contributors. Before you change a schema, durability, retention, or permissions, record maintainer acceptance at the [review checkpoint](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/storage-changes.md#review-checkpoint-for-material-changes). Every version bump needs it, and keeping the version unchanged is not an exemption. Then follow the [database code change rules](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/code-change-rules.md).

## Related

- [Backups](/install/backups): archives, per-database snapshots, scheduling, and offsite copies
- [Updating](/install/updating): the verified backup to take before a schema bump, and rollback
- [Doctor](/gateway/doctor): repairs, migrations, and health checks
- [`openclaw doctor`](/cli/doctor) and [`openclaw update`](/cli/update): CLI reference

## Where each section moved

Links to the previous single-page version still resolve here. Each entry points at the page that now holds the content.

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
