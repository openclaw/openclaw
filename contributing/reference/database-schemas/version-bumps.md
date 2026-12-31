# Database schema version bumps

For maintainers. The public page is [Schema versioning](https://docs.openclaw.ai/reference/database-schemas/versioning).

## When a change needs a version bump

This section is for contributors. A change can stay at the same version only when older readers remain safe. Schema changes are additive by default.

- **Compatible column:** nullable, with a SQLite `STRICT` type (`ANY`, `BLOB`, `INT`, `INTEGER`, `REAL`, or `TEXT`) and an absent or NULL default. A column-local `CHECK` must accept NULL and must not depend on other columns or nondeterministic functions.
- **Never compatible:** primary or unique keys, references, generated columns, non-nullable columns, and non-NULL defaults.
- **Reader floor:** every agent publisher uses `agentReaderFloor(previous, targetVersion)`. `AGENT_STRICT_READER_FLOOR` (43) is the last strict agent step. `AGENT_SCHEMA_READER_FLOOR` (45) is the floor for fresh stores and upgrades from before schema 43. PostgreSQL steps keep the greater of the stored floor and the step's floor. Steps without `minReader` are strict. A lower floor must be safe for every reader at or above it, including after an interrupted boot.
- **Tables checked exactly:** some shipped readers reject any extra column in an optional table, even a nullable one. That is why the GitHub publication columns needed [state schema 18](https://docs.openclaw.ai/reference/database-schemas/state-schema-history#state-schema-18). Check the shipped validator first.

The `schema-reader-floor` CI check (`scripts/check-schema-reader-floor.mts`) uses the base branch's rules and opens temporary SQLite stores through the new code. It reports:

- A per-agent catalog change the base classifier rejects, or any shared-state version bump.
- A raised stored or declared PostgreSQL floor, an agent PostgreSQL step whose explicit `minReader` differs from `AGENT_STRICT_READER_FLOOR`, or a fresh PostgreSQL agent floor (`agentEngineSchema.minReader`) other than the policy's.
- A change to either agent floor constant, or a new compatibility allowance for an existing table, column, or index.
- An edit to a guarded classifier, publisher, or check file.
- Agent PostgreSQL step SQL that writes `openclaw_schema_meta`, or a released step whose SQL changes.
- A `getOpenClawAgentMigrationSchema` result that changes for a released version, or a current version that differs from `openclaw-agent-schema.sql`.
- An agent port descriptor that does not publish floors through `readAgentPortMinReader` and `writeAgentSqliteMinReader`.

An additive agent bump edits the SQL, the version constant, a step in `src/state/openclaw-agent-postgres-migrations.ts` and in `src/state/openclaw-agent-db-session-migrations.ts`, a branch in `src/state/openclaw-agent-schema-history.ts`, and the port descriptor's version pin. **Never raise a reader floor, no exceptions.** People must be able to go back to an older release. Make the change additive instead: add a column or table, keep writing what older releases read, and leave unused columns, tables, and indexes in place. Never merge past a reported raise. The check also goes red when a PR edits the check or a file it guards. For such an edit, a maintainer who did not work on the PR confirms that no floor rises and comments `/allow-schema-floor-change`. The [schema floor review](../../ci/pipeline.md#schema-floor-review) blocks every PR that the check reports until then.

## Same-version additions

These objects were added without a version bump. Older same-version builds ignore them and can reopen the database, with the limits listed here. Back up before any downgrade.

| Storage                                                                                                                                             | Purpose                                                                                           | Before or after a downgrade                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace_setup_state.bootstrap_deferred`                                                                                                          | Keeps Template bootstrap pending across restarts                                                  | Older builds do not resume this Template setup. PostgreSQL stores gain the column at schema 40; an earlier build needs its matching schema and anchor restored. |
| `session_nodes.row_transcript_json`, `row_transcript_updated_at`                                                                                    | Session preview cache                                                                             | None. Stale caches are rebuilt.                                                                                                                                 |
| Agent deletion journal `phase`                                                                                                                      | Records `draining` or `retiring` so deletion can resume                                           | Older builds may need an explicit cleanup retry.                                                                                                                |
| `node_worker_launch_cleanup`, `node_worker_launch_process_scopes`                                                                                   | Proves that a node worker's processes ended                                                       | Drain active workers first. Untagged intermediate builds with unmarked anchors must drain on their own build. Rows are kept for 24 hours after the launch ends. |
| `sandbox_persistent_execs`                                                                                                                          | Cleanup custody for persistent sandbox streams                                                    | See [sandbox streams](#sandbox-streams).                                                                                                                        |
| `session_watch_cursors.watcher_store_path`, `subagent_runs.requester_store_path`, `controller_store_path`                                           | Notification ownership                                                                            | See [subagent ownership](#subagent-ownership). `NULL` means unknown, so old records are not assigned to a current parent.                                       |
| `cron_jobs.grant_definition_revision`, `grant_definition_generation`, `grant_definition_updated_at`; `operator_approval_standing_grant_generations` | Binds a standing grant to one version of its cron job                                             | An older build cannot enforce the binding. After you upgrade again, jobs it edited and grants without a generation need approval again.                         |
| `session_nodes.legacy_acp_migration_json`                                                                                                           | Provenance of imported ACP sessions                                                               | Complete pending migrations first.                                                                                                                              |
| `session_pending_inputs.consumed_event_id` (agent schema 19)                                                                                        | Stops a consumed input from running again                                                         | Upgrade beta stores with Doctor from 2026.8.2 or newer. Some intermediate schema-19 builds reject the column.                                                   |
| `cron_run_trigger_state_retirements`; private `runningScheduleChangeId`                                                                             | Keeps trigger-state and schedule edits made during a run                                          | Finish active runs and their reconciliation first. Older builds do not protect these edits.                                                                     |
| `worker_environments.preparation_purpose`                                                                                                           | `reserve` or `build`; `NULL` reads as `reserve`                                                   | Stop pending builds first if they must complete.                                                                                                                |
| Placement moves: `abandon_source`, `target_machine_class`, `target_os`                                                                              | Explicit move overrides; `NULL` means none                                                        | Older builds do not apply the operating-system override.                                                                                                        |
| Conversation associations: `route_context_json`                                                                                                     | Saved route context                                                                               | An older build's update discards the saved context.                                                                                                             |
| `session_transcript_active_events.context_eligible`                                                                                                 | Whether an entry counts as model context                                                          | After you upgrade again, rows written by the older build are reclassified. Reads can return a retryable unavailable result until then.                          |
| `transcript_v2_heads`, `transcript_v2_ranges`, `transcript_v2_gaps`                                                                                 | History shared between a chat and its forks; created when a database is first opened with V2 on   | Creating them raises the reader floor to agent schema 50, so older builds refuse the database. To downgrade, restore a backup from before V2 was turned on.     |
| `user_profiles.primary_github_account_id`                                                                                                           | Primary account of a multi-account profile                                                        | **Data loss:** older builds can discard secondary account links or split a linked person. Back up first, and relink affected profiles after upgrading.          |
| `user_profiles.role`                                                                                                                                | Operator role                                                                                     | None.                                                                                                                                                           |
| `web_push_subscriptions.device_id`, `user_profile_id`, `preferences_json`                                                                           | Push subscription ownership                                                                       | None. Existing subscriptions stay unbound and test-only until the browser reconnects.                                                                           |
| `web_push_approval_deliveries`                                                                                                                      | Cleans up approval notifications                                                                  | None.                                                                                                                                                           |
| `web_push_subscription_openclaw_id_grants`                                                                                                          | Binds an OpenClaw ID v2 browser subscription to its grant                                         | Older builds do not deliver to OpenClaw ID v2 browsers.                                                                                                         |
| `session_reactions`                                                                                                                                 | [Message reactions](https://docs.openclaw.ai/reference/database-schemas/layout#session-reactions) | Control UI reactions are unavailable until you upgrade again.                                                                                                   |
| `session_goal_operations`                                                                                                                           | Kept for compatibility; no longer written                                                         | The [Goal controls](https://docs.openclaw.ai/tools/goal#gateway-requests-and-retries) are unavailable.                                                          |
| `cache_entries` scope `conversation-progress`                                                                                                       | Retained snapshots of the removed Tasks presenter                                                 | None. They are deleted with their delivery receipts.                                                                                                            |

Some indexes were also added or replaced without a bump: session labels, ACP resume, task requesters, worker placements, unconfirmed sessions, `idx_delivery_queue_failed`, meeting captions, the Logbook pending batch index, and `idx_agent_trajectory_runtime_run`. `idx_memory_index_chunks_path` was removed. A writable open builds or repairs them once, which takes time and temporary disk in proportion to the table. Rows do not change. An older writable build can rebuild its own definition; strict read-only validation may reject a changed index until a writable open repairs it.

Logbook's own database has advanced to schema 3. Its rollback requires the matching backup and build.

### Sandbox streams

Persistent sandbox jobs use the `sandbox-stream` schedule kind. Older builds quarantine that kind instead of running its command on the Gateway.

- Before downgrading, stop and settle these streams on the current build and keep a verified backup.
- Unresolved cleanup blocks a replacement launch and never expires. Recovery needs the original Docker daemon.
- After losing its controller, a workload may keep running until recovery.
- Upgrading again does not restore quarantined jobs. Recreate or explicitly restore them.

### Subagent ownership

New subagent runs record their owning agent as `childAgentId` in `subagent_runs.payload_json`. Records with an unknown owner stay unchanged and are not cleaned up. Records that lack the original session identity are legacy-unverified: delivery, resume, and Stop still work, but changes to the child session are suppressed.

A matching version number does not make a same-database rollback safe. Before one:

1. Drain queued launches, running and paused work, cancellations, requester wakes, delivery, cleanup, and parent completions. Never delete unresolved records to finish the drain.
2. Take coordinated WAL-aware backups of shared and relevant agent databases.
3. Test the exact older build against copies, including writable reopen, updates to existing rows, and upgrading again. Build `930bd387bbaa` is only a candidate for this test. Build `d64730851269` is excluded because it drops the owner.

An unverified older build requires its matching pre-upgrade backup in a separate state directory.

## Schema bumps and older updaters

OpenClaw 2026.9.2 reads the update ledger with old code after the new Doctor has run. To let it finish, shared-state migration content is applied first and the new version number is published later.

- Until publication, the applied version is stored in the `config_machine_state` key `state.schema.contentVersion`. `PRAGMA user_version` and `schema_meta.schema_version` keep the previous version.
- The Gateway and read-only commands work normally during this window. Migrations are not repeated, and another update can run.
- Doctor reports `schema content applied; version publication deferred until update run <id> finishes`.

The version is published once every update row started by the 2026.9.2 release line meets its condition:

- A finished row's `finished_at_ms` is at least five minutes old.
- A running row's `updated_at_ms` is more than 30 minutes old.

Without such rows, publication is immediate. Restarting the Gateway does not change the wait. Downgrade protection is delayed by the same time, so the old version number is not permission to run older code against migrated tables. Do not lower either version marker or delete the content marker.

**Agent databases are not deferred.** During a 2026.9.2 package update, Doctor first rehearses agent migrations on private copies. After the package is committed, it creates and verifies a recovery archive that covers every pending agent database, reports its path, then migrates. It does not restore that archive automatically after a later failure.

Doctor refuses with `update-schema-bump-unfenced` when it cannot verify the update phase or owner, when backup coverage is missing, or when `config_machine_state` is absent. Live agent schemas stay unchanged. The refusal lists the database versions, the updater version, and the [manual update commands](https://docs.openclaw.ai/install/updating#updating-from-2026.9.2-across-a-schema-bump). Package rollback cannot reverse a migration that already happened; that needs the verified backup and a matching build.

2026.9.1 and earlier, and 2026.9.3 and later including prereleases, publish normally.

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
