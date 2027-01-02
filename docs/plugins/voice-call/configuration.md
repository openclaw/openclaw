---
summary: "Plugin config keys, the call owner, the config reference table, and session scope"
read_when:
  - You are setting up voice-call plugin config keys
  - You need the default for a voice-call config key
  - You are choosing how call sessions are scoped
title: "Voice call configuration"
sidebarTitle: "Configuration"
---

Part of the [Voice call plugin](/plugins/voice-call) guide.

## Configuration

If the selected provider is missing credentials, the Gateway starts without Voice Call and logs a
warning that names the missing keys. Commands, RPC calls, and agent tools report the same keys.

<Note>
These credentials accept [SecretRefs](/reference/secretref-credential-surface): `twilio.authToken`, `realtime.providers.*.apiKey`, `streaming.providers.*.apiKey`, `tts.providers.*.apiKey`, and `numbers.*.tts.providers.*.apiKey`.

If the plugin is enabled, an unavailable per-number SecretRef blocks startup or rejects a config reload, even for a number that has had no calls.
</Note>

```json5
{
  plugins: {
    entries: {
      "voice-call": {
        enabled: true,
        config: {
          provider: "twilio", // or "telnyx" | "plivo" | "mock"
          fromNumber: "+15550001234", // or TWILIO_FROM_NUMBER for Twilio
          toNumber: "+15550005678",
          sessionScope: "per-phone", // per-phone | per-call | main
          numbers: {
            "+15550009999": {
              inboundGreeting: "Silver Fox Cards, how can I help?",
              responseSystemPrompt: "You are a concise baseball card specialist.",
              tts: {
                providers: {
                  openai: { speakerVoice: "alloy" },
                },
              },
            },
          },

          twilio: {
            accountSid: "ACxxxxxxxx",
            authToken: "...",
            // region: "ie1", // optional: us1 | ie1 | au1; defaults to us1
          },
          telnyx: {
            apiKey: "...",
            connectionId: "...",
            // Telnyx webhook public key from the Mission Control Portal
            // (Base64; can also be set via TELNYX_PUBLIC_KEY).
            publicKey: "...",
            // Optional: clean caller audio on inbound realtime calls. Telnyx bills it per minute.
            // noiseSuppression: true,
          },
          plivo: {
            authId: "MAxxxxxxxxxxxxxxxxxxxx",
            authToken: "...",
          },

          // Webhook server
          serve: {
            port: 3334,
            path: "/voice/webhook",
          },

          // Webhook security (recommended for tunnels/proxies)
          webhookSecurity: {
            allowedHosts: ["voice.example.com"],
            trustedProxyIPs: ["100.64.0.1"],
          },

          // Public exposure (pick one)
          // publicUrl: "https://example.ngrok.app/voice/webhook",
          // tunnel: { provider: "ngrok" },
          // tailscale: { mode: "funnel", port: 8443, path: "/voice/webhook" },

          outbound: {
            defaultMode: "notify", // notify | conversation
          },

          streaming: { enabled: true /* Twilio only; see Streaming transcription */ },
          realtime: { enabled: false /* see Realtime voice conversations */ },
        },
      },
    },
  },
}
```

### Choose the call owner

With one configured agent, Voice Call uses it automatically. With
multiple agents, set `plugins.entries.voice-call.config.agentId` to the agent that should
answer and own calls; there is no fallback to `main`. Per-number routes can choose different
agents for inbound calls, but you still need `agentId`.

If startup reports that Voice Call has no explicit owner, list your agents with
`openclaw agents list`, set `agentId`, and rerun `openclaw voicecall setup`.

Calls use the owning agent's tool policy. When an agent in a group chat places a call,
the other party's turns also stay within that group's tool policy, including its
`toolsBySender["*"]` entry.

### Config reference

Top-level keys under `plugins.entries.voice-call.config` not shown above:

