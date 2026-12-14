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
the file-transcription owner. Its provider selection, input limits, timeout, and
fallback policy also apply here. Explicit streaming-provider selections and a
matching `agents.defaults.voiceModel` take precedence. File transcription produces
a final transcript after the utterance ends. The catalog marks file transcription
ready only when a configured provider or CLI command is available.

The catalog checks only the providers named by your media models when reporting
file-transcription and voice-note readiness. Periodic refreshes still detect
changes in credentials, provider availability, and installed transcription commands.

Capture pauses during the agent response and speech playback, then resumes for
the next utterance. Stop cancels the call's own chat run and playback. A Talk
failure, including the two-minute answer timeout, ends capture and playback but
leaves the accepted chat run to finish in the conversation. The timeout message
explains that the answer will appear in chat. Leaving the chat, disconnecting, or
switching away from Talk also detaches without cancelling accepted work. Split Talk
does not offer realtime voice switching or camera input. Leaving the mode unset
preserves realtime Talk.

## Choose a Talk voice from chat

During an active browser, iOS, or Android realtime Talk call, ask the assistant
to list the available voices or switch to one. The browser composer keeps only
call controls; choose the default voice in **Settings → Talk**. The `talk_voice`
tool lists the current provider, model, voice,
and supported voice IDs for the call in the current conversation. Setting a
voice reconnects that call while preserving its chat and captions. The replacement
waits for finalized speech to be saved and receives bounded conversation history,
including speech finalized while the old connection closes. Accepted agent work
keeps running during this handoff. The assistant
reports success only after the replacement call is ready; unsupported changes or
connection failures return an error. **Settings → Talk** sets the voice default
for future calls. In a Discord realtime voice channel, ask the agent to list or
change voices using the same tool. The change applies to that connected room,
including subsequent speakers, and leaves its saved Discord voice configuration
unchanged. The Discord connection and agent conversation remain active while the
provider connection is replaced.

iOS supports switching in WebRTC and Gateway-relay calls. Android supports it
in Gateway-relay calls using its supported realtime models. Native speech and
TTS fallback calls retain their existing voice settings. Switching uses the
current Gateway connection and conversation; ending the call or changing
Gateways cancels a pending switch.

Mobile apps enable switching when the connected Gateway advertises voice
selection support. Calls still start on older Gateways, but switching remains
unavailable until the Gateway is updated.

For Talk TTS playback, after setting `talk.provider` and the matching `talk.providers.<provider>` configuration, use `/voice status` to inspect the active provider and voice, `/voice list [limit]` to list its available voices, and `/voice set <voiceId|name>` to save a provider-scoped selection. Discord exposes the same command natively as `/talkvoice`.

Status and list are read-only. Setting a voice requires the message-channel owner or a Gateway client with `operator.admin`. Configuration, provider lookup, unknown-voice, and permission failures are returned visibly in chat. A masked API-key value in `/voice status` describes config only; it does not verify credential availability.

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
of falling back to client-owned control. Existing browser clients omit this
capability and keep their data channel and client transcript reporting.

A ready Gateway-controlled client can call `talk.client.say` with its
`sessionKey`, `voiceSessionId`, and nonblank `text` of at most 1,024 UTF-8 bytes.
This requires `operator.talk` and the connection that owns that exact call.
It submits the text for playback through the current voice provider without
starting an agent task. `{ accepted: true }` confirms submission, not audible
playback. Closed, replaced, or not-yet-ready calls reject the request; the
Gateway does not retain speech for a later connection.

In Gateway-controlled native calls and native Gateway relays, the provider's
delegation starts each host action. Final speech transcripts are saved to history;
they neither trigger actions nor repeat a delegation's action. Status keeps the
current task running, cancellation stops it, and redirects or follow-ups target
that call's active work. When the call has no active task, status and cancellation
return a spoken no-active-run response, even if another call on the same connection
and agent session has work in progress. Ordinary requests such as “Check the
weather” still start tasks while idle. Genuine new tasks retain the native
delegation replacement behavior.

