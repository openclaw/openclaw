---
summary: "The google_meet tool actions, status fields, and agent versus bidi talk-back modes"
read_when:
  - You are calling the google_meet tool from an agent
  - You are reading Chrome session health from google_meet status
  - You are choosing between agent, bidi, and transcribe modes
title: "Google Meet tool and modes"
sidebarTitle: "Tool and modes"
---

Tool actions for agents, session status fields, and the agent and bidi talk-back modes. Part of the [Google Meet plugin](/plugins/google-meet) guide.

## Tool

Agents use the `google_meet` tool:

```json
{
  "action": "join",
  "url": "https://meet.google.com/abc-defg-hij",
  "transport": "chrome-node",
  "mode": "agent"
}
```

| `action`                | Purpose                                                                                           |
| ----------------------- | ------------------------------------------------------------------------------------------------- |
| `join`                  | Join an explicit Meet URL                                                                         |
| `create`                | Create a space (and join by default); supports `accessType`/`entryPointAccess`                    |
| `status`                | List active sessions, or inspect one by `sessionId`                                               |
| `setup_status`          | Run the same checks as `googlemeet setup`                                                         |
| `resolve_space`         | Resolve a URL/code/`spaces/{id}` via `spaces.get`                                                 |
| `preflight`             | Validate OAuth + meeting resolution prerequisites                                                 |
| `latest`                | Find the latest conference record for a meeting                                                   |
| `calendar_events`       | Preview Calendar events with Meet links                                                           |
| `artifacts`             | List conference records and participant/recording/transcript/smart-note metadata                  |
| `attendance`            | List participants and participant sessions                                                        |
| `export`                | Write the artifacts/attendance/transcript/manifest bundle; set `"dryRun": true` for manifest-only |
| `recover_current_tab`   | Focus/inspect an existing Meet tab without opening a new one                                      |
| `transcript`            | Read the bounded caption transcript; `sinceIndex` resumes from the previous `nextIndex`           |
| `participation_context` | Read currently available native actions and fresh observed source references for a session        |
| `participate`           | Execute a supported native action using a stable `requestId` and `participationAction`            |
| `leave`                 | End a session (Chrome clicks Leave; closes only tabs it opened; Twilio hangs up)                  |
| `end_active_conference` | End the active Google Meet conference for an API-managed space                                    |
| `speak`                 | Make the realtime agent speak immediately, given `sessionId` and `message`                        |
| `test_speech`           | Create/reuse a session, trigger a known phrase, return Chrome health                              |
| `test_listen`           | Create/reuse an observe-only session, wait for caption/transcript movement                        |

`test_speech` needs `agent` or `bidi` mode and fails in `transcribe` mode. `speechOutputVerified: true` means the speech reached the local virtual microphone. Ask a second participant to confirm that they can hear it.

`leave` closes tabs that OpenClaw opened. It leaves your own tabs open.

Model providers and `openclaw_agent_consult` always run on the Gateway host, so model credentials stay there, even with `chrome-node`.

`create` with an API-backed room and explicit access policy:

```json
{
  "action": "create",
  "transport": "chrome-node",
  "mode": "agent",
  "accessType": "OPEN"
}
```

Ending a known room's active conference:

```json
{
  "action": "end_active_conference",
  "meeting": "https://meet.google.com/abc-defg-hij"
}
```

Check that OpenClaw can hear the meeting:

```json
{
  "action": "test_listen",
  "url": "https://meet.google.com/abc-defg-hij",
  "transport": "chrome-node",
  "timeoutMs": 30000
}
```

Speaking on demand:

```json
{
  "action": "speak",
  "sessionId": "meet_...",
  "message": "Say exactly: I'm here and listening."
}
```

`status` includes Chrome health when available:

