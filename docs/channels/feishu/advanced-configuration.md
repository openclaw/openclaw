---
summary: "Feishu multi-account setup, message limits, streaming, workspace tools, ACP sessions, and multi-agent routing"
read_when:
  - Running more than one Feishu bot from one Gateway
  - Tuning streaming card replies or message chunking
  - Enabling the Feishu doc, wiki, drive, or Bitable tools
  - Routing Feishu DMs or groups to different agents
title: "Feishu advanced configuration"
sidebarTitle: "Advanced configuration"
---

Optional Feishu settings beyond the basic setup.

## Advanced configuration

### Multiple accounts

```json5
{
  channels: {
    feishu: {
      defaultAccount: "main",
      accounts: {
        main: {
          appId: "cli_xxx",
          appSecret: "xxx",
          name: "Primary bot",
          tts: {
            providers: {
              openai: { voice: "shimmer" },
            },
          },
        },
        backup: {
          appId: "cli_yyy",
          appSecret: "yyy",
          name: "Backup bot",
          enabled: false,
        },
      },
    },
  },
}
```

`defaultAccount` controls which account is used when outbound APIs do not specify an `accountId`. Account entries inherit top-level settings; most top-level keys can be overridden per account.

Group tool restrictions resolve in this order:

1. `tools` on the matching `accounts.<id>.groups` topic or group entry, then on that account's `"*"` entry.
2. `tools` on the matching top-level `groups` entry.

An explicit empty policy (`tools: {}`) stops the account's `"*"` settings from applying and adds no restriction. Global and agent tool policies still apply.

`accounts.<id>.tts` has the same shape as `tts` and merges over it, so each bot can override only its voice, model, persona, or auto mode.

### Message limits

- `textChunkLimit` - outbound text chunk size (default: `4000` chars)
- `streaming.chunkMode` - `"length"` (default) splits at the limit; `"newline"` prefers newline boundaries
- `mediaMaxMb` - media upload/download limit (default: `30` MB)

Messages are also split to fit Feishu's 30 KB limit, so chunks may be shorter than
`textChunkLimit`. Long media captions are sent before the attachment.

### Streaming

By default, the bot streams its reply into an interactive card and updates the card as it generates text. If Feishu rejects the finished card, OpenClaw sends the full answer as a separate message.

```json5
{
  channels: {
    feishu: {
      streaming: {
        mode: "partial", // streaming card output (default: "partial")
        block: { enabled: true }, // opt into completed-block streaming
      },
    },
  },
}
```

- `streaming.mode: "off"` sends only the completed reply.
- `renderMode: "raw"` sends plain text instead of cards, which also disables streaming cards.
- `streaming.block.enabled` (default `false`) sends completed blocks before the final reply.

If you still have a boolean `streaming` value or flat `blockStreaming`, `blockStreamingCoalesce`, or `chunkMode` keys, run `openclaw doctor --fix`.

Command buttons and HTTP(S) links are sent as native cards, even with streaming off. Unsupported controls, and cards over Feishu's size limits, are sent as readable text.

### Quota optimization

Reduce the number of Feishu/Lark API calls with two optional flags:

- `typingIndicator` (default `true`): set `false` to skip typing reaction calls
- `resolveSenderNames` (default `true`): set `false` to skip sender profile lookups

```json5
{
  channels: {
    feishu: {
      typingIndicator: false,
      resolveSenderNames: false,
    },
  },
}
```

### Acknowledgment reactions

