---
summary: "Webhook security options and the CLI, agent tool, and Gateway RPC surfaces"
read_when:
  - You are putting a proxy or tunnel in front of the voice webhook
  - You are looking up a voicecall CLI command
  - You are calling voice-call over Gateway RPC or the agent tool
title: "Voice call security and interfaces"
sidebarTitle: "Security and interfaces"
---

Part of the [Voice call plugin](/plugins/voice-call) guide.

## Webhook security

When a proxy or tunnel sits in front of the Gateway, the plugin reconstructs
the public URL for signature verification. These options control which
forwarded headers are trusted:

<ParamField path="webhookSecurity.allowedHosts" type="string[]">
  Allowlist hosts from forwarding headers.
</ParamField>
<ParamField path="webhookSecurity.trustForwardingHeaders" type="boolean">
  Trust forwarded headers without an allowlist.
</ParamField>
<ParamField path="webhookSecurity.trustedProxyIPs" type="string[]">
  Only trust forwarded headers when the request remote IP matches the list.
</ParamField>

The plugin rejects requests without valid provider signatures and ignores replayed ones.

Example with a stable public host:

```json5
{
  plugins: {
    entries: {
      "voice-call": {
        config: {
          publicUrl: "https://voice.example.com/voice/webhook",
          webhookSecurity: {
            allowedHosts: ["voice.example.com"],
          },
        },
      },
    },
  },
}
```

## CLI

```bash
openclaw voicecall call --to "+15555550123" --message "Hello from OpenClaw"
openclaw voicecall start --to "+15555550123"   # alias for call
openclaw voicecall continue --call-id <id> --message "Any questions?"
openclaw voicecall speak --call-id <id> --message "One moment"
openclaw voicecall steer --call-id <id> --message "Ask about parking" --mode guidance
openclaw voicecall dtmf --call-id <id> --digits "ww123456#"
openclaw voicecall end --call-id <id>
openclaw voicecall status --call-id <id>
openclaw voicecall tail
openclaw voicecall latency                      # summarize turn latency from logs
openclaw voicecall expose --mode funnel
```

When the Gateway is running, these commands use it. Otherwise the CLI runs the call itself
and keeps serving its webhook until you press Ctrl+C.

`latency` prints min, max, average, p50, and p95 for turn latency and listen-wait times over
the last 200 records. Change the count with `--last <n>`. To read an existing custom JSONL log
instead of stored calls, pass `--file <path>` to `latency` or `tail`.

See [`openclaw voicecall`](/cli/voicecall) for every flag.

<Warning>
If you have Voice Call JSONL logs from before July 2026, first upgrade to OpenClaw
2026.9.7 and run `openclaw doctor --fix` to import them. Then update to the latest version.
</Warning>

## Agent tool

Tool name: `voice_call`.

| Action          | Args                                                                 |
| --------------- | -------------------------------------------------------------------- |
| `initiate_call` | `message`, `to?`, `mode?`, `dtmfSequence?`, `brief?`, `resumeOnEnd?` |
| `steer_call`    | `callId`, `message`, `mode?`                                         |
| `continue_call` | `callId`, `message`                                                  |
| `speak_to_user` | `callId`, `message`                                                  |
| `send_dtmf`     | `callId`, `digits`                                                   |
| `end_call`      | `callId`                                                             |
| `get_status`    | `callId`                                                             |

Set `resumeOnEnd: true` on `initiate_call` to continue the task in the requesting
session when the outbound call ends. The agent receives the end reason and the
tail of the finalized transcript, even if reports are off. Speech can be incomplete
and does not authorize new actions. The result and agent reply stay in the
requesting session's transcript, not in a direct channel post.
This option is off by default and does not change call reports. It does not follow
session resets or survive a Voice Call service restart. Direct HTTP tool requests
cannot opt in. The host also refuses the option before dialing if it cannot
recheck the requester's access. Use a signed-in agent turn or authenticated
Gateway WebSocket instead.

In the requesting session, `get_status` shows `call.continuation.status` as
`pending`, `completed`, or `failed`. A failed follow-up does not mean the call
failed. Check the outcome before asking for another action.

See [Per-call briefs and errands](/plugins/voice-call/realtime-and-streaming#per-call-briefs-and-errands)
for `brief` and `steer_call`.

## Gateway RPC

| Method                      | Args                                                                                        | Notes                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `voicecall.initiate`        | `to?`, `message`, `mode?`, `sessionKey?`, `requesterSessionKey?`, `brief?`                  | Falls back to `toNumber` config when `to` is omitted.                     |
| `voicecall.start`           | `to`, `message?`, `mode?`, `dtmfSequence?`, `sessionKey?`, `requesterSessionKey?`, `brief?` | Same as `initiate` but also accepts pre-connect `dtmfSequence`.           |
| `voicecall.steer`           | `callId`, `message`, `mode?`                                                                | Gives the live call guidance, or exact words with `mode: "say"`.          |
| `voicecall.continue`        | `callId`, `message`                                                                         | Blocks until the turn resolves; returns the transcript.                   |
| `voicecall.continue.start`  | `callId`, `message`                                                                         | Async variant: returns an `operationId` immediately.                      |
| `voicecall.continue.result` | `operationId`                                                                               | Polls a pending `voicecall.continue.start` operation for its result.      |
| `voicecall.speak`           | `callId`, `message`                                                                         | Speaks without waiting; uses the realtime bridge when `realtime.enabled`. |
| `voicecall.dtmf`            | `callId`, `digits`                                                                          |                                                                           |
| `voicecall.end`             | `callId`                                                                                    |                                                                           |
| `voicecall.status`          | `callId?`                                                                                   | Omit `callId` to list all active calls.                                   |

`voicecall.status` and `voicecall.continue.result` need `operator.read`. The other methods need `operator.write`.

`dtmfSequence` is only valid with `mode: "conversation"`. For notify calls, use
`voicecall.dtmf` after the call connects.

`requesterSessionKey` starts the call from that session and reports back to it. The caller needs
write access to that session. A caller whose [operator role](/gateway/operator-scopes) hides
the session gets `Session "…" was not found.`, and no call is placed.

## Related

- [`openclaw voicecall`](/cli/voicecall)
- [Voice call configuration](/plugins/voice-call/configuration)