| Key                             | Default      | Notes                                                                                                                           |
| ------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`                       | `false`      | Master on/off switch.                                                                                                           |
| `inboundPolicy`                 | `"disabled"` | `disabled` \| `allowlist` \| `pairing` \| `open`. See [Inbound calls](/plugins/voice-call/tts-and-inbound-calls#inbound-calls). |
| `allowFrom`                     | `[]`         | E.164 allowlist for `inboundPolicy: "allowlist"`.                                                                               |
| `callbacks`                     | disabled     | Accepts recent outbound recipients only for realtime calls; classic STT/TTS still applies the inbound policy.                   |
| `maxDurationSeconds`            | `300`        | Hard per-call duration cap, enforced regardless of answered state.                                                              |
| `staleCallReaperSeconds`        | `120`        | See [Stale call reaper](/plugins/voice-call/tts-and-inbound-calls#stale-call-reaper). `0` disables it.                          |
| `silenceTimeoutMs`              | `800`        | End-of-speech silence detection for the classic (non-realtime) flow.                                                            |
| `transcriptTimeoutMs`           | `180000`     | Max wait for a caller transcript before giving up on a turn.                                                                    |
| `ringTimeoutMs`                 | `30000`      | Ring timeout for outbound calls.                                                                                                |
| `maxConcurrentCalls`            | `1`          | Outbound calls beyond this limit are rejected.                                                                                  |
| `outbound.notifyHangupDelaySec` | `3`          | Seconds to wait after TTS before auto-hangup in notify mode.                                                                    |
| `skipSignatureVerification`     | `false`      | Local testing only; never enable in production.                                                                                 |
| `store`                         | unset        | Overrides the default `$OPENCLAW_STATE_DIR/voice-calls` path (normally `~/.openclaw/voice-calls`).                              |
| `agentId`                       | sole agent   | Agent used for response generation and session storage. Set explicitly with multiple agents.                                    |
| `responseModel`                 | unset        | Overrides the agent's model for classic responses and realtime agent consults.                                                  |
| `responseSystemPrompt`          | generated    | Custom system prompt for classic responses.                                                                                     |
| `responseTimeoutMs`             | `30000`      | Timeout for classic response generation (ms).                                                                                   |

Twilio defaults to its US1 REST endpoint. To process calls in another
Region, set `twilio.region` to `ie1` or `au1` and use credentials from
that Region. See
[Twilio's non-US REST API guide](https://www.twilio.com/docs/global-infrastructure/using-the-twilio-rest-api-in-a-non-us-region).

To clean the caller's audio on inbound realtime calls, see
[Telnyx noise suppression](/plugins/voice-call/realtime-and-streaming#telnyx-noise-suppression).

### Twilio call recording

Recording is off by default. Set
`plugins.entries.voice-call.config.twilio.record: true` to record **every outbound
call** placed using the configured Twilio account, including notify and
conversation calls. Omit the setting or set it to `false` to turn it off for new
calls. Inbound calls are unaffected.

<Warning>
Recording starts when the call is answered. Obtain all required participant
consent **before placing the call**, and comply with applicable recording laws.
This setting does not play a recording announcement or wait for spoken consent.
Leave it off if consent has not already been arranged for every outbound call.
</Warning>

Twilio stores the audio. Manage recording access, retention, deletion, and
charges in your Twilio account. OpenClaw does not download recordings. See the
[Twilio Call resource](https://www.twilio.com/docs/voice/api/call-resource#record).

### Twilio voicemail detection tuning

Set `voicemail.detection: "twilio"` to enable answering-machine detection.
These optional `voicemail` keys tune Twilio's detection on outbound calls:

| Key                                    | Default | Allowed range                             |
| -------------------------------------- | ------- | ----------------------------------------- |
| `machineDetectionSpeechThresholdMs`    | `6000`  | `1000`–`6000` ms                          |
| `machineDetectionSpeechEndThresholdMs` | `1200`  | `500`–`5000` ms                           |
| `machineDetectionSilenceTimeoutMs`     | `5000`  | `2000`–`10000` ms                         |
| `machineDetectionTimeoutMs`            | `30000` | `3000`–`59000` ms, in multiples of `1000` |

The speech threshold defaults to Twilio's maximum so that talkative people and long business
greetings are less often mistaken for machines. Twilio's own default is `2400` ms. A higher
threshold also delays machine detection. See
[Twilio's AMD tuning reference](https://www.twilio.com/docs/voice/answering-machine-detection#optional-api-tuning-parameters).

To choose what happens when a machine answers, see
[Reports, callbacks, and voicemail](/plugins/voice-call/realtime-and-streaming#reports-callbacks-and-voicemail).

<AccordionGroup>
  <Accordion title="Provider exposure and security notes">
    - Twilio, Telnyx, and Plivo all require a **publicly reachable** webhook URL.
    - Telnyx requires `telnyx.publicKey` (or `TELNYX_PUBLIC_KEY`) unless `skipSignatureVerification` is true.
    - On ngrok free tier, set `publicUrl` to the exact ngrok URL. If that URL changes, Twilio signatures fail. In production, use a stable domain or a Tailscale funnel.
    - `tunnel.allowNgrokFreeTierLoopbackBypass: true` trusts forwarding headers from loopback requests when `tunnel.provider="ngrok"` and `serve.bind` is loopback. Valid Twilio signatures are still required.
    - `tailscale.port` selects the external HTTPS port for `tailscale.mode` and for `tunnel.provider: "tailscale-serve" | "tailscale-funnel"`. The default is `443`. Funnel accepts only `443`, `8443`, or `10000`; Serve accepts any valid port.

  </Accordion>
  <Accordion title="Streaming connection caps">
    - `streaming.preStartTimeoutMs` (default `5000`) closes sockets that never send a valid `start` frame.
    - `streaming.maxPendingConnections` (default `32`) caps total unauthenticated pre-start sockets.
    - `streaming.maxPendingConnectionsPerIp` (default `4`) caps unauthenticated pre-start sockets per source IP.
    - `streaming.maxConnections` (default `128`) caps all open media stream sockets (pending + active).

  </Accordion>
  <Accordion title="Legacy config migrations">
    Run `openclaw doctor --fix` to update an older config. It makes these changes and keeps any current values:

    - `provider: "log"` → `provider: "mock"`
    - `twilio.from` → `fromNumber`
    - `streaming.sttProvider` → `streaming.provider`
    - `streaming.openaiApiKey` → `streaming.providers.openai.apiKey`
    - `streaming.sttModel` → `streaming.providers.openai.model`
    - `streaming.silenceDurationMs` → `streaming.providers.openai.silenceDurationMs`
    - `streaming.vadThreshold` → `streaming.providers.openai.vadThreshold`
    - `realtime.agentContext.includeSystemPrompt` is removed.

  </Accordion>
</AccordionGroup>

## Session scope

| `sessionScope`        | Behavior                                                                                                                                     |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `per-phone` (default) | Repeat calls from the same caller keep conversation memory.                                                                                  |
| `per-call`            | Each call starts fresh. Use it for reception, booking, IVR, or Google Meet bridges, where one phone number may represent different meetings. |
| `main`                | Every call joins the agent's main session and shares its history. Use it only when you want that shared context.                             |

`main` uses `agent:<agentId>:main`, or `global` when core `session.scope` is `"global"`. It ignores a custom `session.mainKey`.

### Consult the chat placing an outbound call

Set `realtime.allowRequesterConsult` to `true` only if your calling agents can
safely share chat context with recipients. The default is off. For one realtime
conversation, the agent can pass `consultSession: "requester"` to
`voice_call` with `action: "initiate_call"` and `mode: "conversation"`.

If `callbacks.enabled` is true, the tool rejects requester consults before
dialing. Enabling callbacks later does not make a requester call eligible.
Omit `consultSession` for normal calls with callbacks.

The Gateway checks the selected runtime before dialing. Requester consults
require the embedded runtime or bundled Codex with a private, agent-managed
local app-server home. User-scoped homes, proxies and remote servers are
not eligible. Each consult checks the actual runtime again. A failed
isolation check stops that consult instead of trying a fallback model.

Only an authorized owner can request this. The tool selects its own current
chat, not a supplied key. Consults write guest turns into that chat. The
Gateway rechecks the owner and chat before each consult. A reset, access
loss, or restart stops further requester consults. These calls cannot resume
after a restart or rollback. Ordinary calls keep their usual recovery behavior.

On restart, the Gateway checks the provider and a saved fingerprint of the
Twilio Account SID or Plivo Auth ID before it queries or ends an interrupted
requester call. Rotating the auth token does not change that fingerprint.
If the account differs or cannot be verified (including Telnyx and records
without a fingerprint), the Gateway leaves the call pending. It does not
contact the carrier for recovery or accept late events to settle the call.
Restore the original account and restart, or verify the call manually.

A hangup request alone does not release the slot. If the original carrier
cannot confirm termination, the next dial or restart retries recovery.
The latest unsettled snapshot stays within the 1,000-record history limit.

Run `openclaw voicecall status --json` against the running Gateway. The
`pendingRecovery` list shows the provider, call ID and any saved carrier ID
for interrupted calls holding a slot. They are not active calls.

**Only after verifying with the original carrier that the call never started
or has ended**, an admin can release the slot. Include the exact saved
`providerCallId` when present. Omit it only if no carrier ID was recorded:

```bash
openclaw gateway call voicecall.confirmEnded --params '{"callId":"<id>","providerCallId":"<carrier-id>","carrierChecked":true}'
```

This marks the interrupted attempt as failed. It does not hang up a call.
If `settled` is false, recheck status. A carrier event may have arrived.

Before rollback, drain requester calls, resolve pending recovery, and verify
reports in their original chats. Restore the older binary with its saved
configuration without `allowRequesterConsult`. Ordinary callbacks can stay
enabled. In v2026.12.26 and v2026.12.27, requester history shows the destination
as a `tel:` URI rather than a bare phone number. This keeps the carrier ID
searchable without making that call eligible for a callback. An independent
ordinary call to the same number can still authorize a callback.

A missing or
ineligible chat or disabled consult policy prevents dialing with this option.
Consults skip fast search and stop if the chat is replaced. The recipient
remains a guest. Omit the option for normal routing. It doesn't change
callbacks or where reports go after hangup.

### Shared session for inbound realtime consults

Set `realtime.inboundConsultSessionKey` to the exact key of an existing session
owned by the routed agent, such as `agent:support:phone-desk`. Ordinary inbound
calls then use that session for live agent consults, even with `per-call` scope.

Use a dedicated session. A later caller can hear details from staff notes and
earlier callers, even with read-only tools. Keep only information that every
caller may hear in this session. A caller ID allowlist cannot verify who is
speaking.

Pinned consults skip fast context. If the session is missing or unavailable,
the consult fails without creating a replacement or falling back. Each call
still opens a fresh carrier connection. Callbacks, outbound calls, and post-call
reports keep their usual routing.
