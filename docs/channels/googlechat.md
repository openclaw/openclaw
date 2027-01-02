---
summary: "Google Chat app support status, capabilities, and configuration"
read_when:
  - Working on Google Chat channel features
title: "Google Chat"
---

Google Chat runs as the official `@openclaw/googlechat` plugin: DMs and spaces through Google Chat API webhooks (HTTP endpoint only, no Pub/Sub).

## Install

```bash
openclaw plugins install @openclaw/googlechat
```

Local checkout (when running from a git repo):

```bash
openclaw plugins install ./path/to/local/googlechat-plugin
```

## Quick setup (beginner)

1. Create a Google Cloud project and enable the **Google Chat API**.
   - Go to: [Google Chat API Credentials](https://console.cloud.google.com/apis/api/chat.googleapis.com/credentials)
   - Enable the API if it is not already enabled.
2. Create a **Service Account**:
   - Press **Create Credentials** > **Service Account**.
   - Name it whatever you want (e.g., `openclaw-chat`).
   - Leave permissions and principals blank (**Continue**, then **Done**).
3. Create and download the **JSON key**:
   - Click the new service account > **Keys** tab > **Add Key** > **Create new key** > **JSON** > **Create**.
4. Store the downloaded JSON file on your gateway host (e.g., `~/.openclaw/googlechat-service-account.json`).
5. Create a Google Chat app in the [Google Cloud Console Chat Configuration](https://console.cloud.google.com/apis/api/chat.googleapis.com/hangouts-chat):
   - Fill in **Application info** (app name, avatar URL, description).
   - Enable **Interactive features**.
   - Under **Functionality**, check **Join spaces and group conversations**.
   - Under **Connection settings**, select **HTTP endpoint URL**.
   - Under **Triggers**, select **Use a common HTTP endpoint URL for all triggers** and set it to your public gateway URL followed by `/googlechat` (see [Public URL](#public-url-webhook-only)).
   - Under **Visibility**, check **Make this Chat app available to specific people and groups in `<Your Domain>`** and enter your email address.
   - Click **Save**.
6. Enable the app status: refresh the page, find **App status**, set it to **Live - available to users**, and **Save** again.
7. Configure OpenClaw with the service account and the webhook audience (must match the Chat app config):
   - Env: `GOOGLE_CHAT_SERVICE_ACCOUNT_FILE=/path/to/service-account.json` (default account only), or
   - Config: see [Config highlights](#config-highlights). `openclaw channels add --channel googlechat` also accepts `--audience-type`, `--audience`, `--webhook-path`, and `--webhook-url`.
8. Start the gateway. Google Chat will POST to your webhook path (default `/googlechat`).

## Add to Google Chat

Once the gateway is running and your email is on the visibility list:

1. Go to [Google Chat](https://chat.google.com/).
2. Click the **+** (plus) icon next to **Direct Messages**.
3. Search for the **App name** you configured in the Google Cloud Console.
   - The bot does _not_ appear in the Marketplace browse list because it is a private app. Search for it by name.
4. Select the bot, click **Add** or **Chat**, and send a message.

## Public URL (Webhook-only)

Google Chat webhooks require a public HTTPS endpoint. For security, expose **only the `/googlechat` path** to the internet and keep the OpenClaw dashboard and other endpoints private.

### Option A: Tailscale Funnel (Recommended)

Use Tailscale Serve for the private dashboard and Funnel for the public webhook path.

1. Check what address your gateway is bound to:

   ```bash
   # Linux (iproute2):
   ss -tlnp | grep 18789

   # macOS (no ss):
   lsof -iTCP:18789 -sTCP:LISTEN
   ```

   Note the IP (e.g., `127.0.0.1`, `0.0.0.0`, or a Tailscale `100.x.x.x` address).

2. Expose the dashboard to the tailnet only (port 8443):

   ```bash
   # If bound to localhost (127.0.0.1 or 0.0.0.0):
   tailscale serve --bg --https 8443 http://127.0.0.1:18789

   # If bound to a Tailscale IP only:
   tailscale serve --bg --https 8443 http://100.x.x.x:18789
   ```

3. Expose only the webhook path publicly:

   ```bash
   # If bound to localhost (127.0.0.1 or 0.0.0.0):
   tailscale funnel --bg --set-path /googlechat http://127.0.0.1:18789/googlechat

   # If bound to a Tailscale IP only:
   tailscale funnel --bg --set-path /googlechat http://100.x.x.x:18789/googlechat
   ```

4. If prompted, visit the authorization URL shown in the output to enable Funnel for this node.

5. Verify:

   ```bash
   tailscale serve status
   tailscale funnel status
   ```

Your public webhook URL is `https://<node-name>.<tailnet>.ts.net/googlechat`. The dashboard stays tailnet-only at `https://<node-name>.<tailnet>.ts.net:8443/`. Use the public URL (without `:8443`) in the Google Chat app config.

> Note: This configuration persists across reboots. Remove it later with `tailscale funnel reset` and `tailscale serve reset`.

### Option B: Reverse Proxy (Caddy)

Proxy only the webhook path:

```caddy
your-domain.com {
    reverse_proxy /googlechat* localhost:18789
}
```

### Option C: Cloudflare Tunnel

Configure the tunnel ingress rules to route only the webhook path:

- **Path**: `/googlechat` -> `http://localhost:18789/googlechat`
- **Default rule**: HTTP 404 (Not Found)

## How it works

**Request verification.** OpenClaw checks the Google token on every request against `audienceType` and `audience`:

| `audienceType`     | `audience`               |
| ------------------ | ------------------------ |
| `"app-url"`        | Your HTTPS webhook URL   |
| `"project-number"` | The Cloud project number |

A Google Workspace add-on with `app-url` also needs `appPrincipal`: the app's numeric OAuth 2.0 client ID (21 digits, not an email). Without it, verification fails with a logged warning.

**Direct messages.** Unknown senders receive a pairing code. Approve it with `openclaw pairing approve googlechat <code>`. DMs share the agent's main session unless you set `session.dmScope` (see [Session](/concepts/session)).

To send one person's DMs to a specific agent, bind `peer: { kind: "direct", id: "users/<userId>" }`, using the ID shown in the pairing message. A bare numeric ID does not match. A binding on the DM's `spaces/<spaceId>` takes precedence.

**Spaces.** Each space has its own session, `agent:<agentId>:googlechat:group:<spaceId>`. The bot answers only when @-mentioned unless you change `requireMention`. Set `botUser` (for example `users/1234567890`) if mentions are not detected. Replies are top-level by default; set `replyToMode: "first"` or `"all"` to reply in the thread.

**Approvals.** Exec and plugin approvals that start in Google Chat appear as a card in the same space or thread. This needs an approver in `allowFrom` or `defaultTo` with a numeric `users/<id>` value. **Review in OpenClaw** appears when `gateway.publicOrigin` is set and the Control UI is enabled. If the card cannot be sent, you get a `/approve <id> <decision>` prompt.

### Inbound durability

OpenClaw saves each `MESSAGE` event before it returns `200`, so messages survive a Gateway restart. Card clicks and other events are not saved. If saving fails, the webhook returns `503` and Google Chat can retry. A crash during delivery can replay a turn.

The `200` for a saved message carries the header `x-openclaw-delivery-accepted: durable`, which a reverse proxy can check.

## Targets

Use these identifiers for delivery and allowlists:

- Direct messages: `users/<userId>` (recommended).
- Spaces: `spaces/<spaceId>`.
- Raw email `name@example.com` is mutable and only used for allowlist matching when `channels.googlechat.dangerouslyAllowNameMatching: true`.
- Deprecated: `users/<email>` is treated as a user id, not an email allowlist entry.
- Prefixes `googlechat:`, `google-chat:`, and `gchat:` are accepted and stripped.

## Config highlights

```json5
{
  channels: {
    googlechat: {
      enabled: true,
      serviceAccountFile: "/path/to/service-account.json",
      // or serviceAccount: { source: "file", provider: "filemain", id: "/channels/googlechat/serviceAccount" }
      audienceType: "app-url",
      audience: "https://gateway.example.com/googlechat",
      appPrincipal: "123456789012345678901", // add-on verification only; numeric OAuth client ID
      webhookPath: "/googlechat",
      botUser: "users/1234567890", // optional; helps mention detection
      allowBots: false,
      dmPolicy: "pairing",
      allowFrom: ["users/1234567890"],
      groupPolicy: "allowlist",
      groups: {
        "spaces/AAAA": {
          enabled: true,
          requireMention: true,
          users: ["users/1234567890"],
          systemPrompt: "Short answers only.",
        },
      },
      typingIndicator: "message",
      mediaMaxMb: 20,
    },
  },
}
```

Notes:

- Service account credentials: `serviceAccountFile` (path) or `serviceAccount` (inline JSON string, object, or env/file/exec/store SecretRef). Env vars `GOOGLE_CHAT_SERVICE_ACCOUNT` (inline JSON) and `GOOGLE_CHAT_SERVICE_ACCOUNT_FILE` (path) apply to the default account only. Multi-account setups use `channels.googlechat.accounts.<id>` with the same keys, including per-account `serviceAccount` SecretRefs.
- Accounts follow the [shared account schema](/gateway/config-channels/shared-policies#multi-account-all-channels). Named accounts do not inherit credentials, `enabled`, or `dangerouslyAllowNameMatching` from `accounts.default`.
- Default webhook path is `/googlechat` when `webhookPath` is unset. `webhookUrl` can supply the path instead.
- Group keys must be stable space ids (`spaces/<spaceId>`). Display-name keys are deprecated and logged as such.
- `dangerouslyAllowNameMatching` re-enables mutable email principal matching for allowlists (break-glass compatibility mode). Doctor warns about email entries.
- `typingIndicator`: `message` (default) posts a `_<Bot> is typing..._` placeholder and edits it into the first reply. `none` disables it. `reaction` needs user OAuth, so it falls back to `message` with a logged error.
- `mediaMaxMb` caps each inbound attachment (default 20 MB). Google Drive files are not downloaded; the agent is told to ask for a direct upload. Outbound local-file uploads use the shared media byte policy instead: the Google Chat account's `mediaMaxMb` (or channel-level `channels.googlechat.mediaMaxMb`) takes precedence, then `agents.defaults.mediaMaxMb`, then the shared 5 MiB default. Google Chat also limits uploads to 200 MiB. Configure the account or channel `mediaMaxMb` to raise the outbound limit; this does not change the separate inbound default.
- Bot-authored messages are ignored by default. With `allowBots: true`, accepted bot messages use shared [bot loop protection](/channels/bot-loop-protection): configure `channels.defaults.botLoopProtection`, then override with `channels.googlechat.botLoopProtection` or `channels.googlechat.groups.<space>.botLoopProtection`.

The plugin signs in as a service account, so features that need Google user authentication are not available:

- Reactions. Remove old reaction settings with `openclaw doctor --fix`.
- Listing custom emoji.

### Send files as the bot

For a private Google Chat app, OpenClaw can attach local files to final replies or sends in spaces and DMs in the app's Workspace organization that don't allow external users. No user OAuth setup is needed. The outbound size limit comes from the applicable account or channel `mediaMaxMb`, then `agents.defaults.mediaMaxMb`, and defaults to 5 MiB if neither is set; Google Chat's 200 MiB upload ceiling still applies. Regular sends still display HTTP(S) media as links.

```bash
openclaw message send --channel googlechat --target spaces/AAAA --media ./report.pdf
```

Secrets reference details: [Secrets Management](/gateway/secrets).

## Troubleshooting

### 405 Method Not Allowed

If Google Cloud Logs Explorer shows errors like:

```text
status code: 405, reason phrase: HTTP error response: HTTP/1.1 405 Method Not Allowed
```

The webhook handler is not registered. Common causes:

1. **Channel not configured**: the `channels.googlechat` section is missing. Verify with:

   ```bash
   openclaw config get channels.googlechat
   ```

   If it returns "Config path not found", add the configuration (see [Config highlights](#config-highlights)).

2. **Plugin not enabled**: check plugin status:

   ```bash
   openclaw plugins list | grep googlechat
   ```

   If it shows "disabled", run `openclaw plugins enable googlechat` and check the [application result](/plugins/manage-plugins#apply-changes-and-inspect).

3. **Configuration not applied**: check [hot reload](/gateway/configuration/hot-reload) status and Gateway logs. Start the Gateway if it is offline. If you changed the service environment, restart the Gateway to load it.

Verify the channel is running:

```bash
openclaw channels status
# Should show: Google Chat default: enabled, configured, ...
```

### Other issues

- `openclaw channels status --probe` surfaces auth errors and missing audience config (`audience` and `audienceType` are both required).
- If no messages arrive, confirm the Chat app's webhook URL and trigger configuration.
- If mention gating blocks replies, set `botUser` to the app's user resource name and check `requireMention`.
- `openclaw logs --follow` while sending a test message shows whether requests reach the gateway.

## Related

- [Channels Overview](/channels) — all supported channels
- [Channel routing](/channels/channel-routing) — session routing for messages
- [Gateway configuration](/gateway/configuration)
- [Groups](/channels/groups) — group chat behavior and mention gating
- [Pairing](/channels/pairing) — DM authentication and pairing flow
- [Security](/gateway/security) — access model and hardening
