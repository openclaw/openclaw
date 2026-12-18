---
summary: "When OpenClaw shows typing indicators and how to tune them"
read_when:
  - Changing typing indicator behavior or defaults
title: "Typing indicators"
---

Typing indicators are sent to the chat channel while a run is active. Use `agents.defaults.typingMode` to control **when** typing starts and `typingIntervalSeconds` to control **how often** it refreshes (keepalive cadence, default 6 seconds).

## Defaults

When `agents.defaults.typingMode` is **unset**:

- **Direct chats**: typing starts immediately once the model loop begins.
- **Group chats with a mention**: typing starts immediately.
- **Group chats without a mention**: typing starts when the admitted run has user-visible activity, such as harness execution activity or message text.
- **Message-tool-only replies**: typing starts immediately, even in a group chat without a mention, so members can see the agent working when no automatic final reply is posted. This takes precedence over the group rules above; an explicit `typingMode` still wins over it.
- **Session events**: background events suppress typing. When an interrupted channel request resumes after a Gateway restart, OpenClaw sends a brief notice to the recovery destination and shows typing on supported channels unless typing is disabled.
- **Automatic transcript follow-ups**, including Goal continuations: typing waits for visible reply text, even with `instant` or `thinking` configured, and this overrides the message-tool-only rule above. Tool and execution activity keep typing alive after that text but do not start it. `never` remains disabled.

## Modes

Set `agents.defaults.typingMode` to one of:

- `never` - no typing indicator, ever.
- `instant` - start typing **as soon as the model loop begins**, even if the run later returns only the silent reply token.
- `thinking` - start typing on the **first reasoning delta**, or on active harness execution after the turn is accepted.
- `message` - start typing on the **first user-visible reply activity**, such as active harness execution or a non-silent text delta. Silent reply tokens such as `NO_REPLY` do not count as text activity.

Order of "how early it fires": `never` -> `message`/`thinking` -> `instant`.

## Configuration

Set the agent-level default:

```json5
{
  agents: {
    defaults: {
      typingMode: "thinking",
      typingIntervalSeconds: 6,
    },
  },
}
```

Override the policy for one agent:

```json5
{
  agents: {
    entries: {
      support: {
        typingMode: "message",
      },
    },
  },
}
```

## Notes

- `message` mode does not start from silent reply tokens, but active execution can still show typing before any assistant text is available.
- `thinking` still reacts to streamed reasoning (`reasoningLevel: "stream"`), and can also start from active execution before reasoning deltas arrive.
- Migrated heartbeat monitors use ordinary automation delivery. They no longer have a separate heartbeat typing policy or target.
- Telegram and Discord also show typing while a requester waits on detached children that owe a visible completion, using the originating account, chat, and thread or topic. The wait starts when a child is spawned, when the requester yields or gets an `already_pending` result for running children, and when `sessions_send` steers an existing worker into the current turn. One keepalive covers every waited child on the same chat. Typing stops when the last waited child ends (done, failed, killed, or timed out), when the requester is reset, deleted, or rebound to another route, when the Gateway shuts down, or at the agent timeout; the settle turn then shows its own typing. Quiet and collect children do not start typing. The wait lives in Gateway memory: after a Gateway restart it resumes only at the next spawn, yield, or steer.
- A single failed typing call does not end detached typing; it stops after five failures in a row. The next spawn, yield, or steer starts it again while children are still running. Stopping typing on purpose is not logged as a failure.
- `agents.defaults.typingIntervalSeconds` controls the **refresh cadence** for every agent, not the start time. Default: 6 seconds.

## Related

<CardGroup cols={2}>
  <Card title="Presence" href="/concepts/presence" icon="signal">
    How the Gateway tracks connected clients for the Control UI Devices page and macOS Instances tab.
  </Card>
  <Card title="Streaming and chunking" href="/concepts/streaming" icon="bars-staggered">
    Outbound streaming behavior, chunk boundaries, and channel-specific delivery.
  </Card>
  <Card title="Heartbeat migration" href="/gateway/heartbeat" icon="heart-pulse">
    Move periodic monitors to editable automation jobs with their own delivery policy.
  </Card>
  <Card title="Groups" href="/channels/groups" icon="users">
    Group chat behavior and mention gating across group-capable channels.
  </Card>
</CardGroup>
