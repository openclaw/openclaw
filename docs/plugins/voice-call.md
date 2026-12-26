---
summary: "Place outbound and accept inbound voice calls via Twilio, Telnyx, or Plivo, with optional realtime voice and streaming transcription"
read_when:
  - You want to place an outbound voice call from OpenClaw
  - You are configuring or developing the voice-call plugin
  - You need realtime voice or streaming transcription on telephony
title: "Voice call plugin"
sidebarTitle: "Voice call"
---

The Voice Call plugin gives OpenClaw a phone line. It supports outbound notifications,
multi-turn conversations, full-duplex realtime voice, streaming transcription, and
inbound calls with allowlist policies.

**Providers:** `twilio`, `telnyx`, `plivo`, and `mock` (local development, no network).

<Note>
With a remote Gateway, install and configure the plugin on the machine that runs the Gateway.
</Note>

## Quick start

<Steps>
  <Step title="Install the plugin">
    <Tabs>
      <Tab title="From npm">
        ```bash
        openclaw plugins install @openclaw/voice-call
        ```
      </Tab>
      <Tab title="From a local folder (dev)">
        ```bash
        PLUGIN_SRC=./path/to/local/voice-call-plugin
        openclaw plugins install "$PLUGIN_SRC"
        cd "$PLUGIN_SRC" && pnpm install
        ```
      </Tab>
    </Tabs>

    Check the result with [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

  </Step>
  <Step title="Configure provider and webhook">
    Set config under `plugins.entries.voice-call.config` (see
    [Configuration](/plugins/voice-call/configuration)). At minimum: `provider`, provider
    credentials, `fromNumber`, and a publicly reachable webhook URL. With
    multiple agents, also set `agentId` to the agent that should own calls.

    #### Inbound calls and caller allowlisting

    Inbound calls are **disabled by default** (`inboundPolicy: "disabled"`). To
    accept inbound calls, set `inboundPolicy: "allowlist"` and list allowed caller
    numbers in E.164 format under `allowFrom`:

    ```json5
    {
      inboundPolicy: "allowlist",
      allowFrom: ["+15555550123"],
      inboundGreeting: "Hello! How can I help you today?",
    }
    ```

    See [Inbound calls](/plugins/voice-call/tts-and-inbound-calls#inbound-calls) for
    additional options such as per-number routes and greeting customization.

    #### Twilio Console configuration

    For an inbound Twilio number, configure the webhook fields in the **Twilio
    Console** under **Phone Numbers** → **Manage** → **Active numbers** → select
    your number → **Voice Configuration**:

    - **A call comes in:** Select **Webhook**, enter your public Voice Call webhook URL (`https://<public-url>/voice/webhook`), and select `HTTP POST`.
    - **Status Callback URL:** Enter `https://<public-url>/voice/webhook?type=status` and select `HTTP POST` so terminal inbound call events reach the plugin.

    <Warning>
    A Twilio phone number supports only one **A call comes in** handler.
    Pointing this webhook to OpenClaw replaces any existing routing on that
    number, including existing TwiML Bins, Twilio Studio Flows, or call
    forwarding rules.
    </Warning>

  </Step>
  <Step title="Verify setup">
    ```bash
    openclaw voicecall setup
    openclaw voicecall setup --json
    ```

    Checks plugin enablement, provider credentials, webhook exposure, agent
    ownership, and that only one audio mode (`streaming` or `realtime`) is active.

    <Note>
    `openclaw voicecall setup` verifies local Gateway configuration and
    webhook exposure only; it does not inspect or validate your remote Twilio
    Console settings. A passing setup check does not prove that the phone
    number routes to your Gateway or that a call will connect and speak.
    </Note>

  </Step>
  <Step title="Smoke test">
    #### Outbound test

    ```bash
    openclaw voicecall smoke
    openclaw voicecall smoke --to "+15555550123"
    ```

    Both are dry runs by default. Add `--yes` to place a short outbound
    notify call:

    ```bash
    openclaw voicecall smoke --to "+15555550123" --yes
    ```

    #### Inbound test

    Outbound smoke testing verifies carrier dialing and credentials, but it does
    not test inbound routing or caller admission. To verify inbound calls:

    1. Call your configured Twilio phone number (`fromNumber`) from an allowlisted phone matching an entry in `allowFrom`.
    2. Confirm the call is answered, the greeting speaks, and the assistant responds to spoken dialogue.
    3. Check `openclaw voicecall tail` or `openclaw logs --follow` to confirm webhook receipt and session activity.

  </Step>
</Steps>

<Warning>
For Twilio, Telnyx, and Plivo, setup must resolve to a **public webhook URL**.
If `publicUrl`, the tunnel URL, the Tailscale URL, or the serve fallback
resolves to loopback or private network space, setup fails instead of
starting a provider that cannot receive carrier webhooks.
</Warning>

<a id="where-each-section-moved" />

## Guides

<a id="configuration" />
<a id="choose-the-call-owner" />
<a id="config-reference" />
<a id="provider-exposure-and-security-notes" />
<a id="streaming-connection-caps" />
<a id="legacy-config-migrations" />
<a id="session-scope" />

### Voice call configuration

[Configuration](/plugins/voice-call/configuration): config keys, the call owner, recording, voicemail detection, and session scope.

<a id="realtime-voice-conversations" />
<a id="hangup-detection" />
<a id="tool-policy" />
<a id="agent-voice-context" />
<a id="realtime-provider-examples" />
<a id="google-gemini-live" />
<a id="openai" />
<a id="streaming-transcription" />
<a id="streaming-provider-examples" />
<a id="openai-2" />
<a id="xai" />

### Voice call realtime and streaming

[Realtime and streaming](/plugins/voice-call/realtime-and-streaming): realtime voice models, call briefs, hangup detection, tool policy, and streaming transcription.

<a id="tts-for-calls" />
<a id="tts-examples" />
<a id="core-tts-only" />
<a id="override-to-elevenlabs-calls-only" />
<a id="openai-model-override-deep-merge" />
<a id="inbound-calls" />
<a id="per-number-routing" />
<a id="spoken-output-contract" />
<a id="conversation-startup-behavior" />
<a id="twilio-stream-disconnect-grace" />
<a id="stale-call-reaper" />

### Voice call TTS and inbound calls

[TTS and inbound calls](/plugins/voice-call/tts-and-inbound-calls): call voices, inbound policy, per-number routing, and the stale call reaper.

<a id="webhook-security" />
<a id="param-webhook-security-allowed-hosts" />
<a id="param-webhook-security-trust-forwarding-headers" />
<a id="param-webhook-security-trusted-proxy-ips" />
<a id="cli" />
<a id="agent-tool" />
<a id="gateway-rpc" />

### Voice call security and interfaces

[Security and interfaces](/plugins/voice-call/security-and-interfaces): webhook security, the CLI, the agent tool, and Gateway RPC.

<a id="troubleshooting" />
<a id="call-placement-fails-to-save-its-initial-record" />
<a id="setup-fails-webhook-exposure" />
<a id="provider-credentials-fail" />
<a id="calls-start-but-provider-webhooks-do-not-arrive" />
<a id="signature-verification-fails" />
<a id="google-meet-twilio-joins-fail" />
<a id="realtime-call-has-no-speech" />

### Voice call troubleshooting

[Troubleshooting](/plugins/voice-call/troubleshooting): setup, webhook, credential, signature, Google Meet, and silent-call fixes.

## Related

- [Talk mode](/nodes/talk)
- [Text-to-speech](/tools/tts)
- [Voice wake](/nodes/voicewake)
- [Google Meet plugin](/plugins/google-meet) - Meet calls, including Twilio sessions delegated through Voice Call
- [`openclaw voicecall`](/cli/voicecall) - the plugin-provided CLI command, which appears only when this plugin is installed
