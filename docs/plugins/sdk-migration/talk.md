---
summary: "Migrating realtime voice, telephony, and meeting code to the unified Talk session API"
read_when:
  - You maintain a realtime voice, telephony, or meeting plugin
  - You are moving off the removed talk.realtime.*, talk.transcription.*, or talk.handoff.* methods
title: "Talk and realtime voice migration"
sidebarTitle: "Talk and voice"
---

How to move realtime voice, telephony, and meeting code to the unified Talk session API. Part of the [Plugin SDK migration](/plugins/sdk-migration) guide.

## Talk and realtime voice migration

Realtime voice, telephony, meeting, and browser Talk code shares one session
controller from `openclaw/plugin-sdk/realtime-voice`. Live Talk events arrive on
one channel, `talk.event`, advertised in `hello-ok.features.events`.

| Part                                  | Provides                                                                                                                                                 |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core Talk controller                  | Event envelope, turn, capture, and output-audio state, recent events, and stale-turn rejection                                                           |
| Provider plugins                      | Vendor-specific realtime session setup                                                                                                                   |
| Browser-meeting plugins               | `MeetingPlatformAdapter`: URL rules, DOM scripts, manual-action mapping, captions, creation, and dial-in plans, plus platform APIs, OAuth, and artifacts |
| `openclaw/plugin-sdk/meeting-runtime` | Session, browser, audio, node-host, agent-consult, and voice-call mechanics for meeting plugins                                                          |

- Use the shared controller, not `createTalkEventSequencer(...)`, unless you write
  a low-level adapter or a test fixture.
- Browser permission plans receive the requested meeting URL. Grant only the
  platform's exact supported origins.
- After the browser leaves a meeting, report caption and audio readiness as
  inactive. Past transcript fields can stay.

```typescript
// Gateway-owned Talk session API.
await gateway.request("talk.session.create", {
  mode: "realtime",
  transport: "gateway-relay",
  brain: "agent-consult",
  sessionKey: "main",
});
await gateway.request("talk.session.appendAudio", { sessionId, audioBase64 });
// Capture this before stopping playback from the active output `talk.event`.
const turnId = activeOutputTalkEvent.talkEvent.turnId;
await gateway.request("talk.session.cancelOutput", { sessionId, turnId, reason: "barge-in" });
await gateway.request("talk.session.submitToolResult", {
  sessionId,
  callId,
  result: { status: "working" },
  options: { willContinue: true },
});
await gateway.request("talk.session.submitToolResult", {
  sessionId,
  callId,
  result: { status: "already_delivered" },
  options: { suppressResponse: true },
});
await gateway.request("talk.session.submitToolResult", { sessionId, callId, result });
await gateway.request("talk.session.close", { sessionId });

// Client-owned provider session API.
await gateway.request("talk.client.create", {
  mode: "realtime",
  transport: "webrtc",
  brain: "agent-consult",
  sessionKey: "main",
});
await gateway.request("talk.client.toolCall", { sessionKey, callId, name, args });
await gateway.request("talk.client.steer", { sessionKey, text, mode: "steer" });
```

Use `talk.client.create` for browser-owned WebRTC or provider-websocket
sessions: the browser owns provider negotiation and media transport, and the
Gateway owns credentials, instructions, and tool policy. Use `talk.session.*`
for Gateway-managed sessions: gateway-relay realtime, gateway-relay
transcription, and managed-room native STT/TTS.

If your config places realtime selectors beside `talk.provider` or
`talk.providers`, run `openclaw doctor --fix`. Runtime Talk does not read
speech/TTS provider config as realtime provider config.

Supported `talk.session.create` combinations:

| Mode            | Transport       | Brain           | Owner              | Notes                                                                                                              |
| --------------- | --------------- | --------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `realtime`      | `gateway-relay` | `agent-consult` | Gateway            | Full-duplex provider audio bridged through the Gateway; tool calls route through the agent-consult tool.           |
| `transcription` | `gateway-relay` | `none`          | Gateway            | Streaming STT only; callers send input audio and receive transcript events.                                        |
| `stt-tts`       | `managed-room`  | `agent-consult` | Native/client room | Push-to-talk and walkie-talkie style rooms where the client owns capture/playback and the Gateway owns turn state. |
| `stt-tts`       | `managed-room`  | `direct-tools`  | Native/client room | Admin-only room mode for trusted first-party surfaces that execute Gateway tool actions directly.                  |

Method map from the removed `talk.realtime.*`, `talk.transcription.*`, and
`talk.handoff.*` families:

| Old                              | New                                                  |
| -------------------------------- | ---------------------------------------------------- |
| `talk.realtime.session`          | `talk.client.create`                                 |
| `talk.realtime.toolCall`         | `talk.client.toolCall`                               |
| `talk.realtime.relayAudio`       | `talk.session.appendAudio`                           |
| `talk.realtime.relayCancel`      | `talk.session.cancelOutput`                          |
| `talk.realtime.relayToolResult`  | `talk.session.submitToolResult`                      |
| `talk.realtime.relayStop`        | `talk.session.close`                                 |
| `talk.transcription.session`     | `talk.session.create({ mode: "transcription" })`     |
| `talk.transcription.relayAudio`  | `talk.session.appendAudio`                           |
| `talk.transcription.relayCancel` | `talk.session.close`                                 |
| `talk.transcription.relayStop`   | `talk.session.close`                                 |
| `talk.handoff.create`            | `talk.session.create({ transport: "managed-room" })` |
| `talk.handoff.revoke`            | `talk.session.close`                                 |

Unified control methods:

| Method                          | Applies to                                              | Contract                                                                                                                                                                                                                  |
| ------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `talk.session.appendAudio`      | `realtime/gateway-relay`, `transcription/gateway-relay` | Append a base64 PCM audio chunk to the provider session owned by the same Gateway connection.                                                                                                                             |
| `talk.session.cancelOutput`     | `realtime/gateway-relay`                                | Stop assistant audio output without necessarily ending the user turn.                                                                                                                                                     |
| `talk.session.submitToolResult` | `realtime/gateway-relay`                                | Complete a provider tool call after any asynchronous completion exposed by its bridge; pass `options.willContinue` for interim output or, when supported, `options.suppressResponse` to avoid another assistant response. |
| `talk.session.steer`            | agent-backed Talk sessions                              | Send spoken `status`, `steer`, `cancel`, or `followup` control to the active embedded run resolved from the Talk session.                                                                                                 |
| `talk.session.close`            | all unified sessions                                    | Stop relay sessions or revoke managed-room state, then forget the unified session id.                                                                                                                                     |

## Await session-policy preparation

| API                                                                | Use                                                                                                                                         |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `assertRealtimeVoiceAgentConsultModelSelectionUnlockedAsync`       | Await before fast-context lookup and again before returning its result. Keep the call's cancellation and ownership checks after each await. |
| `controlRealtimeVoiceAgentRun` with `getToolAuthorityOverlayAsync` | Caller-policy reads. The controller calls it for each steering request; do not capture one overlay for the whole call.                      |
| `assertCurrent` on `controlRealtimeVoiceAgentRun`                  | Synchronously checks the speaker and call lifetime when the control takes effect, including cancellation.                                   |

The synchronous lock helper, `getToolAuthorityOverlay` callback, and dependency
adapters keep their contracts.
