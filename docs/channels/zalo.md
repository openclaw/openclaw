---
summary: "Zalo bot support status, capabilities, and configuration"
read_when:
  - Working on Zalo features or webhooks
title: "Zalo"
---

Status: experimental. The Zalo channel lets the Gateway run a Zalo bot for direct messages and group chats.

This page covers **Zalo Bot Creator / Marketplace bots**. Zalo Official Account (OA) bots are a different product and may behave differently.

## Bundled plugin

Zalo is bundled with OpenClaw, so most installs need nothing extra.

On a custom install that excludes Zalo, install the npm package:

- Install: `openclaw plugins install @openclaw/zalo`
- Pinned version: `openclaw plugins install @openclaw/zalo@<version>` (pin only for reproducible installs)
- From a local checkout: `openclaw plugins install ./path/to/local/zalo-plugin`
- Details: [Plugins](/tools/plugin)

## Quick setup

1. Create a bot at [https://bot.zaloplatforms.com](https://bot.zaloplatforms.com) and copy its token (`numeric_id:secret`). For Marketplace bots, the token may appear in the bot's welcome message.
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

For several bots, add more entries under `channels.zalo.accounts.<id>`, each with its own `botToken` and `name`.

<a id="how-it-works" />
<a id="what-it-is" />

## Limits

| Limit                         | Value                                                    |
| ----------------------------- | -------------------------------------------------------- |
| Outbound text chunk size      | 2000 characters (Zalo API limit)                         |
| Media size (inbound/outbound) | `channels.zalo.mediaMaxMb`, default `5` MB               |
| Webhook request body          | 1 MB, 30s read timeout                                   |
| Webhook rate limit            | 120 requests / 60s per path and client IP, then HTTP 429 |

## Access control

### Direct messages

- `channels.zalo.dmPolicy`: `pairing` (default) | `allowlist` | `open` | `disabled`.
- Pairing: unknown senders get a pairing code. Messages are ignored until approved. Codes expire after 1 hour.
  - `openclaw pairing list zalo`
  - `openclaw pairing approve zalo <CODE>`
  - Details: [Pairing](/channels/pairing)
- `channels.zalo.allowFrom` accepts numeric Zalo user IDs (no username lookup). `open` requires `"*"`.

### Groups

Groups always require an @mention. This cannot be changed. Group policy also applies:

- `channels.zalo.groupPolicy`: `open` | `allowlist` | `disabled`.
- `channels.zalo.groupAllowFrom` restricts which sender IDs can trigger the bot in groups. Falls back to `allowFrom` when unset.
- `channels.zalo.groups` limits which groups the bot answers in. Keys are group IDs: the `chat.id` value of inbound group messages. Keys match `chat.id` without regard to case. Once the map has any entry, groups that are not listed are dropped under every `groupPolicy`, and `"*"` matches any group. Each entry accepts `enabled` (`false` turns that group off) and `tools` (a per-group tool policy). `requireMention` is not available because Zalo only delivers group messages that mention the bot. An empty map (`groups: {}`) behaves like no map.
- Under `groupPolicy: "allowlist"`, a group listed by its own ID admits any member only while no sender allowlist is in effect, meaning `groupAllowFrom` and its `allowFrom` fallback are both empty. Once either list has entries, the sender must also match it, and a `"*"` match never skips that check. Under `open`, listed groups admit any member.
- `accounts.<id>.groups` replaces the channel-level `groups` map as a whole instead of merging with it. An account without `groups` inherits the channel map. An account with `groups: {}` inherits the channel map when `channels.zalo.accounts` has one entry, and clears it when `accounts` has several entries. Disabled entries count toward that, and the implicit default account from a top-level `botToken` does not.
- Control commands such as `/new` still need an authorized sender (`groupAllowFrom` or `allowFrom`), even in an admitted group.
- When `groupPolicy` is unset, it is `open` if `channels.zalo` is configured. Without a `channels.zalo` block, it is `allowlist`.
- Some Marketplace bots cannot be added to a group at all. That is a Zalo restriction; check the bot's Zalo Bot Platform settings.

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

- Default: long-polling. No public URL is required.
- Webhook mode: set `channels.zalo.webhookUrl` and `channels.zalo.webhookSecret`. Zalo does not allow polling and a webhook at the same time.
  - The URL must use HTTPS, and the secret must be 8-256 characters.
  - The Gateway listens at `channels.zalo.webhookPath`, which defaults to the path of the webhook URL.
  - Zalo sends the secret in the `X-Bot-Api-Secret-Token` header. A proxy must keep that header and `Content-Type: application/json`.
  - A `200` with the header `x-openclaw-delivery-accepted: durable` means OpenClaw stored the event. A storage failure returns HTTP 500.

An authorized sender can send `/stop` to interrupt a running turn.

<a id="supported-message-types" />

## Capabilities

| Feature                  | Status                                                       |
| ------------------------ | ------------------------------------------------------------ |
| Direct messages          | Supported                                                    |
| Groups                   | Supported (mention required)                                 |
| Text                     | Supported, chunked to 2000 characters                        |
| Media (inbound/outbound) | Supported, capped by `mediaMaxMb`                            |
| Photo captions           | Supported, cut to 2000 characters                            |
| Link previews            | Text only. An event without text is logged and gets no reply |
| Reply-to / quote         | Not used                                                     |
| Reactions, threads       | Not supported                                                |
| Polls, native commands   | Not supported                                                |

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
- Confirm no other process is polling with the same token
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

The flat keys, such as `channels.zalo.botToken` and `channels.zalo.dmPolicy`, are a legacy shorthand for a single account. Both forms work.

## Related

- [Channels Overview](/channels) - all supported channels
- [Pairing](/channels/pairing) - DM authentication and pairing flow
- [Groups](/channels/groups) - group chat behavior and mention gating
- [Channel routing](/channels/channel-routing) - session routing for messages
- [Security](/gateway/security) - access model and hardening
