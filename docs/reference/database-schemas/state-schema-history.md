---
doc-schema-version: 1
summary: "Shared state database schema versions, their changes, and their first releases"
read_when:
  - "Looking up which release first shipped a state schema version"
  - "Reading the per-version notes for a recent state schema change"
title: "State schema history"
---

## State schema history

**Published in** names the first stable release with each change, or the first beta when no stable release has it. `Unreleased` means neither. Before an upgrade, read the target release's version of this page: your installed `openclaw update --dry-run` does not show the target's migrations.

| Version | Change                                                           | Published in  |
| ------- | ---------------------------------------------------------------- | ------------- |
| 1       | Initial shared state database                                    | `v2026.6.1`   |
| 2       | Metadata-only message audit events                               | `v2026.8.1`   |
| 3       | `STRICT` tables                                                  | `v2026.8.1`   |
| 4       | Session watch records                                            | `v2026.8.1`   |
| 5       | Cloud-worker result references                                   | `v2026.8.1`   |
| 6       | All shared tables become part of the required schema             | `v2026.8.1`   |
| 7       | Inferred-commitment storage removed                              | `v2026.8.1`   |
| 8       | Cloud-worker execution modes                                     | `v2026.8.1`   |
| 9       | Agent database paths stored relative to the state directory      | `v2026.8.1`   |
| 10      | Six unused tables removed                                        | `v2026.8.1`   |
| 11      | Old skill lifecycle table removed                                | `v2026.8.1`   |
| 12      | Thirteen small tables merged into `config_machine_state`         | `v2026.8.1`   |
| 13      | Cron jobs and subagent runs stored as JSON; shared auth moved    | `v2026.8.1`   |
| 14      | Cron creators recorded with their source                         | `v2026.8.1`   |
| 15      | Conversation bindings use exact target keys                      | `v2026.8.1`   |
| 16      | Skill Workshop skills stored per agent                           | `v2026.9.3`   |
| 17      | Prepared cloud workers                                           | `v2026.9.4`   |
| 18      | Original requester kept with GitHub publications                 | `v2026.9.6`   |
| 19      | Channel owner authorization and revocation                       | `v2026.9.7`   |
| 20      | Interrupted one-shot cron jobs are not sent twice                | `v2026.10.1`  |
| 21      | Meeting-transcript selectors and delivery retention              | `v2026.10.10` |
| 22      | ACP resume columns and stable list cursors                       | `v2026.10.10` |
| 23      | Meeting-transcript start times indexed                           | `v2026.11.5`  |
| 24      | Cron history indexes                                             | `v2026.11.5`  |
| 25      | Operator restrictions kept for recovered subagent completions    | `v2026.11.5`  |
| 26      | Session state storage                                            | `v2026.11.5`  |
| 27      | Redundant indexes removed                                        | `v2026.11.5`  |
| 28      | Draft choice kept with GitHub publications                       | `v2026.11.5`  |
| 29      | Client credentials moved to a separate local database            | `v2026.11.5`  |
| 30      | Automation execution and delivery policies                       | `v2026.11.5`  |
| 31      | Local workspace baselines stored by path                         | `v2026.11.5`  |
| 32      | PostgreSQL index ordering                                        | `v2026.11.5`  |
| 33      | PostgreSQL index ordering for partial indexes                    | `v2026.11.5`  |
| 34      | Default cron store no longer depends on the state directory path | `v2026.11.5`  |
| 35      | Shared storage for local workspace baselines                     | `v2026.11.5`  |
| 36      | Install tables renamed to Template names                         | `v2026.11.5`  |
| 37      | Provider resource records for workers                            | `v2026.11.10` |
| 38      | Repositories bound to one worker disk                            | `v2026.11.10` |
| 39      | Retained workers                                                 | `v2026.11.10` |
| 40      | Original requester kept with pending workers                     | `v2026.11.10` |
| 41      | Approval requester profile                                       | `v2026.12.1`  |
| 42      | Reserved worker-loss metadata                                    | `v2026.12.6`  |
| 43      | Fewer indexes for meeting transcripts and PostgreSQL leases      | Unreleased    |

First beta releases: schema 1 in `v2026.5.30-beta.1`, schema 2 in `v2026.7.2-beta.1`, schema 3 in `v2026.7.2-beta.2`, schema 5 in `v2026.7.2-beta.4`, and schema 6 in `v2026.7.2-beta.5`.

## Upgrade and rollback rules

These rules apply to every version unless its notes below say otherwise.