Feishu can react to an incoming message as soon as the bot accepts it, before the reply starts. Set the reaction to a Feishu [emoji_type](https://open.feishu.cn/document/server-docs/im-v1/message-reaction/emojis-introduce) name such as `OK` or `THUMBSUP`; Unicode emoji are not valid Feishu reactions.

```json5
{
  messages: {
    ackReactionScope: "group-mentions", // default
  },
  channels: {
    feishu: {
      ackReaction: "OK",
      accounts: {
        support: { ackReaction: "THUMBSUP" }, // per-account override
      },
    },
  },
}
```

- Resolution follows the [shared order](/gateway/config-agents/messages-and-talk#ack-reaction): account, channel, then `messages.ackReaction`. Feishu sends nothing when the resolved value is not an emoji_type name, so the `"👀"` default and Unicode `identity.emoji` values leave Feishu silent. Set `""` on the channel or account to opt out of a global value.
- `messages.ackReactionScope` selects which messages receive it. The default `group-mentions` acknowledges group messages that mention the bot; use `direct`, `group-all`, or `all` to widen it, or `off` to disable.
- In topics and reply threads, the reaction goes on the message that triggered the turn. Reaction notifications and card actions are not acknowledged.
- The reaction stays on the message after the reply. It is separate from the temporary `typingIndicator` reaction, so use a different emoji_type than `Typing`.
- A failed reaction is logged and never delays the reply. `actions.reactions` controls only the agent's reaction tool.

### Group session scope and topic threads

`channels.feishu.groupSessionScope` (top-level, per account, or per group) controls how group messages map to agent sessions:

| Value                  | Session                                                          |
| ---------------------- | ---------------------------------------------------------------- |
| `"group"` (default)    | One session per group chat                                       |
| `"group_sender"`       | One session per (group + sender)                                 |
| `"group_topic"`        | One session per topic thread; falls back to the group session    |
| `"group_topic_sender"` | One session per (topic + sender); falls back to (group + sender) |

Set `replyInThread: "enabled"` (top-level or per group) to make bot replies create or continue a Feishu topic thread instead of replying inline. `topicSessionMode` is deprecated; use `groupSessionScope`.

### Feishu workspace tools

The plugin ships agent tools for Feishu documents, chats, knowledge base, cloud storage, permissions, and Bitable, plus matching skills (`feishu-doc`, `feishu-drive`, `feishu-perm`, `feishu-wiki`). Tool families are gated by `channels.feishu.tools`:

| Key             | Tools                                         | Default             |
| --------------- | --------------------------------------------- | ------------------- |
| `tools.doc`     | `feishu_doc` document operations              | `true`              |
| `tools.chat`    | `feishu_chat` chat info + member queries      | `true`              |
| `tools.wiki`    | `feishu_wiki` knowledge base (requires `doc`) | `true`              |
| `tools.drive`   | `feishu_drive` cloud storage                  | `true`              |
| `tools.perm`    | `feishu_perm` permission management           | `false` (sensitive) |
| `tools.scopes`  | `feishu_app_scopes` app scope diagnostics     | `true`              |
| `tools.bitable` | `feishu_bitable_*` Bitable/Base operations    | `true`              |

Per-account gates live under `accounts.<id>.tools`.

Changes to these gates apply to new agent turns without a Gateway restart.

- **Bitable:** use the application token from a `/base/` URL or a returned `app_token`, not the node token in a `/wiki/` URL. If creation returns an `app_token` without a `table_id`, the application exists; do not create another one. If a lookup reports `tables_error`, retry it or use a known table ID.
- **Documents:** `feishu_doc` creates title-only documents, and a `create` request with `content` fails. To add Markdown, pass the returned `document_id` as `doc_token` in a separate `write` action.
- **Drive:** `feishu_drive info` outside the root directory needs the `drive:drive.metadata:readonly` or `drive:drive` scope. With only `drive:drive:readonly`, it covers the root directory.

### ACP sessions

Feishu/Lark supports ACP in DMs and group threads. Send `/acp ...` commands as plain text messages.

#### Persistent ACP binding

```json5
{
  agents: {
    entries: {
      codex: {
        runtime: {
          type: "acp",
          acp: {
            agent: "codex",
            backend: "acpx",
            mode: "persistent",
            cwd: "/workspace/openclaw",
          },
        },
      },
    },
  },
  bindings: [
    {
      type: "acp",
      agentId: "codex",
      match: {
        channel: "feishu",
        accountId: "default",
        peer: { kind: "direct", id: "ou_1234567890" },
      },
    },
    {
      type: "acp",
      agentId: "codex",
      match: {
        channel: "feishu",
        accountId: "default",
        peer: { kind: "group", id: "oc_group_chat:topic:om_topic_root" },
      },
      acp: { label: "codex-feishu-topic" },
    },
  ],
}
```

#### Spawn ACP from chat

In a Feishu/Lark DM or thread:

```text
/acp spawn codex --thread here
```

`--thread here` works for DMs and Feishu/Lark thread messages. Follow-up messages in the bound conversation route directly to that ACP session.

### Multi-agent routing

Use `bindings` to route Feishu/Lark DMs or groups to different agents.

```json5
{
  agents: {
    ownership: "explicit",
    defaults: {
      systemAgent: { agentId: "main" },
    },
    entries: {
      main: { workspace: "~/.openclaw/workspace" },
      "agent-a": { workspace: "/home/user/agent-a" },
      "agent-b": { workspace: "/home/user/agent-b" },
    },
  },
  bindings: [
    {
      agentId: "agent-a",
      match: {
        channel: "feishu",
        peer: { kind: "direct", id: "ou_xxx" },
      },
    },
    {
      agentId: "agent-b",
      match: {
        channel: "feishu",
        peer: { kind: "group", id: "oc_zzz" },
      },
    },
    { agentId: "main", match: { channel: "feishu", accountId: "*" } },
  ],
  talk: { agentId: "main" },
}
```

Routing fields:

- `match.channel`: `"feishu"`
- `match.peer.kind`: `"direct"` (DM) or `"group"` (group chat)
- `match.peer.id`: user Open ID (`ou_xxx`) or group ID (`oc_xxx`)

See [Get group/user IDs](/channels/feishu/access-control#get-groupuser-ids) for lookup tips.
