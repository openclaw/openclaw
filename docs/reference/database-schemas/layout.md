---
doc-schema-version: 1
summary: "Which SQLite database holds what, and the tables behind individual features"
read_when:
  - "Locating the global state database or a per-agent database on disk"
  - "Checking which table backs a feature such as the update ledger or meeting transcripts"
title: "Database layout"
---

## Database layout

| Scope                    | Default path                                               | Contents                                                                                     |
| ------------------------ | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Shared state             | `~/.openclaw/state/openclaw.sqlite`                        | Shared configuration state, registries, approvals, plugin state, and shared runtime state    |
| One database per agent   | `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite` | Sessions, transcripts, memory indexes, auth state, conversation state, and other agent state |
| Local client credentials | `<resolved-client-root>/client/credentials.sqlite`         | Client private identities, token caches, and native socket secrets                           |

The client root is local even when the Gateway uses PostgreSQL or runs remotely. CLI clients normally use the selected state directory. The macOS app uses `~/Library/Application Support/OpenClaw`. iOS apps use their application containers. See [client migration and recovery](/reference/database-schemas/versioning#local-client-credentials).

OpenClaw creates many of the tables below only when you first use the feature. Older builds ignore them.

### Local daemon service intent

`<state-root>/control/services.sqlite` keeps the Gateway service's runtime pins and records when you stop a launchd service on purpose.

If status reports `migrationPending`, run `openclaw doctor`. If the old and new records conflict, the migration stops and keeps both.

#### Damaged service database

`control/services.sqlite` holds the runtime choices for Gateway and node services. On macOS it also records that you turned a Gateway off with `gateway stop --disable`. Without that record, Doctor can start the Gateway again.

If OpenClaw reports that this file is damaged, follow these steps. Use the same `--profile`, `--dev`, or `--container` option in every command. Without it, a command changes the default profile instead. If the Gateway is the main process of its container, follow [Gateway in its own container](#gateway-in-its-own-container) instead of these steps.

Before you change anything, find a [verified backup](/cli/backup#restore-a-full-archive) that contains this file. You can continue without one only if this profile has no Gateway or node service installed. Otherwise, stop here and leave the damaged file in place: without the file, Doctor creates a new database that does not know that you turned the Gateway off.

1. Stop the Gateway.
2. Move `services.sqlite` and any `services.sqlite-wal`, `-shm`, or `-journal` files together to another folder. Do this before you restore a backup, and keep them until the repair is done.
3. Put the backup of the file in the same place. On macOS and Linux, the account that runs the Gateway must own the file, with mode `0600`. If you continue without a backup, skip this step. Doctor then creates a new database.
4. On macOS, if you had turned this Gateway off, turn it off again, because the backup can be older than that choice. For a named profile, run `openclaw --profile <name> gateway stop --disable`. For the dev profile, use `--dev` instead of `--profile <name>`. For the default profile, leave both out. Continue only after the command succeeds.
5. Run `openclaw doctor --fix` for the same profile or container.
6. Check that the Gateway is running. If Doctor says it was explicitly disabled but you want it to run, the backup restored an old choice. Run the `gateway start` command that Doctor prints.

##### Gateway in its own container

Here, stopping the Gateway also stops its container, and `--container` works only with a running one. Repair the file from one-off containers instead. Create them with the tool that created the Gateway container, such as `docker run` or `docker compose run`, and change only the command that runs.

Use the settings of the existing Gateway container, which `docker inspect` shows: image ID, mounts, environment, user, and network. Your Compose file or image tag may have changed since that container was created. Do not remove or recreate the Gateway container until the repair is done.

1. Check that you have a backup or can continue without one, as described above.
2. Before you stop the Gateway, create a one-off container and compare it with the Gateway container in `docker inspect`. The image ID must be the same, and so must the source and destination of the mount that holds the folder that Doctor named. `docker compose run` can differ here, because it reads the current Compose file and image tag. If anything differs, use `docker run` with the image ID and mounts of the Gateway container instead. Use the same checked settings for every one-off container below.
3. In a one-off container, run `node dist/index.js --version` and list the folder that Doctor named. Continue only if both work and you see the damaged `services.sqlite`.
4. Stop the Gateway container.
5. In a one-off container, move `services.sqlite` and any `services.sqlite-wal`, `-shm`, or `-journal` files together to a new folder. Keep them until the repair is done.
6. Put the backup of the file in the same place. The user that runs the Gateway must own it, with mode `0600`. If you continue without a backup, skip this step.
7. In a one-off container, run `node dist/index.js doctor --fix` for the profile of the Gateway. Look at the Gateway's own command:
   - If it has `--profile <name>` or `--profile=<name>`, before or after `gateway`, run `node dist/index.js --profile <name> doctor --fix`.
   - If it has `--dev` before `gateway`, run `node dist/index.js --dev doctor --fix`. After `gateway`, `--dev` is a different option and does not select a profile, so leave it out.
8. Start the same Gateway container again with `docker start`, but only after Doctor succeeds.

If Doctor says that the restored file is damaged too, repeat steps 5 to 7 with another backup.

### Retired Tasks and TaskFlow rows

OpenClaw no longer has a Tasks or TaskFlow feature. Old rows in `task_runs`, `task_delivery_state`, and `flow_runs` stay in place, unused. Cron uses only the `runtime = 'cron'` rows in `task_runs`.

If you replace the binary by hand, run Doctor before you start the new Gateway. It carries over [Codex recovery data](/gateway/doctor/config-migrations#native-codex-recovery-after-tasks-removal). See also [upgrading very old versions](/install/updating#upgrading-very-old-versions).

### Transcript and memory payloads

On SQLite, `transcript_events` stores each event as `event_json` text or compressed in `event_zstd`. Reading `event_json` alone misses compressed events, so use a supported export to read history. PostgreSQL stores plain text in `event_json`.

### Durable background processes

The shared `durable_background_processes` table tracks [durable background commands](/gateway/background-process), which need Linux with systemd 250 or newer. It stores a command summary, working directory, log path, times, exit code, and the session that started the command. It never stores environment values, command arguments, output, or credentials. Output goes to a separate log file in the state directory.

After a restart, the Gateway checks each command and reports its real outcome, or reports it as lost. It never runs a command again automatically.

Before you roll back to a build without durable background commands, stop them. That build cannot stop them.

### Session inbox

The shared `session_inbox` table is reserved for later use. OpenClaw does not write to it yet.

### Linux database page cache

On Linux, the Gateway reads recent sessions and messages into the file cache in the background, so they load faster. Look for `database page-cache residency` in the journal to see how much is cached. This needs write permission to the database file. Older history can still need disk reads.

### Session reactions

The per-agent `session_reactions` table stores message reactions. Reactions never change transcripts, and are deleted with their session. A downgrade keeps the table but disables Control UI reactions.

### Session run outcomes and liveness

The stored session `status` is `done`, `failed`, `killed`, `timeout`, or `interrupted`. `running` and `queued` come from live state and are not stored. An interrupted status does not mean that the run will resume. See [Restart recovery](/gateway/restart-recovery).

### Activity session recaps

[Activity](/web/control-ui/settings#activity-tab) stores the latest recap of each session. It survives a restart and archiving, and is removed with the session. Incognito sessions have no recaps. To stop new recaps, disable the utility model route.

### Scheduled run parent receipts

A scheduled run placed under a parent session uses that parent's memory, as do the sessions it starts.

### User-turn model prompt projections

A stored user message may include `__openclaw.modelPromptProjection`: the exact text sent to the model, including text that prompt hooks added. `content` keeps the user's original text.

**This text is stored without secret masking.** Compaction removes it with its message.

If OpenClaw refuses a session because of an unsupported or malformed projection, use a compatible version or start a new session.

<a id="transcript-search-row-ownership" />

### Cold transcript archives

By default, archives are in `~/.openclaw/agents/<agentId>/sessions/cold/<sha256>.jsonl.zst`. If the agent database is not in a directory named `agent`, they are in `cold/` beside it. **These files are your only copy of that history. Do not delete them.**

See [cold transcript storage](/reference/session-management-compaction/maintenance#cold-transcript-storage) for retention and restoration.

### Plugin state listing index

Plugins that keep keyed data share the `plugin_state_entries` table. The first Gateway start or `openclaw doctor --fix` after an upgrade can rebuild its index, which needs extra time and disk space.

### Mentions Inbox

The [mentions Inbox](/concepts/multi-user#temporary-mentions-inbox) keeps entries for seven days from creation, up to 100 per profile and 10,000 in total. A restart keeps entries and dismissals, and does not repeat browser notifications.

### ACP replay accounting

The shared `acp_replay_sessions` and `acp_replay_events` tables keep ACP bridge history. `estimated_bytes` estimates the content size, not the file size.

After an upgrade from an old release, run `openclaw doctor --fix` to correct the totals. Corrected history can reach its size limit sooner, so older entries may be trimmed. See [ACP CLI](/cli/acp).

### Meeting transcript tables

Meeting captures use three tables in the shared database, separate from conversation transcripts. Markdown and JSON files in the transcripts directory are exports. See [Transcripts CLI](/cli/transcripts).

#### `meeting_transcript_sessions`

One row per capture. The primary key is `(session_id, started_at)`.

| Columns                                                                                                                 | Purpose                                                   |
| ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `session_id`, `started_at`                                                                                              | Capture ID and original start time                        |
| `selector`, `export_key`, `session_slug`                                                                                | Unique selector and export names                          |
| `provider_id`, `source_json`                                                                                            | Source provider and locator                               |
| `source_account_id`, `source_guild_id`, `source_channel_id`, `source_meeting_url`, `source_thread_ts`, `source_file_id` | Source fields, for queries                                |
| `title`, `stopped_at`, `metadata_json`, `metadata_agent_id`                                                             | Title, end time, and session metadata including the owner |
| `export_manifest_json`, `export_pending_json`                                                                           | Exported files and pending exports                        |
| `next_utterance_seq`, `created_at_ms`, `updated_at_ms`                                                                  | Next utterance number and timestamps                      |

When people rejoin a meeting, OpenClaw continues the same capture only if it generated the session ID. With an ID you supplied, it starts a new capture and keeps the old one. A downgrade removes that protection.

#### `meeting_transcript_utterances`

Speech records in order. The primary key is `(session_id, session_started_at, sequence)`. Rows are deleted with their capture.

| Columns                                  | Purpose                                     |
| ---------------------------------------- | ------------------------------------------- |
| `session_id`, `session_started_at`       | The capture                                 |
| `sequence`                               | Order within the capture                    |
| `utterance_id`, `started_at`, `ended_at` | Provider ID and timing                      |
| `speaker_id`, `speaker_label`            | Provider speaker ID and display name        |
| `text`                                   | Transcript text                             |
| `final`                                  | `1` when the provider marked the text final |
| `metadata_json`                          | Provider metadata                           |

#### `meeting_transcript_summaries`

One current summary per capture, deleted with it.

| Columns                            | Purpose                                                                             |
| ---------------------------------- | ----------------------------------------------------------------------------------- |
| `session_id`, `session_started_at` | The capture                                                                         |
| `generated_at`                     | When the summary was generated                                                      |
| `summary_json`, `overview`         | Summary with participants, `source` (`model` or `heuristic`), and an optional model |
| `markdown`                         | Meeting notes                                                                       |
| `utterance_count`                  | Number of utterances the summary covers                                             |

### Update run ledger

The shared `update_runs` table stores one record per update, with secrets redacted. History is never deleted automatically. See [Run history and reports](/cli/update#run-history-and-reports).

OpenClaw closes a stuck update in these cases, and keeps its history:

| Case                                                                                 | Result                            |
| ------------------------------------------------------------------------------------ | --------------------------------- |
| No activity for more than 30 minutes, and its updater process on this host has ended | `failed`, `abandoned`             |
| No recorded updater and no progress for more than 24 hours                           | `failed`, `legacy-driver-expired` |
| You start a new update while an inactive run has no recorded updater                 | `failed`, `superseded`            |

OpenClaw does not close a run whose updater is alive or on another host. For an inactive run that stays open, run `openclaw update repair` when the Gateway is healthy.

### Update installation control

Only one updater at a time can change an installation. If an update reports that another update or Doctor holds the lease, wait for it to finish, then rerun the command. `openclaw update repair` clears cancelled leases from an earlier Gateway.

### Managed worktree acceleration templates

[Managed worktree acceleration](/concepts/managed-worktrees#filesystem-acceleration) keeps one reusable source copy per repository and destination. It contains no ignored files or setup output, and is removed after seven days without use.

### Conversation environments

Desktops and app previews attached to a conversation stop when you reset or delete the session, or after the profile's `suspendAfter` idle time. Closing a sidebar panel only disconnects the viewer.

**Stop attached machines before you downgrade.** Older builds do not clean them up, so they keep running.

### Guest worker tickets

Only a configured internal guest runner uses `worker_guest_tickets`. This
first-use table grants no access. One outstanding ticket per person reserves
runtime on its UTC grant day, not while waiting. Retries and cancellations must
match the original session ID, lifecycle revision, and canonical chat address.
The table stores only their combined digest. Older address-only tickets can
still reconcile or expire, but cannot be rebound to a session.
Unconfirmed launches hold capacity across restarts and session deletion until
reconciled. The queue prunes settled tickets after seven days.

**Before downgrading a store that has used guest tickets:** stop new guest
admissions, stop the guest workers, and reconcile every launch and teardown
with the provider. Do not roll back while a hold is unresolved. Draining the
queue does not remove its table. Even when the table is empty, the pre-feature
schema-43 database port rejects it as unknown.

Keep a verified backup of the current state. To roll back, restore a verified
backup from before the ticket table was installed, using its matching older
binary. Test the restore on a copy first. Reconcile or replay later writes
from the retained current state only where their owners can do so safely. If
there is no matching backup or later writes cannot be preserved, stay on the
new version. Do not drop the table to force the port.

### Cloud repository workspaces

Repository-only [cloud sessions](/gateway/cloud-workers#dispatching-a-session) keep checkpoints as bare Git repositories at `state/repository-workspaces/<workspace-id>.git`. They hold only changed files, so restoring a full checkout also needs the original upstream commit. **Back them up together with the shared and per-agent databases.**

Checkpoints stay until you delete the session. They do not expire.

After a reset, publications authorized before it are no longer valid. An interrupted personal publication needs confirmation from the same person.

## Sandbox runtime reservations

Some sandbox backends record a sandbox in `sandbox_registry_entries` before they create it. Do not delete a record to clear a provider error: the provider resource may still exist, and OpenClaw uses the record to clean it up.

Before you downgrade to a version without sandbox reservations, disable the backend and let the current version finish its pending cleanup.

## Package-publication recovery receipt

A package update keeps a recovery record in `<installation-parent>/.openclaw.package-activation-<install-key-hash>.control/`, next to its `recovery.mjs` helper. This is not the shared state database.

## Immutable installation preparation

Immutable installations use the same control directory. It is owned by root: the service account can read it, but only the updater can write it. OpenClaw refuses to adopt an installation that already has package control. See the [immutable update design](https://github.com/openclaw/openclaw/blob/main/contributing/reference/team-immutable-update-design.md#detect-and-adopt-an-immutable-installation).

### Immutable release-retention inventory

An optional `releaseRetention` policy lists old releases without deleting them. **It deletes nothing**; `inspect` is the only mode.

```json
{
  "releaseRetention": {
    "version": 1,
    "mode": "inspect",
    "keepVerifiedGenerations": 3,
    "pins": []
  }
}
```

| Key                       | Meaning                                                                  |
| ------------------------- | ------------------------------------------------------------------------ |
| `keepVerifiedGenerations` | How many of the most recently verified releases to keep                  |
| `pins`                    | Releases to keep, each with a full commit `sha` and directory `identity` |

This needs an installed build whose `package.json` declares `openclaw.immutableInstallDescriptorVersion: 3`. Current packages do not declare it, and you must not add it by hand. With such a build, pass `--inspect-release-retention` with `--enable-activation --previous-updater-stopped` and the original installation bindings. Status then shows the policy and a `generations` list.

### Session usage totals

SQLite agent databases keep usage in `session_usage_sources`, `session_usage_quarters`, `session_usage_models`, and `session_usage_tools`. Deleting a SQLite session keeps its past spend.

### Usage-ranked tool index

The opt-in `agent_tool_usage` table stores a success score per tool, with no call details. Unused entries expire after 90 days, and incognito sessions are never counted. See [usage-ranked tool index](/concepts/experimental-features#usage-ranked-tool-index).

<a id="pending-input-endings" />

A pending input that a user stopped or dismissed is marked `user-stop` in `session_pending_inputs.end_cause`.
