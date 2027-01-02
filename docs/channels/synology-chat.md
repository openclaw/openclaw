---
summary: "Synology Chat webhook setup and OpenClaw config"
read_when:
  - Setting up Synology Chat with OpenClaw
  - Debugging Synology Chat webhook routing
title: "Synology Chat"
---

Synology Chat connects to OpenClaw through two webhooks. An outgoing webhook posts direct messages to the Gateway, and replies go back through an incoming webhook. Only direct messages are supported, with text and files up to 32 MB.

## Install

```bash
openclaw plugins install @openclaw/synology-chat
```

See [Plugins](/tools/plugin) for other install options.

## Quick setup

1. In Synology Chat integrations:
   - Create an incoming webhook and copy its URL.
   - Create an outgoing webhook with your secret token.
2. Point the outgoing webhook URL to your OpenClaw Gateway:
   - `https://gateway-host/webhook/synology` by default.
   - Or your custom `channels.synology-chat.webhookPath`.
   - Record that exact externally reachable HTTPS URL as `channels.synology-chat.webhookUrl` so the NAS can retrieve hosted attachments.
3. Finish setup in OpenClaw:
   - Guided: `openclaw onboard` or `openclaw channels add`
   - Direct: `openclaw channels add --channel synology-chat --token <token> --url <incoming-webhook-url> --webhook-url <public-outgoing-webhook-url>`
4. Check `openclaw channels status --probe`, then send a DM to the Synology Chat bot. Start the Gateway if it is offline; config changes follow [hot reload](/gateway/configuration/hot-reload).

Minimal config:

```json5
{
  channels: {
    "synology-chat": {
      enabled: true,
      token: "synology-outgoing-token",
      incomingUrl: "https://nas.example.com/webapi/entry.cgi?api=SYNO.Chat.External&method=incoming&version=2&token=...",
      webhookUrl: "https://gateway.example.com/webhook/synology",
      webhookPath: "/webhook/synology",
      dmPolicy: "allowlist",
      allowedUserIds: ["123456"],
      rateLimitPerMinute: 30,
      allowInsecureSsl: false,
    },
  },
}
```

| Key           | Purpose                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------- |
| `incomingUrl` | Where OpenClaw posts replies on the NAS                                                             |
| `webhookUrl`  | The exact public HTTPS callback set in Synology Chat. Needed for attachments; text works without it |
| `webhookPath` | The Gateway route behind it. Expose only this path on your reverse proxy, not the whole Gateway     |

<a id="inbound-durability" />

### Webhook requests

- The token can arrive as `body.token`, `?token=...`, or one of these headers:
  `x-synology-token`, `x-webhook-token`, `x-openclaw-token`, or
  `Authorization: Bearer <token>`.
- Payloads can be `application/x-www-form-urlencoded` or `application/json`.
  `token`, `user_id`, and `text` are required.
- `204` means the message was stored. `503` means it was not, and Synology Chat can
  retry.
- A crash at the wrong moment can make the agent process a message twice.

## Environment variables

For the default account, you can use env vars:

- `SYNOLOGY_CHAT_TOKEN`
- `SYNOLOGY_CHAT_INCOMING_URL`
- `SYNOLOGY_NAS_HOST`
- `SYNOLOGY_ALLOWED_USER_IDS` (comma-separated)
- `SYNOLOGY_RATE_LIMIT`
- `OPENCLAW_BOT_NAME`

Config values override env vars.

