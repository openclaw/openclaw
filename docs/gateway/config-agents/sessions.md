---
summary: "session.* scope, identity links, reset policy, sharing, and retention"
read_when:
  - Choosing how conversations map to sessions
  - Setting session reset or retention policy
  - Sharing a session with other operators
title: "Configuration — agent sessions"
---

`session.*` keys: how conversations map to sessions, when a session resets, and who can see or join one.

## Communication defaults

Configure whether sessions may initiate or accept messages from other sessions:

```json5
{
  session: {
    communication: {
      send: "always",
      receive: "ask",
    },
  },
}
```

Both directions accept `always`, `ask`, or `never`; omitted values default to
`always`. `ask` requires a human decision before sending or admitting the message
as new peer input. Existing access restrictions still apply to `always`.

The Control UI session menu’s **Advanced** submenu can override either direction. **Reset** removes the
override, so later configuration changes apply again. Existing explicit overrides
are not overwritten when defaults change. Resets preserve the session settings,
new explicit children and forks inherit them, and delegated work remains subject
to its parent restrictions. Adopting an existing session never replaces its settings.
Changes apply to new admissions, not already accepted messages.

These preferences do not replace `tools.sessions.visibility`, human sharing, or
the channel-oriented `sendPolicy`. Requested replies and authorized task results
retain their existing completion authority. See [Session tools](/concepts/session-tool#communication-preferences).

Older versions do not enforce these preferences. Before downgrading, remove the
new configuration keys and restore any restrictions through the older version
of tool and session policy.

## Session

```json5
{
  session: {
    scope: "per-sender",
    dmScope: "main", // main | per-peer | per-channel-peer | per-account-channel-peer
    groupScope: "per-group", // main | per-group
    notifyOnCreate: true, // notify Home about new sessions (default)
    identityLinks: {
      alice: ["telegram:123456789", "discord:987654321012345678"],
    },
    reset: {
      mode: "daily", // daily | idle
      atHour: 4,
      idleMinutes: 60,
    },
    resetByType: {
      thread: { mode: "daily", atHour: 4 },
      direct: { mode: "idle", idleMinutes: 240 },
      group: { mode: "idle", idleMinutes: 120 },
    },
    resetByChannel: {
      discord: { mode: "idle", idleMinutes: 30 },
    },
    resetTriggers: ["/new", "/reset"],
    store: "agents/{agentId}/sessions/sessions.json",
    maintenance: {
      mode: "enforce", // enforce (default) | warn
      pruneAfter: "30d",
      archiveDashboardAfter: "7d", // false or 0 disables this dashboard trigger
      maxEntries: 5000,
      preserveRecent: "7d", // opt-in protection; disabled when omitted or false
      resetArchiveRetention: "30d", // duration or false
      maxDiskBytes: "500mb", // physical disk budget; default "10gb"
      highWaterBytes: "400mb", // optional cleanup target
      coldStorage: {
        enabled: true, // default; false disables future extraction
        afterDays: 30,
      },
    },
    threadBindings: {
      enabled: true,
      idleHours: 24, // default inactivity auto-unbind in hours (`0` disables)
      maxAgeHours: 0, // default hard max age in hours (`0` disables)
    },
    sharing: {
      readOnly: true,
      suggest: true,
      drafts: true,
    },
    sendPolicy: {
      rules: [{ action: "deny", match: { channel: "discord", chatType: "group" } }],
      default: "allow",
    },
  },
}
```

<Accordion title="Session field details">

- **`scope`**: base session grouping strategy for group-chat contexts.
  - `per-sender` (default): each sender gets an isolated session within a channel context.
  - `global`: all participants in a channel context share a single session (use only when shared context is intended).
- **`dmScope`**: how DMs are grouped.
  - `main`: all DMs share the main session.
  - `per-peer`: isolate by sender id across channels.
  - `per-channel-peer`: isolate per channel + sender (recommended for multi-user inboxes).
  - `per-account-channel-peer`: isolate per account + channel + sender (recommended for multi-account).
- **`groupScope`**: how groups, rooms, and channels are grouped.
  - `per-group` (default): keep each non-direct peer in its channel-scoped session.
  - `main`: route non-direct peers into the agent main session. Prefer a narrow `bindings[].session.groupScope` override when only selected trusted rooms should share main context.
- **`notifyOnCreate`**: queue new-session awareness in the owning agent's Home conversation (default: `true`). Pending creations share one bounded summary with available title, creator, and creation source, without copying messages. Older entries are omitted when the summary is full, leaving queue capacity for reminders and other events. Home consumes it on the next turn or scheduled heartbeat. Set `false` to disable. Drafts, incognito sessions, Home itself, hidden internal sessions, and scheduled cron runs are excluded; reopening or resetting an existing session does not notify again. The summary is in memory and does not survive a Gateway restart. See [The main session](/concepts/main-session#what-flows-into-the-main-session).
- **`identityLinks`**: map shared identity ids to provider-prefixed peers for cross-channel session sharing.
- **`resetTriggers`**: explicit commands or phrases that reset the session. Matching is case-insensitive; list each desired spelling because command aliases are not added automatically. For example, `["/tell"]` resets `/tell` messages, while `/steer` keeps its normal steering behavior. Follow-up text after a matching trigger is preserved, including later lines.
- **`reset`**: primary reset policy. `none` disables automatic reset and is the default; compaction bounds active context instead. `daily` resets at `atHour` local time; `idle` resets after `idleMinutes`. When both configured, whichever expires first wins. `/new` and `/reset` remain available in every mode. Daily reset freshness uses the session row's `sessionStartedAt`; idle reset freshness uses `lastInteractionAt`. Background/system-event writes such as heartbeat, cron wakeups, exec notifications, and gateway bookkeeping can update `updatedAt`, but they do not keep daily/idle sessions fresh.
  - Automatic idle and daily resets can carry over recent messages from the session that just ended. Messages carried from an earlier session are not carried again. `/new` and `/reset` clear prior conversation history.
  - **`resetByType`**: per-type overrides (`direct`, `group`, `thread`). Doctor migrates legacy `dm` entries to `direct`; the schema rejects `dm`.
- **`resetByChannel`**: per-channel reset overrides keyed by provider/channel id. When the session's channel has a matching entry, it wins outright over `resetByType`/`reset` for that session. Use only when one channel needs reset behavior different from the type-level policy.
- **`mainKey`**: accepted but ignored. The per-agent main-session suffix is always `main`; omit this field. Global session scope uses `global` instead.
- **`store`**: session-store selector. Relative paths resolve against the active state directory (`OPENCLAW_STATE_DIR`, or the selected profile's state directory), independent of the Gateway's working directory. `{agentId}` expands to the owning agent id. Absolute paths and `~` paths keep their explicit locations. If an older version created a second store from a relative path, stop the Gateway and run `openclaw doctor --fix` to merge its sessions with backups before restarting.
- **`sendPolicy`**: match by `channel`, `chatType` (`direct|group|channel`, with legacy `dm` alias), `keyPrefix`, or `rawKeyPrefix`. First deny wins.
- **`maintenance`**: session-store cleanup + retention controls. Automatic archiving keeps a GitHub publication’s session and its requesting conversation active until the publication succeeds or fails. Both still count toward `maxEntries`.
  - `mode`: `enforce` applies age, count, and disk-budget cleanup and is the default; `warn` skips automatic age, count, and disk-budget cleanup for SQLite stores and does not log their overages. `openclaw doctor`, `openclaw status`, `openclaw health`, and Control UI Session Storage report SQLite stores over their entry cap or disk budget. Use `openclaw sessions cleanup --dry-run --enforce` to preview the cleanup policy. The separate `coldStorage.enabled` switch controls cold transcript extraction independently.
  - `pruneAfter`: age cutoff for stale entries (default `30d`). Eligible durable sessions archive in place with their identity and history intact; this does not compress or extract their transcript rows. Disposable automation rows are removed.
  - `archiveDashboardAfter`: inactivity cutoff for archiving visible dashboard sessions (default `7d`); `false` or `0` disables only this dashboard trigger. Eligible sessions can still be archived by `pruneAfter` or `maxEntries`. A conversation that created an enabled automation is kept by all three, because archiving it would pause the automation; disabling or removing the automation makes the conversation eligible again. After the Gateway starts, automatic archiving waits until its automations have loaded; if they fail to load, archiving stays paused until a later start succeeds. Archiving or deleting it yourself still asks for confirmation and pauses its automations.
  - `maxEntries`: maximum number of unarchived SQLite session entries (default `5000`). Archived rows do not consume the cap. Cleanup archives the oldest eligible ordinary sessions, while synthetic runtime sessions remain disposable and may be removed. Pinned sessions, conversations that created an enabled automation, active or admitted work, model-locked sessions, and durable external conversation pointers remain protected; if protection prevents reaching the cap, the unarchived store remains above it. Runtime writes batch cleanup with a small high-water buffer for production-sized caps; `openclaw sessions cleanup --enforce` applies the cap immediately but does not unprotect rows.
  - `preserveRecent`: optional inactivity window that protects recently active interactive sessions and all of their SQLite history generations from automatic age, count, and disk-budget history eviction (for example `"7d"`). Unset or `false` disables this protection. Synthetic model-run, cron, hook, heartbeat, ACP, and sub-agent sessions remain eligible for bounded cleanup. Protection can temporarily keep the store above configured entry or disk targets and does not archive sessions.
  - Short-lived gateway model-run check sessions use fixed `24h` retention, but cleanup is pressure-gated: it only removes stale strict model-run check rows when session-entry maintenance/cap pressure is reached. Only strict explicit check keys matching `agent:*:explicit:model-run-<uuid>` are eligible; normal direct, group, thread, cron, hook, heartbeat, ACP, and sub-agent sessions do not inherit this 24h retention. When model-run cleanup runs, it runs before the broader `pruneAfter` stale-entry cleanup and `maxEntries` cap.
  - Legacy `rotateBytes` is rejected by the current schema; `openclaw doctor --fix` removes it from older configs.
  - `resetArchiveRetention`: age-based retention for reset/deleted transcript archives. By default, archives remain until disk-budget eviction; set a duration to opt into wall-clock deletion, or `false` to disable it explicitly.
  - `maxDiskBytes`: per-agent physical disk budget (default `10gb`), counting the SQLite main file, its `-wal` file, and counted files in the agent sessions directory. In `enforce` mode it first reclaims checkpointable database space, then removes old reset/delete artifacts, unreferenced historical generations, and finally the oldest sessions explicitly marked as archived by the active-session cap. Manual, legacy, age-retention, stale-dashboard, and recovery archives remain protected. Protected history and database pages that cannot yet be reclaimed can keep usage above the cleanup target; this is not a guaranteed physical ceiling. Set `false`, `0`, or `"0"` to disable the budget entirely.
  - `highWaterBytes`: optional target after budget cleanup. Defaults to `80%` of `maxDiskBytes`. A value that resolves to zero falls back to the default; negative values are invalid. Disable the budget with `maxDiskBytes`, not with a zero high-water mark.
  - `trajectoryArchiveGuard`: hold trajectory runs in dedicated per-agent SQLite stores until archive upload is acknowledged (default `false`). A slow or stopped exporter can let the per-agent budget and per-session window grow. See [bulk trajectory archives](/tools/trajectory#bulk-archives).
  - `trajectoryMaxBytes`: per-agent trajectory retention budget, measured in logical, uncompressed event bytes (default 512 MiB). Accepts a positive byte count or a size string such as `"2gb"`. This is separate from `maxDiskBytes` and does not change the 14-day trajectory age limit. See [trajectory retention](/reference/session-management-compaction/maintenance#trajectory-retention).
  - `coldStorage.enabled`: background extraction of inactive transcripts to compressed JSONL files (default `true`); set `false` to opt out. Current and historical windows can qualify; active runs, admitted work, and recovery-owned sessions stay protected. This is independent of dashboard archiving and reset/deletion archive retention. See [cold transcript storage](/reference/session-management-compaction/maintenance#cold-transcript-storage).
  - `coldStorage.afterDays`: positive integer number of inactive days before a transcript becomes eligible (default `30`). Recent session activity protects the current window; historical windows use their own activity timestamps. Active work, recovery, and explicit history references still protect the transcripts they need. A worker applies the current policy without requiring new chat activity. Changing these settings takes effect without a Gateway restart; disabling extraction leaves already archived history readable.
  - `coldStorage.detachArchivedAfterDays`: positive integer number of days since the latest of chat archiving, last session or window activity, and original cold-archive creation before an archived chat can leave the live catalog. Unset by default. Requires cold storage to remain enabled and applies in both maintenance modes (`warn` and `enforce`). Every owned transcript window must already be file-backed. Moving an embedded archive to a file does not restart the age threshold. See [detaching archived chats](/reference/session-management-compaction/maintenance#detach-archived-chats).
- **`threadBindings`**: global defaults for thread-bound session features.
  - `enabled`: master switch for supported channel thread bindings
  - `idleHours`: default inactivity auto-unbind in hours (`0` disables; providers can override)
  - `maxAgeHours`: default hard max age in hours (`0` disables; providers can override)
  - `spawnSessions`: default gate for creating thread-bound work sessions from `sessions_spawn` and ACP thread spawns. Agent spawns always open a new child thread and never bind the current conversation. Defaults to `true` when thread bindings are enabled; providers/accounts can override.
  - `defaultSpawnContext`: default native subagent context for thread-bound spawns (`"fork"` or `"isolated"`). Defaults to `"fork"`.
- **`sharing`**: controls which per-session collaboration modes owners and `operator.admin` connections may select. Every flag defaults to `true`; setting one to `false` removes that choice from the Control UI and makes create-time visibility or `session.visibility.set` reject it. New sessions start `shared` unless the Control UI starts one as a draft.
  - `readOnly`: allow `read-only`, where non-members can watch but cannot send, steer, abort, approve, or mutate session state.
  - `suggest`: allow `suggest`, where viewers can submit suggestions for the session owner or an `operator.admin` connection to send, queue, edit, or dismiss without granting direct access to send or manage the session.
  - `drafts`: allow `draft`, which hides the session from non-admin, non-owner session lists and event broadcasts.

Session visibility and membership are maintained in the saved sharing state. Structured `session.sharing` events carry an attributed actor; principal-less changes use the additive `session.sharing.evidence` event. Every sharing change also emits the existing `sessions.changed` row refresh, so clients that do not recognize the evidence event still refresh the saved state. These events and `session.suggestion` do not add administrative narration to conversation transcripts. These controls coordinate operators sharing one agent; they are not a security boundary between tenants. Use separate Gateways or agents when work requires isolation.

For [dashboards](/web/dashboards), revocation prevents new writes from being
admitted. A dashboard write already in progress when access is revoked may still
complete; revocation does not retract its saved widget or layout.

</Accordion>

## Cold storage

In **Settings → Agent Defaults → Session**, the **Session storage** panel shows
transcript counts in SQLite and compressed archives, database and WAL sizes,
archive file bytes, and compressed archive bytes embedded in SQLite. Embedded
bytes are already included in the database total; do not add them again. The
panel also shows the latest background maintenance result, with separate
counts for newly archived transcripts and embedded archives moved back to
files. Expand **Details by agent** to compare agents, or select **Refresh** to
read current usage. While maintenance runs, the panel shows live progress and
the last available inventory. Administrator access is required.

The **Backups** section below it shows each backup target's latest outcome,
destination, and next scheduled run, plus a **Check** action for each storage
location. It needs Gateway read access. See [backups](/install/backups).

**Archive older transcripts** is on by default after 30 inactive days. Turn it
off to stop future extraction, or set **Archive after (days)** to another positive
whole number. Changes save through the normal Settings flow and apply
without a Gateway restart. Once the policy is saved and applied, **Run now**
starts or joins a maintenance batch and returns promptly. The panel follows its
status until completion or failure; leaving the page does not stop maintenance.
Maintenance also runs automatically without new messages. Inactive current
and historical transcripts can become cold; opening or resuming one restores
its history before use.

Cold archives hold authoritative history. Supported OpenClaw backup commands
capture their verified contents with the database; direct database replication
must also retain the referenced files. See
[cold transcript storage](/reference/session-management-compaction/maintenance#cold-transcript-storage)
for eligibility and recovery, and
[cold transcript backups](/install/backups#cold-transcript-backups) when planning backups.

### Linked Telegram conversations in the Control UI

A linked profile can open its Telegram groups after the Gateway verifies current
membership using the same bot account. URL resolution, history, and the session
list use the same check. A member with `operator.write` can continue a `shared`
conversation, subject to the role's agent restrictions. This does not give them
ownership, access to drafts, or permission to change sharing.

Older private Telegram sessions can have keys without a bot account. For those
sessions, explicitly grant access to the complete legacy conversation:

```json5
{
  session: {
    sharing: {
      legacyDirectAccess: [
        {
          channel: "telegram",
          accountId: "default",
          agentId: "personal-assistant",
          peerId: "123456789",
          profileIds: ["linked-profile-id"],
        },
      ],
    },
  },
}
```

The account, peer, agent, and current profile link must all match. The grant
covers that peer's existing conversation and its threads. Removing the grant or
unlinking the identity revokes access. An explicit private session ACL still
applies. This setting does not change the access policy for newly created
conversations. Account-qualified DM keys use their matching current identity link.
