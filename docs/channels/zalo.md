---
summary: "Zalo bot support status, capabilities, and configuration"
read_when:
  - Working on Zalo features or webhooks
title: "Zalo"
---

Status: experimental. Direct messages and group chats are both implemented. The [Capabilities](#capabilities) table below reflects verified behavior on Zalo Bot Creator / Marketplace bots.

## Bundled plugin

Zalo ships as a bundled plugin in current OpenClaw releases, so packaged builds do not need a separate install.

On an older build or a custom install that excludes Zalo, install the npm package directly:

- Install: `openclaw plugins install @openclaw/zalo`
- Pinned version: `openclaw plugins install @openclaw/zalo@<version>` (pin only for reproducible installs)
- From a local checkout: `openclaw plugins install ./path/to/local/zalo-plugin`
- Details: [Plugins](/tools/plugin)

## Quick setup

1. Create a bot token at [https://bot.zaloplatforms.com](https://bot.zaloplatforms.com) (sign in, create a bot, configure settings). The token is `numeric_id:secret`. For Marketplace bots the usable runtime token may appear in the bot's welcome message.
2. Set the token, either as env `ZALO_BOT_TOKEN=...` (default account only) or in config.
3. Check `openclaw channels status --probe`; start the Gateway if it is offline. Config changes follow [hot reload](/gateway/configuration/hot-reload). If you changed the service environment, restart the Gateway to load it.
4. Approve the pairing code on first DM contact (default DM policy is pairing).

Minimal config:

```json5
{
  channels: {
    zalo: {
      enabled: true,
      accounts: {
        default: {
          botToken: "12345689:abc-xyz",
          dmPolicy: "pairing",
        },
      },
    },
  },
}
```

Multi-account: add more entries under `channels.zalo.accounts.<id>`, each with its own `botToken`/`name`. `channels.zalo.botToken` (flat, no `accounts`) is a legacy single-account shorthand. Prefer `accounts.<id>.*` for new configs.

## What it is

Zalo is a Vietnam-focused messaging app. Its Bot API lets the Gateway run a bot for both 1:1 conversations and group chats. Replies go back to Zalo. The model never chooses channels.

This page covers **Zalo Bot Creator / Marketplace bots**. **Zalo Official Account (OA) bots** are a different product surface and may behave differently. This page does not cover them.

## How it works

- Inbound messages are normalized into the shared channel envelope with media placeholders.
- Replies always route back to the same Zalo chat. Quote-reply is not used (`replyToMode` is fixed off).
- Long-polling (`getUpdates`) by default. Webhook mode available via `channels.zalo.webhookUrl`.
- Groups require an @mention to trigger the bot. This is not configurable per channel.

## Limits

| Limit                         | Value                                                                    |
| ----------------------------- | ------------------------------------------------------------------------ |
| Outbound text chunk size      | 2000 characters (Zalo API limit)                                         |
| Media size (inbound/outbound) | `channels.zalo.mediaMaxMb`, default `5` MB                               |
| Webhook request body          | 1 MB, 30s read timeout                                                   |
| Webhook rate limit            | 120 requests / 60s per path+client IP, then HTTP 429                     |
| Webhook replay tombstones     | 30 days, up to 20,000 completed events per account (keyed by message id) |

## Access control

### Direct messages

- `channels.zalo.dmPolicy`: `pairing` (default) | `allowlist` | `open` | `disabled`.
- Pairing: unknown senders get a pairing code. Messages are ignored until approved. Codes expire after 1 hour.
  - `openclaw pairing list zalo`
  - `openclaw pairing approve zalo <CODE>`
  - Details: [Pairing](/channels/pairing)
- `channels.zalo.allowFrom` accepts numeric Zalo user IDs (no username lookup). `open` requires `"*"`.

### Groups

Group chats are supported by the plugin (`chatTypes: ["direct", "group"]`) and gated by mention plus group policy:

- `channels.zalo.groupPolicy`: `open` | `allowlist` | `disabled`.
- `channels.zalo.groupAllowFrom` restricts which sender IDs can trigger the bot in groups. Falls back to `allowFrom` when unset.
- `channels.zalo.groups` limits which groups the bot answers in. Keys are group IDs: the `chat.id` value of inbound group messages. Keys match `chat.id` without regard to case. Once the map has any entry, groups that are not listed are dropped under every `groupPolicy`, and `"*"` matches any group. Each entry accepts `enabled` (`false` turns that group off) and `tools` (a per-group tool policy). `requireMention` is not available because Zalo only delivers group messages that mention the bot. An empty map (`groups: {}`) behaves like no map.
- Under `groupPolicy: "allowlist"`, a group listed by its own ID admits any member only while no sender allowlist is in effect, meaning `groupAllowFrom` and its `allowFrom` fallback are both empty. Once either list has entries, the sender must also match it, and a `"*"` match never skips that check. Under `open`, listed groups admit any member.
- `accounts.<id>.groups` replaces the channel-level `groups` map as a whole instead of merging with it. An account without `groups` inherits the channel map. An account with `groups: {}` inherits the channel map when `channels.zalo.accounts` has one entry, and clears it when `accounts` has several entries. Disabled entries count toward that, and the implicit default account from a top-level `botToken` does not.
- Control commands such as `/new` still need an authorized sender (`groupAllowFrom` or `allowFrom`), even in an admitted group.
- Default resolution: when `channels.zalo` is configured, an unset `groupPolicy` resolves to `open`. When `channels.zalo` is missing entirely, runtime defaults to `allowlist`.
- Reported real-world caveat: on some Marketplace-bot setups the bot could not be added to a group at all. If you hit that, verify with your bot's Zalo Bot Platform settings. It is a platform-side constraint, not an OpenClaw policy.

To find a group's ID, start the gateway with `--verbose` (or set `logging.level: "debug"`) and mention the bot in that group. A dropped group message logs `zalo: drop group <group-id> (...)`, which `openclaw logs --follow` shows.

Allow one group and admit every member, with no `allowFrom` or `groupAllowFrom` set:

```json5
{
  channels: {
    zalo: {
      groupPolicy: "allowlist",
      groups: {
        "<group-id>": {},
      },
    },
  },
}
```

The setup wizard writes `allowFrom` when you allowlist DM senders. With `allowFrom` set and `groupAllowFrom` empty, the example above admits only the `allowFrom` senders in that group, because `groupAllowFrom` falls back to `allowFrom`. To admit every member while keeping `allowFrom`, add `groupAllowFrom: ["*"]`. Every member of the admitted groups is then an authorized sender, so any of them can also run control commands such as `/new`.

## Long-polling vs webhook

- Default: long-polling (no public URL required). Ordinary messages are processed in order. An authorized sender can use `/stop` to interrupt a running turn without waiting for earlier messages to finish.
- Webhook mode: set `channels.zalo.webhookUrl` and `channels.zalo.webhookSecret`.
  - Webhook URL must use HTTPS.
  - Webhook secret must be 8-256 characters.
  - Zalo sends events with an `X-Bot-Api-Secret-Token` header, checked with a constant-time comparison.
  - Gateway HTTP handles webhook requests at `channels.zalo.webhookPath` (defaults to the webhook URL's path).
  - Requests must use `Content-Type: application/json` (or a `+json` media type).
  - OpenClaw returns HTTP 200 only after it durably stores the raw event. Storage failures return HTTP 500. The durable `200` carries `x-openclaw-delivery-accepted: durable`. Reverse proxies can require that header to distinguish OpenClaw acceptance from a generic `200`. Authentication, validation, and storage-error responses omit it.
  - getUpdates polling and webhook are mutually exclusive per Zalo API docs.

## Supported message types

- Text: full support, chunked to 2000 characters.
- Unsupported inbound events (such as link previews): available text follows normal authorization and agent processing. Events without usable text are logged at the default log level with resend guidance; no automatic reply is sent.
- Media: inbound/outbound, capped by `mediaMaxMb`.
- Photo captions: truncated to fit the 2000-character limit, including polling replies.
- Reactions, threads, polls, native commands: not supported by the plugin.
- Streaming: the plugin declares block-streaming capability. Zalo has no dedicated outbound queue/merge-text tuning knobs, unlike some other regional channels. Verify current behavior in your environment if this matters for your use case.

## Capabilities

| Feature                  | Status                            |
| ------------------------ | --------------------------------- |
| Direct messages          | Supported                         |
| Groups                   | Supported (mention-gated)         |
| Media (inbound/outbound) | Supported, capped by `mediaMaxMb` |
| Reactions                | Not supported                     |
| Threads                  | Not supported                     |
| Polls                    | Not supported                     |
| Native commands          | Not supported                     |
| Reply-to / quote         | Not used (fixed off)              |

## Delivery targets (CLI/cron)

Use a chat ID as the target. Zalo chat IDs do not show whether a chat is a group, so a bare ID is a direct chat. Prefix a group chat ID with `group:`:

```bash
openclaw message send --channel zalo --target 123456789 --message "hi"
openclaw message send --channel zalo --target group:987654321 --message "hi"
```

## Troubleshooting

**Bot does not respond:**

- Check the token: `openclaw channels status --probe`
- Verify the sender is approved (pairing or `allowFrom`)
- Check gateway logs: `openclaw logs --follow`

**Webhook not receiving events:**

- Confirm the webhook URL uses HTTPS
- Confirm the secret is 8-256 characters
- Confirm the gateway HTTP endpoint is reachable on the configured path
- Confirm getUpdates polling is not also running (they are mutually exclusive)
- A burst of requests can return HTTP 429 (120 requests / 60s per path+IP). Back off and retry

## Configuration reference

Full configuration: [Configuration](/gateway/configuration)

| Setting                                      | Description                                        | Default               |
| -------------------------------------------- | -------------------------------------------------- | --------------------- |
| `channels.zalo.enabled`                      | Enable/disable channel startup                     | `true`                |
| `channels.zalo.accounts.<id>.botToken`       | Bot token from Zalo Bot Platform                   | -                     |
| `channels.zalo.accounts.<id>.tokenFile`      | Read token from a file (symlinks rejected)         | -                     |
| `channels.zalo.accounts.<id>.name`           | Display name                                       | -                     |
| `channels.zalo.accounts.<id>.enabled`        | Enable/disable this account                        | `true`                |
| `channels.zalo.accounts.<id>.dmPolicy`       | Per-account DM policy                              | `pairing`             |
| `channels.zalo.accounts.<id>.allowFrom`      | DM allowlist (user IDs)                            | -                     |
| `channels.zalo.accounts.<id>.groupPolicy`    | Per-account group policy                           | see [Groups](#groups) |
| `channels.zalo.accounts.<id>.groupAllowFrom` | Group sender allowlist; falls back to `allowFrom`  | -                     |
| `channels.zalo.accounts.<id>.groups`         | Group allowlist and per-group settings by group ID | -                     |
| `channels.zalo.accounts.<id>.mediaMaxMb`     | Inbound/outbound media cap (MB)                    | `5`                   |
| `channels.zalo.accounts.<id>.webhookUrl`     | Enable webhook mode (HTTPS required)               | -                     |
| `channels.zalo.accounts.<id>.webhookSecret`  | Webhook secret (8-256 chars)                       | -                     |
| `channels.zalo.accounts.<id>.webhookPath`    | Webhook path on the gateway HTTP server            | webhook URL path      |
| `channels.zalo.accounts.<id>.proxy`          | Proxy URL for API requests                         | -                     |
| `channels.zalo.accounts.<id>.responsePrefix` | Outbound response prefix override                  | -                     |
| `channels.zalo.defaultAccount`               | Default account when multiple are configured       | `default`             |

`channels.zalo.botToken`, `channels.zalo.dmPolicy`, and other flat top-level keys are the legacy single-account shorthand for the fields above. Both forms are supported.

Env option: `ZALO_BOT_TOKEN=...` resolves the default account's token only.

## Related

- [Channels Overview](/channels) - all supported channels
- [Pairing](/channels/pairing) - DM authentication and pairing flow
- [Groups](/channels/groups) - group chat behavior and mention gating
- [Channel routing](/channels/channel-routing) - session routing for messages
- [Security](/gateway/security) - access model and hardening