These calls disable provider-generated delegation acknowledgments at creation.
OpenClaw asks the voice model for one brief, naturally worded launch acknowledgment
in the caller's language. Wording should fit the request and avoid repeating recent
acknowledgments; variation is not guaranteed. It must remain provisional, without
claiming acceptance or completion, guessing an answer, or promising one. Status and
cancellation requests wait for the host result instead, without waiting for final
speech transcription. A full control queue produces a spoken refusal; retry after
the pending controls finish. A task receipt is not confirmation that a model or
tool has started, and submitting a spoken result is not proof of audible delivery.

Closing a native transport fences new delegations and late provider delivery;
already accepted agent work retains its own cancellation lifetime. Spoken run
cancellation is separate from ending the audio connection. Gateway-controlled
native sessions acknowledge cancellation without speaking the canceled task's
partial answer, empty-result fallback, or failed-task retry prompt. Timeouts
remain failures rather than being silently treated as cancellations.

Finalized realtime user and assistant utterances are always appended live to the active agent session, so later chat and voice turns share one history. Client-owned transports report their finalized transcripts with stable entry ids; Gateway relay and Gateway-controlled WebRTC sessions append the same events server-side. Provider sessions also receive the bounded realtime profile context used by Discord voice.

Speech finalized while an accepted consult is starting remains visible in history
and does not prevent the agent from adopting that consult's recorded input.
Completed agent answers and newly admitted tasks still close the older input;
speech records do not reopen it.

Fresh Gateway-relay calls, including Android Talk, load the selected session's
recent history at startup, just as voice replacements do. Starting with an empty
session adds no history.

Gateway-relay and Gateway-controlled native WebRTC calls receive shared-session history as quoted
historical background in their instructions, not as the new call's own user or
assistant messages. This background can include prior calls and backing-agent
answers; it does not establish the current call's live task state. It retains
the newest history within 16 entries, 800 characters per entry, and 8,000 UTF-8
bytes including labels and quoting. This changes neither saved transcripts nor
chat display. Native calls without negotiated host input control and direct
WebSocket conversation seeds keep their existing representation.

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

Generated agent-consult prompts are internal input, not spoken user turns. Native
provider-owned and chat-backed consultations hide these records from chat but
retain them in model history so later requests preserve the already-dispatched
prefix. Reconnecting native calls can include these records in their bounded,
quoted historical background. Raw archives and [session exports](/tools/slash-commands)
remain lossless; existing records are not rewritten.

Chat-backed Talk stores the spoken answer without a second copy of the
successful consult answer in visible history; the internal answer remains in the
raw transcript and model context. Tool activity, progress, errors, and interrupted
replies retain their existing visibility.

Direct provider-owned consultations keep their own final answer visible in Chat.
Accepted work can outlive a closed or replaced audio connection, so a spoken
replacement is not guaranteed. For native provider-owned calls, new assistant speech
appears in an expandable **Voice transcript**, separately from the backing agent's answer.
Speech-only dialogue remains available there, and chat search expands matching
transcripts. The transcript does not claim that speech replaces a particular
consultation. Raw history, exports, and model context retain both records;
missing or failed audio never hides the backing answer. Chat-backed Talk and
older speech records without the presentation marker retain their existing display.

OpenAI GA browser Talk keeps provider conversation order even when an assistant
reply finishes before the user's transcription or item announcements arrive out
of order. Text streams immediately in the call view; late predecessor metadata
places it beside the correct reply. Stopping a call drains finalized speech,
skips unfinished transcriptions, and records a browser console warning for
missing transcriptions or unresolved conversation links.

Google Live saves complete utterances during the call, including Gemini 3.1 and
3.8 transcriptions that omit an explicit transcription-finished flag. This also
applies to Gemini 3.8 Extended Thinking. Partial text from older models stays
provisional until the provider's completion boundary.

Talk uses the same effective tool permissions as text for the same authenticated
caller, agent, session, target, operation, and final arguments. An action already
permitted without approval does not gain an extra spoken-confirmation prompt.
Actions requiring ordinary approval still require that approval through the
host-authenticated approval flow; saying “yes” or supplying confirmation text to
the model does not grant permission. Denied actions remain denied.

