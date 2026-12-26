---
summary: "When active memory runs, and which agents, chat types, and conversations are eligible."
read_when:
  - You want to understand the deep-recall flow
  - You are checking whether a conversation is eligible
title: "How active memory works"
---

## How it works

```mermaid
flowchart LR
  U["User message"] --> D["Ordinary memory recall"]
  D -->|strong match| I["Add hidden context"]
  D -->|weak or empty| H["Does the message ask about the past?"]
  H -->|no| M["Main reply"]
  H -->|yes| R["Active memory search"]
  R -->|nothing useful| M
  R -->|relevant summary| I
  I --> M
```

A recall sub-agent searches memory using only the configured
[memory tools](/concepts/active-memory/memory-tools#memory-tools). It returns a
short summary, or nothing when the match is weak. If recall fails, the main
reply still goes out.

| Surface                                      | Runs active memory?                                      |
| -------------------------------------------- | -------------------------------------------------------- |
| Control UI and web chat, persistent sessions | Yes, when either activation path targets the agent       |
| Other interactive channel conversations      | Yes, when either activation path allows the conversation |
| Headless one-shot runs                       | No                                                       |
| Heartbeat and background runs                | No                                                       |
| Internal `agent-command` runs                | No                                                       |
| Sub-agents, and messages from other sessions | No                                                       |

## When it runs

There are two ways to target a conversation:

1. **[Remember across conversations](/concepts/active-memory/enabling#remember-across-conversations)**
   covers agents with `memory.search.rememberAcrossConversations` on, in private
   direct or persistent private UI conversations only.
2. **Advanced Active Memory** covers agent IDs listed in
   `plugins.entries.active-memory.config.agents`, limited by the chat type and
   chat ID settings below.

Both need the plugin enabled. `/active-memory off` pauses both for the current
conversation.

`config.mode` sets when recall runs in a targeted conversation:

| Mode       | Behavior                                                                                        |
| ---------- | ----------------------------------------------------------------------------------------------- |
| `escalate` | Default. Run only when the message asks about the past and ordinary recall has no strong match. |
| `always`   | Run on every eligible turn. This delays every reply.                                            |
| `off`      | Never run. Ordinary trigger-based recall still works.                                           |

### Session types

`config.allowedChatTypes` sets which conversations may use advanced Active
Memory. The default is `["direct"]`. Valid values are `direct`, `group`,
`channel`, and `explicit` (sessions with an explicit ID, such as
`agent:main:explicit:portal-123`).

```json5
allowedChatTypes: ["direct", "group"]
```

Allowing groups or channels here does not extend Remember across conversations,
which is always private-only.

To limit recall to certain conversations, add chat IDs:

- `allowedChatIds`: when not empty, recall runs only in these conversations.
  This applies to **every** allowed chat type, so include your direct-message
  peer IDs if you still want recall there.
- `deniedChatIds`: recall never runs in these conversations. This always wins.

```json5
allowedChatTypes: ["direct", "group"],
allowedChatIds: ["agent:main:main", "ou_operator_open_id", "oc_small_ops_group"],
deniedChatIds: ["oc_large_public_group"]
```

Use the channel's own conversation ID, such as a Telegram chat ID, a Slack
channel ID, or a Feishu `chat_id` or `open_id`. Matching ignores case. If
`allowedChatIds` is set and OpenClaw cannot find the conversation's ID, recall
does not run.

Use bare IDs for Telegram: neither list strips a `telegram:` or
`telegram:group:` prefix. For forums, either list accepts a group ID such as
`-1001234567890` (the group and all its topics, including future topics) or
an exact topic ID such as `-1001234567890:topic:42` (only that topic).
You can allow a group and deny individual topics. Allowing a topic does not
override a denial of its group. In a Telegram DM, allowing or denying user `123`
or a linked peer ID also covers that peer's topics. To allow just one DM
topic, list its exact ID (for example, `123:topic:42`).

For WebChat, use the exact session key, shown as **Key** in the Control UI's
session details. `agent:main:main` is the default Home chat for `main`. Add each
dashboard chat's full `agent:main:dashboard:<id>` key separately. The name
`webchat` does not match all WebChat chats.
