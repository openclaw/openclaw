---
summary: "ClickClack bot-token channel setup and target syntax"
read_when:
  - Connecting OpenClaw to a ClickClack workspace
  - Testing ClickClack bot identities
title: "ClickClack"
---

ClickClack connects OpenClaw to a self-hosted ClickClack workspace through ClickClack bot tokens, so an OpenClaw agent appears as a ClickClack bot user. ClickClack supports independent service bots and user-owned bots; user-owned bots keep an `owner_user_id` and receive only the token scopes you grant.

## Quick setup

In ClickClack, open **Workspace settings → Integrations → OpenClaw**, create a
bot using **Setup code (recommended)**, and run the generated command:

```bash
openclaw channels add clickclack --code 'https://clickclack.example.com/#XXXX-XXXX-XXXX'
```

For separate frontend and API origins or a path-mounted API, ClickClack emits an
exact claim endpoint instead:

```bash
openclaw channels add clickclack --code 'https://api.example.com/services/clickclack/api/bot-setup-codes/claim#XXXX-XXXX-XXXX'
```

Or pass the code and server URL separately:

```bash
openclaw channels add clickclack --code XXXX-XXXX-XXXX --base-url https://clickclack.example.com
```

The setup code is single-use and expires after 10 minutes. OpenClaw claims it,
saves the returned bot token and workspace settings (including any API path
prefix), verifies the connection, and reports whether the running gateway picked
it up. The code itself is not stored. Claims require HTTPS, except plain HTTP on
loopback addresses such as `localhost` and `127.0.0.1`.

A running gateway connects automatically; otherwise start it with
`openclaw gateway`.

For guided setup, run `openclaw onboard`, select ClickClack, and enter the
server URL, bot token, and workspace. A failed post-save check does not discard
the configuration.

### Alternative: manual token

Choose **Manual token** in ClickClack for a non-OpenClaw client or when you
manage the token yourself:

```bash
openclaw channels add clickclack --base-url https://clickclack.example.com --token ccb_... --workspace default
```

`--code` cannot be combined with `--token`, `--token-file`, or `--use-env`.

### Alternative: env-based token

The default account can read `CLICKCLACK_BOT_TOKEN` instead of storing a token
in config. Named accounts must use `token` or `tokenFile`.

```bash
export CLICKCLACK_BOT_TOKEN="ccb_..."
openclaw channels add clickclack --base-url https://clickclack.example.com --workspace default --use-env
openclaw gateway
```

Plain `openclaw channels status` does not reopen token files; use
`openclaw channels status --probe` for a live credential check.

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

An account is configured only when `baseUrl`, a token source (`token`,
`tokenFile`, or `CLICKCLACK_BOT_TOKEN` for the default account), and `workspace`
are set. `workspace` accepts a workspace id (`wsp_...`), slug, or display name.

### Account config keys

