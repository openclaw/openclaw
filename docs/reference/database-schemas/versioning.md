---
doc-schema-version: 1
summary: "How OpenClaw records schema versions, when a bump is required, and how updaters cross one"
read_when:
  - "Deciding whether a storage change needs a schema-version bump"
  - "Diagnosing a refused update or a newer schema version error"
title: "Versioning contract"
---

## Versioning contract

SQLite records the writer's schema version in `PRAGMA user_version` and in the primary `schema_meta.schema_version` row. That row also records `role`, `agent_id`, and the last schema writer's `app_version`.

Migrations run forward only. Gateway startup checks registered stores before serving. Each store also records a **reader floor**: the oldest schema reader that can safely use its content. A build opens a store when its supported schema version is at least the floor, and leaves the newer version number in place.

| Store               | Reader floor                                                               |
| ------------------- | -------------------------------------------------------------------------- |
| Shared-state SQLite | `config_machine_state.min_reader` on the `state.schema.contentVersion` row |
| Per-agent SQLite    | `schema_meta.min_reader` on the primary row                                |
| PostgreSQL          | `openclaw_schema_meta.min_reader`, beside `version`                        |

A missing or null floor means the writer version. Agent schema 43 introduced floor-aware readers. Never lower a floor or a version marker by hand.

### When a build refuses a store

- The Gateway exits with status 78. Direct-Gateway systemd units use `RestartPreventExitStatus=78` to stop restarting. Launcher-managed installs outside a trial retry after 1, 2, 5, 10, then every 30 seconds. On macOS, direct-Gateway startup parks its LaunchAgent to stop `KeepAlive` retries.
- Start a build that supports the floor. The older install cannot repair the store with `openclaw doctor --fix`. If a migration is required, run Doctor from the compatible install, then restart through the service or deployment owner.
- Doctor refuses a newer schema before it stops the Gateway service. If this build can read the store's floor, as after a launcher rollback, Doctor says so and does not advise restoring a backup.
- [`openclaw update`](/cli/update) target checks compare writer versions and report all incompatible stores without changing them. A launcher rollback uses the reader floor instead.
- An unsealed newer PostgreSQL store is refused.
- Installing OpenClaw manually through npm bypasses the updater guard, but the database open checks still refuse an incompatible build.

Two databases at the same version can have different shapes, because a release can add a first-use or startup-repaired table, column, index, or trigger without a bump. OpenClaw validates the definitions that the running release owns.

For the upgrade and rollback effect of each version, see [agent schema history](/reference/database-schemas/agent-schema-history) and [state schema history](/reference/database-schemas/state-schema-history).

### When a change needs a version bump

This section is for contributors. A change can stay at the same version only when older readers remain safe. Schema changes are additive by default.

