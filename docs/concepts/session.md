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

## Automatic session names

OpenClaw names new Dashboard chats in the background. If you send only links,
or fewer than four words without a link, it waits for the first turn to finish
and uses the start of the reply for context. Text with a link starts naming
immediately.

In Dashboard chats and Telegram DM topics with automatic labels, OpenClaw
compares the name with the opening task and six follow-up messages once.
It keeps a fitting name verbatim. If the subject changes, it can replace
even a name you chose. For this comparison it saves up to 1,000 characters
of each of those seven approved inputs.

Reset keeps the name. The first ordinary message after reset triggers a new
comparison. Commands such as `/model` do not count. If you rename the chat or
reset it again during a comparison, the pending result is discarded.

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
