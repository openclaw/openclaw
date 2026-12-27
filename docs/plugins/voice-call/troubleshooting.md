---
summary: "Fixes for voice-call setup, webhooks, signatures, Meet dial-in, and silent calls"
read_when:
  - A voice call fails to place or webhooks never arrive
  - Webhook signature verification fails
  - A realtime call connects but nobody speaks
title: "Voice call troubleshooting"
sidebarTitle: "Troubleshooting"
---

Part of the [Voice call plugin](/plugins/voice-call) guide.

## Troubleshooting

### Call placement fails to save its initial record

The call was not dialed. Restore write access to the state directory, then retry.

### Setup fails webhook exposure

Run setup from the same environment that runs the Gateway:

```bash
openclaw voicecall setup
openclaw voicecall setup --json
```

For `twilio`, `telnyx`, and `plivo`, `webhook-exposure` must be green. `publicUrl` cannot be a
local or private address, such as `localhost`, `0.0.0.0`, `10.x`, `192.168.x`, or a carrier-grade-NAT
address, because the carrier cannot reach it.

Use one public exposure path:

```json5
{
  plugins: {
    entries: {
      "voice-call": {
        config: {
          publicUrl: "https://voice.example.com/voice/webhook",
          // or
          tunnel: { provider: "ngrok" },
          // or
          tailscale: { mode: "funnel", port: 8443, path: "/voice/webhook" },
        },
      },
    },
  },
}
```

Then run:

```bash
openclaw voicecall setup
openclaw voicecall smoke
```

`voicecall smoke` is a dry run unless you pass `--yes`.

### Provider credentials fail

Check the selected provider and the required credential fields:

- Twilio: `twilio.accountSid`, `twilio.authToken`, and `fromNumber`, or
  `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_FROM_NUMBER`.
- Telnyx: `telnyx.apiKey`, `telnyx.connectionId`, `telnyx.publicKey`, and
  `fromNumber`, or `TELNYX_API_KEY`, `TELNYX_CONNECTION_ID`, and
  `TELNYX_PUBLIC_KEY`.
- Plivo: `plivo.authId`, `plivo.authToken`, and `fromNumber`, or
  `PLIVO_AUTH_ID` and `PLIVO_AUTH_TOKEN`.

Credentials must exist on the Gateway host. Editing a local shell profile
does not change the running Gateway's environment. Update its service environment
and restart the Gateway when changing environment-based credentials.

### Calls start but provider webhooks do not arrive

Confirm the provider console points at the exact public webhook URL:

```text
https://voice.example.com/voice/webhook
```

For a Twilio inbound number, configure both number-level callbacks in the
Twilio Console:

- **Voice webhook:** `https://voice.example.com/voice/webhook` using `POST`.
- **Status Callback:** `https://voice.example.com/voice/webhook?type=status` using `POST`.

`openclaw voicecall setup` cannot check Twilio Console settings.

Then inspect runtime state:

```bash
openclaw voicecall status --call-id <id>
openclaw voicecall tail
openclaw logs --follow
```

Common causes:

- `publicUrl` does not match the webhook URL configured with the provider. It must be the provider-facing URL, even when a reverse proxy maps it to a different `serve.path`.
- The tunnel URL changed after the Gateway started.
- A proxy forwards the request but strips or rewrites host/proto headers.
- Firewall or DNS routes the public hostname somewhere other than the Gateway.
- The Gateway was restarted without the Voice Call plugin enabled.

When a reverse proxy or tunnel is in front of the Gateway, set
`webhookSecurity.allowedHosts` to the public hostname, or use
`webhookSecurity.trustedProxyIPs` for a known proxy address. Use
`webhookSecurity.trustForwardingHeaders` only when the proxy boundary is
under your control.

### Signature verification fails

- Confirm the provider webhook URL exactly matches `publicUrl`, including scheme, host, and path. Telnyx signatures do not include the URL, so check `telnyx.publicKey` instead.
- For ngrok free-tier URLs, update `publicUrl` when the tunnel hostname changes.
- Check that the proxy preserves the original host and proto headers, or configure `webhookSecurity.allowedHosts`.
- Do not enable `skipSignatureVerification` outside local testing.

### Google Meet Twilio joins fail

Google Meet uses this plugin for Twilio dial-in joins. First verify Voice
Call:

```bash
openclaw voicecall setup
openclaw voicecall smoke --to "+15555550123"
```

Then verify the Google Meet transport explicitly:

```bash
openclaw googlemeet setup --transport twilio
```

If Voice Call is green but the Meet participant never joins, check the Meet
dial-in number, PIN, and `--dtmf-sequence`. The phone call can be healthy
while the meeting rejects an incorrect DTMF sequence. If the PIN is right but the prompt comes late,
raise the Google Meet plugin's `voiceCall.dtmfDelayMs` (default **12000 ms**).

Use `openclaw logs --follow` for the live trace, and `openclaw voicecall tail` for call
state and transcripts.

### Realtime call has no speech

Confirm only one audio mode is enabled: `realtime.enabled` and
`streaming.enabled` cannot both be true.

For realtime Twilio/Telnyx calls, also verify:

- A realtime provider plugin is loaded and registered.
- `realtime.provider` is unset or names a registered provider.
- The provider API key is available to the Gateway process.
- `openclaw logs --follow` shows realtime TwiML served, the realtime bridge started, and the initial greeting queued.

## Related

- [Voice call configuration](/plugins/voice-call/configuration)
- [Google Meet plugin](/plugins/google-meet)
