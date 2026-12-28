---
summary: "When OpenClaw shows typing indicators and how to tune them"
read_when:
  - Changing typing indicator behavior or defaults
title: "Typing indicators"
---

OpenClaw shows a typing indicator in the chat channel while a run is active.

| Key                                     | Default                           | Controls                                     |
| --------------------------------------- | --------------------------------- | -------------------------------------------- |
| `agents.defaults.typingMode`            | unset (see [Defaults](#defaults)) | When typing starts.                          |
| `agents.entries.*.typingMode`           | inherits the default              | When typing starts, for one agent.           |
| `agents.defaults.typingIntervalSeconds` | `6`                               | How often typing refreshes, for every agent. |

## Defaults

When `agents.defaults.typingMode` is **unset**:

- **Direct chats**: typing starts immediately.
- **Group chats with a mention**: typing starts immediately.
- **Group chats without a mention**: typing starts when the run starts executing work or produces message text.
- **Message-tool-only replies**: typing starts immediately, even in a group chat without a mention.
- **Session events**: background events show no typing. A channel request that resumes after a Gateway restart does.
- **Automatic transcript follow-ups**, including Goal continuations: typing waits for visible reply text, even with `instant` or `thinking` configured.

## Modes

Set `agents.defaults.typingMode` to one of:

- `never` - no typing indicator.
- `instant` - start as soon as the model runs, even if the run ends in a silent reply.
- `thinking` - start on the first streamed reasoning, or when the run starts executing work.
- `message` - start on the first visible reply text, or when the run starts executing work. Silent replies such as `NO_REPLY` do not count as text.

## Configuration

Set the default for all agents:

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

Override it for one agent:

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

<a id="notes" />

## Typing while subagents work

On Telegram and Discord, typing continues in the same chat or thread while the agent waits for spawned subagents that owe a visible reply. It stops when the last one ends, when the session is reset or deleted, or at the agent timeout. Quiet and collect subagents do not show typing. After a Gateway restart, typing resumes only at the next spawn, yield, or steer.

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
