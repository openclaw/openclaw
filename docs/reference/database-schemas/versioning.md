---
doc-schema-version: 1
summary: "How OpenClaw records schema versions, when a bump is required, and how updaters cross one"
read_when:
  - "Deciding whether a storage change needs a schema-version bump"
  - "Diagnosing a refused update or a newer schema version error"
title: "Versioning contract"
---

## Versioning contract

Each database records its schema version in `PRAGMA user_version` (SQLite) and in its `schema_meta` or `openclaw_schema_meta` table. Migrations run forward only.

Each database also records a **reader floor**, `min_reader`: the oldest schema version that can safely read it. A build opens a database when its own schema version is at or above the floor. Never lower a floor or a version by hand.

### When a build refuses a store

- The Gateway exits with status 78. systemd services and macOS LaunchAgents that run the Gateway directly stop restarting it. Launcher-managed installs keep retrying, up to every 30 seconds.
- Start a build that supports the database. The older install cannot repair it with `openclaw doctor --fix`.
- [`openclaw update`](/cli/update) checks the target before it changes anything, and reports every incompatible database. A manual npm install skips this check, but the older build still refuses the database.

For the upgrade and rollback effect of each version, see [agent schema history](/reference/database-schemas/agent-schema-history) and [state schema history](/reference/database-schemas/state-schema-history).

### When a change needs a version bump

This section is for contributors. A change can stay at the same version only when older readers remain safe.

- **Compatible column:** nullable, with a SQLite `STRICT` type (`ANY`, `BLOB`, `INT`, `INTEGER`, `REAL`, or `TEXT`) and an absent or NULL default. A column-local `CHECK` must accept NULL and must not depend on other columns or nondeterministic functions.
- **Never compatible:** primary or unique keys, references, generated columns, non-nullable columns, and non-NULL defaults.
- **Tables checked exactly:** some shipped readers reject any extra column in an optional table, even a nullable one. Check the shipped validator first.
- **Reader floor:** publish floors with `agentReaderFloor(previous, targetVersion)`. A lower floor must be safe for every reader at or above it. `AGENT_STRICT_READER_FLOOR` is 43 and `AGENT_SCHEMA_READER_FLOOR` is 45.

An additive agent bump edits the SQL, the version constant, a step in `src/state/openclaw-agent-postgres-migrations.ts` and in `src/state/openclaw-agent-db-session-migrations.ts`, a branch in `src/state/openclaw-agent-schema-history.ts`, and the port descriptor's version pin. `scripts/check-schema-reader-floor.mts` reports incompatible changes. It has no bypass; maintainers land an intended floor raise by hand.

### Same-version additions

Some releases add tables or columns without a version bump. Older builds at the same version ignore them and can reopen the database. Back up first, and check this table for features you use:

