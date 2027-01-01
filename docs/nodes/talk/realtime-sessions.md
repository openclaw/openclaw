---
summary: "Voice selection from chat, realtime delegation, steering, transcripts, and browser Talk behavior"
read_when:
  - Wiring a realtime Talk client or a Gateway-controlled call
  - Changing voice selection, steering, or transcript handling
  - Giving one relay call its own background text
  - Debugging browser Talk microphone or transcription errors
title: "Talk realtime sessions and delegation"
sidebarTitle: "Realtime sessions"
---

In the browser Control UI, select **Tap to talk** in the empty **New Session**
composer to start Talk with the selected settings. If you select a cloud or
device placement, start the session with a message or attachment first.

## Split speech in the browser

With `talk.realtime.mode: "stt-tts"`, browser Talk uses separate transcription, agent,
and speech steps. Each utterance goes through the current chat session, with its
model and tool permissions. Set `talk.provider` and
`talk.providers.<provider>` for the voice, or leave the provider unset to use
the global `tts` configuration.

For local transcription, configure an audio entry in `tools.media.models` as described
in [Audio and voice notes](/nodes/audio). An explicit streaming provider or a matching
`agents.defaults.voiceModel` takes precedence. File transcription returns text only
after you finish speaking.

The microphone pauses while the agent answers and speaks. Stop cancels the reply and
its playback. A Talk failure, a two-minute answer timeout, leaving the chat, or
disconnecting ends Talk, but the reply finishes in the conversation. This mode does
not offer voice switching or camera input.

## Choose a Talk voice from chat

During a realtime Talk call in a browser, iOS, or Android, ask the assistant to list
the available voices or switch to one. Switching reconnects the call and keeps the chat
and running agent work. In a Discord realtime voice channel, it changes the voice for
that room without changing the saved configuration. Set the default voice in
**Settings → Talk**.

iOS can switch in WebRTC and Gateway-relay calls; Android in Gateway-relay calls.
Native speech calls keep their voice.

For Talk TTS playback, set `talk.provider` and the matching `talk.providers.<provider>`, then use:

| Command                        | Action                                |
| ------------------------------ | ------------------------------------- |
| `/voice status`                | Show the active provider and voice    |
| `/voice list [limit]`          | List available voices                 |
| `/voice set <voiceId or name>` | Save a voice for the current provider |

On Discord, use `/talkvoice`. Setting a voice requires the message-channel owner or a Gateway client with `operator.admin`. The masked API key in `/voice status` does not prove that the key works.

## Tool calls and steering

Client-owned realtime Talk forwards provider tool calls through `talk.client.toolCall`. In GPT-Live WebRTC sessions, the Gateway handles them. While the agent works, clients can call `talk.client.steer` or `talk.session.steer` to classify spoken input as `status`, `steer`, `cancel`, or `followup`. Rejected steering returns a reason such as `no_active_run` or `injection_unavailable`. A newer GPT-Live spoken task replaces the running one.

With forced agent consultations in Gateway-relay Talk, you can ask a follow-up question while a task runs. Talk passes the agent's replies to the voice as they arrive and asks it to speak only what answers your question, so you can hear the answer before the task finishes. Whether the voice stays quiet on other updates depends on the voice model, and the closing reply repeats everything, so you may hear the answer twice. If the voice service started the task itself, this needs a voice model that accepts partial results; otherwise you hear only the final answer.

## Gateway-controlled calls

Thin audio clients can request `gateway-control-v1` in
`talk.client.create.capabilities`. The Gateway then handles tools, transcripts,
steering, and cancellation, while audio flows directly between the client and OpenAI.
OpenAI GA Realtime and unlisted routes need a Platform API key. The released GPT-Live
route also accepts ChatGPT OAuth.

A successful response contains:

- `clientControl: { owner: "gateway" }`
- `clientSecret`, single-use and valid for 60 seconds
- the relative offer URL `/plugins/openai/realtime/calls`

Post an audio-only SDP offer there, and open no provider data channel. Each client
connection can have two sessions, including pending offers. Unsupported combinations
fail instead of falling back to client control.

To speak text in a ready call, use `talk.client.say` with its `sessionKey`,
`voiceSessionId`, and `text` of at most 1,024 UTF-8 bytes. It requires `operator.talk`
and the connection that owns the call. `{ accepted: true }` means the text was
submitted, not that it was heard. Calls that are closed, replaced, or not ready
reject the request.

In these calls, you can ask for status, cancel, redirect, or add a follow-up by voice.
If too many requests are pending, the call says so; retry once they finish. Ending the
call does not cancel agent work already accepted.

## Transcripts and history

Voice and chat turns share one history. Client-owned transports report final
transcripts with stable entry IDs; for other sessions, the Gateway saves them.

