---
summary: "Twilio and SignalWire SMS/MMS setup, and webhook and delivery settings"
read_when:
  - You want to connect OpenClaw to SMS or MMS through Twilio
  - You want to send or receive SMS or MMS through SignalWire
  - You need SMS/MMS webhook or allowlist setup
title: "SMS"
---

The official SMS plugin receives and sends SMS text and MMS attachments through a Twilio phone number or Messaging Service. It supports direct messages only.

Twilio remains the default. Set `provider: "signalwire"` on an SMS account to
send and receive SMS and MMS through SignalWire. An outbound message ID means
SignalWire accepted the request, not that the recipient received the message;
see [Delivery status](#delivery-status).

For Twilio's service policies, see its [privacy notice](https://www.twilio.com/en-us/legal/privacy)
and [terms of service](https://www.twilio.com/en-us/legal/tos).

## Use SignalWire

Set `accountSid` to your Project ID, `authToken` to an API token with the
Messaging scope (add the Numbers scope so the status check can verify the
webhook), `webhookSigningKey` to the project's Signing Key,
`signalwireSpaceUrl` to the Space hostname (for example
`my-space.signalwire.com`), and `fromNumber` to your E.164 sender. Use
[SecretRefs](/gateway/secrets) for the API token and Signing Key. If you also
use Twilio, configure separate named accounts and use a distinct `webhookPath`
for each one.

Set `publicWebhookUrl` to the public HTTPS URL that reaches `webhookPath` on your
Gateway, without credentials or a fragment. In SignalWire, set the phone
number's incoming-message cXML (LaML) webhook to exactly that URL with method
`POST`. OpenClaw asks
SignalWire to send delivery updates for each outbound message to the same URL
with `openclaw_sms_event=status` added to the query, so don't use that query
parameter yourself.

OpenClaw accepts a SignalWire request only when its `X-SignalWire-Signature`
matches the Signing Key and the exact URL. Messages for another project or
number, or from a sender that isn't an E.164 number, are acknowledged but never
reach the agent. Pairing codes are sent through SignalWire. If a send times out
after dispatch, check SignalWire before resending to avoid duplicates.

To send from a named account such as `wire`, select it with `--account`:

```bash
openclaw message send --channel sms --account wire --target +12505550124 --message "hello"
```

## Before you begin

For Twilio, you need:

- A Twilio account with an SMS-capable phone number, or a Messaging Service. MMS needs an MMS-capable sender and a supported destination country and carrier.
- The Twilio Account SID and Auth Token.
- A public HTTPS URL that reaches your OpenClaw Gateway.
- A sender policy: `pairing` (default) for private use, `allowlist` for preapproved numbers, or `open` only for intentionally public access.

One Twilio number can serve both SMS and [Voice Call](/plugins/voice-call). Their webhooks are separate in Twilio and on the Gateway; keep both routes configured.

## US A2P / 10DLC delivery

Messages from a US local 10DLC number to US recipients require US A2P 10DLC registration. Without it, carriers can block delivery even when OpenClaw is set up correctly. Toll-free numbers and short codes use separate verification.

Confirm in Twilio that:

- The account is paid; trial accounts cannot register.
- The Compliance Profile, Brand, and Campaign are approved.
- The number has A2P status `REGISTERED` and is in the Sender Pool of the approved Campaign's Messaging Service.
- The Campaign describes your real use case, with matching sample messages and complete opt-in evidence.
- Consent is voluntary, separate from service terms, and recorded, and you honor opt-out keywords.

See Twilio's [A2P 10DLC overview](https://www.twilio.com/docs/messaging/compliance/a2p-10dlc), [registration quickstart](https://www.twilio.com/docs/messaging/compliance/a2p-10dlc/quickstart), and [required business and campaign information](https://www.twilio.com/docs/messaging/compliance/a2p-10dlc/collect-business-info) for current requirements. This is setup guidance, not legal advice.

| Registration error                                      | Meaning                                                                    |
| ------------------------------------------------------- | -------------------------------------------------------------------------- |
| [`30909`](https://www.twilio.com/docs/api/errors/30909) | The message flow or call to action is incomplete or unverifiable           |
| [`30923`](https://www.twilio.com/docs/api/errors/30923) | Consent is required for service or purchase, or bundled with service terms |
| [`30893`](https://www.twilio.com/docs/api/errors/30893) | The sample messages do not match the declared use case                     |

## Quick Setup

<Steps>
  <Step title="Install the plugin">
    ```bash
    openclaw plugins install @openclaw/sms
    ```
  </Step>
  <Step title="Create or choose a Twilio sender">
    In Twilio, open **Phone Numbers > Manage > Active numbers** and choose an SMS-capable number (MMS-capable for attachments). Save the Account SID (`AC...`), Auth Token, and sender number, or the Messaging Service SID (`MG...`).
  </Step>

  <Step title="Configure the SMS channel">

Save this as `sms.patch.json5` and change the placeholders:

```json5
{
  channels: {
    sms: {
      enabled: true,
      accountSid: "ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      authToken: "twilio-auth-token",
      fromNumber: "+15551234567",
      publicWebhookUrl: "https://gateway.example.com/webhooks/sms",
      dmPolicy: "pairing",
    },
  },
}
```

```bash
openclaw config patch --file ./sms.patch.json5 --dry-run
openclaw config patch --file ./sms.patch.json5
```

  </Step>

  <Step title="Point Twilio at the Gateway webhook">
    In the Twilio phone number settings, open **Messaging** and set **A message comes in** to `https://gateway.example.com/webhooks/sms` with HTTP `POST`.
  </Step>

  <Step title="Expose the exact SMS webhook path">
    Your public URL must route the SMS path to the Gateway (default port `18789`). The same path serves outbound MMS attachments. With Tailscale Funnel:

```bash
tailscale funnel --bg --set-path /webhooks/sms http://127.0.0.1:<gateway-port>/webhooks/sms
tailscale funnel status
```

  </Step>

  <Step title="Start the Gateway and approve first sender">
    Run `openclaw gateway`, then text the Twilio number. The first message creates a pairing request, which expires after 1 hour:

```bash
openclaw pairing list sms
openclaw pairing approve sms <CODE>
```

  </Step>
</Steps>

## Configuration Examples

<a id="config-file" />

All keys live under `channels.sms` (and per account under `channels.sms.accounts.<id>`):

| Key                                     | Default         | Purpose                                                                                |
| --------------------------------------- | --------------- | -------------------------------------------------------------------------------------- |
| `enabled`                               | `true`          | Enable or disable the channel/account.                                                 |
| `provider`                              | `"twilio"`      | `"twilio"` or `"signalwire"`.                                                          |
| `accountSid`                            | —               | Twilio Account SID (`AC...`) or SignalWire Project ID (UUID).                          |
| `authToken`                             | —               | Twilio Auth Token or SignalWire API token; string or [SecretRef](/gateway/secrets).    |
| `signalwireSpaceUrl`                    | —               | SignalWire Space hostname, without `https://` or a path.                               |
| `webhookSigningKey`                     | —               | SignalWire Signing Key; string or [SecretRef](/gateway/secrets).                       |
| `fromNumber`                            | —               | E.164 sender number. Wins over `messagingServiceSid`.                                  |
| `messagingServiceSid`                   | —               | Messaging Service SID (`MG...`) used when no `fromNumber` resolves.                    |
| `defaultTo`                             | —               | Default destination for automation and agent-initiated sends without a target.         |
| `webhookPath`                           | `/webhooks/sms` | Gateway HTTP path for inbound Twilio webhooks.                                         |
| `publicWebhookUrl`                      | —               | Public Twilio webhook URL; required for signature validation and outbound MMS hosting. |
| `dangerouslyDisableSignatureValidation` | `false`         | Skip `X-Twilio-Signature` checks; local tunnel testing only.                           |
| `dmPolicy`                              | `"pairing"`     | `pairing`, `allowlist`, `open`, or `disabled`.                                         |
| `allowFrom`                             | `[]`            | Allowed sender numbers in E.164, or `"*"` with `dmPolicy: "open"`.                     |
| `textChunkLimit`                        | `1500`          | Maximum characters per outbound SMS chunk, capped at 1600.                             |
| `mediaMaxMb`                            | —               | Per-attachment limit in MiB; falls back to `agents.defaults.mediaMaxMb`.               |
| `accounts`, `defaultAccount`            | —               | Multi-account map and default account id.                                              |

### Environment variables

These apply to the default account only. Config values win.

| Variable                                        | Maps to                                            |
| ----------------------------------------------- | -------------------------------------------------- |
| `TWILIO_ACCOUNT_SID`                            | `accountSid`                                       |
| `TWILIO_AUTH_TOKEN`                             | `authToken`                                        |
| `TWILIO_PHONE_NUMBER` (alias `TWILIO_SMS_FROM`) | `fromNumber`                                       |
| `TWILIO_MESSAGING_SERVICE_SID`                  | `messagingServiceSid`                              |
| `SMS_PUBLIC_WEBHOOK_URL`                        | `publicWebhookUrl`                                 |
| `SMS_WEBHOOK_PATH`                              | `webhookPath`                                      |
| `SMS_ALLOWED_USERS`                             | `allowFrom` (comma-separated)                      |
| `SMS_TEXT_CHUNK_LIMIT`                          | `textChunkLimit`                                   |
| `SMS_DANGEROUSLY_DISABLE_SIGNATURE_VALIDATION`  | `dangerouslyDisableSignatureValidation` (`"true"`) |

You still need `channels.sms.enabled: true` in config. Restart a managed Gateway after changing its environment.

With `provider: "signalwire"`, the default account reads `SIGNALWIRE_PROJECT_ID`,
`SIGNALWIRE_API_TOKEN`, `SIGNALWIRE_SPACE_URL`, `SIGNALWIRE_SIGNING_KEY`, and
`SIGNALWIRE_PHONE_NUMBER` for the corresponding settings instead of `TWILIO_*`
variables. Signature bypass is not allowed for SignalWire.

<a id="default-outbound-target" />
<a id="messaging-service-sender" />

### SecretRef auth token

This example resolves the Auth Token from a SecretRef (`source: "env" | "file" | "exec" | "store"`), uses a Messaging Service sender, and sets a default destination:

```json5
{
  channels: {
    sms: {
      enabled: true,
      accountSid: "ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      authToken: { source: "env", provider: "default", id: "TWILIO_AUTH_TOKEN" },
      messagingServiceSid: "MGxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      defaultTo: "+15557654321",
      publicWebhookUrl: "https://gateway.example.com/webhooks/sms",
      dmPolicy: "pairing",
    },
  },
}
```

## Access control

`channels.sms.dmPolicy` and `channels.sms.allowFrom` follow the shared [DM policies](/channels/pairing#dm-policies). For a private assistant, prefer `dmPolicy: "allowlist"` with explicit E.164 numbers in `allowFrom`, such as `["+15557654321"]`. Under `allowlist`, an empty `allowFrom` rejects every sender and the Gateway logs a startup warning.

## Sending SMS

```bash
openclaw message send --channel sms --target sms:+15551234567 --message "hello"
```

The CLI requires `--target`. Without `--channel`, use `twilio-sms:+15551234567`; a bare `sms:` prefix belongs to iMessage.

Output is plain text: OpenClaw strips markdown, rewrites links as `label (url)`, and splits long replies at `textChunkLimit`.

### Sending MMS

```bash
openclaw message send \
  --channel sms \
  --target sms:+15551234567 \
  --message "photo" \
  --media ./photo.jpg
```

Twilio fetches the attachment from a tokenized HTTPS URL on the `publicWebhookUrl` path, so that URL must be reachable without HTTP authentication and cannot contain embedded userinfo.

<Warning>
Anyone with a media URL can open it for 10 minutes. Configure reverse-proxy and access logs to omit or redact the query string.
</Warning>

| Limit                        | Value                                                             |
| ---------------------------- | ----------------------------------------------------------------- |
| Outbound items per message   | 1                                                                 |
| Outbound JPEG, JPG, PNG, GIF | 5,000,000 bytes                                                   |
| Other outbound media types   | 500,000 bytes                                                     |
| `application/vcard`          | Media-only, no caption                                            |
| Inbound                      | 10 attachments, 5 MiB total. Others produce an unavailable notice |

`mediaMaxMb` applies on top of these. Carriers may enforce smaller limits. Inbound media is downloaded only after the sender is authorized, and only from Twilio hosts.

SignalWire accounts send one JPEG, PNG, or GIF of up to 500,000 bytes,
including the caption, and never resize or re-encode it. Other types and larger
images are rejected before anything is sent, so resize the image first.
`mediaMaxMb` can lower this limit.

SignalWire inbound MMS accepts up to 10 JPEG, PNG, GIF, or plain-text
attachments, 5 MiB in total. iPhones often send the caption as an extra text
attachment. OpenClaw downloads each attachment only from your configured Space
without sending your API token, and accepts only SignalWire's single redirect to
its own signed storage for your project. Other types, other hosts, and other
redirects produce an unavailable notice.

### Delivery status

OpenClaw records each outbound message's status from Twilio or SignalWire, and updates it from delivery callbacks when `publicWebhookUrl` is valid. Records hold no message bodies or phone numbers and are kept for up to 30 days or 5,000 messages per provider.

SignalWire usually doesn't report delivery for MMS, so an MMS that reaches `sent` is treated as complete.

## Verify Setup

1. Check the provider's webhook URL and method, recent inbound activity, and the latest outbound delivery state:

```bash
openclaw channels capabilities --channel sms
openclaw channels status --channel sms --probe --json
```

For SignalWire, the check reads the phone number's messaging webhook, which
needs an API token with the Numbers scope. If the token lacks that scope, or
the number uses a cXML application instead of a webhook URL, the check reports
the webhook as not remotely verified. In that case, confirm the number's
incoming-message webhook in the SignalWire Dashboard.

2. Text your SMS number and approve the pairing code.
3. Text again and confirm the agent replies.

### End-to-end test from macOS iMessage/SMS

On a Mac that can send carrier SMS through Messages, `imsg` can act as the sender:

```bash
imsg send --to "+15551234567" --service sms --text "OpenClaw SMS E2E $(date -u +%Y%m%dT%H%M%SZ)" --json
openclaw pairing list sms
openclaw pairing approve sms <CODE>
imsg send --to "+15551234567" --service sms --text "reply exactly SMS pong" --json
```

## Webhook security

OpenClaw validates `X-Twilio-Signature` using `publicWebhookUrl` and `authToken`. Keep `publicWebhookUrl` byte-for-byte the same as the URL in Twilio, including scheme, host, path, and query string. [Connection-override](https://www.twilio.com/docs/usage/webhooks/webhooks-connection-overrides) fragments (`#...`) are ignored.

| Limit                                 | Value                                                                  |
| ------------------------------------- | ---------------------------------------------------------------------- |
| Method and body                       | `POST` only, 32 KB maximum, read within five seconds                   |
| Pending body reads                    | 16 per client address, 64 per account route (429 above)                |
| Requests that fail parsing or signing | 429 above 300 requests per minute per client address                   |
| Accepted inbound messages             | 30 per minute per sender, 300 per minute per account route (429 above) |
| Delivery callbacks                    | 3,000 per minute per account route (503 above)                         |
| Signature validation disabled         | 30 per minute per client address for messages and callbacks            |

- Set [`gateway.trustedProxies`](/gateway/config-gateway) to include your reverse proxy, so unrelated clients do not share the proxy's limits.
- Inbound payloads must match the configured `accountSid` and either `fromNumber` or `MessagingServiceSid`. Mismatches are acknowledged but never reach the agent.
- Repeated `MessageSid` values are ignored for 24 hours (up to 20,000 per account).

Twilio retries `5xx` responses but not 429 by default, within 15 seconds overall, so callbacks can be lost. If final delivery state matters, save Message SIDs and poll Twilio's Message resource for messages that have not reached `delivered` or `undelivered` within 12 hours. See Twilio's [delivery logging guidance](https://www.twilio.com/docs/messaging/guides/outbound-message-logging).

SignalWire accounts use the same limits. OpenClaw validates
`X-SignalWire-Signature` with `webhookSigningKey` and ignores
`X-Twilio-Signature`. SignalWire webhooks must be form encoded without repeated
fields. Delivery updates are stored as described in
[Delivery status](#delivery-status); updates with an inbound or unknown status
are acknowledged without being stored.

<Warning>
Set `channels.sms.dangerouslyDisableSignatureValidation: true` only for local tunnel testing. Never use it on a public Gateway.
</Warning>

## Multi-account config

```json5
{
  channels: {
    sms: {
      accounts: {
        support: {
          enabled: true,
          accountSid: "ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
          authToken: "twilio-auth-token",
          fromNumber: "+15551234567",
          publicWebhookUrl: "https://gateway.example.com/webhooks/sms/support",
          webhookPath: "/webhooks/sms/support",
          dmPolicy: "allowlist",
          allowFrom: ["+15557654321"],
        },
      },
    },
  },
}
```

Each account must use a distinct `webhookPath`. Environment fallbacks apply only to the default account; `defaultAccount` changes which one that is.

## Troubleshooting

### Twilio returns 403 or OpenClaw rejects the webhook

Check that `publicWebhookUrl` exactly matches the URL configured in Twilio. Proxy rewrites and alternate hostnames can break signature validation.

### No pairing request appears

Run `openclaw channels status --channel sms --probe`. It reports mismatched webhook settings and, for Twilio, recent `11200` errors, which mean Twilio could not reach your webhook. Then check:

- Twilio **Messaging > A message comes in**, or the SignalWire number's incoming-message cXML webhook, points at `publicWebhookUrl` with `POST`.
- The tunnel or reverse proxy exposes the exact `webhookPath`.
- If the Gateway log shows a permanent invalid-payload failure, the callback's `AccountSid` and `To` (or `MessagingServiceSid`) match your config.

### Outbound sends fail

Confirm `accountSid`, `authToken`, and either `fromNumber` or `messagingServiceSid` are resolved. Twilio trial accounts can send only Twilio's predefined content to verified recipients in the sign-up country.

### Twilio accepts the send but delivery later fails

Run `openclaw channels status --channel sms --probe --json`. If the recent outbound status is `failed` or `undelivered`, look up its `messageSid` in Twilio. [`30034`](https://www.twilio.com/docs/api/errors/30034) means the sender is unregistered or not in the approved Campaign's Sender Pool. [`30035`](https://www.twilio.com/docs/api/errors/30035) means Twilio is still changing the number's registration; wait until its status is `REGISTERED`.

### Messages arrive but the agent does not answer

Check `dmPolicy` and `allowFrom`. With `pairing`, approve the sender first.

## Related

- [Channels overview](/channels)
- [Pairing](/channels/pairing)
- [Gateway security](/gateway/security)
- [Channel troubleshooting](/channels/troubleshooting)
- [Secrets management](/gateway/secrets)
- [Configuration — gateway](/gateway/config-gateway)