| Feature                                      | Before or after a downgrade                                                                                                               |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Profiles with several linked GitHub accounts | **Data loss:** older builds can discard secondary account links or split a linked person. Relink affected profiles after upgrading again. |
| Cron jobs with standing approvals            | Older builds do not enforce the approval's limits. After you upgrade again, approve jobs that the older build edited                      |
| Active cron runs                             | Finish them first, or schedule edits made during a run can be lost                                                                        |
| Node workers                                 | Drain active workers first                                                                                                                |
| Pending worker builds and OS overrides       | Finish pending builds first. Older builds ignore an operating-system override on a move                                                   |
| Persistent sandbox jobs                      | See [sandbox streams](#sandbox-streams)                                                                                                   |
| Subagents                                    | See [subagent ownership](#subagent-ownership)                                                                                             |
| Imported ACP sessions                        | Complete pending migrations first                                                                                                         |
| Interrupted agent deletion                   | You may need to retry the cleanup                                                                                                         |
| Pending Template setup                       | Older builds do not resume it. With PostgreSQL, a build before schema 40 needs its matching schema and anchor restored                    |
| Saved conversation routes                    | An update by the older build discards the saved route context                                                                             |
| Web push in OpenClaw ID v2 browsers          | Not delivered by older builds                                                                                                             |
| Control UI reactions and Goal controls       | Unavailable until you upgrade again                                                                                                       |

The first start after an upgrade can also build new indexes, which takes time and temporary disk space.

Logbook has its own database. Rolling it back requires the matching backup and build.

#### Sandbox streams

Older builds do not run persistent sandbox jobs. They set them aside.

- Before you downgrade, stop these jobs on the current build and take a verified backup.
- Unfinished cleanup blocks a new launch of the same job. It needs the original Docker daemon.
- Upgrading again does not bring the jobs back. Recreate them or restore them explicitly.

#### Subagent ownership

A matching version number does not make a rollback on the same database safe. First:

1. Let queued, running, and paused subagent work finish, with its deliveries and cleanup. Do not delete unfinished records.
2. Stop the Gateway and back up the shared database and the relevant agent databases.
3. Test the exact older build on copies.

If you cannot test the older build, restore its matching pre-upgrade backup into a separate state directory.

### Local client credentials

`<resolved-client-root>/client/credentials.sqlite` holds client identities, token caches, and local native socket credentials. It is always local, whichever Gateway database you use.

**Upgrade.** Update the app, run `openclaw doctor --fix` from the matching new installation, then restart the app. If the migration is interrupted, run Doctor again.

**Rollback.** Restore the pre-upgrade shared database. Credentials issued since the upgrade are lost, and those clients must pair again. After the next upgrade, run Doctor before you use them.

**Backups.** Ordinary backup archives keep client identities and tokens but not the local socket token. Set up socket credentials again after you restore one.

| Symptom                                                                   | Action                                                                                                                         |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `too many SQL variables` during migration                                 | Update OpenClaw and rerun `openclaw doctor --fix`. The credentials are still valid: do not delete them or pair clients again   |
| Invalid socket values in the approval JSON                                | Repair them before migration                                                                                                   |
| macOS app blocked by state maintenance                                    | Wait about a minute, then choose **Retry**. A background launch prints a notice and exits; reopen the app later                |
| Directory with custom macOS deny or mixed ACLs                            | Repair the permissions yourself. OpenClaw does not remove ACLs                                                                 |
| An older native app's version-zero file cannot become a PostgreSQL anchor | Start the Gateway once with SQLite, run `openclaw doctor --fix`, then run `openclaw database port` before selecting PostgreSQL |
| A client-only native database in WAL mode is refused                      | Use the previous release's export or restore workflow                                                                          |

### Schema bumps and older updaters

After an update run by OpenClaw 2026.9.2, Doctor can report `schema content applied; version publication deferred until update run <id> finishes`. This is normal. The Gateway works, and you can run another update.

OpenClaw records the new version number five minutes after that update finishes, or after 30 minutes without activity. A Gateway restart does not change the wait. Until then, the old version number does not mean that older code is safe on this database. Do not lower or delete version markers.

**Agent databases migrate at once.** Doctor first creates a verified recovery archive and reports its path. It does not restore the archive automatically if the update fails later. A package rollback does not reverse the migration; that needs the backup and a matching build.

If Doctor refuses with `update-schema-bump-unfenced`, your agent databases are unchanged. Follow the [manual update commands](/install/updating#updating-from-2026.9.2-across-a-schema-bump).

### Profile-owned skill library

[Personal and team skills](/tools/skills#personal-skills-on-a-shared-gateway) keep their files under `<state-dir>/skill-library/<skill-id>/revisions/<revision-hash>/`.

**Back up both the state databases and the skill-library directory.** Existing sessions keep using the revision they started with, even after you remove a skill. Do not delete revisions to disable the feature. Older builds cannot select or edit library skills.

### Continuation custody

Continuation custody uses the first-use `continuation_records` table in the shared state database without changing its schema version. The first continuation custody write creates it; reads of an absent table return no records. Elections, delegates, and post-compaction staging are canonical rows written only through the continuation custody worker operations, one state write transaction per operation. Delegate attachment bytes stay in private payload files under `<state-dir>/attachments/continuation-custody/`, each bound to its record and released after the commit that scrubs its reference.

A chain cost that a completed child could not write to its session entry is recorded as a fold cohort: one row in the first-use `continuation_fold_cohorts` table, bound to each queued delegate that carries it through `continuation_fold_cohort_members` (`record_id`, `cohort_id`, and the record revision the binding was written at; both tables cascade on delete). A binding counts only while its revision is the record's current revision, so a record rewritten by a build that does not know the tables no longer carries the cohort. The cohort's amount reaches the session entry's `continuationChainTokens` together with its id in `continuationChainFoldReceipts`, in one entry write; the cohort row records a payer's intent first and is settled after, and recovery decides an intent left by a stopped Gateway only by that receipt. Each delegate's `chainTokensFold` keeps the sum of its open cohorts for older builds. Both tables are created with the custody table and never touched by older same-schema readers.

Terminal records are pruned seven days after they end unless they still owe a terminal notice; their cohort bindings go with them, and a cohort no live delegate carries any longer is dropped. Older same-schema readers ignore these tables. Keep them and the payload directory intact when changing builds. The storage design and its invariants are described in [the continuation RFC, §5.4](/design/continue-work-signal-v2#54-continuation-custody-after-the-taskflow-removal).

## Declared migration backup scopes

**Back up before you start a newer Gateway.** Startup migrations usually save no copy. There are two exceptions: shared-state SQLite older than schema 29 gets a full backup, and the startup trial inside `openclaw update` copies databases that older builds could no longer read afterward.

`openclaw doctor --fix` takes a verified backup by default. It can write a smaller `<database>.pre-startup-migration-<id>.scoped.bak` with only the tables the migration changes.

**A scoped backup is not a complete database. Never replace a database file with one.** Stop the Gateway and other writers, then restore each scoped backup with the new CLI before you start the older build:

```bash
openclaw database restore-migration-backup <backup.scoped.bak> <original.sqlite>
```

Use the original database path and state directory. The command restores the changed tables and leaves the others as they are. It does not undo external effects or later writes, so keep a full backup as well.

Contributors declare backup scopes in `src/state/schema-migration-backup-tables.ts`. A declaration must cover every table and index the migration changes.

## Durable session creation receipts

A retried session creation does not create a second session within five minutes.
