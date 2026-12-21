---
summary: "Run bounded agent group threads across messaging channels"
read_when:
  - Configuring broadcast groups
  - Configuring bounded agent group threads
  - Debugging multi-agent replies across channels
status: experimental
title: "Broadcast groups"
sidebarTitle: "Broadcast groups"
---

<Note>
**Status:** Experimental. Legacy WhatsApp broadcast arrays remain supported.
</Note>

<a id="overview" />
<a id="use-cases" />

Agent group threads run **multiple agents** on the same inbound message, using the top-level `broadcast` config. Each agent runs in its own session. Use them for a review team where each agent covers one angle, or a support agent paired with a QA reviewer.

## Configuration

### Agent group threads

Use a key in the form `"<channel>:<peerId>"`, such as
`"discord:123456789"`, `"slack:C0123"`, `"telegram:-100123"`, or
`"whatsapp:1203@g.us"`. The value can be an agent ID array or a strict object:

```json5
{
  agents: {
    ownership: "explicit",
    entries: {
      reviewer: {
        name: "Reviewer",
        groupChat: { mentionPatterns: ["@reviewer\\b"] },
      },
      writer: {
        name: "Writer",
        groupChat: { mentionPatterns: ["@writer\\b"] },
      },
    },
  },
  bindings: [{ agentId: "reviewer", match: { channel: "telegram" } }],
  broadcast: {
    "telegram:-100123": {
      agents: ["reviewer", "writer"],
      mentionGating: true,
      maxRounds: 2,
      maxTurns: 4,
    },
  },
}
```

The ordinary channel route still needs an agent; here the binding selects Reviewer. Once the channel config allows the room, `@reviewer @writer Review this draft` starts both participants, and `@writer` starts only Writer.

<a id="fields" />

| Object field    | Default         | Contract                                                                       |
| --------------- | --------------- | ------------------------------------------------------------------------------ |
| `agents`        | Required        | Configured agent IDs; at most 16 participants.                                 |
| `mentionGating` | `true`          | Select explicitly mentioned participants; if none match, select all.           |
| `maxRounds`     | `1`             | Integer from 1 to 4, including the initial round.                              |
| `maxTurns`      | `agents.length` | Integer from 1 to 32; total participant turns started for one inbound message. |

Unknown object fields and unknown agent IDs are rejected. A qualified array such as `"slack:C0123": ["reviewer", "writer"]` uses these defaults. To let every agent run twice, set `maxRounds: 2` and `maxTurns` to twice the participant count.

`maxTurns` counts agent runs, including failed runs and runs that pass. If it is smaller than the participant count, configured order decides who starts. It does not cap physical messages: one turn can send several.

Telegram, Discord, and Slack disable preview and progress drafts for qualified group threads. Final replies, block replies, and message-tool sends still work.

### Mention selection

Only explicit `@`-style matches in the current message select a participant; a name in prose or a bare emoji does not. Patterns resolve from the agent’s `groupChat.mentionPatterns`, then `messages.groupChat.mentionPatterns`, then identity-derived patterns. Give participants distinct patterns.

`mentionGating: false` selects all participants. It does not turn off the channel’s `requireMention` policy, sender allowlists, or command authorization. On Discord, Slack, and Telegram, mentioning any configured participant satisfies the room’s mention gate.

### Bounded follow-up rounds

In a follow-up round, eligible participants are those that gave a final reply in the previous round or were named in a sibling’s final reply. Each receives a digest of sibling finals (4,000 characters per participant, 16,000 combined) and should reply only with something new, otherwise `NO_REPLY`. The thread ends when all pass, a limit is reached, or it is canceled.

Round and budget state is in memory and does not survive a Gateway restart.

### Participant labels

When a qualified entry configures more than one participant, Discord, Slack, and Telegram replies begin with the participant name in bold. WhatsApp replies are not labeled.

### Basic setup

Legacy WhatsApp entries use an unqualified peer ID as the key (a group JID such as `120363403215116621@g.us`, or an E.164 number such as `+15551234567` for DMs) and an array of agent IDs:

```json
{
  "broadcast": {
    "120363403215116621@g.us": ["alfred", "baerbel", "assistant3"]
  }
}
```

Every listed agent processes one turn, with no participant selection or follow-up rounds. A qualified WhatsApp key takes precedence over an unqualified key for the same peer. Unqualified object entries are not supported.

Deleting an agent removes it from broadcast entries. Run `openclaw doctor --fix` to migrate a legacy `agents.list` roster to `agents.entries`.

### Processing strategy

`broadcast.strategy` sets how agents process each round:

