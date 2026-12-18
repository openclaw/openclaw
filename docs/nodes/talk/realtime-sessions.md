---
summary: "Voice selection from chat, realtime delegation, steering, transcripts, and browser Talk behavior"
read_when:
  - Wiring a realtime Talk client or a Gateway-controlled call
  - Changing voice selection, steering, or transcript handling
  - Debugging browser Talk microphone or transcription errors
title: "Talk realtime sessions and delegation"
sidebarTitle: "Realtime sessions"
---

In the browser Control UI, select **Tap to talk** in the empty **New Session**
composer to create a Gateway session with the selected settings and start Talk
without sending a first message. If you select a cloud or device placement,
start the session with a message or attachment and use Talk from the chat.

## Split speech in the browser

With `talk.realtime.mode: "stt-tts"`, browser Talk uses separate transcription,
agent, and speech steps instead of a realtime speech-to-speech provider. Every
utterance goes through the current chat session, so its configured model and
tool permissions apply. Set `talk.provider` and `talk.providers.<provider>` for
Talk output, or leave the provider unset to use the global `tts` configuration.

For local transcription, configure an audio entry in `tools.media.models` as
described in [Audio and voice notes](/nodes/audio). The browser uses the existing
Gateway transcription session; the Gateway passes the completed recording to
file transcription, with the same provider selection, input limits, timeout, and
fallback policy. Explicit streaming-provider selections and a matching
`agents.defaults.voiceModel` take precedence. File transcription produces a
final transcript after the utterance ends. The catalog marks it ready only when
a provider named by your media models, or a CLI command, is available.

Capture pauses during the agent response and speech playback, then resumes for
the next utterance. Stop cancels the call's own chat run and playback. A Talk
failure, including the two-minute answer timeout, ends capture and playback but
leaves the accepted chat run to finish in the conversation. Leaving the chat,
disconnecting, or switching away from Talk also detaches without cancelling
accepted work. Split Talk
does not offer realtime voice switching or camera input. Leaving the mode unset
preserves realtime Talk.

## Choose a Talk voice from chat

During an active browser, iOS, or Android realtime Talk call, ask the assistant
to list the available voices or switch to one. The browser composer keeps only
call controls; choose the default voice in **Settings → Talk**. The `talk_voice`
tool lists the current provider, model, voice, and supported voice IDs for the
call. Setting a voice reconnects the call and keeps its chat, captions, and
running agent work. The assistant reports success only after the new
connection is ready; unsupported changes or connection failures return an
error. In a Discord realtime voice channel, the same tool changes the voice for
that connected room without changing its saved Discord voice configuration.

iOS supports switching in WebRTC and Gateway-relay calls. Android supports it
in Gateway-relay calls with its supported realtime models. Native speech and
TTS fallback calls keep their voice settings. Ending the call or changing
Gateways cancels a pending switch. Mobile apps need an updated Gateway for
switching.

For Talk TTS playback, after setting `talk.provider` and the matching `talk.providers.<provider>` configuration, use `/voice status` to inspect the active provider and voice, `/voice list [limit]` to list its available voices, and `/voice set <voiceId|name>` to save a provider-scoped selection. Discord exposes the same command natively as `/talkvoice`.

Status and list are read-only. Setting a voice requires the message-channel owner or a Gateway client with `operator.admin`. Configuration, provider lookup, unknown-voice, and permission failures are returned visibly in chat. A masked API-key value in `/voice status` does not verify that the credential works.

Client-owned realtime Talk normally forwards provider tool calls through `talk.client.toolCall` instead of calling `chat.send` directly. GPT-Live WebRTC sessions delegate on a Gateway-owned sideband, and the Gateway binds each delegation to the browser or Gateway-relay Talk session that owns it. Backend WebSocket bridges use the normal relay consult path. While a realtime consult is active, clients can call `talk.client.steer` or `talk.session.steer` to classify spoken input as `status`, `steer`, `cancel`, or `followup`; this includes GPT-Live delegations. Accepted steering enters the active session turn; rejected steering returns a reason such as `no_active_run` or `injection_unavailable`. A newer GPT-Live spoken task also supersedes the running delegation.

Thin audio clients can request `gateway-control-v1` in
`talk.client.create.capabilities`. OpenAI GA Realtime requires a Platform API
key for this mode. The released GPT-Live route keeps its existing ChatGPT OAuth
or Platform authentication; unlisted routes require Platform authentication.
Requesting Gateway control does not switch the selected model.

