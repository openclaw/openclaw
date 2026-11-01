---
summary: "ClickClack bot-token channel setup and target syntax"
read_when:
  - Connecting OpenClaw to a ClickClack workspace
  - Testing ClickClack bot identities
title: "ClickClack"
---

ClickClack connects OpenClaw to a self-hosted ClickClack workspace through bot tokens, so an agent appears as a ClickClack bot user. Both independent service bots and user-owned bots work.

## Quick setup

In ClickClack, open **Workspace settings → Integrations → OpenClaw**, create a
bot using **Setup code (recommended)**, and run the generated command:

```bash
openclaw channels add clickclack --code 'https://clickclack.example.com/#XXXX-XXXX-XXXX'
```

For separate frontend and API origins or a path-mounted API, ClickClack emits a
full claim URL ending in `/api/bot-setup-codes/claim#XXXX-XXXX-XXXX` instead. You
can also pass `--code XXXX-XXXX-XXXX --base-url https://clickclack.example.com`.

The setup code is single-use and expires after 10 minutes. Claims require HTTPS,
except plain HTTP on loopback addresses such as `localhost` and `127.0.0.1`.
OpenClaw saves the bot token and workspace settings and verifies the connection.
A running gateway connects automatically; otherwise start it with
`openclaw gateway`.

For guided setup, run `openclaw onboard`, select ClickClack, and enter the
server URL, bot token, and workspace.

### Alternative: manual token

Choose **Manual token** in ClickClack when you manage the token yourself:

```bash
openclaw channels add clickclack --base-url https://clickclack.example.com --token ccb_... --workspace default
```

`--code` cannot be combined with `--token`, `--token-file`, or `--use-env`.

### Alternative: env-based token

The default account can read `CLICKCLACK_BOT_TOKEN`. Named accounts must use
`token` or `tokenFile`.

```bash
export CLICKCLACK_BOT_TOKEN="ccb_..."
openclaw channels add clickclack --base-url https://clickclack.example.com --workspace default --use-env
openclaw gateway
```

Use `openclaw channels status --probe` for a live credential check; plain
`openclaw channels status` does not reopen token files.

## Configuration

```json5
{
  channels: {
    clickclack: {
      enabled: true,
      baseUrl: "https://clickclack.example.com",
      token: { source: "env", provider: "default", id: "CLICKCLACK_BOT_TOKEN" },
      workspace: "default",
      defaultTo: "channel:general",
    },
  },
}
```

An account needs `baseUrl`, a token source, and `workspace`.

### Account config keys