`SYNOLOGY_CHAT_INCOMING_URL` and `SYNOLOGY_NAS_HOST` cannot be set from a workspace `.env`; see [Workspace `.env` files](/gateway/security/secrets-and-storage#workspace-env-files).

## DM policy and access control

- Supported `dmPolicy` values: `allowlist` (default), `open`, and `disabled`. Synology Chat has no pairing flow; approve senders by adding their numeric Synology user IDs to `allowedUserIds`.
- `allowedUserIds` accepts a list (or comma-separated string).
- If an older config uses `dmPolicy: "pairing"`, run `openclaw doctor --fix` to switch it to `allowlist` without changing `allowedUserIds`.
- With `allowlist` or `open`, an empty `allowedUserIds` list stops the webhook route from starting.
- `dmPolicy: "open"` allows public DMs only when `allowedUserIds` includes `"*"`; otherwise only listed users can chat.
- Replies go to the sender's numeric `user_id`. `channels.synology-chat.dangerouslyAllowNameMatching: true` uses changeable usernames and nicknames instead; keep it off unless you need it.

## Outbound delivery

Use numeric Synology Chat user IDs as targets. The `synology-chat:`, `synology_chat:`, and `synology:` prefixes are accepted. Invalid recipients are rejected before sending.

```bash
openclaw message send --channel synology-chat --target 123456 --message "Hello from OpenClaw"
openclaw message send --channel synology-chat --target synology-chat:123456 --message "Hello again"
```

Outbound text is split at 2000 characters. Longer attachment captions continue as text messages after the attachment. Keep **Hide URL previews in conversations and channels** enabled in Synology Chat Admin Console on a supported Chat Server release.

The NAS downloads attachments from a temporary OpenClaw link on `webhookUrl`, never from the original address. Links expire after ten minutes. Each account can send at most 128 MB of attachments per minute. HTML, SVG, and XML files are rejected. If a file in a reply can't be sent, its text still arrives, followed by a short notice, and the Gateway log gives the reason.

If Synology does not return a post ID, delivery stays unconfirmed even when the message appears in Chat.

## Multi-account

Accounts go under `channels.synology-chat.accounts`. Each account can override the
token, URLs, webhook path, DM policy, and limits, and keeps its own sessions.

Give each enabled account a distinct `webhookPath`. OpenClaw rejects duplicate paths
and does not start a named account that only inherits a shared path. To allow that
inheritance, set `dangerouslyAllowInheritedWebhookPath: true` on the account or at
`channels.synology-chat`; duplicate paths are still rejected.

```json5
{
  channels: {
    "synology-chat": {
      enabled: true,
      accounts: {
        default: {
          token: "token-a",
          incomingUrl: "https://nas-a.example.com/...token=...",
          webhookUrl: "https://gateway.example.com/webhook/synology",
        },
        alerts: {
          token: "token-b",
          incomingUrl: "https://nas-b.example.com/...token=...",
          webhookUrl: "https://gateway.example.com/webhook/synology-alerts",
          webhookPath: "/webhook/synology-alerts",
          dmPolicy: "allowlist",
          allowedUserIds: ["987654"],
        },
      },
    },
  },
}
```

## Security notes

- Keep `token` secret and rotate it if leaked.
- Keep `allowInsecureSsl: false` unless you explicitly trust a self-signed local NAS cert.
- Each sender is limited to `rateLimitPerMinute` messages (default 30). Repeated invalid tokens temporarily lock out the source IP.
- Inbound text is truncated at 4000 characters.
- Reverse-proxy access logs can capture attachment tokens. Disable query-string logging or redact `__openclaw_synology_media_token_*` parameters.

## Troubleshooting

- `Missing required fields (token, user_id, text)`:
  - the outgoing webhook payload is missing one of the required fields
  - if Synology sends the token in headers, make sure the gateway/proxy preserves those headers
- `Invalid token`:
  - the outgoing webhook secret does not match `channels.synology-chat.token`
  - the request is hitting the wrong account/webhook path
  - a reverse proxy stripped the token header before the request reached OpenClaw
- `Rate limit exceeded`:
  - too many invalid token attempts from the same source can temporarily lock that source out
  - authenticated senders also have a separate per-user message rate limit
- `Allowlist is empty. Configure allowedUserIds or use dmPolicy=open with allowedUserIds=["*"].`:
  - `dmPolicy="allowlist"` is enabled but no users are configured
- `User not authorized`:
  - the sender's numeric `user_id` is not in `allowedUserIds`
- `Synology Chat attachments require webhookUrl`:
  - set the account's exact externally reachable HTTPS outgoing-webhook callback URL
  - confirm the reverse proxy maps only that public route to `webhookPath`

## Related

- [Channels Overview](/channels) — all supported channels
- [Groups](/channels/groups) — group chat behavior and mention gating
- [Channel routing](/channels/channel-routing) — session routing for messages
- [Security](/gateway/security) — access model and hardening
