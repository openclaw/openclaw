---
summary: "How agents notice that a session they depend on changed, and how they catch up"
read_when:
  - You want agents to notice when humans or other agents change a session behind their back
  - You are debugging state-change notices or session_status changesSince
  - You want to understand how parent agents stay synchronized with child sessions
title: "Session state awareness"
sidebarTitle: "Session state awareness"
---

Several sessions can work on the same problem: a manager with its subagents, a person
who writes directly to a worker session, or two agents that use
[`sessions_send`](/concepts/session-tool). When someone else changes a session that an
agent depends on, OpenClaw tells that agent once. The agent then reads what changed
before it acts.

<a id="watchers" />

## Who gets notices

You do not subscribe to anything. OpenClaw sets this up:

- A parent session watches every subagent and ACP child that it starts.
- With `session.groupScope: "per-group"`, the agent's main session watches its group, room, and channel sessions after a person first writes there.

A notice looks like this:

```
Session "agent:main:subagent:child" changed (other actor). Reconcile before acting: session_status sessionKey "agent:main:subagent:child" changesSince 12.
```

<a id="notices-one-not-many" />

Many changes to one session produce one notice. An agent gets no notice about its own
changes. Notices never appear in the chat.

A notice about a child session can start a turn in the parent after 20 seconds. Group
watchers, and parents that are themselves subagents, read the notice on their next turn.
So does any agent whose notice was pending during a Gateway restart.

Resetting or deleting either session ends the watch. If you change `session.store`,
group notices resume with the next group message.

A new session also puts a one-time note in the main session. `session.notifyOnCreate`
controls it. See
[new-session awareness](/concepts/main-session#what-flows-into-the-main-session).

<a id="the-signal-log" />

## What is recorded

Entries hold metadata and a one-line summary, never message content.

| Kind                   | Recorded when                                      | Sends a notice |
| ---------------------- | -------------------------------------------------- | -------------- |
| `created`              | A session is created by a known creator            | No             |
| `human_direct_message` | A person writes directly to a watched session      | Yes            |
| `upstream_missing`     | The original of an adopted session disappears      | Yes            |
| `goal_changed`         | The session's goal is created, updated, or cleared | Yes            |
| `child_spawned`        | A subagent or ACP child session is created         | No             |
| `run_completed`        | A child run ends successfully                      | No             |
| `run_failed`           | A child run fails, times out, or is canceled       | No             |
| `compacted`            | The session's history is compacted                 | No             |
| `adopted`              | A catalog session is adopted into OpenClaw         | No             |

Each entry names its actor: `human`, `agent`, or `system`. Child-run results reach the
parent through [subagent announcements](/tools/subagents), not through these notices.

## Reconciling

Every session has a `stateVersion`. `session_status` always reports it, and
`sessions_list` shows it once a session has changes. Call `session_status` with
`changesSince: <version>` to read the entries after that version, up to 200:

```json
{
  "stateVersion": 19,
  "stateChanges": {
    "events": [
      {
        "sequence": 14,
        "kind": "human_direct_message",
        "actorType": "human",
        "summary": "human message via telegram"
      },
      { "sequence": 19, "kind": "goal_changed", "actorType": "human", "summary": "goal updated" }
    ],
    "historyGap": false
  }
}
```

`historyGap: true` means that the version is older than the kept history. Read the
whole session again with `sessions_history` and `session_status`.

## Adopted sessions

OpenClaw checks watched Claude, Codex, OpenCode, and Pi sessions that you adopted from
the [session catalog](/plugins/codex-supervision). If you keep working in the original
app, the watcher gets a notice.

If the original is missing in three checks in a row, OpenClaw records
`upstream_missing` and removes the link. Continue the session from the catalog again
to restore it.

Some activity is not detected:

- **OpenCode:** image-only turns, turns with only an `@file` mention, slash commands sent to a subagent, and text that repeats one of the last 50 messages.
- **Claude on a paired node:** more than 50 new items between checks, and deleted sessions.
- **Claude and Pi:** a single entry larger than 1 MiB stops monitoring for that session.
- **Pi sessions in the older format:** resume the session once in Pi, then continue it from the catalog again.
- **All apps:** a message that matches one of the session's last 10 messages from OpenClaw.
- Catalog sessions that you have not adopted.

## Storage and limits

- History is kept for 30 days and up to 50,000 entries.
- Recording is best effort. A failed write is logged and never fails the turn, so do not treat `stateVersion` as a complete audit trail.
- Sessions with a raw key such as `global` send and receive no notices. `changesSince` still works for them.
- Notices work within one Gateway process. Several Gateways that share a database share the log, but not the notices.
- Compaction inside a native harness is not fully recorded.

## Related

- [Session tools](/concepts/session-tool): `sessions_send`, `session_status`, `sessions_list`
- [Sub-agents](/tools/subagents): spawning and completion announcements
- [Heartbeat](/gateway/heartbeat)
- [Session management](/concepts/session)
- [Codex session catalog and supervision](/plugins/codex-supervision)