- Stop the Gateway and all other writers, then take a [verified backup](/cli/backup) before upgrading. Gateway startup or `openclaw doctor --fix` runs the migration, on SQLite and PostgreSQL. Doctor backs up first; [startup usually does not](/reference/database-schemas/versioning#declared-migration-backup-scopes).
- A failed migration rolls back.
- Older builds refuse newer schemas. Rollback requires the verified pre-upgrade backup, restored with its matching build. It loses later writes and does not undo external effects such as sent messages. Never lower the schema markers or remove added columns.
- Migrations free space for reuse but do not shrink the database file.
- Updates run by 2026.9.2 publish the new version later. See [older updaters](/reference/database-schemas/versioning#schema-bumps-and-older-updaters).
- State versions are independent of [agent schema versions](/reference/database-schemas/agent-schema-history).

## Version notes

<a id="state-schema-42" /><a id="state-schema-41" />

Versions not listed here need no action beyond the rules above.

### State schema 40

Workers that were still being created during the upgrade can fail or be kept for cleanup. Create them again. Ready, idle, and attached workers are not affected.

<a id="state-schema-39" /><a id="state-schema-38" />

### State schema 37

Before a rollback, check your provider for worker resources created since the backup. The restored database does not know about them.

<a id="state-schema-36" />

### State schema 35

If OpenClaw cannot rebuild a missing workspace baseline, it reports an error and keeps your files.

### State schema 34

You can move a state directory, or restore its backup elsewhere, and keep its cron jobs and history. If OpenClaw cannot tell which cron store was the default, run `openclaw doctor --fix` to choose it.

<a id="state-schemas-32-and-33" /><a id="state-schemas-32-33" /><a id="state-schema-31" />

### State schema 30

Older schedulers cannot enforce `activeHours`, `idleOnly`, `payload.skipIfScratchEmpty`, `payload.includeReasoning`, or owner and direct-message delivery, so they refuse the database. Doctor converts supported heartbeat monitors and task jobs. See [Heartbeat migration](/gateway/heartbeat).

### State schema 29

Client credentials move to `<resolved-client-root>/client/credentials.sqlite`, on SQLite and PostgreSQL. Update the native apps and run the matching `openclaw doctor --fix`. After a rollback, credentials issued since the upgrade are lost and those clients must pair again. See [local client credentials](/reference/database-schemas/versioning#local-client-credentials).

<a id="state-schema-28" /><a id="state-schema-27" /><a id="state-schema-26" />

### State schema 25

Do not go back to an older build by replacing only the package. Older builds ignore a subagent's operator restriction and can run it with System access.

<a id="state-schema-24" />

### State schema 23

Meeting start dates stored without a timezone are read once, in the timezone of the process that runs the migration. Dates that cannot be read sort last and do not match date filters.

<a id="state-schema-22" />

### State schema 21

See [state schema 21 to 20 recovery](/reference/database-schemas/integrity-and-recovery#example-state-schema-21-to-20) before you roll back.

### State schema 20

An interrupted one-shot cron job is not sent twice.

- OpenClaw runs an interrupted job again only when its delivery had not started.
- Otherwise the job stays disabled with an Unknown delivery status. Check the recipient before you retry it.
- Restoring a pre-upgrade backup loses later delivery records. Check what was sent before you retry an automation.

### Skill Workshop proposal retirement (state schema 20, same version)

Skill Workshop does not use proposals. `openclaw doctor --fix`, including during `openclaw update`, exports every `pending` or `quarantined` draft to `<agentDir>/workshop-skills/.drafts/<proposalId>/SKILL.md`, then removes the proposal tables and files.

**Applied, rejected, and stale proposals, event history, and review results are discarded.** If an export fails, Doctor keeps everything and warns you; rerun it to continue. Going back to a build that reads proposals needs the pre-upgrade backup.

### State schema 19

Unlinking a channel account, or changing its role, alias, or owner, permanently ends the authorization for work already started. Changing `gateway.roles` or `gateway.auth.identityScopes` does the same. Restoring the old value does not bring it back.

A restored backup also loses later revocations. Restore it into a separate state directory and check them first.

### State schema 18

A pending GitHub publication without a known requester cannot continue after the upgrade. Finished records stay readable.

Before a rollback, check which GitHub changes were already made. Restoring the backup does not undo pushed commits or pull requests.

### State schema 17

Before a rollback, finish cloud cleanup with a compatible build. Unfinished provider cleanup can keep costing money until deletion is confirmed. Then stop all writers and restore the backup into a separate state directory.

### State schema 16

Skill Workshop skills are stored in `<state-dir>/agents/<agentId>/agent/workshop-skills`. Startup and Doctor move existing skills to the agent that owns them. If the owner is unclear or files conflict, the old directories stay unchanged. Review history without a clear owner is discarded.

### State schema 15

A custom trigger or index on `current_conversation_bindings` stops the migration and rolls it back. Restore a downgrade backup into a separate state directory. See [Downgrade](/install/updating#downgrade).

### State schema 13

Shared auth profiles move into `config_machine_state` as `authProfiles.store` and `authProfiles.state`. They contain credentials, so secret-redacted Git backups leave them out.

### State schema 11

Archived Workshop skills become active again, and the next weekly review judges them.

### State schema 9

A copied state directory uses its own agent databases, not the originals. Agent databases outside the state directory keep their absolute paths.