Success returns `clientControl: { owner: "gateway" }`, a 60-second single-use
`clientSecret`, and the relative offer URL `/plugins/openai/realtime/calls`.
The client posts an audio-only SDP offer and opens no provider data channel.
The Gateway attaches the provider's server sideband and owns tools or native
agent delegation, transcripts, steering, cancellation, and call cleanup while
media continues directly between the client and OpenAI. Negotiated sessions
share a two-session limit per client connection, including pending offers.
Unsupported combinations, including GA with OAuth only, fail visibly instead
of falling back to client-owned control. Clients that omit this capability keep
their data channel and client transcript reporting.

A ready Gateway-controlled client can call `talk.client.say` with its
`sessionKey`, `voiceSessionId`, and nonblank `text` of at most 1,024 UTF-8 bytes.
This requires `operator.talk` and the connection that owns that exact call.
It submits the text for playback through the current voice provider without
starting an agent task. `{ accepted: true }` confirms submission, not audible
playback. Closed, replaced, or not-yet-ready calls reject the request; the
Gateway does not retain speech for a later connection.

In Gateway-controlled native calls and native Gateway relays, the provider's
delegation starts each host action; final speech transcripts are saved but do
not trigger actions. Spoken status keeps the current task running,
cancellation stops it, and redirects or follow-ups target that call's active
work. With no active task, status and cancellation get a spoken no-active-run
response. The voice model gives one brief provisional acknowledgment when a
task starts. A full control queue produces a spoken refusal; retry after the
pending controls finish. Ending the audio connection does not cancel accepted
agent work.

Finalized realtime user and assistant utterances are appended live to the
active agent session, so chat and voice turns share one history. Client-owned
transports report finalized transcripts with stable entry ids; Gateway relay and
Gateway-controlled WebRTC sessions append them server-side.

New Gateway-relay calls, including Android Talk, and voice replacements load the
session's recent history. Gateway-relay and Gateway-controlled native WebRTC
calls receive it as quoted background in their instructions. It keeps
the newest 16 entries, up to 800 characters per entry and 8,000 UTF-8 bytes in
total. Saved transcripts and chat display do not change.

A client that starts a Gateway-relay call can pass `sessionContext` to
`talk.session.create` to give the realtime model background for that one call,
such as who a phone bridge is calling and why. The Gateway appends up to 4,000
UTF-8 bytes of plain text after `talk.realtime.instructions` and the profile
context, inside a `<session_context>` block. The configured instructions and
consult routing stay in force, and the next session starts without that context
unless its client sends it again, including a session that replaces this one
for a voice change.

Session context is trusted caller input. The realtime model reads it alongside
the configured instructions, so a client should write it itself and not pass
through text it has not vetted, such as a caller-supplied name. It can change
how the model speaks and, with the default `provider-direct` routing, when the
model chooses to consult the agent. It cannot widen what a consult may do: tool
access and approvals are enforced by the Gateway outside the prompt. The
backing agent does not receive session context in consult runs. Realtime models
that take no assistant instructions, such as live translation, reject it.

### Session context grant

Because session context becomes system text for the realtime model, Talk access
alone does not admit it. The caller needs `operator.talk.context` in addition
to `operator.talk`. `operator.write` does not include it, and the CLI defaults,
setup codes, mobile handoffs, and built-in role presets do not carry it; only
`operator.admin` satisfies it implicitly. A request that sends `sessionContext`
without the grant is refused before any provider session is opened:

```json
{
  "code": "FORBIDDEN",
  "message": "missing scope: operator.talk.context",
  "details": {
    "code": "MISSING_SCOPE",
    "missingScope": "operator.talk.context",
    "requiredScopes": ["operator.talk", "operator.talk.context"]
  }
}
```

Requests without `sessionContext` are admitted exactly as before.

Grant the scope per integration, to the one credential that needs it:

- **Paired device (recommended for a bridge):** pair the integration as its own
  device and have it connect with
  `scopes: ["operator.talk", "operator.talk.context"]`. Pairing follows the
  usual [approval rules](/gateway/pairing). A remote device, or any device when
  `gateway.nodes.pairing.autoApproveLocal` is `false`, waits as a pending
  request until an administrator approves it:

  ```bash
  openclaw devices list
  openclaw devices approve <requestId>
  ```

  The approver must hold `operator.talk.context` or `operator.admin`. A device
  that is already paired with `operator.talk` cannot add the scope with its
  device token: that connect is refused with a scope mismatch and its approved
  scopes stay as they were. It has to ask again with a Gateway credential,
  which files a scope upgrade that goes through the same approval. To take the
  grant away, remove the device and pair it again without the scope:

  ```bash
  openclaw devices remove <deviceId>
  ```

- **Verified identity:** add the scope to that identity's entry in
  `gateway.auth.identityScopes` for trusted-proxy or Tailscale logins:

  ```json5
  {
    gateway: {
      auth: {
        identityScopes: {
          "phone-bridge@example.com": ["operator.talk", "operator.talk.context"],
        },
      },
    },
  }
  ```

