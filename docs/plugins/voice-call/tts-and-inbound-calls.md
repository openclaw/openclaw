---
summary: "Telephony TTS, inbound policy, per-number routing, and call lifecycle timers"
read_when:
  - You are choosing the TTS voice used on calls
  - You are enabling inbound calls or per-number routing
  - You need to tune the stale call reaper or call duration caps
title: "Voice call TTS and inbound calls"
sidebarTitle: "TTS and inbound calls"
---

Part of the [Voice call plugin](/plugins/voice-call) guide.

## TTS for calls

Calls use the core `tts` configuration. To use a different voice on calls, set `tts` under the
plugin config. It has the **same shape** and merges over core `tts`.

```json5
{
  tts: {
    provider: "elevenlabs",
    providers: {
      elevenlabs: {
        speakerVoiceId: "pMsXgVXv3BLzUgSXRplE",
        modelId: "eleven_multilingual_v2",
      },
    },
  },
}
```

<Warning>
**Microsoft speech does not work on voice calls.** Calls skip it and try
other providers in the fallback chain.
</Warning>

- Without Twilio media streaming, calls use the carrier's own voices.
- If TTS fails during an active Twilio media stream, playback fails; the call does not switch to a carrier voice.
- During Twilio streaming, OpenClaw pauses automatic reply audio as soon as it detects the caller speaking, even before a final transcript is available. If no final transcript arrives, OpenClaw continues the held reply after about two seconds of quiet. For bundled transcription providers, endpoint or silence overrides add the longest configured pause to this recovery wait. Interrupted playback restarts from the beginning. You may hear its opening words again. A final transcript discards the old reply instead.
- `openclaw doctor --fix` moves older `tts.<provider>` keys to `tts.providers.<provider>` and renames `voice` to `speakerVoice` (OpenAI, Microsoft) or `voiceId` to `speakerVoiceId` (ElevenLabs). If Doctor asks you to review a voice, both the old and new keys are set. Test a call with and without media streaming before you remove either.

### TTS examples

<Tabs>
  <Tab title="Core TTS only">
```json5
{
  tts: {
    provider: "openai",
    providers: {
      openai: { speakerVoice: "alloy" },
    },
  },
}
```
  </Tab>
  <Tab title="Override to ElevenLabs (calls only)">
```json5
{
  plugins: {
    entries: {
      "voice-call": {
        config: {
          tts: {
            provider: "elevenlabs",
            providers: {
              elevenlabs: {
                apiKey: "elevenlabs_key",
                speakerVoiceId: "pMsXgVXv3BLzUgSXRplE",
                modelId: "eleven_multilingual_v2",
              },
            },
          },
        },
      },
    },
  },
}
```
  </Tab>
  <Tab title="OpenAI model override (deep-merge)">
```json5
{
  plugins: {
    entries: {
      "voice-call": {
        config: {
          tts: {
            providers: {
              openai: {
                model: "gpt-4o-mini-tts",
                speakerVoice: "marin",
              },
            },
          },
        },
      },
    },
  },
}
```
  </Tab>
</Tabs>

## Inbound calls

Inbound policy defaults to `disabled`. To enable inbound calls, set:

```json5
{
  inboundPolicy: "allowlist",
  allowFrom: ["+15550001234"],
  inboundGreeting: "Hello! How can I help?",
}
```

| `inboundPolicy` | Who can call                                                                                                                                                   |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `disabled`      | Nobody.                                                                                                                                                        |
| `allowlist`     | Numbers in `allowFrom`, plus recently called numbers when realtime [callbacks](/plugins/voice-call/realtime-and-streaming#per-call-briefs-and-errands) are on. |
| `pairing`       | Numbers in `allowFrom` only.                                                                                                                                   |
| `open`          | Anyone.                                                                                                                                                        |

<Note>
`inboundPolicy: "pairing"` does not work like [DM pairing](/channels/pairing):
an unknown caller is rejected, with no pairing code and no approval request.
To let someone call, add their number to `allowFrom`. While `allowFrom` is
empty, every call is rejected.
</Note>

<Warning>
`inboundPolicy: "allowlist"` is a low-assurance caller-ID screen. The plugin
normalizes the provider-supplied `From` value and compares it to `allowFrom`.
Webhook verification authenticates provider delivery and payload integrity,
but it does **not** prove PSTN/VoIP caller-number ownership. Treat
`allowFrom` as caller-ID filtering, not strong caller identity.
</Warning>

When the Gateway restarts, it checks active inbound calls against the current policy again and hangs up
those it no longer admits.

Auto-responses use the agent system. Tune with `responseModel`,
`responseSystemPrompt`, and `responseTimeoutMs`.

### Per-number routing

Use `numbers` when one Voice Call plugin receives calls for multiple phone
numbers and each number should behave like a different line. For example,
one number can use a casual personal assistant while another uses a business
persona, a different response agent, and a different TTS voice.

Keys are the dialed numbers in E.164 format. If no route matches, the global Voice Call
config applies. Outbound calls do not use `numbers`.

Each route can set:

- `inboundGreeting`
- `tts`
- `agentId`
- `responseModel`
- `responseSystemPrompt`
- `responseTimeoutMs`

The `tts` route value deep-merges over the global Voice Call `tts` config, so
you can usually override only the provider voice:

```json5
{
  inboundGreeting: "Hello from the main line.",
  responseSystemPrompt: "You are the default voice assistant.",
  tts: {
    provider: "openai",
    providers: {
      openai: { speakerVoice: "coral" },
    },
  },
  numbers: {
    "+15550001111": {
      inboundGreeting: "Silver Fox Cards, how can I help?",
      responseSystemPrompt: "You are a concise baseball card specialist.",
      tts: {
        providers: {
          openai: { speakerVoice: "alloy" },
        },
      },
    },
  },
}
```

### Spoken output contract

Voice Call asks the agent to reply as `{"spoken":"..."}` JSON and speaks only that text. It
falls back to plain text, without reasoning or planning, when the reply is not JSON.

If a reply fails or times out, the caller hears a short apology and the call stays
open. Error details are never spoken. `{"spoken":""}` stays silent.

### Conversation startup behavior

On outbound `conversation` calls, the caller cannot interrupt the initial greeting. Without
Twilio media streams, OpenClaw also finishes each reply before it listens.

### Twilio stream disconnect grace

If a Twilio media stream disconnects, Voice Call waits **2000 ms** for it to
reconnect, then ends the call.

## Stale call reaper

`staleCallReaperSeconds` (default **120**) ends calls that nobody answers. Set it to `0` to
disable it. Answered calls are not affected; `maxDurationSeconds` (default 300) limits those.

If your carrier is slow to report ringing or answers, raise it, up to about 300 seconds.

```json5
{
  plugins: {
    entries: {
      "voice-call": {
        config: {
          maxDurationSeconds: 300,
          staleCallReaperSeconds: 120,
        },
      },
    },
  },
}
```

## Related

- [Text-to-speech](/tools/tts)
- [Voice call configuration](/plugins/voice-call/configuration)
