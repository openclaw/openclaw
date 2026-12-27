---
doc-schema-version: 1
summary: "How conversations map to sessions, when they reset, and how long they are kept"
read_when:
  - You want to understand session routing and isolation
  - You want to configure DM scope for multi-user setups
  - You are debugging daily or idle session resets
title: "Session management"
---

A **session** is one conversation with its own history. OpenClaw picks the session for
each message from where the message came from. The Gateway stores all sessions, so
every client shows the same ones.

- To continue a session in the Control UI, the terminal, or a coding harness, see [Session synchronization and attachment](/concepts/session-attachment).
- For what happens to messages during a run, see [Command queue](/concepts/queue). For what Stop and reset affect, see [Session controller](/concepts/session-controller).
- For one conversation across all your DM channels, see [The main session](/concepts/main-session).

## How messages are routed

| Source          | Behavior                      |
| --------------- | ----------------------------- |
| Direct messages | Shared session by default     |
| Group chats     | Isolated per group by default |
| Rooms/channels  | Isolated per room by default  |
| Cron jobs       | Fresh session per run         |
| Webhooks        | Isolated per hook             |

With `session.scope: "global"`, each agent still has its own session. `/stop`, reset,
and delete affect only the selected agent.

Commands and their replies are part of the history. Login, pairing, and sensitive
`/config set` or `/debug set` values are redacted before they are saved. `/btw` and
`/side` are not saved. Editing or deleting a message in the channel does not change
the saved history.

OpenClaw names new chats in the background. If you send only links, or fewer than
four words without a link, it waits for the first turn to finish and uses the start
of the reply for context. Text with a link starts naming immediately. A name you set
yourself always wins.

## DM isolation

By default, all DMs share one session, which is fine for single-user setups.

<Warning>
If multiple people can message your agent, enable DM isolation. Without it, all
users share the same conversation context, so Alice's private messages would be
visible to Bob.
</Warning>

```json5
{
  session: {
    dmScope: "per-channel-peer", // isolate by channel + sender
  },
}
```

`session.dmScope` options:

| Value                      | Behavior                                                 |
| -------------------------- | -------------------------------------------------------- |
| `main` (default)           | All DMs share the [main session](/concepts/main-session) |
| `per-peer`                 | Isolate by sender, across channels                       |
| `per-channel-peer`         | Isolate by channel + sender (recommended)                |
| `per-account-channel-peer` | Isolate by account + channel + sender                    |