| Key                          | Default             | Notes                                                                                                                    |
| ---------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `baseUrl`                    | none (required)     | Public ClickClack URL used for browser-facing links.                                                                     |
| `apiBaseUrl`                 | `baseUrl`           | Optional server-to-server endpoint for REST and realtime WebSocket traffic.                                              |
| `token`                      | none                | Bot token as a plain string or secret ref (`source: "env" \| "file" \| "exec" \| "store"`).                              |
| `tokenFile`                  | none                | Path to a bot-token file; takes precedence over `token`.                                                                 |
| `workspace`                  | none (required)     | Workspace id (`wsp_...`), slug, or display name.                                                                         |
| `replyMode`                  | `"agent"`           | `"agent"` runs the full agent pipeline; `"model"` sends short direct model completions.                                  |
| `defaultTo`                  | `"channel:general"` | Target used when an outbound path gives no target.                                                                       |
| `allowFrom`                  | `["*"]`             | User-id allowlist for inbound DMs and channel messages.                                                                  |
| `allowBots`                  | `false`             | Admit messages from other bots: `true`, or `"mentions"` in groups only. See [Bot-to-bot messages](#bot-to-bot-messages). |
| `botLoopProtection`          | built-in defaults   | [Bot-pair loop guard](/channels/bot-loop-protection) for admitted bot messages.                                          |
| `botUserId`                  | auto-detected       | Resolved from the bot token identity at startup.                                                                         |
| `agentId`                    | route default       | Pin this account's inbound messages to one agent.                                                                        |
| `toolsAllow`                 | none                | Tool allowlist for agent replies from this account.                                                                      |
| `model`, `systemPrompt`      | none                | Used by `replyMode: "model"` completions.                                                                                |
| `responsePrefix`             | none                | Reply prefix. See [Reply modes](#reply-modes).                                                                           |
| `commandMenu`                | `true`              | Publish native commands to ClickClack composer autocomplete.                                                             |
| `nativeProgress`             | `false`             | Show ephemeral progress while a turn runs. See [Native progress](#native-progress-and-agent-activity-rows).              |
| `agentActivity`              | `false`             | Persist agent activity rows. See [Native progress](#native-progress-and-agent-activity-rows).                            |
| `mediaMaxMb`                 | agent default       | Per-attachment inbound and outbound limit in MiB (64 MiB ceiling). See [Targets](#targets).                              |
| `reconnectMs`                | `1500`              | Realtime reconnect delay (100 to 60000).                                                                                 |
| `discussions`                | disabled            | Managed per-session channel settings; see [Session discussions](#session-discussions).                                   |
| `requireMention`             | `false`             | Require a direct mention before dispatching group messages. See [Group mention gating](#group-mention-gating).           |
| `requireMentionInBotThreads` | unset               | Override mention gating in threads started by this account's bot. See [Bot-created threads](#bot-created-threads).       |
| `mentionPatterns`            | `[]`                | Regular expressions that count as a mention in group channels.                                                           |
| `groups`                     | `{}`                | Per-channel group policy overrides keyed by ClickClack channel ID. See [Group mention gating](#group-mention-gating).    |

### Keep an auth-gated public hostname

Use `apiBaseUrl` when the public hostname sits behind an authentication gateway
such as Cloudflare Access. REST, setup verification, and the realtime WebSocket
use it; browser links keep using `baseUrl`:

```json5
{
  channels: {
    clickclack: {
      baseUrl: "https://clack.openclaw.ai",
      apiBaseUrl: "http://127.0.0.1:8484",
      token: { source: "env", provider: "default", id: "CLICKCLACK_BOT_TOKEN" },
      workspace: "default",
    },
  },
}
```

### Plugin allowlist behavior

With a non-empty `plugins.allow`, channel setup, onboarding,
`openclaw plugins enable clickclack`, and
`openclaw plugins install @openclaw/clickclack` add `clickclack` to the list.
None of these override `plugins.deny` or `plugins.enabled: false`.

## Multiple bots

```json5
{
  channels: {
    clickclack: {
      enabled: true,
      baseUrl: "https://clickclack.example.com",
      defaultAccount: "service",
      accounts: {
        service: {
          token: { source: "env", provider: "default", id: "CLICKCLACK_SERVICE_BOT_TOKEN" },
          workspace: "default",
          defaultTo: "channel:general",
          agentId: "service-bot",
        },
        support: {
          token: { source: "env", provider: "default", id: "CLICKCLACK_SUPPORT_BOT_TOKEN" },
          workspace: "default",
          defaultTo: "dm:usr_...",
          agentId: "support-bot",
        },
      },
    },
  },
}
```

## Session discussions

Discussions give each OpenClaw session a dedicated ClickClack channel. The
account token needs `channels:write` (included in `bot:admin`, not in the normal
`bot:write` setup token).

```json5
{
  channels: {
    clickclack: {
      enabled: true,
      baseUrl: "https://clickclack.example.com",
      token: { source: "env", provider: "default", id: "CLICKCLACK_BOT_TOKEN" },
      workspace: "default",
      discussions: {
        enabled: true,
        workspace: "default",
        controlUrlBase: "https://team.openclaw.ai",
        section: "Sessions",
      },
    },
  },
}
```

| Key                          | Default             | Notes                                                                                          |
| ---------------------------- | ------------------- | ---------------------------------------------------------------------------------------------- |
| `discussions.enabled`        | `false`             | Enable on exactly one account; several enabled accounts are rejected.                          |
| `discussions.workspace`      | account `workspace` | Workspace id, slug, or display name.                                                           |
| `discussions.section`        | `Sessions`          | ClickClack sidebar section.                                                                    |
| `discussions.controlUrlBase` | none                | Links the channel back to the [Control UI session path](/web/urls#session-and-dashboard-urls). |

- Opening a discussion creates a **public** ClickClack channel whose name and
  section follow the session label and category.
- Archiving, resetting, or deleting an OpenClaw session never archives the
  channel. Archive and restore it in ClickClack.
- Messages in the channel run in a side session under the same agent. It can read
  the main session with `sessions_history` and `session_status`, and uses
  `sessions_send` only when people ask it to relay or steer. These tools must be
  in the agent's allowlist and reach only the attached main session. For narrower
  access, set `tools.sessions.visibility` to `tree` instead of the default `all`.
- The main session gets a read-only `discussion` tool that returns the latest
  messages and thread replies.
- Changing `discussions.workspace`, `baseUrl`, or the account releases the old
  binding without archiving the old channel.

The ClickClack server must support the managed-channel fields
`external_managed`, `external_ref`, `external_url`, and `sidebar_section` on
channel create and update.

## Reply modes

- `replyMode: "agent"` (default) runs inbound messages through the normal agent pipeline, including session recording and tool policy.
- `replyMode: "model"` skips the agent pipeline and sends direct text-only model completions, optionally shaped by `model` and `systemPrompt`. Attachments receive a notice instead of going to the model. It requires this trust bit, which you should leave off for `agent` mode:

```json5
{
  plugins: {
    entries: {
      clickclack: {
        llm: {
          allowAgentIdOverride: true,
        },
      },
    },
  },
}
```

Both modes honor `responsePrefix` at the channel or account level. Use `"auto"`
for the agent's identity name, `"[{model}]"` for its model, or `""` to disable an
inherited prefix. For explicit sends, see
[shared prefix behavior](/concepts/messages#prefixes-threading-and-replies).

For request tracing, `agent` mode uses the run id `clickclack:<message-id>`, and model
calls send `clickclack:<message-id>:model:<n>` as `X-Request-ID` to ClawRouter.
A valid `payload.correlation_id` on the incoming event (up to 128 letters, digits, or
`.`, `_`, `:`, `-`) is forwarded as `X-Correlation-ID`.

## Command menu

At gateway startup, each account publishes OpenClaw's native commands to
ClickClack composer autocomplete. Set `commandMenu: false` on an account to opt
out. Aliases and skill, plugin, or custom commands are not published.

The token needs `commands:write` (included in current `bot:write` and
`bot:admin`; older tokens may need it added or replaced). A name also registered
as a ClickClack HTTP slash command dispatches to that registration first.

## Durable media delivery

Retried media replies do not duplicate posts or uploads. This requires a
ClickClack server that supports retry-safe message creation and attachment, plus:

- `GET /api/uploads/by-nonce` with
  `X-ClickClack-Upload-Nonce: supported` on found and missing results.
- `GET /api/messages/by-nonce` with
  `X-ClickClack-Message-Nonce: supported` on found and missing results.

On an older server, OpenClaw leaves the delivery unresolved rather than risk a
duplicate. Update ClickClack before enabling media-producing agent replies.

## Native progress and agent activity rows

- `nativeProgress: true` shows a transient `<agent name> is responding` status
  and progress lines while a turn runs. Enable it only on servers that support
  ephemeral `agent.progress` events.
- `agentActivity: true` persists `agent_commentary` and `agent_tool` message
  rows, grouped per turn (`turn_id`). It requires the `agent_activity:write`
  scope, which `bot:write` does not include (create the token with
  `--scopes bot:write,agent_activity:write`). Without it, no rows appear.
- Agent posts carry `author_model` and `author_thinking` for servers that store
  them.

Failures in either never block the final reply.

## Group mention gating

By default, every group message dispatches to every enabled ClickClack account
in the workspace. Set `requireMention: true` to require a direct mention. DMs
are never gated, and `allowFrom` still applies.

Each group policy field resolves in this order:

1. Exact channel entry in `groups` (keyed by ClickClack channel ID such as `chn_...`).
2. Wildcard `"*"` entry in `groups`.
3. Account-level value, inheriting the top-level ClickClack value when omitted.
4. Default (`{ requireMention: false, mentionPatterns: [] }`).

### Bot-created threads

Set `requireMentionInBotThreads: false` (account level or in a `groups` entry)
to accept unmentioned replies in threads this account's bot started, while
keeping `requireMention: true` elsewhere. Participating in someone else's thread
does not count. `true` requires a mention in those threads even when
`requireMention` is `false`.

### Mention detection

A message mentions the bot when it matches a `mentionPatterns` expression or
contains the bot's ClickClack `@handle`. Plain display names (e.g. `Blackbird`)
are **not** mentions unless configured as a pattern.

### Bot-to-bot messages

Bot-authored messages are ignored by default. `allowBots: true` admits them;
`allowBots: "mentions"` admits them in group channels only when they mention
this bot, including in bot-created threads (DMs need no mention). Bot authors
must be listed by ID in `allowFrom`; the `["*"]` wildcard covers humans only.

Tune the [loop guard](/channels/bot-loop-protection) with `botLoopProtection` on
the account, in `groups`, or under `channels.defaults.botLoopProtection`.
Top-level messages share a channel budget; each thread has its own.

<Warning>
Bot checks need a server that returns `author.kind`. When it is missing,
messages follow plain `allowFrom` rules, so `["*"]` admits other bots.
</Warning>

### Configuration example

```json5
{
  channels: {
    clickclack: {
      enabled: true,
      token: { source: "env", provider: "default", id: "CLICKCLACK_BOT_TOKEN" },
      workspace: "default",
      requireMention: true,
      requireMentionInBotThreads: false,
      mentionPatterns: ["\\bBlackbird\\b"],
      allowBots: "mentions",
      allowFrom: ["usr_trusted_bot"],
      botLoopProtection: { maxEventsPerWindow: 12, windowSeconds: 60 },
      groups: {
        "*": { requireMention: true, allowBots: "mentions" },
        chn_command_and_control: { requireMention: false },
      },
    },
  },
}
```

## Targets

- `channel:<name-or-id>` sends to a workspace channel. Bare targets default to `channel:`.
- `dm:<user_id>` creates or reuses a direct conversation with that user.
- `thread:<message_id>` replies in the thread rooted at that message.

Explicit targets may carry the `clickclack:` or `cc:` prefix.

```bash
openclaw message send --channel clickclack --target channel:general --message "hello"
openclaw message send --channel clickclack --target thread:msg_123 --message "following up"
```

`channels.clickclack.mediaMaxMb` limits each outbound attachment in MiB;
`accounts.<id>.mediaMaxMb` overrides it, and `agents.defaults.mediaMaxMb` is the
fallback. The 64 MiB upload ceiling always applies. Images may be optimized
before sending.

In agent mode, the bot downloads inbound attachments before starting the agent
turn. The same size limit applies. If a file is too large, reduce or split it.
If it is no longer available, upload it again. The bot retries temporary
download failures.

## Permissions

| Scope                  | Grants                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------- |
| `bot:read`             | Read workspace, channel, message, thread, DM, realtime, and profile data                    |
| `bot:write`            | `bot:read` plus messages, thread replies, DMs, uploads, and command-menu publishing         |
| `bot:admin`            | `bot:write` plus channel creation                                                           |
| `commands:write`       | Publish the command menu. Included in current `bot:write` and `bot:admin`                   |
| `agent_activity:write` | Durable activity rows for `agentActivity: true`. Not included in `bot:write` or `bot:admin` |

Normal agent chat needs only `bot:write`.

## Troubleshooting

- `ClickClack is not configured for account "<id>"`: set `baseUrl`, `token` (for example via `CLICKCLACK_BOT_TOKEN`), and `workspace` for that account.
- `ClickClack workspace not found: <value>`: set `workspace` to the workspace id, slug, or name returned by ClickClack.
- No inbound replies: confirm the token has realtime read access. For another bot's messages, check `allowBots` and `allowFrom`.
- Channel sends fail: verify the bot is a member of the workspace and has `bot:write`.
- No command menu: confirm `commandMenu` is not `false`, the ClickClack server supports `PUT /api/bots/self/commands`, and the token has `commands:write`.

## Related

- [Pairing](/channels/pairing)
- [Groups](/channels/groups)
- [Bot loop protection](/channels/bot-loop-protection)
- [Access groups](/channels/access-groups)
