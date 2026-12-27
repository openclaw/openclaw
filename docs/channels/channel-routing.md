---
summary: "How OpenClaw picks an agent and session for each inbound message, and how replies route back"
read_when:
  - Changing channel routing or inbox behavior
title: "Channel routing"
---

# Channels & routing

OpenClaw sends replies **back to the channel where a message came from**. The model
does not choose a channel; your configuration does. By default, direct messages from
every channel share the agent's [main session](/concepts/main-session).

## Key terms

- **Channel**: a channel plugin such as `discord`, `googlechat`, `imessage`, `irc`, `line`, `signal`, `slack`, `telegram`, or `whatsapp`. `webchat` is the internal WebChat UI channel and cannot be an outbound target.
- **AccountId**: one account on a channel, when supported. `channels.<channel>.defaultAccount` sets the account used when an outbound message names none. See the [shared account schema](/gateway/config-channels/shared-policies#multi-account-all-channels).
- **AgentId**: an agent with its own workspace and session store.
- **SessionKey**: identifies one conversation's context.

## Outbound target prefixes

Outbound targets may include a provider prefix, such as `telegram:123` or `tg:123`. The prefix selects the channel only when the channel is `last` or not set. With an explicit channel, the prefix must match it; WhatsApp delivery to `telegram:123` fails.

Prefixes such as `channel:<id>`, `user:<id>`, `room:<id>`, `thread:<id>`, `imessage:<handle>`, and `sms:<number>` do not select a channel.

## Session key shapes (examples)

Direct messages collapse to the agent's **main** session by default:

- `agent:<agentId>:main` (for example: `agent:main:main`)

`session.dmScope` controls this: `main` (default) shares one main session, while
`per-peer`, `per-channel-peer`, and `per-account-channel-peer` keep DMs in separate
sessions. Override it for matched peers with `bindings[].session.dmScope`.

Even when external DMs share the main session, sandbox and tool policy treat them as
channel messages, not as local main-session runs.

With the default `session.groupScope: "per-group"`, groups and channels remain
isolated per channel:

- Groups: `agent:<agentId>:<channel>:group:<id>`
- Channels/rooms: `agent:<agentId>:<channel>:channel:<id>`

Set `session.groupScope: "main"` to put all groups and channels in the agent's main
session, or `bindings[].session.groupScope` for selected rooms. The binding wins.
Mention gating and replies still use the original group or channel.

Threads:

- Slack/Discord threads append `:thread:<threadId>` to the base key.
- Telegram forum topics embed `:topic:<topicId>` in the group key.

Examples:

- `agent:main:telegram:group:-1001234567890:topic:42`
- `agent:main:discord:channel:123456:thread:987654`

## Main DM route pinning

When `session.dmScope` is `main`, a DM from someone else could redirect replies and
reminders that belong to you. OpenClaw prevents this when `allowFrom` has exactly one
concrete sender (no wildcard; paired senders do not count). It still answers other
senders, but main-session reminders keep going to the current route.

If the route already points at another sender, send the bot a new DM to reset it.
Some channels, such as WhatsApp and IRC, do not have this protection, so a DM from
someone else can still move the route.

<a id="guarded-inbound-recording" />

Channel plugin authors: record an inbound session with `createIfMissing: false` to
update an existing session without creating a new one.

## Routing rules (how an agent is chosen)

Ordinary routing picks **one agent** for each inbound message:

1. **Exact peer match** (`bindings` with `peer.kind` + `peer.id`).
2. **Parent peer match** (thread inheritance).
3. **Peer wildcard match** (`peer.id: "*"` for a peer kind).
4. **Guild + roles match** (Discord) via `guildId` + `roles`.
5. **Guild match** (Discord) via `guildId`.
6. **Team match** (Slack) via `teamId`.
7. **Account match** (`accountId` on the channel).
8. **Channel match** (any account on that channel, `accountId: "*"`).
9. **Fallback owner**: the only configured agent, or a retained legacy owner. With several agents and no owner, a matching binding is required.

Run `openclaw doctor --fix` to migrate legacy default markers. A new configuration without agents gets a single `main` agent.

When a binding includes multiple match fields (`peer`, `guildId`, `teamId`, `roles`), **all of them must match**. The matched agent determines which workspace and session store are used.

## Broadcast groups (run multiple agents)

Use the top-level `broadcast` config to run several agents on one inbound message.
Each agent gets its own session:

```json5
{
  broadcast: {
    strategy: "parallel",
    "telegram:-100123": {
      agents: ["reviewer", "writer"],
      maxRounds: 2,
      maxTurns: 4,
    },
    "slack:C0123": ["support", "reviewer"],
    "120363403215116621@g.us": ["alfred", "baerbel"],
  },
}
```

See [Broadcast groups](/channels/broadcast-groups) for mention selection, limits, and
participant labels.

## Config overview

- `agents.entries`: named agent definitions (workspace, model, etc.).
- `bindings`: map inbound channels/accounts/peers to agents.

Example:

```json5
{
  agents: {
    entries: {
      support: {
        name: "Support",
        workspace: "~/.openclaw/workspace-support",
      },
    },
  },
  bindings: [
    { match: { channel: "slack", teamId: "T123" }, agentId: "support" },
    {
      match: { channel: "slack", peer: { kind: "channel", id: "C0123TEAM" } },
      agentId: "support",
      session: { groupScope: "main" },
    },
  ],
}
```

## Session storage

Sessions and transcripts live in each agent's SQLite database under the state
directory (default `~/.openclaw`):

- `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite`

Older installs may have transcript JSONL files and a `sessions.json` file under
`~/.openclaw/agents/<agentId>/sessions/`. If the Gateway finds
that old store, it does not become ready and prints the Doctor command to run. To
import the history, stop the Gateway, back up its state, and run `openclaw doctor --fix`. To inspect first, run
`openclaw doctor --session-sqlite inspect --session-sqlite-all-agents`; see
[Doctor](/cli/doctor#session-sqlite-migration).

`session.store` supports `{agentId}` templating. A legacy store path selects its
corresponding SQLite database.

## WebChat behavior

WebChat attaches to the **selected agent** and defaults to its main session, so you
can see that agent's conversations from every channel in one place. Replies to a
WebChat message stay in WebChat unless you select an external route.

An outbound `send` request can set `sessionKey` to copy delivered output into a
different transcript. This does not change where that session's replies go.

## Reply context

When someone replies to a message, the agent sees the quoted text as a
`[Replying to ...]` block. `ReplyToId`, `ReplyToBody`, and `ReplyToSender` are set when
available.

## Related

- [Groups](/channels/groups)
- [Broadcast groups](/channels/broadcast-groups)
- [Pairing](/channels/pairing)
- [Multi-agent routing](/concepts/multi-agent)
- [Agent bindings](/concepts/agent-bindings)
