---
summary: "Session routing, reply threading, ACP bindings, and room history context"
read_when:
  - Choosing how Matrix DM rooms map to OpenClaw sessions
  - Binding a Matrix thread to an ACP session
title: "Matrix threads and sessions"
sidebarTitle: "Threads and sessions"
---

## Threads

Two settings control how threads and sessions work:

### Session routing (`sessionScope`)

`dm.sessionScope` decides how Matrix DM rooms map to OpenClaw sessions:

- `"per-user"` (default): all DM rooms with the same routed peer share one session.
- `"per-room"`: each Matrix DM room gets its own session key, even for the same peer.

A room or thread bound to a session keeps that session, whatever `sessionScope` says.

`openclaw agent --channel matrix --to '!room:server' --message "Status update" --deliver` runs in that room's session. With `"per-user"`, this needs a running Gateway and a room with at least three joined members, including the bot. OpenClaw refuses the delivery if replies in the room go to another session because of a binding, another agent, or `threadReplies`. For a DM, use the user ID (`@user:server`) as the target instead. For any other refused room, pass `--session-key`.

### Reply threading (`threadReplies`)

`threadReplies` decides where the bot posts its reply:

- `"off"`: replies are top-level. Inbound threaded messages stay on the parent session.
- `"inbound"`: reply inside a thread only when the inbound message was already in that thread.
- `"always"`: reply inside a thread rooted at the triggering message; each thread gets its own session.

`dm.threadReplies` overrides this for DMs only - for example, keep room threads isolated while keeping DMs flat.

### Mentions in bot-created threads

Set `channels.matrix.requireMentionInBotThreads: false` to accept unmentioned
follow-ups in native Matrix threads rooted in an event sent by the receiving
bot. Set it to `true` to require mentions in those threads even when the room
uses `requireMention: false` or `autoReply: true`. If you omit it, the room's
mention setting applies.

The setting is also available under `accounts.<id>` and each `groups` or `rooms`
entry. Room entries override the account value. As with other Matrix room
settings, an exact room entry replaces the wildcard entry; omitted fields in
an exact entry fall back to the account, not the wildcard.

Only native Matrix threads count, not ordinary replies to a bot message. Room access,
sender restrictions, and `allowBots: "mentions"` still apply.

### Thread inheritance and slash commands

- Inbound threaded messages include the thread root message as extra agent context.
- Thread sessions start isolated: the room transcript is not copied into a new thread's first prompt.
- Message-tool sends auto-inherit the current Matrix thread when targeting the same room (or the same DM user target), unless an explicit `threadId` is provided.
- `/session unbind`, `/agents`, `/session idle`, `/session max-age`, and thread-bound `/acp spawn` all work in Matrix rooms and DMs.
- `/acp spawn --thread auto` creates a new Matrix thread when `threadBindings.spawnSessions` is enabled.
- Running `/acp spawn --thread here` inside an existing Matrix thread binds that thread in place.

If two DM rooms share one session, OpenClaw posts one notice that suggests `dm.sessionScope: "per-room"`. It appears only when thread bindings are enabled.

## ACP conversation bindings

You can connect a Matrix DM, room, or thread to an ACP session:

- `/acp spawn codex --bind here` sends all later messages in the current DM, room, or thread to that ACP session.
- `/new` and `/reset` reset the ACP session and keep the binding.
- `/acp close` closes the ACP session and removes the binding.

`--bind here` does not create a new thread. To create or bind a thread, use `/acp spawn --thread auto|here`, which needs `threadBindings.spawnSessions`.

### Thread binding config

Matrix inherits global defaults from `session.threadBindings` and supports per-channel overrides:

- `threadBindings.enabled`
- `threadBindings.idleHours`
- `threadBindings.maxAgeHours`
- `threadBindings.spawnSessions`: on by default. `false` stops subagents and ACP sessions from creating or binding threads.
- `threadBindings.defaultSpawnContext`: `"isolated"` starts subagent threads without a copy of the parent conversation.

`openclaw doctor --fix` converts the deprecated `spawnSubagentSessions` and `spawnAcpSessions` keys.

## History context

`channels.matrix.historyLimit` sets how many recent room messages the agent sees when it is triggered. Only messages that have not yet been part of a reply are included. It falls back to `messages.groupChat.historyLimit`, then `0` (off). DMs use normal session history instead.
