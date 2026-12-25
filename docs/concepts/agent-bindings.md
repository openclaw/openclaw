---
summary: "Route channel accounts and conversations to the right OpenClaw agent"
title: "Agent bindings"
doc-schema-version: 1
read_when:
  - Routing channel accounts to different agents
  - Sending one conversation to a specialized agent
  - Deciding whether one agent is sufficient
---

An agent binding decides which agent answers a message. Each binding names an `agentId` and matches the channel, account, peer, guild, team, or Discord role that the message came from.

Bindings only pick the agent. They do not create channel accounts or grant access. Pairing, `dmPolicy`, group policy, and allowlists decide who can send messages; configure those separately.

## When to use a binding

With one agent you do not need bindings. Use them to split traffic, for example:

- one channel account per agent
- a support inbox routed to a support workspace
- one direct message or group routed to a specialist
- a guild, team, or Discord role routed differently from the rest of an account

Configure the channel account first, then bind it. A binding pointing at an account the channel never accepts does nothing.

## Route an account to an agent

This example sends the Discord account named `support` to its own agent and workspace, and all other Discord accounts to `main`:

```json5
{
  agents: {
    ownership: "explicit",
    entries: {
      main: {
        workspace: "~/.openclaw/workspace",
      },
      support: {
        workspace: "~/.openclaw/workspace-support",
      },
    },
  },
  bindings: [
    {
      agentId: "support",
      comment: "Route the support bot account to the support agent",
      match: {
        channel: "discord",
        accountId: "support",
      },
    },
    {
      agentId: "main",
      match: {
        channel: "discord",
        accountId: "*",
      },
    },
  ],
}
```

Add bindings for your other channels too. If no binding matches and OpenClaw has no default agent to use, routing fails with `AGENT_SELECTION_REQUIRED`. Add a binding to fix it.

An older config may have `default: true` on one agent. It cannot be combined with `agents.ownership: "explicit"`. Run [`openclaw doctor --fix`](/gateway/doctor/config-migrations) to convert it to explicit bindings.

Binding changes apply without a restart, unless `gateway.reload.mode` is `off`. Check the result:

```bash
openclaw agents list --bindings
openclaw channels status --probe
```

## Match a specific conversation

Add `match.peer` when only one direct message, group, or channel should reach the specialized agent:

```json5
{
  bindings: [
    {
      agentId: "support",
      match: {
        channel: "discord",
        accountId: "default",
        peer: {
          kind: "channel",
          id: "123456789012345678",
        },
      },
    },
  ],
}
```

`peer.kind` accepts `direct`, `group`, or `channel`. Use the channel's stable peer ID, not a display name.

## Match fields and precedence

<a id="common-mistakes" />
<a id="omitting-accountid-to-mean-every-account" />
<a id="binding-to-an-unknown-agent" />
<a id="treating-bindings-as-access-control" />

| Field                | Meaning                                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `agentId`            | Required. An agent in `agents.entries`. An unknown agent fails with `AGENT_SELECTION_REQUIRED`.                    |
| `match.channel`      | Required. The channel.                                                                                             |
| `match.accountId`    | One channel account. If you leave it out, only the channel's default account matches. Use `"*"` for every account. |
| `match.peer`         | One direct message, group, or channel, or a wildcard                                                               |
| `match.guildId`      | A Discord guild                                                                                                    |
| `match.teamId`       | A team, on channels that have them                                                                                 |
| `match.roles`        | Discord role IDs, checked together with the guild                                                                  |
| `session.dmScope`    | Overrides the session scope for matched direct messages                                                            |
| `session.groupScope` | `main` or `per-group`, for matched groups and channels                                                             |

The most specific match wins: a conversation beats a guild or team, which beats an account, which beats a whole channel. If two bindings are equally specific, the first one in the config wins.

Entries with `type: "acp"` are for persistent ACP conversations and need an exact `match.peer.id`. See [ACP agents](/tools/acp-agents).

## Related

- [Multi-agent routing](/concepts/multi-agent)
- [Agent configuration](/gateway/config-agents)
- [Channel routing](/channels/channel-routing)