| Key                          | Default             | Notes                                                                                                                 |
| ---------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `baseUrl`                    | none (required)     | Public ClickClack URL used for browser-facing links.                                                                  |
| `apiBaseUrl`                 | `baseUrl`           | Optional server-to-server endpoint for REST and realtime WebSocket traffic.                                           |
| `token`                      | none                | Bot token as a plain string or secret ref (`source: "env" \| "file" \| "exec" \| "store"`).                           |
| `tokenFile`                  | none                | Path to a bot-token file; takes precedence over `token`.                                                              |
| `workspace`                  | none (required)     | Workspace id, slug, or name.                                                                                          |
| `replyMode`                  | `"agent"`           | `"agent"` runs the full agent pipeline; `"model"` sends short direct model completions.                               |
| `defaultTo`                  | `"channel:general"` | Target used when an outbound path gives no target.                                                                    |
| `allowFrom`                  | `["*"]`             | User-id allowlist for inbound DMs and channel messages.                                                               |
| `allowBots`                  | `false`             | Admit messages authored by other ClickClack bots: `true` for all allowed bot messages or `"mentions"` in groups only. |
| `botLoopProtection`          | built-in defaults   | Sliding-window bot-pair loop guard applied to admitted bot messages.                                                  |
| `botUserId`                  | auto-detected       | Resolved from the bot token identity at startup.                                                                      |
| `agentId`                    | route default       | Pin this account's inbound messages to one agent.                                                                     |
| `toolsAllow`                 | none                | Tool allowlist for agent replies from this account.                                                                   |
| `model`, `systemPrompt`      | none                | Used by `replyMode: "model"` completions.                                                                             |
| `responsePrefix`             | none                | Reply prefix. See [Reply modes](#reply-modes).                                                                        |
| `commandMenu`                | `true`              | Publish native commands to ClickClack composer autocomplete.                                                          |
| `nativeProgress`             | `false`             | Show ephemeral progress while a turn runs. See [Native progress](#native-progress-and-agent-activity-rows).           |
| `agentActivity`              | `false`             | Persist agent activity rows. See [Native progress](#native-progress-and-agent-activity-rows).                         |
| `mediaMaxMb`                 | agent default       | Per-attachment outbound limit in MiB (64 MiB ceiling). See [Targets](#targets).                                       |
| `reconnectMs`                | `1500`              | Realtime reconnect delay (100 to 60000).                                                                              |
| `discussions`                | disabled            | Managed per-session channel settings; see [Session discussions](#session-discussions).                                |
| `requireMention`             | `false`             | Require a direct mention before dispatching group messages. See [Group mention gating](#group-mention-gating).        |
| `requireMentionInBotThreads` | unset               | Override mention gating in threads started by this account's bot. See [Bot-created threads](#bot-created-threads).    |
| `mentionPatterns`            | `[]`                | Mention patterns for this account in group channels. See [Group mention gating](#group-mention-gating).               |
| `groups`                     | `{}`                | Per-channel group policy overrides keyed by ClickClack channel ID. See [Group mention gating](#group-mention-gating). |

If the server stops answering WebSocket pings, OpenClaw reconnects after
`reconnectMs` and reads missed events from the server backlog. A quiet channel
never triggers a reconnect.

### Keep an auth-gated public hostname

Use `apiBaseUrl` when ClickClack and the gateway share a host but the public
hostname sits behind an authentication gateway such as Cloudflare Access:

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

OpenClaw uses the loopback endpoint for REST, setup verification, and the
realtime WebSocket; discussion `embedUrl` and `openUrl` links keep using the
public `baseUrl`.

### Plugin allowlist behavior

With a non-empty `plugins.allow`, selecting ClickClack in channel setup or
onboarding, running `openclaw plugins enable clickclack`, or running
`openclaw plugins install @openclaw/clickclack` adds `clickclack` to the list.
None of these override `plugins.deny` or `plugins.enabled: false`.

## Multiple bots

Each account uses its own bot token and realtime connection.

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
account token needs `channels:write` (included in `bot:admin`; the normal
`bot:write` setup token cannot create channels).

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

Behavior:

- Opening a discussion creates a public, externally managed ClickClack channel.
  OpenClaw keeps its name and section in sync with the session label and
  category (clearing the category moves it back to the default section).
- Archiving, resetting, or deleting an OpenClaw session never archives the
  channel; ClickClack owns archive and restore. A session reset keeps the same
  channel but starts a fresh side transcript.
- Messages in a discussion channel run in a side session under the same agent.
  It can read the main session with `sessions_history` and `session_status`
  (`changesSince` helps with incremental checks) and uses `sessions_send` only
  when people ask it to relay or steer the main session.
- The plugin restricts those three tools to the attached main session and blocks
  session discovery and other targets. They must still be in the agent's tool
  allowlist. For narrower access, set `tools.sessions.visibility` to `tree`
  instead of the default `all`.
- The attached main session gets a read-only `discussion` tool that returns the
  latest messages and thread replies. It warns when its request budget may omit
  an older thread.
- Changing `discussions.workspace`, `baseUrl`, or the account releases the old
  binding without archiving the old channel. Changing `controlUrlBase` updates
  the channel link on the next pass (about once per minute).

The ClickClack server must support the managed-channel fields
`external_managed`, `external_ref`, `external_url`, and `sidebar_section` on
channel create and update. OpenClaw checks this before saving a binding.

## Reply modes

- `replyMode: "agent"` (default) runs inbound messages through the normal agent pipeline, including session recording and tool policy.
- `replyMode: "model"` skips the agent pipeline and sends direct model completions, optionally shaped by `model` and `systemPrompt`.

Both modes honor `responsePrefix` at the channel or account level. Account
values win, including `""` to disable an inherited prefix. Use `"auto"` for the
agent's identity name or `"[{model}]"` for its model. Explicit `message` tool
and CLI sends follow [shared prefix behavior](/concepts/messages#prefixes-threading-and-replies).

Model mode requires the `plugins.entries.clickclack.llm.allowAgentIdOverride`
trust bit. Leave it off if you only use `agent` mode:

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

For request tracing, `agent` mode derives the run id `clickclack:<message-id>`
from a `msg_<ulid>` message id; model calls appear in diagnostics as
`clickclack:<message-id>:model:<n>` and are sent to ClawRouter as
`X-Request-ID`. A valid realtime `payload.correlation_id` (`A-Z`, `a-z`, `0-9`,
`.`, `_`, `:`, `-`, up to 128 characters) is forwarded as `X-Correlation-ID`.
`model` mode does not produce these ids.

## Command menu

At gateway startup, each account publishes OpenClaw's native commands to
ClickClack composer autocomplete, replacing the previous set. Set
`commandMenu: false` on an account to opt out.

The token needs `commands:write` (included in current `bot:write` and
`bot:admin`; older tokens may need it added or replaced). A missing scope or
network failure logs a warning and never blocks startup. Menus stay available
while the agent is offline and are removed when the bot leaves the workspace.

Only native commands are published, not aliases or skill, plugin, or custom
commands. A name also registered as a ClickClack HTTP slash command dispatches
to that registration first.

## Durable media delivery

Agent replies with media reuse the same upload and message on retry, so retries
do not duplicate posts or consume extra storage. This requires a ClickClack
server that supports:

- `GET /api/uploads/by-nonce` with
  `X-ClickClack-Upload-Nonce: supported` on found and missing results.
- `GET /api/messages/by-nonce` with
  `X-ClickClack-Message-Nonce: supported` on found and missing results.
- Retry-safe message creation and attachment association for the same nonce.

On an older server, OpenClaw leaves the delivery unresolved rather than risk a
duplicate. Update ClickClack before enabling media-producing agent replies.

## Native progress and agent activity rows

```json5
{
  channels: {
    clickclack: {
      enabled: true,
      token: { source: "env", provider: "default", id: "CLICKCLACK_BOT_TOKEN" },
      workspace: "default",
      nativeProgress: true,
      agentActivity: true,
    },
  },
}
```

- `nativeProgress: true` shows a transient `<agent name> is responding` status
  and progress lines while a turn runs, using ephemeral `agent.progress` events.
  The name comes from the account name, bot handle, or agent ID. Enable it only
  on servers that support the ephemeral realtime endpoint. Failures are logged
  and never block the final reply.
- `agentActivity: true` persists `agent_commentary` and `agent_tool` message
  rows, grouped per turn (`turn_id`) with one row per logical step. It requires
  the `agent_activity:write` scope, which `bot:write` does not include (create
  the token with `--scopes bot:write,agent_activity:write`). Without it, no rows
  appear and the final reply still delivers.
- Agent-authored posts carry `author_model` and `author_thinking` from the model
  actually used, for servers that store them.

## Group mention gating

By default, every group message dispatches to every enabled ClickClack account
in the workspace. Set `requireMention: true` to require a direct mention. DMs
are never gated.

Each group policy field resolves in this order:

1. Exact channel entry in `groups` (keyed by ClickClack channel ID such as `chn_...`, not a Discord ID).
2. Wildcard `"*"` entry in `groups`.
3. Account-level value, inheriting the top-level ClickClack value when omitted.
4. Default (`{ requireMention: false, mentionPatterns: [] }`).

`requireMention` adds to the sender policy; it does not change `allowFrom`.
Multiple accounts evaluate the same message independently.

### Bot-created threads

Set `requireMentionInBotThreads: false` (account level or in a `groups` entry)
to let people reply without a mention in threads this account's bot started,
while keeping `requireMention: true` elsewhere. It applies only when OpenClaw
verifies the thread root was authored by this bot in the same channel;
participating in a thread does not count. `true` requires a mention in those
threads even when `requireMention` is `false`. `allowBots: "mentions"` still
requires a mention from another bot.

### Mention detection

A message mentions the bot when:

- The body matches any regular expression in `mentionPatterns`.
- It contains the bot's ClickClack `@handle`, read from the bot identity at startup.

Plain display names (e.g. `Blackbird`) are **not** mentions unless configured as a pattern.

### Bot-to-bot messages

Bot-authored messages are ignored by default. `allowBots: true` admits them;
`allowBots: "mentions"` admits them in group channels only when they mention
this bot (DMs need no mention). Bot authors must be listed by ID in `allowFrom`;
the `["*"]` wildcard covers humans only. Self-authored messages and
`agent_commentary` / `agent_tool` rows never trigger turns.

Admitted bot messages pass the shared [bot-pair loop guard](/channels/bot-loop-protection).
Tune it with `botLoopProtection` on the account, in `groups`, or under
`channels.defaults.botLoopProtection`. Top-level messages share a channel budget;
each thread has its own.

Bot-specific checks need a server that returns `author.kind`. When it is missing,
messages follow plain `allowFrom` rules, so `["*"]` admits them.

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
openclaw message send --channel clickclack --target dm:usr_123 --message "hello"
openclaw message send --channel clickclack --target thread:msg_123 --message "following up"
```

Outbound media uploads through ClickClack's upload API and attaches to the
message, thread reply, or DM. Local files and remote URLs follow the normal
media-access policy. `channels.clickclack.mediaMaxMb` limits each attachment in
MiB; `accounts.<id>.mediaMaxMb` overrides it, and `agents.defaults.mediaMaxMb`
is the fallback. The 64 MiB upload ceiling always applies. Images may be
optimized before sending.

## Permissions

ClickClack enforces token scopes.

- `bot:read`: read workspace/channel/message/thread/DM/realtime/profile data.
- `bot:write`: `bot:read` plus channel messages, thread replies, DMs, uploads, and command-menu publishing.
- `bot:admin`: `bot:write` plus channel creation.
- `commands:write`: publish the command menu. Included in current `bot:write` and `bot:admin`.
- `agent_activity:write`: durable activity rows. Not included in `bot:write` or `bot:admin`; needed only for `agentActivity: true`.

Normal agent chat and command-menu sync need only `bot:write`.

## Troubleshooting

- `ClickClack is not configured for account "<id>"`: set `baseUrl`, `token` (for example via `CLICKCLACK_BOT_TOKEN`), and `workspace` for that account.
- `ClickClack workspace not found: <value>`: set `workspace` to the workspace id, slug, or name returned by ClickClack.
- No inbound replies: confirm the token has realtime read access. The bot ignores its own messages; other bots are denied unless `allowBots` is set and the sender bot ID is in `allowFrom`.
- Channel sends fail: verify the bot is a member of the workspace and has `bot:write`.
- No command menu: confirm `commandMenu` is not `false`, the ClickClack server supports `PUT /api/bots/self/commands`, and the token has `commands:write`.

## Related

- [Pairing](/channels/pairing)
- [Groups](/channels/groups)
- [Bot loop protection](/channels/bot-loop-protection)
- [Access groups](/channels/access-groups)