| Field                                                          | Meaning                                                                                                                |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `inCall`                                                       | Chrome appears to be inside the Meet call                                                                              |
| `micMuted`                                                     | Best-effort Meet microphone state                                                                                      |
| `manualAction.reason` / `manualAction.message`                 | Browser profile needs manual login, Meet host admission, permissions, or browser-control repair before speech can work |
| `speechReady` / `speechBlockedReason` / `speechBlockedMessage` | Whether managed Chrome speech is allowed now; `speechReady: false` means OpenClaw did not send the intro/test phrase   |
| `providerConnected` / `realtimeReady`                          | Realtime voice bridge state                                                                                            |
| `lastInputAt` / `lastOutputAt`                                 | Last audio seen from/sent to the bridge                                                                                |
| `audioInputRouted` / `audioInputDeviceLabel`                   | Whether Meet's microphone is the virtual audio device                                                                  |
| `audioOutputRouted` / `audioOutputDeviceLabel`                 | Whether participant audio reaches the provider; the default browser capture reports `Isolated browser playback`        |
| `lastOutputLoopbackAt` / `outputLoopbackSignalBytes`           | Last assistant speech confirmed on the virtual microphone                                                              |
| `lastOutputLoopbackCorrelation`                                | How closely the captured audio matches the assistant speech                                                            |
| `outputGeneration` / `verifiedOutputGeneration`                | Equal values mean the current speech, not an older one, was confirmed                                                  |
| `lastOutputLoopbackRms` / `lastOutputLoopbackPeak`             | Audio level of the last confirmed speech                                                                               |
| `lastSuppressedInputAt` / `suppressedInputBytes`               | Input ignored to prevent echo when you use a custom input command                                                      |

## Native participation requests

Call `participation_context` with `sessionId` before `participate`. It lists the actions available in the current session. An empty list means none are available. Twilio sessions have none.

- Pass the listed action object in `participationAction`, with a `requestId` you choose.
- To check an unclear response, send the same `requestId` again. This never repeats the action.
- An `uncertain` result means the action may have happened, even after a cancellation. Do not retry it with a new `requestId`, or it can happen twice.
- When the request comes from meeting chat or captions, pass the `sourceId` from the context. Do not remove it. Direct operator commands may omit it.
- A `sourceId` expires two minutes after OpenClaw first sees the message. Edits and page changes also make it invalid. Call `participation_context` again for a new one.
- A rejected request may return `correctionOf`. You can send one corrected request with a new `requestId`, that `correctionOf`, and the same source and action type.

## Agent and bidi modes

| Mode    | Who decides the answer        | Speech output path                     | Use when                                              |
| ------- | ----------------------------- | -------------------------------------- | ----------------------------------------------------- |
| `agent` | The configured OpenClaw agent | Normal OpenClaw TTS runtime            | You want "my agent is in the meeting" behavior        |
| `bidi`  | The realtime voice model      | Realtime voice provider audio response | You want the lowest-latency conversational voice loop |

In `agent` mode, a realtime provider transcribes participant speech, your OpenClaw agent answers, and OpenClaw TTS speaks the answer.

In `bidi` mode, the realtime voice model answers directly. It asks the configured agent when it needs deeper reasoning, current information, or tools. For GPT-Live with Cove, use the [Live configuration](/plugins/google-meet/config#gpt-live-with-cove).

Consults use the `main` agent by default. Set `realtime.agentId` to use another agent's workspace, model, tools, and memory. Each meeting has its own session, so follow-up questions keep the meeting context. When an agent calls `google_meet` in agent mode, the meeting session starts with a copy of that agent's conversation and does not change the original.

`realtime.toolPolicy` controls the consult run:

| Policy           | Behavior                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `safe-read-only` | Allow delegation; limit the regular agent to `read`, `web_search`, `web_fetch`, `x_search`, `memory_search`, `memory_get` |
| `owner`          | Allow delegation with the regular agent's normal tool policy                                                              |
| `none`           | Do not expose the consult tool; reject native Live delegation                                                             |

To check speech after Chrome has joined:

```bash
openclaw googlemeet speak meet_... "Say exactly: I'm here and listening."
```

To join and speak in one command:

```bash
openclaw googlemeet test-speech https://meet.google.com/abc-defg-hij \
  --transport chrome-node \
  --message "Say exactly: I'm here and listening."
```