| Strategy             | Behavior                                                              |
| -------------------- | --------------------------------------------------------------------- |
| `parallel` (default) | All agents process simultaneously; replies arrive in any order.       |
| `sequential`         | Agents process in array order; each waits for the previous to finish. |

Sequential agents do not see earlier replies from the same round.

<a id="examples" />

### Complete example

```json
{
  "agents": {
    "ownership": "explicit",
    "defaults": {
      "authInheritance": { "agentId": "code-reviewer" },
      "systemAgent": { "agentId": "code-reviewer" }
    },
    "entries": {
      "code-reviewer": {
        "name": "Code Reviewer",
        "workspace": "/path/to/code-reviewer",
        "sandbox": { "mode": "all" },
        "tools": { "allow": ["read", "exec"] }
      },
      "security-auditor": {
        "name": "Security Auditor",
        "workspace": "/path/to/security-auditor",
        "sandbox": { "mode": "all" }
      },
      "docs-generator": {
        "name": "Documentation Generator",
        "workspace": "/path/to/docs-generator",
        "sandbox": { "mode": "all" }
      }
    }
  },
  "bindings": [
    { "agentId": "code-reviewer", "match": { "channel": "whatsapp", "accountId": "*" } }
  ],
  "talk": { "agentId": "code-reviewer" },
  "broadcast": {
    "strategy": "parallel",
    "120363403215116621@g.us": ["code-reviewer", "security-auditor", "docs-generator"]
  }
}
```

<a id="best-practices" />

Give each agent one clear responsibility and only the tools it needs. Keep groups to a handful of agents, and use faster models for simple ones.

### Config schema

<a id="api-reference" />

```typescript
type BroadcastGroupConfig = {
  agents: string[];
  mentionGating?: boolean;
  maxRounds?: number;
  maxTurns?: number;
};

type BroadcastConfig = {
  strategy?: "parallel" | "sequential";
  [key: string]: string[] | BroadcastGroupConfig | "parallel" | "sequential" | undefined;
};
```

## How it works

<a id="message-flow" />
<a id="compatibility" />
<a id="providers" />
<a id="routing" />

1. Channel allowlists, group activation rules, and command authorization apply first.
2. If a configured ACP binding (`bindings[].type="acp"`) matches, only that ACP session runs. ACP bindings are exclusive.
3. Otherwise OpenClaw checks the qualified channel/peer key, then the legacy WhatsApp key. A match takes priority over ordinary route bindings.
4. If no broadcast entry matches, the ordinary route runs.

WhatsApp audio attachments are transcribed once and shared by all agents. If one agent fails, the other agents can still reply.

### Session isolation

<a id="example-isolated-sessions" />

Each agent keeps its own session key (`agent:alfred:whatsapp:group:120363...` vs `agent:baerbel:whatsapp:group:120363...`), conversation history, workspace, sandbox, tool policy, and memory files such as `IDENTITY.md` and `SOUL.md`. Local media resolves with the responding participant's media roots.

On WhatsApp, the recent-message context buffer is shared per peer, so all agents see the same group context.

## Troubleshooting

<AccordionGroup>
  <Accordion title="Agents not responding">
    Check that the agent IDs exist in `agents.entries`, the key matches the room, and the message passed mention and activation rules.

    ```bash
    openclaw logs --follow | grep -Ei 'broadcast|group thread participant'
    ```

    On WhatsApp, OpenClaw logs `Broadcasting message to <n> agents (<strategy>)` before the agents run. If an agent fails, look for `Broadcast agent <id> failed: <error>`.

    For Telegram group threads, search the logs for `Group thread participant <id> failed`. The log entry stores the error text in a separate `error` field.

  </Accordion>
  <Accordion title="Only one agent responding">
    A mention may have selected one participant, `maxTurns` may allow only one run, or the others may have passed. Also check that the peer is in `broadcast`, not only in a route binding, and that no ACP binding matches it.
  </Accordion>
  <Accordion title="Performance issues">
    Reduce the number of agents per group, use lighter models, and check sandbox startup time.
  </Accordion>
</AccordionGroup>

## Limitations

- Follow-up digests contain sibling finals, not full sibling sessions or tool histories.
- Participants share the channel account’s rate limits.
- The Control UI has no team-thread session; each participant keeps its own session.

## Related

- [Channel routing](/channels/channel-routing)
- [Groups](/channels/groups)
- [Multi-agent sandbox tools](/tools/multi-agent-sandbox-tools)
- [Pairing](/channels/pairing)
- [Session management](/concepts/session)