- **Compatible column:** nullable, with a SQLite `STRICT` type (`ANY`, `BLOB`, `INT`, `INTEGER`, `REAL`, or `TEXT`) and an absent or NULL default. A column-local `CHECK` must accept NULL and must not depend on other columns or nondeterministic functions.
- **Never compatible:** primary or unique keys, references, generated columns, non-nullable columns, and non-NULL defaults.
- **Reader floor:** every agent publisher uses `agentReaderFloor(previous, targetVersion)`. `AGENT_STRICT_READER_FLOOR` (43) is the last strict agent step. `AGENT_SCHEMA_READER_FLOOR` (45) is the floor for fresh stores and upgrades from before schema 43. PostgreSQL steps keep the greater of the stored floor and the step's floor. Steps without `minReader` are strict. A lower floor must be safe for every reader at or above it, including after an interrupted boot.
- **Tables checked exactly:** some shipped readers reject any extra column in an optional table, even a nullable one. That is why the GitHub publication columns needed [state schema 18](/reference/database-schemas/state-schema-history#state-schema-18). Check the shipped validator first.

The `schema-reader-floor` CI check (`scripts/check-schema-reader-floor.mts`) uses the base branch's rules and opens temporary SQLite stores through the new code. It reports:

- A per-agent catalog change the base classifier rejects, or any shared-state version bump.
- A raised stored or declared PostgreSQL floor, an agent PostgreSQL step whose explicit `minReader` differs from `AGENT_STRICT_READER_FLOOR`, or a fresh PostgreSQL agent floor (`agentEngineSchema.minReader`) other than the policy's.
- A change to either agent floor constant, or a new compatibility allowance for an existing table, column, or index.
- An edit to a guarded classifier, publisher, or check file.
- Agent PostgreSQL step SQL that writes `openclaw_schema_meta`, or a released step whose SQL changes.
- A `getOpenClawAgentMigrationSchema` result that changes for a released version, or a current version that differs from `openclaw-agent-schema.sql`.
- An agent port descriptor that does not publish floors through `readAgentPortMinReader` and `writeAgentSqliteMinReader`.

An additive agent bump edits the SQL, the version constant, a step in `src/state/openclaw-agent-postgres-migrations.ts` and in `src/state/openclaw-agent-db-session-migrations.ts`, a branch in `src/state/openclaw-agent-schema-history.ts`, and the port descriptor's version pin. The check has no in-repo bypass; maintainers land an intended floor raise by hand.

### Same-version additions

These objects were added without a version bump. Older same-version builds ignore them and can reopen the database, with the limits listed here. Back up before any downgrade.

| Storage                                                                                                                                             | Purpose                                                                   | Before or after a downgrade                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace_setup_state.bootstrap_deferred`                                                                                                          | Keeps Template bootstrap pending across restarts                          | Older builds do not resume this Template setup. PostgreSQL stores gain the column at schema 40; an earlier build needs its matching schema and anchor restored. |
| `session_nodes.row_transcript_json`, `row_transcript_updated_at`                                                                                    | Session preview cache                                                     | None. Stale caches are rebuilt.                                                                                                                                 |
| Agent deletion journal `phase`                                                                                                                      | Records `draining` or `retiring` so deletion can resume                   | Older builds may need an explicit cleanup retry.                                                                                                                |
| `node_worker_launch_cleanup`, `node_worker_launch_process_scopes`                                                                                   | Proves that a node worker's processes ended                               | Drain active workers first. Untagged intermediate builds with unmarked anchors must drain on their own build. Rows are kept for 24 hours after the launch ends. |
| `sandbox_persistent_execs`                                                                                                                          | Cleanup custody for persistent sandbox streams                            | See [sandbox streams](#sandbox-streams).                                                                                                                        |
| `session_watch_cursors.watcher_store_path`, `subagent_runs.requester_store_path`, `controller_store_path`                                           | Notification ownership                                                    | See [subagent ownership](#subagent-ownership). `NULL` means unknown, so old records are not assigned to a current parent.                                       |
| `cron_jobs.grant_definition_revision`, `grant_definition_generation`, `grant_definition_updated_at`; `operator_approval_standing_grant_generations` | Binds a standing grant to one version of its cron job                     | An older build cannot enforce the binding. After you upgrade again, jobs it edited and grants without a generation need approval again.                         |
| `session_nodes.legacy_acp_migration_json`                                                                                                           | Provenance of imported ACP sessions                                       | Complete pending migrations first.                                                                                                                              |
| `session_pending_inputs.consumed_event_id` (agent schema 19)                                                                                        | Stops a consumed input from running again                                 | Upgrade beta stores with Doctor from 2026.8.2 or newer. Some intermediate schema-19 builds reject the column.                                                   |
| `cron_run_trigger_state_retirements`; private `runningScheduleChangeId`                                                                             | Keeps trigger-state and schedule edits made during a run                  | Finish active runs and their reconciliation first. Older builds do not protect these edits.                                                                     |
| `worker_environments.preparation_purpose`                                                                                                           | `reserve` or `build`; `NULL` reads as `reserve`                           | Stop pending builds first if they must complete.                                                                                                                |
| Placement moves: `abandon_source`, `target_machine_class`, `target_os`                                                                              | Explicit move overrides; `NULL` means none                                | Older builds do not apply the operating-system override.                                                                                                        |
| Conversation associations: `route_context_json`                                                                                                     | Saved route context                                                       | An older build's update discards the saved context.                                                                                                             |
| `session_transcript_active_events.context_eligible`                                                                                                 | Whether an entry counts as model context                                  | After you upgrade again, rows written by the older build are reclassified. Reads can return a retryable unavailable result until then.                          |
| `user_profiles.primary_github_account_id`                                                                                                           | Primary account of a multi-account profile                                | **Data loss:** older builds can discard secondary account links or split a linked person. Back up first, and relink affected profiles after upgrading.          |
| `user_profiles.role`                                                                                                                                | Operator role                                                             | None.                                                                                                                                                           |
| `web_push_subscriptions.device_id`, `user_profile_id`, `preferences_json`                                                                           | Push subscription ownership                                               | None. Existing subscriptions stay unbound and test-only until the browser reconnects.                                                                           |
| `web_push_approval_deliveries`                                                                                                                      | Cleans up approval notifications                                          | None.                                                                                                                                                           |
| `web_push_subscription_openclaw_id_grants`                                                                                                          | Binds an OpenClaw ID v2 browser subscription to its grant                 | Older builds do not deliver to OpenClaw ID v2 browsers.                                                                                                         |
| `session_reactions`                                                                                                                                 | [Message reactions](/reference/database-schemas/layout#session-reactions) | Control UI reactions are unavailable until you upgrade again.                                                                                                   |
| `session_goal_operations`                                                                                                                           | Kept for compatibility; no longer written                                 | The [Goal controls](/tools/goal#gateway-requests-and-retries) are unavailable.                                                                                  |
| `cache_entries` scope `conversation-progress`                                                                                                       | Retained snapshots of the removed Tasks presenter                         | None. They are deleted with their delivery receipts.                                                                                                            |

Some indexes were also added or replaced without a bump: session labels, ACP resume, task requesters, worker placements, unconfirmed sessions, `idx_delivery_queue_failed`, meeting captions, the Logbook pending batch index, and `idx_agent_trajectory_runtime_run`. `idx_memory_index_chunks_path` was removed. A writable open builds or repairs them once, which takes time and temporary disk in proportion to the table. Rows do not change. An older writable build can rebuild its own definition; strict read-only validation may reject a changed index until a writable open repairs it.

Logbook's own database has advanced to schema 3. Its rollback requires the matching backup and build.

#### Sandbox streams

Persistent sandbox jobs use the `sandbox-stream` schedule kind. Older builds quarantine that kind instead of running its command on the Gateway.

- Before downgrading, stop and settle these streams on the current build and keep a verified backup.
- Unresolved cleanup blocks a replacement launch and never expires. Recovery needs the original Docker daemon.
- After losing its controller, a workload may keep running until recovery.
- Upgrading again does not restore quarantined jobs. Recreate or explicitly restore them.

#### Subagent ownership

New subagent runs record their owning agent as `childAgentId` in `subagent_runs.payload_json`. Records with an unknown owner stay unchanged and are not cleaned up. Records that lack the original session identity are legacy-unverified: delivery, resume, and Stop still work, but changes to the child session are suppressed.

A matching version number does not make a same-database rollback safe. Before one:

1. Drain queued launches, running and paused work, cancellations, requester wakes, delivery, cleanup, and parent completions. Never delete unresolved records to finish the drain.
2. Take coordinated WAL-aware backups of shared and relevant agent databases.
3. Test the exact older build against copies, including writable reopen, updates to existing rows, and upgrading again. Build `930bd387bbaa` is only a candidate for this test. Build `d64730851269` is excluded because it drops the owner.

An unverified older build requires its matching pre-upgrade backup in a separate state directory.

### Local client credentials

`<resolved-client-root>/client/credentials.sqlite` (schema version 1) holds client identities, device and Gateway-scoped token caches, local native socket credentials, and a migration receipt. It is local on every Gateway engine. Shared state schema 29 removes `device_identities`, `device_auth_tokens`, and `gateway_origin_device_tokens`, and removes socket material from `exec_approvals_config`. Approval policy stays shared and unchanged.

**Upgrade.** Update the app, run `openclaw doctor --fix` from the matching new installation, then restart the app. Migration copies and verifies the exact key and token bytes, records `copied`, removes the shared records, then records `complete`. An interrupted migration resumes; clients refuse a pending or stale receipt. Do not lower schema markers or recreate the removed tables.

**Rollback.** Restoring the pre-upgrade shared database restores its credential tables, and the old version ignores the local store. Credentials issued since the upgrade are lost, and affected clients must pair again. The next upgrade rebuilds the local store from the shared records and needs Doctor before reuse.

**Backups.** Update and Doctor recovery capture the local store exactly. Ordinary backup archives keep client identities and cached tokens but remove the local socket token, so initialize socket credentials again after restoring one.

| Symptom                                                                   | Action                                                                                                                                                                                    |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `too many SQL variables` during migration                                 | Install a build with the fix and rerun `openclaw doctor --fix`. The shared credentials are still valid: do not delete them or pair clients again.                                         |
| Invalid socket values in the approval JSON                                | Repair them before migration.                                                                                                                                                             |
| macOS app blocked by state maintenance                                    | It retries every half second, up to 120 times, then offers **Retry** or **Quit**. Background, elevation host, and `--no-activate` launches print a notice and exit; reopen the app later. |
| Directory with custom macOS deny or mixed ACLs                            | Repair the permissions yourself. OpenClaw refuses the directory instead of removing ACLs.                                                                                                 |
| An older native app's version-zero file cannot become a PostgreSQL anchor | Start the Gateway once with SQLite, run `openclaw doctor --fix`, then run `openclaw database port` before selecting PostgreSQL. The source is unchanged.                                  |
| A client-only native database in WAL mode is refused                      | Use the previous release's export or restore workflow.                                                                                                                                    |

Client-only native databases and legacy JSON identity files are read-only import sources; their bytes are never changed. A JSON import runs once, so rewriting or restoring the file cannot bring back a revoked token. Full or unknown native databases need Doctor.

Releases that predate this store do not support PostgreSQL shared state. PostgreSQL installations must start with an updater that can capture and restore it.

### Schema bumps and older updaters

OpenClaw 2026.9.2 reads the update ledger with old code after the new Doctor has run. To let it finish, shared-state migration content is applied first and the new version number is published later.

- Until publication, the applied version is stored in the `config_machine_state` key `state.schema.contentVersion`. `PRAGMA user_version` and `schema_meta.schema_version` keep the previous version.
- The Gateway and read-only commands work normally during this window. Migrations are not repeated, and another update can run.
- Doctor reports `schema content applied; version publication deferred until update run <id> finishes`.

The version is published once every update row started by the 2026.9.2 release line meets its condition:

- A finished row's `finished_at_ms` is at least five minutes old.
- A running row's `updated_at_ms` is more than 30 minutes old.

Without such rows, publication is immediate. Restarting the Gateway does not change the wait. Downgrade protection is delayed by the same time, so the old version number is not permission to run older code against migrated tables. Do not lower either version marker or delete the content marker.

**Agent databases are not deferred.** During a 2026.9.2 package update, Doctor first rehearses agent migrations on private copies. After the package is committed, it creates and verifies a recovery archive that covers every pending agent database, reports its path, then migrates. It does not restore that archive automatically after a later failure.

Doctor refuses with `update-schema-bump-unfenced` when it cannot verify the update phase or owner, when backup coverage is missing, or when `config_machine_state` is absent. Live agent schemas stay unchanged. The refusal lists the database versions, the updater version, and the [manual update commands](/install/updating#updating-from-2026.9.2-across-a-schema-bump). Package rollback cannot reverse a migration that already happened; that needs the verified backup and a matching build.

2026.9.1 and earlier, and 2026.9.3 and later including prereleases, publish normally.

### Profile-owned skill library

[Personal and team skills](/tools/skills#personal-skills-on-a-shared-gateway) use four shared tables, created on first use: `skill_library_entries`, `skill_library_revisions`, `skill_library_events`, and `skill_library_uploads`. Skill bundles are files under `<state-dir>/skill-library/<skill-id>/revisions/<revision-hash>/`.

**Back up both the state databases and the skill-library directory.** Removing a skill excludes it from future selections, but existing sessions keep their selected revisions and published history is retained. Expired uploads are pruned when another upload begins.

Older builds on the same version ignore these tables but cannot select or edit library skills. Keep the tables and the directory when you change builds. Do not lower schema markers or delete revisions to disable the feature.

## Declared migration backup scopes

**Back up before you start a newer Gateway.** Startup migrations usually save no copy. Exceptions: shared-state SQLite older than schema 29 gets a full backup, and the startup trial inside `openclaw update` copies stores whose reader floor rises.

`openclaw doctor --fix` takes a verified full-file backup by default. When every pending version declares the tables it changes, Doctor can write a smaller `<database>.pre-startup-migration-<id>.scoped.bak` with only those tables and version metadata. General Doctor backups and updater rollback always use full files.

**A scoped archive is not a complete database. Never replace a source file with one.** Stop the Gateway and other writers, keep the matching backup group, and use the new CLI to restore each scoped member before activating the older build:

```bash
openclaw database restore-migration-backup <backup.scoped.bak> <original.sqlite>
```

The command requires offline ownership of the active state directory and the original database path. It restores the declared tables and version metadata in one transaction; an error rolls back the whole restore. Other tables stay as they are. It does not undo external effects or writes made after the migration, so keep a full backup for disaster recovery.

Before a migration, an explicit `openclaw doctor` run does a whole-database quick check plus full checks of affected tables. Update-time runs do targeted checks only. Pass `--full-integrity-check` for a full check of the whole database.

Doctor falls back to a full backup for AUTOINCREMENT or virtual tables, unsupported SQLite runtimes, databases outside the active state directory, and credential captures it cannot recreate.

Contributors declare scopes in `src/state/schema-migration-backup-tables.ts`, keyed by database kind and destination version. A declaration must cover the complete migration, including finalizers, index repairs, triggers, and SQLite metadata; declare `sqlite_stat1` and `sqlite_stat4` together when rebuilding analyzed tables or indexes. Test each migration on a representative fixture with `assertSqliteMigrationScopePreserved` from `src/state/sqlite-migration-scope.test-support.ts`.

## Durable session creation receipts

Agent schema 40 adds `session_creation_operations`, so a retried session creation does not create a second session. Receipts last five minutes and survive reset and deletion. They store no request content or credentials, and a stored identity never authorizes a replay. Rollback requires the verified pre-upgrade backup and matching build.
