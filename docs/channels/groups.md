---
summary: "Group chat behavior across surfaces (Discord/iMessage/Matrix/Microsoft Teams/QQBot/Signal/Slack/Telegram/WhatsApp/Zalo)"
read_when:
  - Changing group chat behavior or mention gating
  - Scoping mentionPatterns to specific group conversations
title: "Groups"
sidebarTitle: "Groups"
---

Group access and mention rules shared by all group-capable channels. Channel pages document ID formats, config paths, and exceptions. For DMs, see [DM policies](/channels/pairing#dm-policies).

<a id="beginner-intro-2-minutes" />

By default:

- Groups are restricted (`groupPolicy: "allowlist"`); senders are blocked until allowlisted.
- Replies require a mention unless you disable mention gating for a group.
- Final reply text posts to the room automatically (`visibleReplies: "automatic"`).

A group message is checked in this order:

1. `groupPolicy` (open/disabled/allowlist).
2. Group allowlists (`*.groups`, `*.groupAllowFrom`, or the channel-specific allowlist).
3. Mention gating (`requireMention`, `/activation`). An unmentioned message is stored for context only.

| Goal                                         | What to set                                                                            |
| -------------------------------------------- | -------------------------------------------------------------------------------------- |
| Allow all groups but only reply on @mentions | `groups: { "*": { requireMention: true } }`                                            |
| Disable all group replies                    | `groupPolicy: "disabled"`                                                              |
| Only specific groups                         | `groups: { "<group-id>": { ... } }` (no `"*"` key)                                     |
| Only you can trigger in groups               | `groupPolicy: "allowlist"`, `groupAllowFrom: ["+1555..."]`                             |
| Reuse one trusted sender set across channels | `groupAllowFrom: ["accessGroup:operators"]` ([Access groups](/channels/access-groups)) |

## Bot-created threads

`requireMentionInBotThreads` overrides mention gating only in a thread or topic created by the receiving bot:

- `false` accepts unmentioned follow-ups there.
- `true` requires a mention there, even when the room accepts all messages. Replies, quotes, and past bot participation do not satisfy it; native mentions, mention patterns, and authorized commands do.
- Omitted keeps the channel's existing mention and implicit-reply behavior.

```json5
{
  channels: {
    discord: {
      intents: { messageContent: true },
      guilds: {
        "123456789012345678": {
          requireMention: true,
          requireMentionInBotThreads: false,
        },
      },
    },
    slack: {
      requireMention: true,
      requireMentionInBotThreads: false,
    },
  },
}
```

| Channel         | Configuration scopes                                                             |
| --------------- | -------------------------------------------------------------------------------- |
| Buzz            | Group                                                                            |
| ClickClack      | Account, group                                                                   |
| Discord         | Guild, channel ([example](/channels/discord/access-control#bot-created-threads)) |
| Feishu          | Account, group                                                                   |
| iMessage        | Group                                                                            |
| Matrix          | Account, room                                                                    |
| Mattermost      | Account, group                                                                   |
| Microsoft Teams | Global, team, channel                                                            |
| Slack           | Account, channel ([example](/channels/slack/access-control#bot-created-threads)) |
| Telegram        | Group, topic                                                                     |
| Tlon            | Account, channel authorization rule                                              |

Account-scoped settings go under `accounts.<id>` where supported. If OpenClaw cannot verify who created a thread, ordinary mention rules apply. Replying in someone else's thread does not make the bot its creator. Sender, channel, and bot-access restrictions still apply.

Changes to mention rules or sender allowlists apply to new messages, not to turns that already started.

The channel must deliver unmentioned messages:

- Discord needs [Message Content Intent](/channels/discord/setup#quick-setup) in both the Developer Portal and the OpenClaw account configuration.
- Microsoft Teams needs the [`ChannelMessage.Read.Group` RSC permission](/channels/msteams/access-control#mentions-in-bot-created-threads).
- Slack needs channel membership and the matching [`message.channels` or `message.groups` event subscription](/channels/slack/manifest-and-scopes#manifest-and-scope-checklist).
- Telegram needs [privacy mode disabled or group-admin status](/channels/telegram/setup#privacy-mode-and-group-visibility).

Google Chat and channels without native threads do not support this option. External plugins implement the shared [thread mention policy](/plugins/sdk-channel-plugins/mention-policy).

## Visible replies

`messages.groupChat.visibleReplies` controls how answers reach group/channel rooms:

| Value                   | Behavior                                                                                                                                 |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `"automatic"` (default) | Final assistant text posts to the room. The agent can still use `message(action=send)` for attachments.                                  |
| `"message_tool"`        | Visible answers must go through `message(action=send)`. Use it only with models that reliably use tools; other final text stays private. |

`messages.visibleReplies: "message_tool"` applies the same rule to every source chat; the `groupChat` key is more specific for rooms.

```json5
{
  messages: {
    groupChat: {
      visibleReplies: "message_tool",
    },
  },
}
```

- If the message tool is unavailable under the active tool policy, OpenClaw falls back to automatic replies. `openclaw doctor` warns about this mismatch.
- Native slash commands and authorized text `/...` commands always reply visibly. Unauthorized text `/...` turns in groups stay message-tool-only.
- A token-only `NO_REPLY` ends a turn silently in either mode and discards unsent text. `agents.defaults.silentReply.group: "allow"` or `surfaces.<id>.silentReply.group` makes replies to unaddressed requests optional. The legacy `HEARTBEAT_OK` marker does not request silence; replace it with `NO_REPLY` in workspace instructions. See [Silent replies](/concepts/messages#silent-replies).
- Failed replies use generic copy. Set `messages.providerErrorDetails.group: true` to add a short, redacted `Error details:` line. The older key `messages.groupChat.providerErrorDetails` still works.
- `/verbose on` (or `/verbose full`) shows tool and progress summaries for the current session; `/verbose off` hides them again.
- `messages` config changes apply without a restart unless `gateway.reload.mode` is `"off"`.

With [Decision assistance](/concepts/experimental-features#decision-assistance), a configured [Decision Model](/concepts/decision-models#group-participation), and mention gating disabled, embedded harnesses decide whether to reply before starting generation.

### Quiet room context

To submit unmentioned always-on chatter as quiet context, set `unmentionedInbound` (default `"user_request"`). The agent then posts only by calling the message tool. Mentions, commands, abort requests, and DMs stay user requests. See [Ambient room events](/channels/ambient-room-events).

```json5
{
  messages: {
    groupChat: {
      unmentionedInbound: "room_event",
    },
  },
}
```

## Context visibility and allowlists

Allowlists decide who can **trigger** the agent. They do not filter the supplemental context (quotes, thread history, forwarded metadata) the model sees. To filter that too, set `contextVisibility`:

| Mode                | Behavior                                                                         |
| ------------------- | -------------------------------------------------------------------------------- |
| `"all"` (default)   | Keep supplemental context as received.                                           |
| `"allowlist"`       | Only inject history/thread/quote/forwarded context from allowlisted senders.     |
| `"allowlist_quote"` | `allowlist`, plus keep the explicitly quoted/replied-to message from any sender. |

Set it per channel (`channels.<channel>.contextVisibility`), per account (`channels.<channel>.accounts.<accountId>.contextVisibility`), or globally (`channels.defaults.contextVisibility`). It applies to Discord, Feishu, iMessage, Matrix, Mattermost, Microsoft Teams, QQBot, Signal, Slack, Telegram, and WhatsApp.

Tool policy follows the current turn's requester, not every sender in the prompt. See [Requester-scoped controls and prompt context](/gateway/security/hardened-baseline#requester-scoped-controls-and-prompt-context).

![Group message flow](/images/groups-flow.svg)

## Session keys

- Group sessions use `agent:<agentId>:<channel>:group:<id>` (rooms/channels use `agent:<agentId>:<channel>:channel:<id>`).
- Telegram forum topics add `:topic:<threadId>` to the group id so each topic has its own session.
- Direct chats use the main session (or per-sender sessions if `session.dmScope` is configured).
- Group sessions do not run their own heartbeats.

When a trusted room should share the agent's main conversation, set a binding's `session.groupScope` to `"main"`. The global `session.groupScope` supports `"per-group"` (default) or `"main"`. Admission, mention gating, and reply routing do not change.

```json5
{
  bindings: [
    {
      agentId: "main",
      match: { channel: "slack", peer: { kind: "channel", id: "C0123TEAM" } },
      session: { groupScope: "main" },
    },
  ],
}
```

<a id="pattern-personal-dms-public-groups-single-agent"></a>

## Pattern: personal DMs + public groups (single agent)

With sandbox `mode: "non-main"`, one agent (shared workspace + memory) runs in two ways:

- **Local main-session turns**: full tools on the host
- **External DMs and separate group sessions**: sandbox and configured restricted tools

<Warning>
A room configured with `groupScope: "main"` is a main session and is not
covered by sandbox `mode: "non-main"`. Do not merge untrusted or public rooms
into main when you rely on that sandbox boundary.
</Warning>

If personal and public must never mix, use a second agent with bindings. See [Multi-Agent Routing](/concepts/multi-agent).

```json5
{
  agents: {
    defaults: {
      sandbox: {
        mode: "non-main", // external DMs and groups are sandboxed
        scope: "session", // strongest isolation (one container per group/channel)
        workspaceAccess: "none",
        docker: {
          // Optional: let groups see only this folder (hostPath:containerPath:mode).
          binds: ["/home/user/FriendsShared:/data:ro"],
        },
      },
    },
  },
  tools: {
    sandbox: {
      tools: {
        // If allow is non-empty, everything else is blocked (deny still wins).
        allow: ["group:messaging", "group:sessions"],
        deny: ["group:runtime", "group:fs", "group:ui", "nodes", "cron", "gateway"],
      },
    },
  },
}
```

Docker is the default sandbox backend. See [sandbox configuration](/gateway/config-agents/sandbox#agentsdefaultssandbox), [bind mounts](/gateway/sandboxing#multiple-folders-for-one-agent), and [Sandbox vs Tool Policy vs Elevated](/gateway/sandbox-vs-tool-policy-vs-elevated).

## Display labels

UI labels use `displayName` when available, formatted as `<channel>:<token>`. `#room` is reserved for rooms/channels; group chats use `g-<slug>` (lowercase, spaces -> `-`, keep `#@+._-`). Very long ids are shortened.

## Group policy

```json5
{
  channels: {
    telegram: {
      groupPolicy: "disabled", // "open" | "disabled" | "allowlist"
      groupAllowFrom: ["123456789"], // numeric Telegram user id (setup resolves @username)
    },
    imessage: {
      groupPolicy: "allowlist",
      groupAllowFrom: ["chat_id:123"],
    },
    discord: {
      groupPolicy: "allowlist",
      guilds: {
        GUILD_ID: { channels: { help: { enabled: true } } },
      },
    },
    slack: {
      groupPolicy: "allowlist",
      channels: { "#general": { enabled: true } },
    },
    matrix: {
      groupPolicy: "allowlist",
      groupAllowFrom: ["@owner:example.org"],
      groups: {
        "!roomId:example.org": { enabled: true },
        "#alias:example.org": { enabled: true },
      },
    },
  },
}
```

| Policy        | Behavior                                                                                       |
| ------------- | ---------------------------------------------------------------------------------------------- |
| `"open"`      | Groups bypass allowlists; mention-gating still applies.                                        |
| `"disabled"`  | Block all group messages entirely.                                                             |
| `"allowlist"` | Default. Only allow matching groups/rooms. An empty group allowlist blocks all group messages. |

DM pairing approvals never authorize group senders. If `channels.<provider>` is missing entirely, group policy is `allowlist` even when `channels.defaults.groupPolicy` is set, and the gateway logs this once per account.

| Channel                                                     | Allowlist                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WhatsApp, Telegram, Signal, iMessage, Microsoft Teams, Zalo | `groupAllowFrom` (fallback: explicit `allowFrom`)                                                                                                                                                                                                                                                                   |
| Telegram                                                    | Numeric user IDs only (`telegram:`/`tg:` prefixes are stripped). `@username` entries do not match at runtime and log a warning. Negative chat IDs belong under `channels.telegram.groups`                                                                                                                           |
| Signal                                                      | `groupAllowFrom` matches the Signal group id or the sender phone/UUID                                                                                                                                                                                                                                               |
| Discord                                                     | `channels.discord.guilds.<id>.channels`; defaults in `channels.discord.guilds."*"`                                                                                                                                                                                                                                  |
| Slack                                                       | `channels.slack.channels`                                                                                                                                                                                                                                                                                           |
| Matrix                                                      | `channels.matrix.groups`, keyed by room ID (`!room:server`, or `!room` on room version 12+) or alias (`#alias:server`). Room names match only with `channels.matrix.dangerouslyAllowNameMatching: true`; unresolved entries are ignored. Restrict senders with `channels.matrix.groupAllowFrom` or per-room `users` |
| Group DMs                                                   | Controlled separately by `groupEnabled` and `groupChannels` under `channels.discord.dm.*` and `channels.slack.dm.*`                                                                                                                                                                                                 |

## Mention gating (default)

Group messages require a mention unless overridden per group. Defaults live under `*.groups."*"`.

```json5
{
  channels: {
    whatsapp: {
      groups: {
        "*": { requireMention: true },
        "123@g.us": { requireMention: false },
      },
    },
  },
  agents: {
    entries: {
      main: {
        groupChat: {
          mentionPatterns: ["@openclaw", "openclaw", "\\+15555550123"],
          historyLimit: 50,
        },
      },
    },
  },
}
```

- `mentionPatterns` are case-insensitive regular expressions. Invalid or unsafe nested-repetition patterns are ignored with a warning.
- `agents.entries.*.groupChat.mentionPatterns` overrides `messages.groupChat.mentionPatterns`. If neither is set, patterns come from the agent's `identity.name` and `identity.emoji`. `mentionPatterns: []` suppresses this derivation. Native mentions always work.
- Mention gating is not enforced when a channel has neither usable patterns nor native mention support.
- Allowlisting a group or sender does not disable mention gating.
- Mention-gated groups keep skipped messages as context. Set the amount with `messages.groupChat.historyLimit`, `channels.<channel>.historyLimit`, or `channels.<channel>.accounts.*.historyLimit`; `0` disables it.

### Implicit mentions

| Fact                  | Channels                                         |
| --------------------- | ------------------------------------------------ |
| Reply to the bot      | Discord, Microsoft Teams, QQBot, Slack, Telegram |
| Quote of the bot      | LINE, Signal, WhatsApp, Zalo personal            |
| Bot joined the thread | Mattermost, Slack, Tlon                          |

Each is on by default, except Signal quotes, which need [an account opt-in](/channels/signal#access-control-dms-+-groups). LINE, Mattermost, Slack, and Tlon let you turn a fact off with the matching `implicitMentions` flag set to `false`; LINE reads it only from `channels.defaults.implicitMentions`. The other channels do not read `implicitMentions`.

## Scope configured mention patterns

By default, `mentionPatterns` apply in every conversation. To keep broad patterns from waking the agent everywhere, scope them with `channels.<channel>.mentionPatterns`, or `channels.<channel>.accounts.<accountId>.mentionPatterns`, which takes precedence. Native platform mentions still trigger.

```json5
{
  messages: {
    groupChat: {
      mentionPatterns: ["\\bopenclaw\\b", "\\bops bot\\b"],
    },
  },
  channels: {
    slack: {
      mentionPatterns: {
        mode: "deny",
        allowIn: ["C0123OPS"],
      },
    },
    telegram: {
      mentionPatterns: {
        denyIn: ["-1001234567890", "-1001234567890:topic:42"],
      },
    },
  },
}
```

| Field           | Effect                                                                             |
| --------------- | ---------------------------------------------------------------------------------- |
| `mode: "allow"` | Default. Patterns are enabled except in `denyIn`.                                  |
| `mode: "deny"`  | Patterns are disabled except in `allowIn`.                                         |
| `allowIn`       | Conversation IDs where patterns are enabled in deny mode.                          |
| `denyIn`        | Conversation IDs where patterns are disabled. Wins over `allowIn` for the same ID. |

| Channel  | IDs used in `allowIn` / `denyIn`                             |
| -------- | ------------------------------------------------------------ |
| Discord  | Discord channel IDs.                                         |
| Matrix   | Matrix room IDs.                                             |
| Slack    | Slack channel IDs.                                           |
| Telegram | Group chat IDs, or `chatId:topic:threadId` for forum topics. |
| WhatsApp | WhatsApp conversation IDs such as `123@g.us`.                |

## Group/channel tool restrictions (optional)

Some channels can restrict tools **inside a specific group/room/channel**, on top of global and agent tool policy (deny wins):

- `tools`: `allow`, `alsoAllow`, and `deny` for the whole group.
- `toolsBySender`: per-sender overrides. Keys use `channel:<channelId>:<senderId>`, `id:<senderId>`, `e164:<phone>`, `username:<handle>`, `name:<displayName>`, or `"*"`. Use primary channel ids (`msteams`, not `teams`). Run `openclaw doctor --fix` to migrate retired unprefixed keys.

> **Note:** `toolsBySender` is checked for the sender who *starts* a turn. With the default `messages.queue.allowCollaborativeSteering: true`, a message from another person that is accepted as a collaborative steer joins that turn and runs with the turn owner's tools. If you use `toolsBySender` to limit some members of a shared conversation, set `messages.queue.allowCollaborativeSteering: false` (optionally `collaborativeSteeringFallback: "reject"`). See [Steering scope](/concepts/queue-steering#scope).

QQBot uses `toolPolicy` instead of these keys. See [QQBot](/channels/qqbot).

<Warning>
Members can change the handles and display names that `username:` and `name:` match. Use `id:` keys for entries that grant extra tools or override group `deny` rules.
</Warning>

The most specific setting wins:

1. Group/channel `toolsBySender` match
2. Group/channel `tools`
3. Default (`"*"`) `toolsBySender` match
4. Default (`"*"`) `tools`

Only one `toolsBySender` entry applies per sender, in key order: `channel:`, `id:`, `e164:`, `username:`, `name:`, `"*"`. Entries are never merged. `channel:` and `id:` keys match any id the channel knows for a sender, such as a Signal `id:uuid:<uuid>` or a WhatsApp `id:<lid>@lid`.

```json5
{
  channels: {
    telegram: {
      groups: {
        "*": { tools: { deny: ["exec"] } },
        "-1001234567890": {
          tools: { deny: ["exec", "read", "write"] },
          toolsBySender: {
            "id:123456789": { alsoAllow: ["exec"] },
          },
        },
      },
    },
  },
}
```

In web chat, these rules apply to everyone but the owner. If two bots of the same channel are in one group, the rules of the bot that last handled a message there count.

Nesting differs on some channels: Discord `guilds.*.channels.*`, Slack `channels.*`, Microsoft Teams `teams.*.channels.*`.

A denied tool usually stays visible to the model and is refused when called, including MCP denies such as `bundle-mcp`, `group:plugins`, or `<server>__*`. To hide a tool's existence from some senders, give them a separate agent.

A requester whose turn is restricted by a sender or group policy can create only hidden helpers of the same agent, with the same restricted tools and workspace. Visible and cross-agent sessions are refused, including through ACP or `sessions_send`.

## Group allowlists

When `channels.whatsapp.groups`, `channels.telegram.groups`, or `channels.imessage.groups` is configured, its keys act as a group allowlist. Add `"*"` to allow all groups while still setting default mention behavior.

This WhatsApp config allows only one sender, in two groups:

```json5
{
  channels: {
    whatsapp: {
      groupPolicy: "allowlist",
      groupAllowFrom: ["+15551234567"],
      groups: {
        "123@g.us": { requireMention: true },
        "456@g.us": { requireMention: false },
      },
    },
  },
}
```

## Activation (owner-only)

Owners can toggle activation in a group with a standalone `/activation mention` or `/activation always` message. Owner means the sender matches `commands.ownerAllowFrom`, not channel `allowFrom`. The stored mode overrides that group's `requireMention` on Google Chat, iMessage, QQBot, Telegram, and WhatsApp.

## Context fields

Group inbound payloads set `ChatType=group`, `GroupSubject` and `GroupMembers` (if known), and `WasMentioned`. Telegram forum topics also set `MessageThreadId` and `IsForum`. Group names and participant labels reach the model as untrusted metadata.

## iMessage specifics

Prefer `chat_id:<id>` when routing or allowlisting. List chats with `imsg chats --limit 20`. Group replies always go back to the same `chat_id`.

## Related

<a id="whatsapp-system-prompts" />
<a id="whatsapp-specifics" />

- [Broadcast groups](/channels/broadcast-groups)
- [Channel routing](/channels/channel-routing)
- [Group messages](/channels/group-messages) — WhatsApp-only behavior
- [Pairing](/channels/pairing)
- [WhatsApp](/channels/whatsapp#system-prompts) — WhatsApp system prompt rules