Gateway shutdown joins accepted voice transcripts, final tool outcomes, and provider-close summaries before releasing persistence resources. Accepted consults keep their persistence ownership until all queued and deferred work finishes, including when diagnostics are disabled. Queued summaries keep their original physical stores while waiting for a delivery slot. Recipient lookup honors `session.store`; voice metadata and delivery markers remain in their separate per-agent store. A missing conversation is reported as a failed digest attempt instead of silently dropping its summary. Provider cleanup failures do not bypass that persistence drain. Stored formats and retry limits are unchanged. Confirmed deliveries retry only their completion marker; partial or uncertain deliveries are not resent. Unresolved outcomes retain a fence for the lifetime of the delivery owner within its existing bounded retry capacity.

Direct provider delegations and chat-backed Talk retain their real voice identity.
Operator and source revocation, cancellation, sandbox restrictions, node routing,
and final executable checks still apply. Previous external delivery history can
supply a reply destination, not the caller's authorization channel. Audio and
transcript capabilities remain transport-specific. Closing a call can still send
a compact **Voice call changes** digest for mutating tools to its last non-WebChat
delivery target.

Transcription-only Talk emits the same Talk event envelope as realtime and STT/TTS sessions, but uses `mode: "transcription"` and `brain: "none"`. All Talk sessions broadcast events on the `talk.event` channel; clients subscribe to it for partial/final transcript updates (`transcript.delta`/`transcript.done`) and other session telemetry.

Transcription providers can advertise their model choices in `talk.catalog.transcription.providers[].models`. Pass `model` to `talk.session.create` to override the configured transcription model for that session. Omitting it keeps the provider configuration, then the matching `agents.defaults.voiceModel`, then the provider's own default.

Browser Video Talk is available for OpenAI Realtime WebRTC and Google Live
provider-WebSocket sessions. OpenAI gets a single bounded JPEG when
`describe_view` asks for visual context; it does not receive a continuous
camera track. Google Live receives bounded JPEG frames directly from the
browser at up to one frame per second, while `describe_view` reports the
camera-stream state. In both cases, camera frames bypass the Gateway, and
stopping Talk releases the camera and microphone tracks.

Browser Talk shows startup progress while preparing the session, waiting for
microphone access, and connecting. Talk and dictation show microphone guidance
while the browser's capture request is pending: bring the tab to the foreground
and allow access if prompted. The browser can keep an unanswered permission
request pending. In Talk, **Stop voice input** cancels startup and releases any
microphone stream granted after cancellation.

Browser Talk acquires the microphone before creating the provider session, so
time spent granting permission does not consume a short-lived connection token.
If session creation fails, Talk releases the microphone before reporting the error.

Composer dictation does the opposite: it creates its Gateway transcription
session first and opens the microphone only after the Gateway accepts it.
Stopped recordings keep their sessions until their text arrives, and each
connection has two. When both are still transcribing, a new recording shows
"Dictation is busy" without opening the microphone; try again once the earlier
text appears.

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
conversation model. For Azure, the bridge sends a GA Realtime `session.update`
with `type: "realtime"`, audio input transcription and turn detection, and the
configured realtime deployment in the WebSocket URL. Azure input transcription
uses the `inputTranscriptionModel` deployment when set, or `whisper-1` when
unset. The transcription deployment must be available on the Azure resource.
Azure authentication uses the resource key in the `api-key` header; it does not
use an OpenAI Platform key. An explicit `azureApiVersion` keeps the preview URL
and preview session protocol, including its existing endpoint path; omit it to use GA.
For GA, the endpoint may be the resource root or end in `/openai` or `/openai/v1`.
The setting is also available
under the Voice Call plugin provider config at
`plugins.entries.voice-call.config.realtime.providers.openai.inputTranscriptionModel`.

Browser Gateway-relay Talk tolerates slow audio acknowledgments while keeping
at most three seconds of microphone audio in flight. Excess frames are dropped
with a notice asking you to repeat the last part. A successful acknowledgment
renews the relay's liveness window; if pending audio receives no acknowledgment
for 30 seconds, Talk ends with a connection error and guidance to restart it.
Explicit Gateway errors or a lost connection still end the call immediately.
iOS and macOS Gateway-relay Talk use the same three-second input budget and
30-second acknowledgment limit; iOS shows the same repeat-the-last-part notice.

If the microphone disconnects or its permission is revoked, browser Talk ends
the call and shows an error. Choose an available **Microphone input**, restore
permission if needed, and start Talk again. An unexpected GPT-Live connection
loss also ends the call with an error; automatic reconnection is not supported.
