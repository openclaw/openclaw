---
summary: "OpenClaw database locations, schema versions, integrity checks, and downgrade recovery"
read_when:
  - Diagnosing a newer database schema error
  - Checking database compatibility before an update or downgrade
  - Proposing a SQLite or persistent-store change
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
- **Do not edit a database with external SQL while the Gateway runs.** Stop the Gateway before you repair or restore a database.
- **Startup does not check for corruption.** Run `openclaw doctor` for a quick check, or `openclaw doctor --full-integrity-check` for a full scan. See [integrity checks](/reference/database-schemas/integrity-and-recovery#integrity-checks).
- **One bad agent store does not stop the others.** OpenClaw refuses that agent's sessions and tells you to run `openclaw doctor --fix`. Problems in the shared database still stop startup.
- **Old `<database>.seal` files are ignored.**

If a channel-identity write keeps timing out, run `openclaw gateway status --deep` before retrying.

### Heavy read warnings on Linux

A read that causes at least 64 MiB of physical disk reads logs a `heavy SQLite reader operation` warning. `operation` and `readerOperation` name the read, `readBytes` and `elapsedMs` give its size and time. For transcript reads, the warning also names the agent.

## Selective session dependency recovery

This command repairs one existing session's skill revision and repository checkpoint without restoring the full database. Stop the Gateway first.

```bash
openclaw database restore-session-dependencies --input <directory> --sha256 <request-sha256>
```

The private input directory contains:

- `request.json`: version 1, `sourceSha256`, current canonical `profileId`, `agentId`, `sessionKey`, exact `sessionId`, `skillId`, `skillRevision`, and `workspaceId`.
- `shared.sqlite`: a closed single-file current-schema capture, with no WAL, SHM, or journal companions.
- `skill-revision/`: the selected skill revision, including `SKILL.md`.
- `workspace.git/`: the selected checkpoint store with its original `refs/openclaw/worker-results/...` ref.

`--sha256` is the checksum of the request; `sourceSha256` is the checksum of the database capture. The command refuses the repair when:

- Skill or checkpoint content does not match its recorded hashes.
- The session ID, skill, or checkpoint has changed, or the destination holds conflicting data.
- The current profile does not own the historical skill. The command never imports or merges profiles.
- The skill is team-owned or removed, or the capture uses a historical fork format.

Restored skills are private and disabled. The command does not change permissions, current revisions, credentials, or defaults, and it runs no setup script. If it fails with a late database conflict, retry the same request.

### Retained repositories

For a retained repository, add `retained: { "expectedSha256": "<sha256>" }` to the request and include `expected.sqlite`, a closed capture of the destination taken while offline. Both captures must use the current state schema.

- The repair is refused if the destination's environment, placement, or workspace records differ from `expected.sqlite`. The execution mode of a `failed` or `reclaimed` placement without a turn claim is not compared.
- The source must have no unfinished workspace result, placement move, or running tool operation.
- After the repair, wake the session so OpenClaw checks the provider, node, and runtime again.
- Capture a new destination image before another repair.

## Changing a schema

For contributors: before you change a schema, durability, retention, or permissions, get maintainer acceptance at the [review checkpoint](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/storage-changes.md#review-checkpoint-for-material-changes), even when the version number stays the same. Then follow the [database code change rules](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/code-change-rules.md).

## Related

- [Backups](/install/backups): archives, per-database snapshots, scheduling, and offsite copies
- [Updating](/install/updating): the verified backup to take before a schema bump, and rollback
- [Doctor](/gateway/doctor): repairs, migrations, and health checks
- [`openclaw doctor`](/cli/doctor) and [`openclaw update`](/cli/update): CLI reference

## Where each section moved

Older links to this page land here. Open the page that holds the content:

- <a id="database-layout" /><a id="plugin-state-listing-index" /><a id="mentions-inbox" /><a id="acp-replay-accounting" /><a id="meeting-transcript-tables" /><a id="meeting_transcript_sessions" /><a id="meeting_transcript_utterances" /><a id="meeting_transcript_summaries" /><a id="update-run-ledger" /><a id="cloud-repository-workspaces" />[Database layout](/reference/database-schemas/layout): tables behind each feature
- <a id="versioning-contract" /><a id="schema-bumps-and-older-updaters" /><a id="profile-owned-skill-library" />[Versioning contract](/reference/database-schemas/versioning): schema bumps, older updaters, and the skill library
- <a id="personal-github-connections-and-publication" /><a id="personal-model-accounts" /><a id="apple-companion-delivery-journals" />[Per-person and companion storage](/reference/database-schemas/personal-data): GitHub connections, model accounts, and Apple companion journals
- <a id="preparing-for-another-database-backend" /><a id="keep-operations-at-the-owning-store" /><a id="preserve-the-data-and-concurrency-contracts" /><a id="keep-engine-specific-capabilities-owned" /><a id="review-checkpoint-for-material-changes" /><a id="preflight-a-target-release" /><a id="preflight-an-explicit-agent-copy" />[Storage changes and release preflight](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/storage-changes.md)
- <a id="agent-schema-history" /><a id="creator-namespace-migration" /><a id="participant-identity-migration" />[Agent schema history](/reference/database-schemas/agent-schema-history)
- <a id="state-schema-history" /><a id="state-schema-21" /><a id="state-schema-16" /><a id="state-schema-15" /><a id="state-schema-13" /><a id="state-schema-11" /><a id="state-schema-9" />[State schema history](/reference/database-schemas/state-schema-history)
- <a id="integrity-checks" /><a id="troubleshooting" /><a id="a-database-is-quarantined-after-integrity-verification-failed" />[Integrity and troubleshooting](/reference/database-schemas/integrity-and-recovery)
- <a id="the-gateway-refuses-to-start-with-a-newer-schema-version-error" /><a id="why-you-cannot-go-back-after-updating-to-2026.7.2" /><a id="why-you-cannot-go-back-after-updating-to-2026-7-2" />[The Gateway refuses to start with a newer schema version error](/reference/database-schemas/integrity-and-recovery#the-gateway-refuses-to-start-with-a-newer-schema-version-error)
- <a id="downgrades-are-unsupported" /><a id="example-state-schema-21-to-20" /><a id="example-state-schema-13-to-12" /><a id="example-state-schema-12-to-11" /><a id="example-state-schema-11-to-10" /><a id="example-state-schema-10-to-9" /><a id="example-state-schema-9-to-8" /><a id="example-state-schema-7-to-6" /><a id="example-agent-schema-17-to-16" /><a id="downgrade-recovery" />[Downgrade recovery](/reference/database-schemas/integrity-and-recovery#downgrade-recovery)
