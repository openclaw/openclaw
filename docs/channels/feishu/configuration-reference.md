---
summary: "Every `channels.feishu` configuration key with its default"
read_when:
  - Looking up a `channels.feishu` configuration key
  - Checking the default value of a Feishu setting
title: "Feishu configuration reference"
sidebarTitle: "Configuration reference"
---

The full `channels.feishu` key list with defaults, plus the webhook path rules.

## Configuration reference

Full configuration: [Gateway configuration](/gateway/configuration)

| Setting                                                       | Description                                                                                                                             | Default                              |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `channels.feishu.enabled`                                     | Enable/disable the channel                                                                                                              | `true`                               |
| `channels.feishu.domain`                                      | API domain (`feishu`, `lark`, or an `https://` base URL)                                                                                | `feishu`                             |
| `channels.feishu.connectionMode`                              | Event transport (`websocket` or `webhook`)                                                                                              | `websocket`                          |
| `channels.feishu.defaultAccount`                              | Default account for outbound routing                                                                                                    | `default`                            |
| `channels.feishu.verificationToken`                           | Required for webhook mode                                                                                                               | -                                    |
| `channels.feishu.encryptKey`                                  | Required for webhook mode                                                                                                               | -                                    |
| `channels.feishu.webhookPath`                                 | Normalized HTTP request path (must start with `/`)                                                                                      | `/feishu/events`                     |
| `channels.feishu.legacyWebhook`                               | Explicit forwarding listener: `{ port, host? }`; omitted or `false` opens no listener, subject to account inheritance                   | none                                 |
| `channels.feishu.accounts.<id>.appId`                         | App ID                                                                                                                                  | -                                    |
| `channels.feishu.accounts.<id>.appSecret`                     | App Secret                                                                                                                              | -                                    |
| `channels.feishu.accounts.<id>.domain`                        | Per-account domain override                                                                                                             | `feishu`                             |
| `channels.feishu.accounts.<id>.replyToMode`                   | Per-account reply-reference mode                                                                                                        | inherited                            |
| `channels.feishu.accounts.<id>.requireMentionInBotThreads`    | Per-account mention requirement in threads started by this bot                                                                          | inherited                            |
| `channels.feishu.accounts.<id>.tts`                           | Per-account TTS override                                                                                                                | `tts`                                |
| `channels.feishu.accounts.<id>.actions.sticker`               | Per-account sticker action override                                                                                                     | inherited                            |
| `channels.feishu.dmPolicy`                                    | DM policy (`pairing`, `allowlist`, `open`)                                                                                              | `pairing`                            |
| `channels.feishu.allowFrom`                                   | DM allowlist (open_id list)                                                                                                             | -                                    |
| `channels.feishu.dms`                                         | Static directory user entries keyed by user open_id                                                                                     | -                                    |
| `channels.feishu.contextVisibility`                           | Supplemental context visibility (`all`, `allowlist`, `allowlist_quote`)                                                                 | `all`                                |
| `channels.feishu.groupPolicy`                                 | Group policy (`open`, `allowlist`, `disabled`)                                                                                          | `allowlist`                          |
| `channels.feishu.historyLimit`                                | Automatic [group-history context](/channels/feishu/access-control#group-history-context); account overrides supported                   | global setting, then `50`            |
| `channels.feishu.groupAllowFrom`                              | Group allowlist                                                                                                                         | -                                    |
| `channels.feishu.groupSenderAllowFrom`                        | Sender allowlist applied to all groups                                                                                                  | -                                    |
| `channels.feishu.requireMention`                              | Require @mention in groups                                                                                                              | `true` (`false` when policy `open`)  |
| `channels.feishu.requireMentionInBotThreads`                  | Override mentions in threads started by this bot; see [access control](/channels/feishu/access-control#mentions-in-bot-started-threads) | existing mention behavior            |
| `channels.feishu.allowBots`                                   | Accept other bots that mention this bot, with bot-loop protection                                                                       | `false`                              |
| `channels.feishu.groups.<chat_id>.requireMention`             | Per-group @mention override; explicit IDs also admit the group in allowlist mode                                                        | inherited                            |
| `channels.feishu.groups.<chat_id>.requireMentionInBotThreads` | Per-group mention requirement in threads started by this bot                                                                            | inherited                            |
| `channels.feishu.groups.<chat_id>.enabled`                    | Enable/disable a specific group                                                                                                         | `true`                               |
| `channels.feishu.groups.<chat_id>.allowFrom`                  | Per-group sender allowlist (overrides `groupSenderAllowFrom`)                                                                           | -                                    |
| `channels.feishu.groupSessionScope`                           | Group session mapping (`group`, `group_sender`, `group_topic`, `group_topic_sender`)                                                    | `group`                              |
| `channels.feishu.replyToMode`                                 | Reply-reference mode (`off`, `first`, `all`, `batched`)                                                                                 | `all`                                |
| `channels.feishu.replyInThread`                               | Bot replies create/continue topic threads (`disabled`, `enabled`)                                                                       | `disabled`                           |
| `channels.feishu.reactionNotifications`                       | Inbound reaction events (`off`, `own`, `all`)                                                                                           | `own`                                |
| `channels.feishu.actions.sticker`                             | Enable received-sticker sending and configured sticker search                                                                           | `false`                              |
| `channels.feishu.stickerSets`                                 | Searchable received-sticker keys and keywords, grouped by bot app ID                                                                    | none                                 |
| `channels.feishu.vcAutoJoin`                                  | Join invited VC meetings after normal DM authorization                                                                                  | `false`                              |
| `channels.feishu.dynamicAgentCreation.enabled`                | Enable automatic per-user agent creation                                                                                                | `false`                              |
| `channels.feishu.dynamicAgentCreation.workspaceTemplate`      | Path template for dynamic agent workspaces                                                                                              | `~/.openclaw/workspace-{agentId}`    |
| `channels.feishu.dynamicAgentCreation.agentDirTemplate`       | Agent directory name template                                                                                                           | `~/.openclaw/agents/{agentId}/agent` |
| `channels.feishu.dynamicAgentCreation.maxAgents`              | Maximum number of dynamic agents to create                                                                                              | unlimited                            |
| `channels.feishu.textChunkLimit`                              | Message chunk size                                                                                                                      | `4000`                               |
| `channels.feishu.streaming.chunkMode`                         | Chunk splitting (`length` or `newline`)                                                                                                 | `length`                             |
| `channels.feishu.mediaMaxMb`                                  | Media size limit                                                                                                                        | `30`                                 |
| `channels.feishu.responsePrefix`                              | Prefix outbound replies (`auto`, or a string with `{identity.name}`)                                                                    | -                                    |
| `channels.feishu.httpTimeoutMs`                               | Feishu API HTTP timeout (ms)                                                                                                            | `30000`                              |
| `channels.feishu.renderMode`                                  | Reply rendering (`auto`, `raw`, `card`)                                                                                                 | `auto`                               |
| `channels.feishu.streaming.mode`                              | Streaming card output (`partial` or `off`)                                                                                              | `partial`                            |
| `channels.feishu.streaming.block.enabled`                     | Completed-block reply streaming                                                                                                         | `false`                              |
| `channels.feishu.typingIndicator`                             | Send typing reactions                                                                                                                   | `true`                               |
| `channels.feishu.resolveSenderNames`                          | Resolve sender display names                                                                                                            | `true`                               |
| `channels.feishu.configWrites`                                | Allow channel-initiated config writes (needed by dynamic agents)                                                                        | `true`                               |
| `channels.feishu.tools.doc`                                   | Enable document tools                                                                                                                   | `true`                               |
| `channels.feishu.tools.chat`                                  | Enable chat info tools                                                                                                                  | `true`                               |
| `channels.feishu.tools.wiki`                                  | Enable knowledge base tools (requires `doc`)                                                                                            | `true`                               |
| `channels.feishu.tools.drive`                                 | Enable cloud storage tools                                                                                                              | `true`                               |
| `channels.feishu.tools.perm`                                  | Enable permission management tools                                                                                                      | `false`                              |
| `channels.feishu.tools.scopes`                                | Enable app scopes diagnostic tool                                                                                                       | `true`                               |
| `channels.feishu.tools.bitable`                               | Enable Bitable/Base tools                                                                                                               | `true`                               |
| `channels.feishu.accounts.<id>.tools.bitable`                 | Per-account Bitable/Base tool gate                                                                                                      | inherited                            |

For reaction notifications, each message or chat lookup uses the shorter of the
account’s HTTP timeout and the time left in its verification window
(`timeouts["plugin.feishu.reaction-verify"]`, 1500 ms by default). A saved
`httpTimeoutMs` of 500 still limits the request to 500 ms. WebSocket discovery
has a separate timeout.

`webhookPath`, at the top level or per account, must be a normalized path beginning
with `/`, such as `/feishu/events`. A query string is allowed and must match exactly.
Full URLs, fragments, dot segments, and unencoded spaces or Unicode are rejected.
Run `openclaw doctor --fix` to repair a rejected path.

## Gateway webhook route

Webhook mode uses the Gateway HTTP port (`gateway.port`, normally `18789`) at
`webhookPath`. Point the Feishu callback URL or your reverse proxy there. The route
verifies Feishu signatures and does not need Gateway bearer authentication.

Accounts that share a path must have different encrypt keys. They also share one
request-rate limit; use different paths for separate limits.

These paths cannot receive Feishu callbacks on the Gateway port:

- `/health`, `/healthz`, `/ready`, `/readyz`, `/startup`, and `/startupz`
- anything under `/api/channels`

If you use one of them, change `webhookPath` to `/feishu/events` or another free path.

### Separate webhook port

New installations open no separate webhook port. For existing webhook accounts that
used the old default endpoint, Doctor sets
`legacyWebhook: { port: 3000, host: "127.0.0.1" }`, which keeps that endpoint working.

- Set `legacyWebhook: { port: 3100, host: "127.0.0.1" }` to choose another endpoint. `host` defaults to `127.0.0.1`.
- Accounts inherit the top-level setting. Set `accounts.<id>.legacyWebhook: false` to disable it for one account.
- `openclaw doctor --fix` moves the old `webhookPort` and `webhookHost` keys into `legacyWebhook`. The TypeScript input types keep both deprecated fields until the next Plugin SDK major.

To move to the Gateway port:

1. Give accounts that share a path distinct encrypt keys or paths.
2. Update the callback URL in the Feishu console, or your reverse proxy, to the Gateway port and `webhookPath`.
3. Verify delivery.
4. Remove `legacyWebhook`. Keep `meta.migrations.webhookListeners` so Doctor does not add it again.

See [webhook migrations](/gateway/doctor/config-migrations#channel-webhook-listeners)
for included and read-only config sources.

### Update from OpenClaw 2026.9.6

If your config still has `webhookPort` or `webhookHost`, update OpenClaw to 2026.9.8
or newer first, then the Feishu plugin. The
2026.9.6 installer refuses the new plugin and leaves your installation and settings
unchanged. OpenClaw updates do not change a pinned plugin version; update a pinned
Feishu package explicitly.