Slack Agent View and Assistant View DMs always get one session per thread, even under
`main`. See [Agent View DMs](/channels/slack/messaging#agent-view-dms).

<Tip>
If the same person contacts you from multiple channels, use
`session.identityLinks` to map their identities to one shared peer id so
they share a session.
</Tip>

Verify your setup with `openclaw security audit`.

If you go back to `main` after using DM isolation, preview the leftover sessions with
`openclaw sessions cleanup --dry-run --fix-dm-scope`. Run it without `--dry-run` to
retire them. Their transcripts are kept as deleted archives.

<a id="retired-channel-docking" />

The `/dock-*` commands do not move replies to another channel. To keep a conversation
attached to a subagent, use
[thread-bound sessions](/tools/subagents#thread-bound-sessions).

## Group and room routing

`session.groupScope` controls which session groups, rooms, and channels use:

| Value                 | Behavior                                                                           |
| --------------------- | ---------------------------------------------------------------------------------- |
| `per-group` (default) | Each group, room, or channel has its own session                                   |
| `main`                | Groups, rooms, and channels use the agent's [main session](/concepts/main-session) |

A route binding overrides the global value, for example to let one team room join the
main conversation:

```json5
{
  bindings: [
    {
      agentId: "main",
      match: {
        channel: "slack",
        peer: { kind: "channel", id: "C0123TEAM" },
      },
      session: { groupScope: "main" },
    },
  ],
}
```

Use `peer.kind: "group"` for providers that classify the room as a group. This setting
does not change DM routing, mention gating, or where replies go.

## Creators and assigned owners

A delegated session or automation keeps the person who started it as its creator, when
OpenClaw can verify that person. The assigned owner is separate. Changing the owner
does not transfer the creator's rights to share, archive, restore, or manage public
links. Work with no person behind it belongs to the agent or system.

See [Multi-user mode](/concepts/multi-user#assigning-an-owner).

## Confidential sessions on multi-user Gateways

Routing (`dmScope`), confidential access, and visual/collaboration mode (`visibility`)
are independent. Configure source-aware access without using Draft as a privacy workaround:

```json5
{
  session: {
    dmScope: "per-account-channel-peer",
    sharing: {
      accessPolicy: {
        default: "creator",
        groups: [
          {
            agentId: "main",
            channel: "telegram",
            peerId: "-1001234567890",
            peerAliases: ["-123456789"],
            profileIds: ["profile-selected-staff"],
          },
        ],
      },
    },
  },
}
```

All identifiers above are synthetic placeholders. Supply each work chat's explicitly
authorized audience as canonical Gateway profile IDs. An operator may choose historical
archive message authors matched to enabled staff as that audience; this is an explicit
policy decision, not evidence of current Telegram membership. Categories, names,
participation members and `work_internal` never mean all staff. There are no special
team-wide chat exceptions.

Rules match canonical agent/channel/account/chat-type/peer IDs, never mutable
`origin` or a guessed creator. `accountId` omission matches only an account-less route;
`chatType` defaults to `group`. Explicit `peerAliases` handle migration IDs. Telegram
numeric `:topic:<id>` and `:thread:<id>` descendants use the same chat audience.
For explicitly source-bound sessions, unknown groups, DMs (including account-specific DMs), web chats, children, personal
agents without an exact rule, and ambiguous duplicate rules fail closed to creator/admin.
Use per-peer routing: access control cannot split several people's conversations already
routed into a single key. Missing verified creator attribution in a restrictive session is admin-only, not an
invitation to infer identity from names.

New entries atomically persist `access: {mode: "source"}` before their first publication.
Source-bound access resolves the current configuration at disclosure/mutation time:
removing a profile or rule revokes the next read, write and event. Removing the whole
setting leaves persisted source-bound sessions creator/admin-only. Existing entries
without an `access` field retain their prior role, visibility and membership behavior;
enabling this setting never implicitly binds or rewrites those sessions. An explicit
per-session access policy takes precedence. Existing Drafts stay Draft;
their membership remains inactive until their creator/admin separately changes visibility.
Incognito guarantees, creator/admin authority, role ceilings and agent ceilings are unchanged.
A named audience restricts access; it does not grant an otherwise disallowed agent or scope.
When this policy is enabled, only trusted channel ingress or an authenticated gateway
administrator can initially create a channel-shaped session key. Web operators, including
selected audience members, cannot preclaim a group/DM key and acquire creator authority;
they can create ordinary web sessions or access an existing authorized channel session.

For new sessions created by a directly authenticated Control UI profile, set
`session.sharing.controlUiDefaultAccess: "creator"` to restrict access to the creator
and admins. This default applies when no source access policy is configured.

### Manage a single confidential audience

Direct authenticated creators/admins can pass `access` to `sessions.create`, or use
`sessions.patch` / `sessions.patchMany` with `expectedSessionId` for existing sessions:

```json
{
  "key": "agent:main:dashboard:example",
  "expectedSessionId": "current-session-id",
  "access": { "mode": "audience", "profileIds": ["profile-selected-staff"] }
}
```

Modes are `creator` (creator/admin only), `audience` (creator/admin plus named profiles),
`source` (live configured source policy, creator-only if absent), and `unrestricted`
(explicitly restore legacy role/visibility-based discovery). Omitting `access` preserves
it. Participation members do not override confidentiality. Nonmembers cannot change
access; selected participants cannot widen their audience. Session rows expose only
`accessMode`, not the confidential profile roster. Confidential sessions cannot be
publicly published; an old bearer share stops resolving while access is restrictive.

### Draft visibility stays independent

This feature adds no automatic Draft-creation default. Existing Drafts stay Draft, and
callers may still choose Draft explicitly through the existing visibility contract.
New sessions can look Shared while their separately persisted access binding is private.

### Rollout and rollback

Validate the reviewed build and synthetic creator/selected/nonmember/admin checks before
live activation. Keep temporary containment and existing Draft migration until initial
creation, cached discovery, direct history/search/events, mutation and revocation pass
on the deployed candidate. Configuration affects new sessions and existing explicit
source bindings, not legacy unset rows. To bind selected existing sessions later, review
a verified exact session list with creator/administrator authority and current
`expectedSessionId` values, then apply explicit `access` patches. No implicit migration
or live binding runs when the configuration is enabled. Changing Draft to Shared
is a separate explicit migration after the confidential ACL is verified. Source tests are
not deployment or channel E2E proof.

Before binary rollback, restore restrictive containment (for example no foreign-session
access), revoke public grants where applicable, and preserve backups. Older binaries
ignore access metadata and cannot safely enforce this ACL. Removing config alone is not
a safe downgrade: older binaries ignore persisted restrictive access. Legacy unset rows
retain their previous role/visibility behavior in either configuration state. Never downgrade with
staff write access until affected sessions have another verified confidentiality boundary.

## Incognito sessions

To keep a thread off disk, open **New thread** in the Control UI and turn on
**Incognito** before you start. The session lives only in memory. It ends after 24
hours or when the Gateway restarts, whichever comes first. Activity does not extend
it. When it ends, active work stops and nothing is archived.

<Warning>
On the Codex runtime, the Codex app-server still writes each message you submit to its own diagnostic log database (`logs_2.sqlite` in that agent's Codex home), including messages in incognito threads. Codex offers no setting that turns this log off. For conversations that must not reach disk, use an agent on the OpenClaw runtime.
</Warning>

Incognito does not make everything private:

- The agent's tools work as usual. A tool that writes a file, or a request to save something, still leaves data behind.
- Your model provider still processes your messages.
- The person who runs the Gateway can still see live sessions. Other users cannot, unless they have admin scope.
- Message content stays out of ordinary logs. OpenClaw still records audit metadata without content.

Agent session tools and transcript search never show incognito threads. The automatic
memory flush does not run for them.

## Remember across conversations

For a personal or fully trusted agent, set
`memory.search.rememberAcrossConversations: true` to let private conversations recall
relevant context from each other. Their transcripts stay separate. Under the default
`session.groupScope: "per-group"`, groups and channels neither supply nor receive this
private context.

The memory provider must support protected private recall. See
[Active Memory](/concepts/active-memory#remember-across-conversations).

## Session lifecycle

A session continues until you reset it or a reset policy does:

- **No automatic reset** (default, `mode: "none"`): [compaction](/concepts/compaction) keeps the context small as the conversation grows.
- **Daily reset** (`mode: "daily"`): a new session at `session.reset.atHour` (0-23, default `4`), in the Gateway host's local time.
- **Idle reset** (`mode: "idle"`): a new session after `session.reset.idleMinutes` without a message from a person. Heartbeats, cron, and background commands do not count as activity.
- **Manual reset**: send `/new` or `/reset`. `/new <model>` also switches the model, and `/new default` clears a pinned model.

If both daily and idle resets are configured, the first one to expire wins. The message
that triggers a reset continues in the new conversation.

```json5
{
  session: {
    reset: { mode: "daily", atHour: 4 },
    resetByType: {
      group: { mode: "idle", idleMinutes: 120 },
      thread: { mode: "daily", atHour: 6 },
    },
    resetByChannel: {
      discord: { mode: "idle", idleMinutes: 10080 },
    },
  },
}
```

`resetByType` accepts `direct`, `group`, and `thread`. Config validation rejects `dm`
and `session.idleMinutes`; run `openclaw doctor --fix` to migrate them.

## Gateway restart recovery

After a restart or crash, the Gateway asks each interrupted session to check its files,
processes, subagents, and external actions, and then continue. Messages that were
waiting run next, in order. A session is skipped if it was deleted or archived, or if
its owner lost access.

A restart cannot prove that an external action happened exactly once. Check before you
repeat one. See [Restart recovery](/gateway/restart-recovery).

## Where state lives

- **Sessions and transcripts:** `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite`
- **Archived transcripts:** `~/.openclaw/agents/<agentId>/sessions/`
- **Older session store:** `~/.openclaw/agents/<agentId>/sessions/sessions.json`

If the Gateway finds an older `sessions.json` store, it does not become ready and prints
a Doctor command. Stop the Gateway, back up its state, run `openclaw doctor --fix`, and
start it again. To inspect first, run
`openclaw doctor --session-sqlite inspect --session-sqlite-all-agents`. See the
[Doctor migration sequence](/cli/doctor#session-sqlite-migration).

A compressed archive that would expand past 4 GiB fails to open with an error and is
left unchanged.

## Session maintenance

OpenClaw archives and removes old sessions. Defaults:

```json5
{
  session: {
    maintenance: {
      mode: "enforce",
      pruneAfter: "30d",
      archiveDashboardAfter: "7d",
      maxEntries: 5000,
      preserveRecent: false,
    },
  },
}
```

| Key under `session.maintenance` | Default   | Meaning                                                                                              |
| ------------------------------- | --------- | ---------------------------------------------------------------------------------------------------- |
| `mode`                          | `enforce` | `enforce` applies cleanup. `warn` skips it; Doctor and `openclaw status` still report overages.      |
| `pruneAfter`                    | `30d`     | Archive ordinary sessions after this much inactivity.                                                |
| `archiveDashboardAfter`         | `7d`      | Archive inactive dashboard sessions. `false` or `0` turns this off.                                  |
| `maxEntries`                    | `5000`    | Most unarchived sessions. Above it, the oldest are archived.                                         |
| `maxDiskBytes`                  | `10gb`    | Disk budget per agent. Above it, old history and then sessions archived by `maxEntries` are deleted. |
| `preserveRecent`                | `false`   | Protect sessions active within a duration such as `"7d"`.                                            |

See [Session config](/gateway/config-agents/sessions) for every key.

What gets removed:

- Ordinary sessions are archived first, and you can search and restore them.
- Cron, hook, heartbeat, ACP, and subagent sessions are deleted, not archived.
- Model-check sessions (`agent:*:explicit:model-run-<uuid>`) are removed after 24 hours when the store is under pressure.
- Archives created because of `maxEntries` can be deleted when the disk budget is exceeded.

What is protected:

- Pinned sessions and active work.
- Sessions you archived yourself, and sessions archived by age.
- Sessions tied to an external chat, such as a DM, group, or thread. They are not removed by the entry cap.

Protected sessions can keep the total above the limits. You can pin top-level sessions,
but not subagent runs or nested children.

Run cleanup by hand:

```bash
openclaw sessions cleanup --dry-run
openclaw sessions cleanup --enforce
```

If the store stays over its disk budget, the log warns you. Raise
`session.maintenance.maxDiskBytes`, or export and delete sessions you do not need.
`session history disk budget deferred until a completed WAL checkpoint is observed`
means that another reader is using the database. OpenClaw tries again later.

In `enforce` mode, the ACPX plugin also deletes records of closed ACPX sessions older
than `pruneAfter`. See
[ACP agents setup](/tools/acp-agents-setup#closed-session-records).

## Inspecting sessions

| Command                    | Shows                                           |
| -------------------------- | ----------------------------------------------- |
| `openclaw status`          | Session store path and recent activity          |
| `openclaw sessions --json` | All sessions (filter with `--active <minutes>`) |
| `/status` in chat          | Context usage, model, and toggles               |
| `/context list`            | What is in the system prompt                    |

For Gateway clients: `sessions.list` with `includeLastMessage` adds `lastMessagePreview` and,
when available, `lastAssistantMessage` with its timestamp.

`sessions.branches.list` can return a retryable `UNAVAILABLE` error after ten seconds. Try
again.

<a id="further-reading" />

## Related

- [Session search](/concepts/session-search) - full-text recall across past transcripts
- [Session Pruning](/concepts/session-pruning) - trimming tool results
- [Compaction](/concepts/compaction) - summarizing long conversations
- [Session Tools](/concepts/session-tool) - agent tools for cross-session work
- [Session Management Deep Dive](/reference/session-management-compaction) - store schema, transcripts, and advanced config
- [Multi-Agent](/concepts/multi-agent) - routing and session isolation across agents
- [Multi-agent sandbox and tools](/tools/multi-agent-sandbox-tools) - per-agent restrictions
- [Command queue](/concepts/queue)
- [Channel routing](/channels/channel-routing) - how inbound messages are routed to sessions