New Gateway-relay and Gateway-controlled calls start with recent session history: the
newest 16 entries, up to 800 characters each and 8,000 UTF-8 bytes in total.

Chat shows the spoken answer once. In native provider-owned calls, assistant speech
appears in an expandable **Voice transcript** next to the agent's answer. Internal
consult prompts are hidden from chat but included in
[session exports](/tools/slash-commands).

## Session context

A client that starts a Gateway-relay call can pass `sessionContext` to
`talk.session.create`: background for the realtime model in that one call, such as
who a phone bridge is calling and why. It takes up to 4,000 UTF-8 bytes of plain text;
control characters other than tabs and line breaks are rejected.

- The Gateway adds the text after `talk.realtime.instructions` and the profile context.
  Those instructions, the call's tools, and consult routing stay in force.
- The text is not saved to config or passed to the agent in consult runs. Send it again
  for each new session, including one that replaces this call for a voice change.
- Realtime models that take no instructions, such as live translation, reject it.

<Warning>
The realtime model reads this text alongside your configured instructions. Do not pass
through text you have not vetted, such as a caller-supplied name. It can change how the
model speaks and when it consults the agent, but not tool access or approvals.
</Warning>

### Session context grant

Sending `sessionContext` requires `operator.talk.context` in addition to
`operator.talk`. `operator.write`, CLI defaults, setup codes, and mobile handoffs do not
include it; `operator.admin` does. Without the grant, the Gateway refuses the request
with `missing scope: operator.talk.context` before it contacts the provider. Calls
without `sessionContext` are not affected.

Give the scope only to the integration that needs it:

- **Paired device (recommended for a bridge):** pair the integration as its own device
  and connect with `scopes: ["operator.talk", "operator.talk.context"]`. If the request
  is pending, [approve it](/cli/devices) with `operator.talk.context` or
  `operator.admin`. A device already paired with only `operator.talk` cannot add the
  scope with its device token; it must request the upgrade with a Gateway credential.
  To take the grant away, remove the device and pair it again without the scope.
- **Verified identity:** add both scopes to that identity in
  [`gateway.auth.identityScopes`](/gateway/operator-scopes#identity-scope-grants).
- **Named role:** a role limits its members to its scopes. Add `operator.talk.context`
  to the role, or enable **Talk call context** in **Settings → Team → Roles**.

Let a bridge use its own device token. The Gateway's shared token or password is full
operator access and can approve its own pairing.

## Permissions during a call

Talk has the same tool permissions as text chat. Actions that need approval still
need it through the normal approval flow; saying "yes" does not grant permission.
Closing a call can send a compact **Voice call changes** summary of changes made by
tools to the last non-WebChat delivery target.

## Transcription-only sessions

Transcription-only Talk sends the same `talk.event` envelope as other sessions, with `mode: "transcription"` and `brain: "none"`. Subscribe to `talk.event` for `transcript.delta` and `transcript.done`.

Providers can list their models in `talk.catalog.transcription.providers[].models`. Pass `model` to `talk.session.create` to override the model for one session. Otherwise Talk uses the provider configuration, then the matching `agents.defaults.voiceModel`, then the provider's default.

## Video in the browser

Browser Video Talk works with OpenAI Realtime WebRTC and Google Live WebSocket
sessions. OpenAI gets one JPEG when the assistant asks to look (`describe_view`).
Google Live gets up to one JPEG per second. Frames go directly from the browser to
the provider. Stopping Talk releases the camera and microphone.

## Input transcription model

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

For Azure, the transcription deployment must exist on the same resource and defaults to
`whisper-1`. Use the Azure resource key, not an OpenAI Platform key. Set
`azureApiVersion` for the preview protocol, or omit it for GA, where the endpoint may
be the resource root or end in `/openai` or `/openai/v1`. Voice Call has the same
setting at
`plugins.entries.voice-call.config.realtime.providers.openai.inputTranscriptionModel`.

## Troubleshoot browser Talk

- **Microphone request pending:** bring the tab to the foreground and allow access if
  prompted. **Stop voice input** cancels startup.
- **"Dictation is busy":** two recordings are still being transcribed. Try again when
  the earlier text appears.
- **Transcription error:** the call continues. Speak again.
- **Notice asking you to repeat the last part:** the connection fell more than three
  seconds behind and dropped audio. After 30 seconds without a response, Talk ends with
  a connection error; restart it. This applies to browser, iOS, and macOS relay calls.
- **Microphone disconnected or permission revoked:** the call ends. Choose an available
  **Microphone input**, restore permission if needed, and start Talk again.
- **GPT-Live connection lost:** the call ends. Start it again; it does not reconnect.
