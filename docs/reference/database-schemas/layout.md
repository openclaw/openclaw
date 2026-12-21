---
doc-schema-version: 1
summary: "Which SQLite database holds what, and the tables behind individual features"
read_when:
  - "Locating the global state database or a per-agent database on disk"
  - "Checking which table backs a feature such as the update ledger or meeting transcripts"
title: "Database layout"
---

## Database layout

| Scope                    | Default path                                               | Contents                                                                                                        |
| ------------------------ | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Global control plane     | `~/.openclaw/state/openclaw.sqlite`                        | Shared configuration state, registries, approvals, plugin state, and shared runtime state                       |
| Per-agent data plane     | `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite` | Sessions, transcripts, memory indexes, auth state, conversation state, and agent-scoped runtime state           |
| Local client credentials | `<resolved-client-root>/client/credentials.sqlite`         | Client private identities, device and Gateway-scoped token caches, native socket secrets, and migration receipt |

The client root is local even when the Gateway uses PostgreSQL or runs remotely. CLI clients normally use the selected state directory. The macOS app uses `~/Library/Application Support/OpenClaw` and its exec-host state root. iOS and its extensions use their application containers. See [client migration and recovery](/reference/database-schemas/versioning#local-client-credentials).

On Windows, plain drive or UNC paths and their extended-length (`\\?\`) spellings identify the same database.

"First use" below means that OpenClaw creates the table when the feature first needs it, without changing the schema version. Older builds on the same version ignore it.

### Local daemon service intent

`<state-root>/control/services.sqlite` is a daemon-owned SQLite store on every engine, with its own schema version 1.

| Table                          | Contents                                                                            |
| ------------------------------ | ----------------------------------------------------------------------------------- |
| `daemon_runtime_pins`          | Runtime pins per hashed service identity (`value_json`, `updated_at_ms`).           |
| `daemon_runtime_pin_migration` | One receipt: version 1, source state path, `copied` or `complete`, and update time. |
| `launchd_operator_disables`    | Operator stops per launchd service target, created on the first explicit disable.   |

Doctor, managed updates, and service install, start, or repair move legacy `daemon-runtime-pin:*` rows out of shared `config_machine_state`. An interrupted copy resumes. Conflicting values or timestamps stop the migration and keep both stores. Until it completes, status reports `migrationPending` with the next step `run openclaw doctor`. Inspection reports malformed or stale records as errors, never as unpinned.

### Retired Tasks and TaskFlow rows

The Tasks and TaskFlow runtime, tools, and UI are removed. `task_runs`, `task_delivery_state`, and `flow_runs` keep their columns, indexes, and rows. Cron uses only the `runtime = 'cron'` rows in `task_runs`. Other rows stay untouched and unused.

The Codex plugin's [Doctor migration](/gateway/doctor/config-migrations#native-codex-recovery-after-tasks-removal) copies eligible child recovery facts into parent binding metadata. Run the current Doctor after a direct binary replacement, before starting the new Gateway. For sidecar imports from before June, see [upgrading very old versions](/install/updating#upgrading-very-old-versions).

### Transcript and memory payloads

On SQLite, `transcript_events` stores each event's original JSON as `event_json` TEXT or `event_zstd` BLOB. Use supported exports or the transcript accessor to read history; selecting `event_json` alone misses compressed events. PostgreSQL stores plain text in `event_json`, and `event_zstd` stays `NULL`. A SQLite-to-PostgreSQL port must decompress transcript bodies into `event_json`.

Memory chunk and cache embeddings are little-endian Float64 BLOBs. See [compact agent payload storage](/reference/database-schemas/agent-schema-history#compact-agent-payload-storage).

### Durable background processes

The shared `durable_background_processes` table (first use) tracks Linux [durable background commands](/gateway/background-process) that run under systemd 250 or newer. Each row has an `id` and a `record_json` with:

- The systemd unit, agent, session key, and exact session ID, plus `startedByRunId` and the optional `startedByTaskRunId`.
- A generic command summary, optional title, working directory, log path, times, exit code, signal, and reason.
- Notification and cancellation state, output and retention limits, and the requester's saved operator source, which is checked again against current access at exit.

The table never stores environment values, command arguments, output, credentials, or approval grants. Output goes to a separate log file under the state directory.

On startup the Gateway checks each recorded unit and records its real or lost outcome. The outcome is the root command's exit; a unit that still holds child processes is released when they end. Completion runs under the session's current authority. A session reset stops completion from waking the conversation. Finished rows and logs follow normal result retention.

A row with `kind: "ordinary"` tracks a running non-durable background command whose exit would wake its conversation, except in incognito sessions. It is deleted when the command exits. If the Gateway stops first, the next startup reports the command as lost.

Before rolling back to a build without durable-process support, stop the units. That build cannot adopt or stop them through `process`. Commands are never replayed automatically.

### Session inbox

The shared `session_inbox` table (first use) is reserved for work owed to a session: a subagent completion, a final reply, a scheduled-run notice, or a cross-session message. Each row has a target agent and session key, a kind, a unique `idempotency_key`, a JSON payload, and a state: `pending`, `appended`, or `delivered`. `send_started_at`, `attempts`, `next_attempt_at`, and `last_error` are reserved. No producer writes rows yet.

### Linux database page cache

On Linux, the Gateway samples how much of each database is in the file cache after readiness and every 15 minutes. If less than 80% is cached, or a session read is slow, a background worker warms recent data at about 16 MiB/s. It stops after 2 GiB or three minutes per database.

| Warmed data         | Limit                                                                                     |
| ------------------- | ----------------------------------------------------------------------------------------- |
| Session projections | At most 4,096, updated within seven days; values over 256 KiB are skipped                 |
| Messages            | The newest 32 per session updated within 48 hours; stored values above 64 KiB are skipped |

Look for `database page-cache residency` in the journal. Sampling needs write permission to the database file; without it, the journal shows a maintenance warning instead of an estimate. Older history, large messages, and cold snapshots can still need disk reads.

### Session reactions

The per-agent `session_reactions` table stores message reactions, keyed by `session_key`, `session_id`, `message_id`, `emoji`, and `identity_id`, with an optional label and creation time. `message_id` is the transcript event ID shown as `__openclaw.id`. Reactions never change transcripts. They are deleted with their session, and a reset leaves the old instance's reactions inactive. Do not treat the table as secret storage. A downgrade keeps the table but disables Control UI reactions.

### Session run outcomes and liveness

The stored session `status` is only `done`, `failed`, `killed`, `timeout`, or `interrupted`. Starting a run clears it. `GatewaySessionRow.status` can also show `running` or `queued`, which come from live run state and are not stored.

An interrupted outcome alone does not authorize resumption or delivery. Doctor and startup convert legacy stored `running` and `queued` values to `interrupted` once. Older releases infer activity from the stored flag, so they cannot provide this recovery behavior. See [Restart recovery](/gateway/restart-recovery).

### Activity session recaps

[Activity](/web/control-ui/settings#activity-tab) stores one optional `activitySummary` in `session_nodes.entry_json`. It is a cache; the transcript stays the source of truth.

- The latest recap survives restart and archival. Deleting the session removes it. A reset or replacement makes it unusable.
- Incognito sessions never generate or store recaps.
- Generation uses only the configured utility route. Disable that route to stop new recaps. A failed refresh keeps the previous recap.

### Scheduled run parent receipts

A scheduled run placed under a parent session stores an optional private `scheduledMemoryParent` object in its `:run:` row's `session_nodes.entry_json`. Sessions that the run starts resolve memory through that parent. See [scheduled run parent receipts](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/storage-changes.md#scheduled-run-parent-receipts).

### User-turn model prompt projections

A stored user message may include the private field `__openclaw.modelPromptProjection: { version: 1, text: string }`. It holds the first model-facing text, including text added or replaced by prompt hooks, so a replay sends the same prompt. `content` keeps the original user text.

**The projection is stored without secret masking.** It never changes after capture. Compaction removes it with its source message.

An unsupported or malformed projection is refused before the model call; use a compatible OpenClaw version or start a new session. Older builds can read the message but cannot reproduce the recorded prompt, and may lose prompt cache reuse.

### Transcript search row ownership

`session_transcript_fts_rows` maps each full-text row to its session and nullable message ID, so deletion does not scan the whole index. See [agent schema 23](/reference/database-schemas/agent-schema-history#agent-schema-23).

### Cold transcript archives

The per-agent `session_transcript_cold_archives` table records each cold transcript's archive name, hash, counts, and sizes. `session_transcript_cold_archive_chunks` records the files of a chunked archive in order. Supported backups embed the compressed data in these rows.

By default, archives are `~/.openclaw/agents/<agentId>/sessions/cold/<sha256>.jsonl.zst`. A database in a directory named `agent` uses its sibling `sessions/cold/`; other layouts use `cold/` beside the database. **These files contain authoritative history. Do not delete them.**

Maintenance looks for interrupted archive cleanup in small passes of up to 128 archives and 65,536 transcript rows. After a full clean pass it pauses for up to six hours, or until archives change or the Gateway restarts. On SQLite, `session_transcript_cold_cleanup_marks` lets later passes skip archives verified within seven days.

See [cold transcript storage](/reference/session-management-compaction/maintenance#cold-transcript-storage) for retention and restoration.

### Plugin state listing index

Plugin keyed stores use the shared `plugin_state_entries` table. Its listing index includes `expires_at`. Writable startup or `openclaw doctor --fix` replaces the older four-column index without a version bump. Allow extra disk space and time for the first repair. An older build can rebuild its own definition; strict read-only validation rejects a mismatch until a writable open repairs it.

### Mentions Inbox

The [mentions Inbox](/concepts/multi-user#temporary-mentions-inbox) stores `notifications.mentions.source.*` records and `notifications.mentions.head` in the shared `config_machine_state` table.

Entries last seven days from creation, with at most 100 per profile and 10,000 globally. Duplicate suppression remembers 10,000 source identities. Restarts keep entries, dismissals, and expiry times, and do not replay browser notifications.

### ACP replay accounting

The shared `acp_replay_sessions` and `acp_replay_events` tables keep bridge replay history. `estimated_bytes` counts the UTF-8 bytes of each stored text field plus 32 bytes per row. It estimates content, not file size.

Older releases undercounted Unicode. Run `openclaw doctor --fix` during update maintenance to rebuild the totals. The repair removes no history, but the next session write applies the existing limits, so corrected history may trim sooner. History already evicted cannot be recovered. See [ACP CLI](/cli/acp).

### Meeting transcript tables

Meeting captures use three `STRICT` tables in the shared database, separate from conversation transcripts. Markdown and JSON files in the transcripts directory are exports, not runtime storage. See [Transcripts CLI](/cli/transcripts).

#### `meeting_transcript_sessions`

One row per capture. The primary key is `(session_id, started_at)`; `selector` is unique.

| Columns                                                                                                                 | Type                                        | Purpose                                                                 |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | ----------------------------------------------------------------------- |
| `session_id`, `started_at`                                                                                              | `TEXT NOT NULL`                             | Capture ID and original start time.                                     |
| `selector`, `export_key`, `session_slug`                                                                                | `TEXT NOT NULL`                             | Normalized selector and derived export identity.                        |
| `provider_id`, `source_json`                                                                                            | `TEXT NOT NULL`                             | Source provider and locator.                                            |
| `source_account_id`, `source_guild_id`, `source_channel_id`, `source_meeting_url`, `source_thread_ts`, `source_file_id` | Nullable `TEXT`                             | Query projections of string-valued source fields.                       |
| `title`, `stopped_at`, `metadata_json`                                                                                  | Nullable `TEXT`                             | Display title, terminal time, and session metadata including ownership. |
| `metadata_agent_id`                                                                                                     | Nullable `TEXT`                             | Query projection of the metadata's string-valued agent ID.              |
| `export_manifest_json`                                                                                                  | `TEXT NOT NULL`, default `{}`               | Export artifact ownership manifest.                                     |
| `export_pending_json`                                                                                                   | `TEXT NOT NULL`, default `[]`               | Pending export artifacts.                                               |
| `next_utterance_seq`                                                                                                    | Nonnegative `INTEGER NOT NULL`, default `0` | Next append sequence.                                                   |
| `created_at_ms`, `updated_at_ms`                                                                                        | Nonnegative `INTEGER NOT NULL`              | Store timestamps.                                                       |

Reopening a capture when people rejoin clears `stopped_at` and keeps its utterances, but only when `metadata_json` records a `sessionIdOrigin` of `generated`. A `supplied` or unknown origin starts a new capture and leaves the old one intact. Older builds do not enforce this, so a downgrade removes that protection for fixed-ID history.

#### `meeting_transcript_utterances`

Speech records in append order. The primary key is `(session_id, session_started_at, sequence)`. Rows are deleted with their session.

| Columns                                  | Type                           | Purpose                                          |
| ---------------------------------------- | ------------------------------ | ------------------------------------------------ |
| `session_id`, `session_started_at`       | `TEXT NOT NULL`                | Owning capture identity.                         |
| `sequence`                               | Nonnegative `INTEGER NOT NULL` | Stable append order within the capture.          |
| `utterance_id`, `started_at`, `ended_at` | Nullable `TEXT`                | Provider utterance identity and timing.          |
| `speaker_id`, `speaker_label`            | Nullable `TEXT`                | Provider speaker identity and display label.     |
| `text`                                   | `TEXT NOT NULL`                | Captured transcript text.                        |
| `final`                                  | Nullable `INTEGER`, `0` or `1` | Whether the provider marked the utterance final. |
| `metadata_json`                          | Nullable `TEXT`                | Provider utterance metadata.                     |

#### `meeting_transcript_summaries`

One current summary per capture, keyed by `(session_id, session_started_at)` and deleted with its session. At least one of `summary_json` or `markdown` is set.

| Columns                            | Type                           | Purpose                                                                                                     |
| ---------------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `session_id`, `session_started_at` | `TEXT NOT NULL`                | Owning capture identity.                                                                                    |
| `generated_at`                     | Nullable `TEXT`                | Summary generation time.                                                                                    |
| `summary_json`                     | Nullable `TEXT`                | Free-form summary, including participants, `source` (`model` or `heuristic`), and optional model reference. |
| `overview`                         | Nullable `TEXT`                | Query projection of the summary's string-valued overview.                                                   |
| `markdown`                         | Nullable `TEXT`                | Rendered meeting notes.                                                                                     |
| `utterance_count`                  | Nonnegative `INTEGER NOT NULL` | Number of utterances covered by the stored summary.                                                         |

### Update run ledger

The shared `update_runs` table (first use) stores one record per update: trigger, phase, status, reason, origin, target, versions, steps, verification, repair attempts, timestamps, and known downtime. Each JSON column is limited to 16 KiB, with secrets redacted. History is never deleted automatically. See [Run history and reports](/cli/update#run-history-and-reports).

| `origin` field       | Contents                                                                                                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `admission`          | `owner` (`candidate` or `installed`), `protocol`, `candidateVersion`, `checks`, and `fallbackReason`. Also shown as `run.admission`. See [candidate-owned admission](/cli/update#candidate-owned-admission). |
| `candidateAdmission` | The candidate's verdict, reasons, warnings, and facts.                                                                                                                                                       |
| `driver`             | The updater process: `host`, `pid`, `startIdentity`, and on Linux and macOS `namespace`. `verification.pid` is the Gateway service, not the updater.                                                         |
| `previousDrivers`    | Earlier updater processes. At most eight identities are kept in total.                                                                                                                                       |
| `gitActivation`      | For a source checkout updated in place: `sha`, `buildId`, and `previousBuildId`.                                                                                                                             |

The first final outcome wins. After an interrupted completion, the latest run can still be corrected to `succeeded` when all its updater processes are dead and fresh installed-build, serving-build, and readiness checks agree.

OpenClaw closes a stuck run in these cases, and keeps its history:

| Case                                                                                         | Result                            | Step                   |
| -------------------------------------------------------------------------------------------- | --------------------------------- | ---------------------- |
| No activity for more than 30 minutes, and every recorded updater on this host is proven dead | `failed`, `abandoned`             | `reconcile:abandoned`  |
| A request with no recorded updater never progressed for more than 24 hours                   | `failed`, `legacy-driver-expired` | `reconcile:abandoned`  |
| You start a new update, and the only running row has no updater identity and is inactive     | `failed`, `superseded`            | `reconcile:superseded` |

Active updates refresh their row every 30 seconds. OpenClaw never closes a run whose recorded updater is alive, unreadable, or on another host, and repair cannot override that. A run with a `driver:identity-unavailable` step is never closed automatically. For an inactive run like that, or one without an updater identity, run `openclaw update repair` when the Gateway is healthy. Repair can also close a run before the 30 minutes pass when every recorded updater is proven dead. Repair skips full finalization only when no post-core work is pending, and records `reconcile:acknowledged`. Step details name the reason: `inactive-driver-dead`, `operator-reconciled-inactive-run`, or `operator-started-update-supersedes-inactive-identityless-run`.

### Update installation control

Update leases live in a separate machine-local `managed-update-handoffs.sqlite` in the secure OpenClaw temporary directory, so one updater at a time owns an installation. On macOS, the Gateway, terminals, and every profile share the one under the per-user temporary directory (`getconf DARWIN_USER_TEMP_DIR`). Any other explicit `TMPDIR` is honored.

If an update reports that another update or Doctor holds the lease, wait for it to finish, then rerun the command. `openclaw update repair` settles cancelled leases left by an earlier Gateway.

### Managed worktree acceleration templates

[Managed worktree acceleration](/concepts/managed-worktrees#filesystem-acceleration) uses the shared `worktree_templates` table (first use). It allows one reusable source template per repository and destination root. Templates contain no ignored files or setup output. They are replaced when the commit or checkout policy changes and removed after seven days without use. Existing worktrees and snapshots are not affected.

### Conversation environments

Desktops and app previews attached to a conversation use the shared `worker_environment_session_attachments` table. Each row links one session to one environment. Stop closes the link, then cleans up the machine; if cleanup fails, no replacement starts until the old lease is confirmed destroyed. Session reset or deletion also ends it, and the profile's `suspendAfter` expires idle ones. Closing a sidebar panel only disconnects the viewer. Closed rows are kept for seven days.

Older builds show these machines as ordinary unassigned environments and do not clean them up. Stop attached machines before downgrading if they should not keep running.

### Cloud repository workspaces

Repository-only [cloud sessions](/gateway/cloud-workers#dispatching-a-session) use two shared first-use tables:

- `session_repository_workspaces`: repository URL, requested ref, session branch, setup intent, pinned base commit, and accepted checkpoint. A reset keeps it; a fork gets its own.
- `github_repository_publication_requests`: publications against an accepted checkpoint. A reset invalidates publications authorized before it. An interrupted personal publication needs confirmation from the same owner.

Checkpoints are bare Git repositories at `state/repository-workspaces/<workspace-id>.git`. They hold manifests and changed files, not upstream history, so restoring a full checkout still needs the pinned upstream commit. **Back them up together with the shared and per-agent databases.**

Checkpoints stay until you delete the session, including after Stop, archive, reset, or restart. They have no timed expiry. Failed cleanup is reported. Use this state only with builds that support repository-only sessions.

## Sandbox runtime reservations

Backends that opt in record a sandbox in `sandbox_registry_entries` before asking the provider for it. `runtimeState` is `pending`, `ready`, `removing`, or `removing-pending`. Failed provisioning keeps its ID for replay after a restart, and failed cleanup is retried. Concurrent requests wait up to 15 minutes.

Do not delete a reservation to clear a provider error: it is the recovery record, and the provider resource may still exist. Before downgrading to a version without reservation support, disable the backend and settle its pending leases with the current version.

## Package-publication recovery receipt

A package-only update keeps one recovery record in the `package_activation` table of `<installation-parent>/.openclaw.package-activation-<install-key-hash>.control/operation.sqlite`, next to its `recovery.mjs` helper. This is not the shared state database. A finished operation leaves one small completion receipt. Legacy journal layouts are refused and stay with the version that created them.

## Immutable installation preparation

Immutable installations use the same control database path, with one `immutable_installation` row that binds adoption to the installation, service account, state, config, profile, external runtime, and official source. Version 1 records preparation only; version 2 records enabled activation. See the [immutable update design](https://github.com/openclaw/openclaw/blob/main/contributing/reference/team-immutable-update-design.md#detect-and-adopt-an-immutable-installation).

Adoption refuses an installation that already has package control. The control directory is root-owned `0755` and the database root-owned `0644`: the service account can read these non-secret facts, but only the updater can write them.

### Immutable release-retention inventory

Descriptor version 3 may include an inspection-only policy. It records intended retention and **deletes nothing**; `inspect` is the only supported mode.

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

Each pin has a full commit `sha` and the recorded directory `identity`. `keepVerifiedGenerations` counts the most recently verified generations.

The current package manifest does not advertise version 3, so installing it does not enable inspection. Adoption needs an installed build whose `package.json` declares `openclaw.immutableInstallDescriptorVersion: 3`. Then pass `--inspect-release-retention` with `--enable-activation --previous-updater-stopped` and the original installation bindings. Do not add the marker manually. Adoption keeps the previous launcher as `openclaw-gateway.v2`.

The control database stores the inventory:

```sql
CREATE TABLE immutable_release_generations (
  sha TEXT PRIMARY KEY NOT NULL,
  path TEXT NOT NULL,
  identity TEXT NOT NULL,
  build_digest TEXT NOT NULL,
  published_revision INTEGER NOT NULL,
  verified_revision INTEGER
) STRICT;
```

`path` is the canonical release path, `identity` binds it to the physical directory, and `build_digest` identifies the sealed build. Earlier and unknown directories are never added. The inventory is limited to 4,096 rows, and the combined control record to 1 MiB; a write over either limit rolls back. Status shows the policy and a `generations` list with `publishedRevision` and nullable `verifiedRevision`.

### Session usage totals

SQLite agent stores keep usage in four first-use tables:

| Table                    | Contents                                                                                        |
| ------------------------ | ----------------------------------------------------------------------------------------------- |
| `session_usage_sources`  | Source ID, pricing fingerprint, rollup facts and checkpoint, and update time per rollup key.    |
| `session_usage_quarters` | Token, cost, message, tool, error, latency, and timed-usage totals per source and quarter-hour. |
| `session_usage_models`   | Model calls, tokens, and cost per source, quarter-hour, provider, and model.                    |
| `session_usage_tools`    | Tool calls per source, quarter-hour, and tool name.                                             |

A quarter time of `-1` means usage without timestamps. Empty provider and model strings mean missing values. Deleted SQLite sessions keep their historical spend, but pruning a transcript file that disappeared removes its usage. PostgreSQL has no usage tables yet and keeps reading `cache_entries`. Older builds read spend from the `session-cost-usage-rollup-v3` and `session-cost-usage-projection-v2` rows in `cache_entries`, so cleanup keeps existing ones. A port skips the usage tables; a SQLite destination rebuilds them on its next refresh.

The refresh also creates two indexes, `session_nodes_usage_creator` and `idx_agent_session_windows_transcript_updated_at`. Older builds accept them.

### Usage-ranked tool index

Agent schema 42 adds `agent_tool_usage(tool_id, score, updated_at)`, with aggregate successful-call scores and no call IDs or payloads. Inactive rows expire after 90 days. Incognito sessions never record usage. Existing transcripts are not imported automatically. See [usage-ranked tool index](/concepts/experimental-features#usage-ranked-tool-index) for inspection, import, reset, and privacy.

### Pending-input endings

Agent schema 43 adds nullable `end_cause` and `origin_source_json` to `session_pending_inputs`. The migration marks legacy inputs that a user stopped or dismissed as `user-stop`, without changing their messages. `origin_source_json` is reserved.