- **Named role:** a role caps its members at the scopes it lists. Members of a
  named role who should send session context also need `operator.talk.context`
  in `gateway.roles.definitions.<name>.scopes`, or **Talk call context** enabled
  for that role in **Settings → Team → Roles**.

The Gateway's shared token or password is trusted operator access: whoever
holds it can approve pairings, including its own, and a local connection that
presents it is approved silently unless
`gateway.nodes.pairing.autoApproveLocal` is `false`. It does not separate a
bridge from an administrator, so let the integration run on its own device
token. See [Operator scopes](/gateway/operator-scopes) for how connection
scopes are resolved.

Generated agent-consult prompts are hidden from chat but kept in model history,
raw archives, and [session exports](/tools/slash-commands). Chat-backed Talk
shows the spoken answer once; the internal consult answer stays in the raw
transcript. For native provider-owned calls, assistant speech appears in an
expandable **Voice transcript** next to the backing agent's answer, and chat
search expands matching transcripts. Missing or failed audio never hides the
backing answer.

Talk uses the same effective tool permissions as text for the same authenticated
caller, agent, session, target, operation, and final arguments. An action already
permitted without approval does not gain an extra spoken-confirmation prompt.
Actions requiring ordinary approval still require that approval through the
host-authenticated approval flow; saying “yes” or supplying confirmation text to
the model does not grant permission. Denied actions remain denied.
Revocation, cancellation, sandbox restrictions, node routing, and executable
checks still apply. Closing a call can send a compact **Voice call changes**
digest for mutating tools to its last non-WebChat delivery target.

Transcription-only Talk emits the same Talk event envelope as realtime and STT/TTS sessions, but uses `mode: "transcription"` and `brain: "none"`. All Talk sessions broadcast events on the `talk.event` channel; clients subscribe to it for partial/final transcript updates (`transcript.delta`/`transcript.done`) and other session telemetry.

Transcription providers can advertise their model choices in `talk.catalog.transcription.providers[].models`. Pass `model` to `talk.session.create` to override the configured transcription model for that session. Omitting it keeps the provider configuration, then the matching `agents.defaults.voiceModel`, then the provider's own default.

Browser Video Talk is available for OpenAI Realtime WebRTC and Google Live
provider-WebSocket sessions. OpenAI gets a single bounded JPEG when
`describe_view` asks for visual context; it does not receive a continuous
camera track. Google Live receives bounded JPEG frames directly from the
browser at up to one frame per second, while `describe_view` reports the
camera-stream state. In both cases, camera frames bypass the Gateway, and
stopping Talk releases the camera and microphone tracks.

While the browser's microphone request is pending, Talk and dictation show
guidance: bring the tab to the foreground and allow access if prompted. In
Talk, **Stop voice input** cancels startup.

Composer dictation allows two recordings per connection that are still
transcribing. A third shows "Dictation is busy" without opening the microphone;
try again once the earlier text appears.

If OpenAI cannot transcribe an utterance, browser Talk shows the provider's error
without ending the call or inventing a transcript. You can speak again; audio
responses continue independently of input transcription.

Set `talk.realtime.providers.openai.inputTranscriptionModel` in `openclaw.json`
to choose the input-transcription model separately from the Realtime
conversation model. For Azure, use the Azure deployment name for this setting:

```json5
{
  talk: {
    realtime: {
      providers: {
        openai: {
          azureEndpoint: "https://<resource>.openai.azure.com",
          azureDeployment: "<realtime-deployment>",
          apiKey: "<azure-resource-key>",
          inputTranscriptionModel: "<transcription-deployment>",
        },
      },
    },
  },
}
```

This value configures transcription only; it does not change the Realtime
conversation model. Azure input transcription uses the
`inputTranscriptionModel` deployment when set, or `whisper-1` when unset; the
deployment must exist on the Azure resource. Azure uses the resource key in the
`api-key` header, not an OpenAI Platform key. Set `azureApiVersion` to use the
preview protocol; omit it to use GA, where the endpoint may be the resource root
or end in `/openai` or `/openai/v1`. The setting is also available under the
Voice Call plugin provider config at
`plugins.entries.voice-call.config.realtime.providers.openai.inputTranscriptionModel`.

Browser, iOS, and macOS Gateway-relay Talk keep at most three seconds of
microphone audio in flight. Excess frames are dropped with a notice asking you
to repeat the last part. If pending audio gets no acknowledgment for 30
seconds, Talk ends with a connection error; restart it.

If the microphone disconnects or its permission is revoked, browser Talk ends
the call and shows an error. Choose an available **Microphone input**, restore
permission if needed, and start Talk again. An unexpected GPT-Live connection
loss also ends the call with an error; automatic reconnection is not supported.
