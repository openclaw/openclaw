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

Both accept `always` (default), `ask`, or `never`. With `ask`, an explicit **Full access**
choice can [satisfy that session's approval](/concepts/session-tool#communication-preferences).
Existing access restrictions still apply to `always`.

To override either direction for one session, open its menu in the Control UI and
select **Advanced**. **Reset** removes the override. New child sessions and forks
inherit it. Changes apply to new messages, not ones already accepted.

A session that an agent creates starts with a copy of the creating session's overrides. Its
messages also follow the creating session's current settings, so changing the new session
can't loosen them. For `ask`, whoever can answer in the session that set it decides. If the
creating session is deleted, the new session and any created from it can't exchange messages
with other sessions. To continue, start a new session yourself.

These settings do not replace `tools.sessions.visibility`, human sharing, or
`sendPolicy`.

Older versions do not enforce these keys. Before downgrading, remove them from the config
and restrict sessions with tool and session policy instead.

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

<a id="session-field-details" />

### Scope and routing

| Key              | Default      | Description                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scope`          | `per-sender` | Base grouping for group chats. `per-sender` isolates each sender in a channel. `global` shares one session between all participants.                                                                                                                                                                                                                                        |
| `dmScope`        | `main`       | How DMs are grouped. See the values below.                                                                                                                                                                                                                                                                                                                                  |
| `groupScope`     | `per-group`  | `per-group` keeps each group in its own session. `main` routes groups into the agent's main session. To share only trusted rooms, set `bindings[].session.groupScope` instead.                                                                                                                                                                                              |
| `identityLinks`  | unset        | Maps one identity to provider-prefixed peers so they share a session across channels.                                                                                                                                                                                                                                                                                       |
| `notifyOnCreate` | `true`       | Tells the agent's Home conversation about new sessions on its next turn or heartbeat. Drafts, incognito sessions, and scheduled runs are excluded. See [The main session](/concepts/main-session#what-flows-into-the-main-session).                                                                                                                                         |
| `refineTitles`   | `false`      | Checks an automatic title once more when a message starts a turn after at least six follow-up messages with text, and replaces it only if the subject changed. Applies to Dashboard chats. Manual names are never changed. A check normally makes one extra title-model request. Like the first title, it asks the agent's main model if the utility model returns nothing. |
| `store`          | see example  | Session store path. Relative paths resolve against the state directory. `{agentId}` expands to the agent id.                                                                                                                                                                                                                                                                |
| `sendPolicy`     | unset        | Send rules matched by `channel`, `chatType` (`direct`, `group`, `channel`), `keyPrefix`, or `rawKeyPrefix`. The first deny wins.                                                                                                                                                                                                                                            |
| `mainKey`        | ignored      | Accepted but has no effect. Omit it.                                                                                                                                                                                                                                                                                                                                        |

`dmScope` values:

- `main`: all DMs share the main session.
- `per-peer`: one session per sender, across channels.
- `per-channel-peer`: one per channel and sender. Recommended when several people message the agent.
- `per-account-channel-peer`: one per account, channel, and sender. Recommended for multi-account setups.

If an older version created a second store from a relative `store` path, stop the
Gateway and run `openclaw doctor --fix`. It backs up and merges the sessions.

### Reset policy

| Key                 | Default              | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reset.mode`        | `none`               | `none` never resets automatically. `daily` resets at `atHour` local time. `idle` resets after `idleMinutes`. With both limits set, the first to expire wins.                                                                                                                                                                                                                                                                                                                                                                      |
| `resetByType`       | unset                | Overrides for `direct`, `group`, and `thread`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `resetByChannel`    | unset                | Overrides by channel id. A match wins over `resetByType` and `reset`.                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `transcriptStorage` | `v1`                 | How chats are stored. `v2` (experimental) lets forks share history with the original chat instead of copying it. An existing chat converts the first time a fork shares its history. Existing forks keep their own copies. Switching back to `v1` converts nothing back. After you turn on `v2`, older OpenClaw versions [refuse the database](/reference/database-schemas/versioning), so back up first. Plugins that still use [synchronous session calls](/plugins/sdk-migration/sqlite-async) cannot open or change V2 chats. |
| `resetTriggers`     | `["/new", "/reset"]` | Messages that reset the session. Matching ignores case. Text after the trigger is kept.                                                                                                                                                                                                                                                                                                                                                                                                                                           |

`/new` and `/reset` work in every mode and clear earlier conversation history.
Automatic resets can carry over recent messages. Heartbeats, automations, and
other background events do not count as activity.

### Maintenance

Keys under `session.maintenance`:

| Key                                   | Default               | Description                                                                                                                                                                                      |
| ------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `mode`                                | `enforce`             | `enforce` applies age, count, and disk cleanup. `warn` skips it. Check overages with `openclaw doctor`, `openclaw status`, or `openclaw health`.                                                 |
| `pruneAfter`                          | `30d`                 | Archives sessions inactive for this long and keeps their history. Disposable automation rows are removed.                                                                                        |
| `archiveDashboardAfter`               | `7d`                  | Archives inactive dashboard sessions. `false` or `0` disables this trigger only.                                                                                                                 |
| `maxEntries`                          | `5000`                | Maximum unarchived sessions. The oldest eligible ones are archived.                                                                                                                              |
| `preserveRecent`                      | off                   | Protects interactive sessions active within this window from automatic cleanup, such as `"7d"`.                                                                                                  |
| `resetArchiveRetention`               | unset                 | Deletes transcripts of reset or deleted sessions after this long. When unset or `false`, they stay until the disk budget removes them.                                                           |
| `maxDiskBytes`                        | `10gb`                | Disk budget per agent. `false` or `0` disables it.                                                                                                                                               |
| `highWaterBytes`                      | 80% of `maxDiskBytes` | Target size after a disk cleanup.                                                                                                                                                                |
| `trajectoryArchiveGuard`              | `false`               | Keeps trajectory runs until their archive upload is acknowledged. A stopped exporter lets storage grow. See [bulk trajectory archives](/tools/trajectory#bulk-archives).                         |
| `trajectoryMaxBytes`                  | 512 MiB               | Trajectory budget per agent, in uncompressed bytes. See [trajectory retention](/reference/session-management-compaction/maintenance#trajectory-retention).                                       |
| `coldStorage.enabled`                 | `true`                | Moves inactive transcripts to compressed files.                                                                                                                                                  |
| `coldStorage.afterDays`               | `30`                  | Inactive days before a transcript moves.                                                                                                                                                         |
| `coldStorage.detachArchivedAfterDays` | unset                 | Days after which an archived chat can leave the live catalog. Requires cold storage. See [detaching archived chats](/reference/session-management-compaction/maintenance#detach-archived-chats). |

- Preview cleanup with `openclaw sessions cleanup --dry-run --enforce`. Run it now with `openclaw sessions cleanup --enforce`.
- Disk cleanup deletes data when an agent is over budget: old reset and delete archives first, then unreferenced history, then the oldest sessions archived by `maxEntries`. Sessions you archived yourself are kept.
- Pinned sessions, sessions with active work, and conversations that created an enabled automation are not archived. They can keep the store above its limits.
- Archiving or deleting such a conversation yourself asks for confirmation and pauses its automations.
- `openclaw doctor --fix` removes the retired `rotateBytes` key.

See [Store maintenance](/reference/session-management-compaction/maintenance) for details.

### Thread bindings

Defaults under `session.threadBindings`. Channels can override them.

| Key                   | Default  | Description                                                        |
| --------------------- | -------- | ------------------------------------------------------------------ |
| `enabled`             | `true`   | Turns on thread bindings for channels that support them.           |
| `idleHours`           | `24`     | Unbinds after this many inactive hours. `0` disables.              |
| `maxAgeHours`         | `0`      | Unbinds at this age in hours. `0` disables.                        |
| `spawnSessions`       | `true`   | Lets `sessions_spawn` and ACP spawns create thread-bound sessions. |
| `defaultSpawnContext` | `"fork"` | Context for thread-bound subagents: `"fork"` or `"isolated"`.      |

### Sharing

`session.sharing` controls which modes session owners and `operator.admin`
connections can choose. Each defaults to `true`. Setting one to `false` removes
the choice from the Control UI and rejects it in `session.visibility.set`.

| Key        | Mode        | Effect                                                                              |
| ---------- | ----------- | ----------------------------------------------------------------------------------- |
| `readOnly` | `read-only` | Non-members can watch but cannot send, steer, abort, or approve.                    |
| `suggest`  | `suggest`   | Viewers can submit suggestions for the owner or an admin to send, edit, or dismiss. |
| `drafts`   | `draft`     | Hides the session from everyone except its owner and admins.                        |

New sessions start `shared` unless you start one as a draft.

Clients receive sharing changes as `session.sharing` or `session.sharing.evidence` events. `sessions.changed` follows each one.

These controls coordinate operators who share one agent. They are not a security
boundary between tenants. Use separate Gateways or agents for isolation.

Revoking access to a [dashboard](/web/dashboards) blocks new writes. A write
already in progress may still finish.

## Cold storage

**Settings → Agent Defaults → Session** shows the **Session storage** panel. It
lists transcript counts, database size, archive size, and the latest maintenance
result. Expand **Details by agent** to compare agents. Administrator access is
required. The database total already includes archives embedded in SQLite.

- **Archive older transcripts** is on by default. Turn it off to stop archiving. Existing archives stay readable.
- **Archive after (days)** defaults to 30.
- **Run now** starts maintenance. You can leave the page while it runs.

Changes apply without a Gateway restart. Opening or resuming an archived session
restores its history.

The **Backups** section below shows each target's latest result and next run. Use
**Check** to verify a storage location. It needs Gateway read access. See
[backups](/install/backups).

Cold archives hold history that is no longer in the database. OpenClaw backup
commands include them. If you copy the database yourself, copy the archive files
too. See [cold transcript storage](/reference/session-management-compaction/maintenance#cold-transcript-storage)
and [cold transcript backups](/install/backups#cold-transcript-backups).
