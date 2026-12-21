---
doc-schema-version: 1
summary: "Shared state database schema versions, their changes, and their first releases"
read_when:
  - "Looking up which release first shipped a state schema version"
  - "Reading the per-version notes for a recent state schema change"
title: "State schema history"
---

## State schema history

**Published in** names the first stable release containing each change, or the first beta when no stable release has it yet. `Unreleased` means neither. Plan an upgrade from the target release's history: the installed version's `openclaw update --dry-run` does not reveal the target's migration plan.

| Version | Change                                                                                                                                                                                                                                                                                                                                         | Published in  |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| 1       | Initial shared state database                                                                                                                                                                                                                                                                                                                  | `v2026.6.1`   |
| 2       | Metadata-only message audit events ([#103903](https://github.com/openclaw/openclaw/pull/103903))                                                                                                                                                                                                                                               | `v2026.8.1`   |
| 3       | `STRICT` tables and schema-drift hardening ([#108663](https://github.com/openclaw/openclaw/pull/108663))                                                                                                                                                                                                                                       | `v2026.8.1`   |
| 4       | Session watch provenance replaces encoded sentinel rows                                                                                                                                                                                                                                                                                        | `v2026.8.1`   |
| 5       | Durable cloud-worker result references on pending workspace fences ([`7a7d6bb`](https://github.com/openclaw/openclaw/commit/7a7d6bb51f42bd896de2b8a4df2ee66f3dce0a21), [#110952](https://github.com/openclaw/openclaw/pull/110952))                                                                                                            | `v2026.8.1`   |
| 6       | Every committed shared-state table becomes part of the current runtime schema ([`509a5f0`](https://github.com/openclaw/openclaw/commit/509a5f03737642fec4a940e6d605887f7957ddc8), [#113473](https://github.com/openclaw/openclaw/pull/113473))                                                                                                 | `v2026.8.1`   |
| 7       | Retired inferred-commitment storage removed                                                                                                                                                                                                                                                                                                    | `v2026.8.1`   |
| 8       | Cloud-worker placement execution modes and mode-aware turn claims                                                                                                                                                                                                                                                                              | `v2026.8.1`   |
| 9       | In-root agent database registry paths stored relative to the state directory                                                                                                                                                                                                                                                                   | `v2026.8.1`   |
| 10      | Six dead tables retired (agent_model_catalogs, android_notification_recent_packages, command_log_entries, diagnostic_stability_bundles, media_blobs, model_capability_cache)                                                                                                                                                                   | `v2026.8.1`   |
| 11      | Legacy skill curator lifecycle table and never-read proposal origin-run projection retired                                                                                                                                                                                                                                                     | `v2026.8.1`   |
| 12      | Thirteen singleton/cache tables retired; durable state folded into config_machine_state                                                                                                                                                                                                                                                        | `v2026.8.1`   |
| 13      | State consolidation: cron jobs and subagent runs use JSON as the source of truth (113 projection columns, five unused indexes removed); installed_plugin_index and shared auth-profile singletons fold into config_machine_state; workspace_attestations merges into workspace_setup_state; gateway origin device-token table becomes required | `v2026.8.1`   |
| 14      | Source-qualified cron creator capture; historical human job creators remain unknown                                                                                                                                                                                                                                                            | `v2026.8.1`   |
| 15      | Conversation bindings use exact target keys; redundant agent/session projections removed                                                                                                                                                                                                                                                       | `v2026.8.1`   |
| 16      | Skill Workshop ownership moves from workspace/provenance columns to per-agent directory containment                                                                                                                                                                                                                                            | `v2026.9.3`   |
| 17      | Prepared worker lifecycle facts and one-use node workspace bindings                                                                                                                                                                                                                                                                            | `v2026.9.4`   |
| 18      | Original requesting authority retained with shared GitHub publication receipts                                                                                                                                                                                                                                                                 | `v2026.9.6`   |
| 19      | Durable original channel-owner authorization and revocation continuity                                                                                                                                                                                                                                                                         | `v2026.9.7`   |
| 20      | Cron receipt delivery-attempt fence prevents replay of ambiguous one-shot completions                                                                                                                                                                                                                                                          | `v2026.10.1`  |
| 21      | Derived meeting-transcript selectors, summary overview, and bounded delivery-retention columns                                                                                                                                                                                                                                                 | `v2026.10.10` |
| 22      | Portable ACP resume columns and explicit approval, cron, execution-decision, and Skill Workshop cursor identities                                                                                                                                                                                                                              | `v2026.10.10` |
| 23      | Persisted normalized meeting-transcript start timestamps and chronological index                                                                                                                                                                                                                                                               | `v2026.11.5`  |
| 24      | Retained task indexes replaced with runtime/run lookup and ordered Cron history indexes                                                                                                                                                                                                                                                        | `v2026.11.5`  |
| 25      | Original operator restriction retained for recovered subagent completions; metadata-only downgrade fence                                                                                                                                                                                                                                       | `v2026.11.5`  |
| 26      | Session state heads stored directly by their composite primary key                                                                                                                                                                                                                                                                             | `v2026.11.5`  |
| 27      | Redundant ACP replay and skill-usage indexes removed; lease-owner index no longer includes the renewal timestamp                                                                                                                                                                                                                               | `v2026.11.5`  |
| 28      | GitHub publication requests retain their explicit draft choice across execution and recovery                                                                                                                                                                                                                                                   | `v2026.11.5`  |
| 29      | Client private identities, token caches, and native socket credentials move to a separately versioned local store                                                                                                                                                                                                                              | `v2026.11.5`  |
| 30      | Ordinary automation execution and delivery policies; metadata-only downgrade fence                                                                                                                                                                                                                                                             | `v2026.11.5`  |
| 31      | Local workspace baselines stored by path with subtree digests and recoverable checkpoint deltas                                                                                                                                                                                                                                                | `v2026.11.5`  |
| 32      | Native PostgreSQL index ordering for non-null keys; metadata-only SQLite advance ([#183015](https://github.com/openclaw/openclaw/pull/183015))                                                                                                                                                                                                 | `v2026.11.5`  |
| 33      | Native PostgreSQL ordering for predicate-proven non-null partial-index keys; metadata-only SQLite advance ([#183443](https://github.com/openclaw/openclaw/pull/183443))                                                                                                                                                                        | `v2026.11.5`  |
| 34      | Durable default cron partition binding, independent of the state directory                                                                                                                                                                                                                                                                     | `v2026.11.5`  |
| 35      | Content-addressed local workspace directory packs and source path sets, with compact per-projection file fingerprints                                                                                                                                                                                                                          | `v2026.11.5`  |
| 36      | Starter install tables, record versions, and provenance use canonical Template names; unrelated data and absent optional provenance stay unchanged                                                                                                                                                                                             | `v2026.11.5`  |
| 37      | Immutable provider resource receipts retained with worker environments through terminal cleanup                                                                                                                                                                                                                                                | `v2026.11.10` |
| 38      | Repository disk authority and the original authority of pending workspace results                                                                                                                                                                                                                                                              | `v2026.11.10` |
| 39      | Immutable retained-worker acquisition policy, pending pause/resume operations, and provider observations                                                                                                                                                                                                                                       | `v2026.11.10` |
| 40      | Original requesting authority retained with pending worker provisioning                                                                                                                                                                                                                                                                        | `v2026.11.10` |
| 41      | Trusted approval requester profile retained without inferring historical identities                                                                                                                                                                                                                                                            | `v2026.12.1`  |
| 42      | Reserved confirmed worker-loss predecessor metadata on session placements                                                                                                                                                                                                                                                                      | `v2026.12.6`  |

First beta releases: schema 1 in `v2026.5.30-beta.1`, schema 2 in `v2026.7.2-beta.1`, schema 3 in `v2026.7.2-beta.2`, schema 5 in `v2026.7.2-beta.4`, and schema 6 in `v2026.7.2-beta.5`.

Doctor completes recognized schema-1 databases that predate the audit ledger. Missing ownership metadata, or a missing audit ledger at schema 2 or newer, still prevents repair.

## Upgrade and rollback rules

These rules apply to every version unless its notes below say otherwise.

- Stop the Gateway and all other writers, then take a [verified, WAL-aware backup](/cli/backup) before upgrading. Gateway startup or `openclaw doctor --fix` runs the migration, on SQLite and PostgreSQL. Doctor backs up first; [startup usually does not](/reference/database-schemas/versioning#declared-migration-backup-scopes).
- The migration and its version markers commit in one transaction. A failed migration rolls back.
- Older builds refuse newer schemas. Rollback requires the verified pre-upgrade backup, restored with its matching build. It loses later writes and does not undo external effects. Never lower the schema markers or remove added columns.
- Feature tables you never used stay absent until first use.
- Backup and integrity time grows with the size of the affected tables. Migrations free pages for reuse but do not shrink the database file.
- Updates driven by 2026.9.2 publish the new version later. See [older updaters](/reference/database-schemas/versioning#schema-bumps-and-older-updaters).
- State versions are independent of [agent schema versions](/reference/database-schemas/agent-schema-history).

## Version notes

### State schema 42

Adds nullable `worker_session_placements.confirmed_loss_recovery_json`, reserved for a later recovery writer. Rows are not backfilled and behavior does not change.

### State schema 41

Adds nullable `operator_approvals.requested_by_profile_id`. Existing approvals stay `NULL`; the migration does not infer a requester. The saved profile records ownership and grants no right to resolve or execute an approval.

### State schema 40

Adds nullable `worker_environments.provision_source_json`, the original authenticated source of a manual worker creation. Recovery checks that source again before further provisioning.

Pending creations from older builds cannot prove their source. After the upgrade, unallocated requests fail, and interrupted provisioning or initial bootstrap is kept for cleanup. This also applies to interrupted internal builds and reserves: recreate them after the old request settles. Ready, idle, attached, and terminal workers are unaffected.

### State schema 39

Adds nullable `worker_environments.retention_json` for [retained workers](https://github.com/openclaw/openclaw/issues/188796): the acquisition policy, one unfinished pause or resume operation, and the latest provider observation. The policy is fixed before allocation and cannot be added to or changed on an existing environment. Existing leases stay `NULL` and unretained. An expired compute window does not delete a disk; confirmed provider deletion is still required.

### State schema 38

Adds nullable `session_repository_workspaces.disk_authority_json` and `worker_workspace_pending_results.repository_disk_authority_json`, which bind a repository to one worker disk. Existing repositories stay `NULL` and mirrored.

If a bound disk is missing or does not match, recovery holds the session instead of restoring a Gateway checkpoint, replacing the disk, or replaying input. Stored-file fallback, new publication from an old mirror, and Gateway materialization are refused. Previously pinned publication snapshots remain usable. You cannot select a disk mode in this version.

### State schema 37

Adds nullable `worker_environments.resource_receipt_json`, an immutable record of the provider resource behind each worker. It is kept until the environment row is pruned. Existing environments stay `NULL`. Corrupt receipts are refused. Before rollback, reconcile provider resources created since the backup.

### State schema 36

Renames the five `claw_*` install tables to `template_*`, with their columns, record schema identifiers, and provenance values. Package identities, paths, content digests, and JSON payloads are unchanged. Databases without installed Labs content also need this migration.

### State schema 35

Stores local workspace baselines as shared, content-addressed directory packs in `local_workspace_tree_packs` and source path sets in `local_workspace_source_path_sets`. The migration adds tables and columns only. Each workspace converts later, one at a time, keeping pending receipts and checkpoint recovery. `local_workspace_manifest_nodes` stays until a later version drops it.

A missing baseline is rebuilt only from an exact digest match in a workspace copy. Otherwise reconciliation reports an error and keeps your files and the accepted baseline. See the [storage contract](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/storage-changes.md#local-workspace-manifest-storage).

### State schema 34

Records `cron.defaultStoreKey` in `config_machine_state`, so moving a state directory or restoring its backup keeps its jobs, scratch, receipts, and run history. Existing partition keys are unchanged. Custom paths keep their own partitions, and public plugin SDK path arguments still work.

If an older database's original default cannot be established, the Gateway still starts and cron reports the partition inventory. Run `openclaw doctor --fix` to select the default interactively. Other partitions stay unchanged.

<a id="state-schemas-32-and-33" />

### State schemas 32-33

Rebuild affected PostgreSQL indexes with native null ordering. Rows are unchanged, and SQLite advances metadata only. See the [ordering migration contract](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/storage-changes.md#postgresql-index-ordering-migrations).

### State schema 31

Moves local sandbox checkpoint baselines into `local_workspace_manifest_nodes`, with changes kept in `checkpoint_json`. Existing baselines, pending results, rollback journals, and paused-runtime records are preserved. Each workspace converts later, and an interrupted conversion keeps its input for retry.

### State schema 30

Prevents older schedulers from running jobs whose policies they cannot enforce: `activeHours`, `idleOnly`, `payload.skipIfScratchEmpty`, `payload.includeReasoning`, and owner or direct-message delivery. No table changes. Doctor converts supported heartbeat monitors and task jobs before removing their legacy inputs. See [Heartbeat migration](/gateway/heartbeat).

### State schema 29

Moves client private material to a local SQLite store at `<resolved-client-root>/client/credentials.sqlite`, on SQLite and PostgreSQL installations. The shared schema drops `device_identities`, `device_auth_tokens`, and `gateway_origin_device_tokens`. `exec_approvals_config` keeps shared approval policy without its socket material.

Old native clients refuse the missing tables: update the app and run the matching `openclaw doctor --fix`. After a rollback, credentials issued since the upgrade are lost and affected clients must pair again. See [local client credentials](/reference/database-schemas/versioning#local-client-credentials).

### State schema 28

Adds a nullable `draft` field to GitHub publication requests, so recovery keeps the open or draft choice. Requests accepted earlier keep their original draft behavior. Updating an existing PR does not change its state.

### State schema 27

Removes `idx_acp_replay_events_session_seq` and `idx_skill_usage_key`, and narrows `idx_state_leases_owner` to `owner`. Columns, constraints, and rows are unchanged.

### State schema 26

Stores SQLite `session_state_heads` as `STRICT, WITHOUT ROWID` under the existing `(session_key, agent_id)` key. Values are unchanged. PostgreSQL advances metadata only.

### State schema 25

Metadata-only. Recovered subagent completions now keep their original operator restriction. Older builds ignore that restriction and can run a restored continuation as System, so a binary-only downgrade is unsafe.

### State schema 24

Replaces eleven `task_runs` indexes with one runtime/run lookup and two Cron history indexes. Rows and history order are unchanged.

### State schema 23

Adds nullable, indexed `started_at_ms` to `meeting_transcript_sessions` for listings, date filters, and paging. Dates that cannot be parsed sort last and do not match date filters. Stored dates without a timezone are read in the migrating process's timezone once and do not change later; date-filter inputs use the requesting process's timezone. Original `started_at` strings are unchanged.

### State schema 22

Adds `resume_agent_session_id` and `resume_acpx_session_id` to ACP metadata, and unique `cursor_id` columns to `operator_approvals`, `cron_run_receipts`, `execution_decision_facts`, and `skill_workshop_changes`. Existing cursor values and ordering are preserved.

### State schema 21

Adds seven nullable text columns to `meeting_transcript_sessions`, `overview` to `meeting_transcript_summaries`, and `retention_id_prefix`, `retention_max_age_ms`, and `retention_max_entries` to `delivery_queue_entries`. JSON remains canonical, and existing rows are backfilled once. Retention limits do not change. See [state schema 21 to 20 recovery](/reference/database-schemas/integrity-and-recovery#example-state-schema-21-to-20).

### State schema 20

Adds `delivery_attempt_state` to `cron_run_receipts`, so an interrupted one-shot job is not sent twice. `started` means delivery may have occurred, not that the recipient got it.

- Startup recovers an interrupted one-shot only when its receipt says `not-started`.
- A `started` or legacy `unknown` run stays disabled with Unknown delivery status. Check the recipient before you retry it.
- Existing rows become `unknown`.

Restoring a pre-upgrade backup loses later receipts and does not undo sent messages. Reconcile them before retrying an automation.

### Skill Workshop proposal retirement (state schema 20, same version)

Skill Workshop no longer stores proposals. `openclaw doctor --fix`, including the Doctor run inside `openclaw update`, does the following:

1. Exports every `pending` or `quarantined` draft with its support files to `<agentDir>/workshop-skills/.drafts/<proposalId>/SKILL.md`, under the recorded owner agent or the default agent. It also exports older bundles from `<state-dir>/skill-workshop/proposals/<id>/`, and moves drafts from `.archive/.retired-proposals/`. Existing exports are never overwritten.
2. After every export succeeds, drops `skill_workshop_proposals`, `skill_workshop_proposal_events`, `skill_workshop_proposal_rollbacks`, and `skill_workshop_collection_reviews`, then removes the legacy files.

Applied, rejected, and stale proposals, event history, rollback metadata, and review outcomes are discarded. Any failure keeps the tables and files and records a warning; rerun Doctor to resume. A build that still reads proposals needs the pre-upgrade backup.

### State schema 19

Adds nullable `authorization_id` and `authorization_basis_json` to `user_profile_identities`. They record the original grant behind a channel link, so recovered work can be checked against current roles, identity scopes, and the original plugin grant. Legacy rows get no authority.

Unlinking, or changing a role, alias, or owner, retires the reference. So does changing `gateway.roles` or `gateway.auth.identityScopes`. Restoring the old role, link, or scope does not bring a retired reference back.

Restore a downgrade backup into a separate state directory. It loses later revocations and receipts, so reconcile those with a compatible build first.

### State schema 18

Adds nullable `requester_authority_json` to `github_publication_session_lifecycles` and `github_repository_publication_requests`, recording who originally requested a publication. Email aliases get an opaque `binding_id` in `user_profile_emails`; removing and later restoring an alias creates a new one.

Historical requests stay `NULL`. Pending requests without a proven requester cannot start new effects, but finished receipts remain readable.

Keep the newer database and reconcile accepted GitHub effects with a compatible build before rollback. Restore the backup into a separate state directory. It loses later receipts and does not undo pushed commits or pull requests.

### State schema 17

Adds prepared-worker columns to `worker_environments`: `preparation_key`, `preparation_demand_at_ms`, `preparation_expires_at_ms`, `preparation_consumed_at_ms`, and `last_activated_at_ms`. Existing workers keep `NULL`. Dedicated nodes also create `node_worker_prepared_workspaces` on first use; a prepared workspace binds to one session and is never reused.

To roll back, complete cloud cleanup with a compatible build, stop all writers, then restore the backup into a separate state directory. Do not erase a consumed binding. Unresolved provider cleanup can keep incurring charges until deletion is confirmed.

### State schema 16

Skill Workshop ownership is now the `<state-dir>/agents/<agentId>/agent/workshop-skills` directory. The migration removes the workspace columns from proposals and collection reviews, and adds `owner_agent_id` to reviews.

Startup and Doctor move applied legacy Workshop skills to the inferred owner agent. Conflicts and unclear ownership leave the legacy directories unchanged. Review history without a unique owner is discarded. Current builds keep a schema-15 database's legacy Workshop columns until Doctor exports its drafts and [drops the proposal tables](#skill-workshop-proposal-retirement-state-schema-20-same-version). Doctor also repairs a database that reports schema 16 but still has recognized schema-15 Workshop columns; it refuses unrecognized columns or dependencies.

### State schema 15

Removes `target_agent_id` and `target_session_id` from `current_conversation_bindings`, so bindings use the complete `target_session_key`. Several conversations may share one target. The column removal rewrites the table. A dependent trigger or index stops the migration and rolls it back. Restore a downgrade backup into a separate state directory. See [Downgrade](/install/updating#downgrade).

### State schema 13

- `cron_jobs.job_json`, `cron_jobs.state_json`, and `subagent_runs.payload_json` become the source records; redundant columns are removed.
- Workspace attestations merge into `workspace_setup_state`.
- The shared `auth_profile_stores` and `auth_profile_state` rows move into `config_machine_state` as `authProfiles.store` and `authProfiles.state`. They contain credentials, so secret-redacted Git backups omit the `authProfiles.` prefix. Per-agent auth tables are unchanged.

### State schema 11

Removes `skill_lifecycle` and `skill_workshop_proposal_origin_runs`. Archived-skill state is discarded: previously archived Workshop skills return to the active collection, where weekly review judges them. Skill usage and collection-review state are preserved.

### State schema 9

Stores `agent_databases.path` relative to the state directory when the agent database is inside it, so a copied state directory stays self-contained. During migration, a row pointing at another directory's default layout is re-pointed to the matching file inside this one when that file exists. It is deleted only when the same agent already has its in-root registration. Other external registrations keep their absolute paths.
