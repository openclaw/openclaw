---
summary: "macOS Talk overlay behavior and the streamed realtime Gateway relay path"
read_when:
  - Using Talk on macOS
  - Enabling the realtime Gateway relay on a Mac
  - Diagnosing a realtime session that will not start
title: "Talk on macOS and the Gateway relay"
sidebarTitle: "macOS and Gateway relay"
---

## Behavior (macOS)

- An overlay shows **Listening**, **Thinking**, or **Speaking** while Talk is on.
- After a short pause, Talk sends what you said. Replies also appear in WebChat.
- Talk waits for the agent run to finish, then speaks the complete reply.
- **Interrupt on speech** (on by default): talking while the assistant speaks stops playback.

## Realtime Talk over the Gateway relay (macOS)

macOS uses the native path above by default. It uses a streamed realtime session only when
`talk.realtime` sets all three of these:

| Key         | Required value  |
| ----------- | --------------- |
| `mode`      | `realtime`      |
| `transport` | `gateway-relay` |
| `brain`     | `agent-consult` |

Any other combination keeps the native path.

```json5
{
  talk: {
    realtime: {
      provider: "openai",
      providers: {
        openai: {
          model: "gpt-realtime-2.1",
          speakerVoice: "cedar",
        },
      },
      mode: "realtime",
      transport: "gateway-relay",
      brain: "agent-consult",
    },
  },
}
```

The Mac must also opt in with **Settings > Voice & Talk > Use realtime Gateway relay**. It is off
by default and applies only to that Mac. For browser or iOS WebRTC sessions, keep
`transport: "webrtc"`.

The selected provider must list `gateway-relay` and `agent-consult` in `talk.catalog`. Realtime
requires macOS 26 or newer. On older versions, the Talk and Voice Wake controls are unavailable.

Continuous providers such as GPT-Live keep the microphone open during playback, so use headphones
to avoid feedback. Stopping GPT-Live output ends the voice session; start Talk again to continue.

### When realtime cannot start

If the relay cannot start, the overlay shows the reason and Talk uses native speech for that
session. Common causes are no Gateway route, rejected credentials, or an unsupported model.

If a running session drops, Talk reconnects twice within a few seconds. If that fails, the overlay
shows `Realtime disconnected repeatedly — using native speech`. Losing the microphone has the same
result.

## Cancel relay output

Clients can stop the current speech with `talk.session.cancelOutput`. Pass the `turnId` from the
`talk.event` audio envelope, or omit it to cancel the current turn. The result is `applied`,
`stale` (the ID is for an older turn), or `idle` (nothing is active):

```json
{
  "method": "talk.session.cancelOutput",
  "params": {
    "sessionId": "relay-session-id",
    "turnId": "turn-7",
    "reason": "barge-in"
  }
}
```
