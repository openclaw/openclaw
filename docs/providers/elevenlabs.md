---
summary: "Use ElevenLabs speech, Scribe STT, and realtime transcription with OpenClaw"
read_when:
  - You want ElevenLabs text-to-speech in OpenClaw
  - You want ElevenLabs Scribe speech-to-text for audio attachments
  - You want ElevenLabs realtime transcription for Voice Call or Google Meet
title: "ElevenLabs"
---

OpenClaw uses ElevenLabs for text-to-speech, speech-to-text with Scribe
v2, and live transcription with Scribe v2 Realtime. The plugin is bundled and
enabled by default.

| Capability               | OpenClaw surface                                                     | Default                  |
| ------------------------ | -------------------------------------------------------------------- | ------------------------ |
| Text-to-speech           | `tts` / `talk`                                                       | `eleven_multilingual_v2` |
| Batch speech-to-text     | `tools.media.audio`                                                  | `scribe_v2`              |
| Streaming speech-to-text | Voice Call streaming or Google Meet `realtime.transcriptionProvider` | `scribe_v2_realtime`     |

## Authentication

Set `ELEVENLABS_API_KEY` in the environment. `XI_API_KEY` also works.

```bash
export ELEVENLABS_API_KEY="..."
```

If no key is set in config or the environment, a saved `elevenlabs` API key also
works for the voice list, and for speech when ElevenLabs is the provider you chose
or a speech-capable fallback in `agents.defaults.voiceModel.fallbacks`. This works
for Gateway speech, agent replies, automatic text-to-speech and local conversion.
Automatic provider fallback and transcription-only references such as
`elevenlabs/scribe_v2` do not activate saved keys. Explicit choices and existing
provider order stay unchanged. Config and environment keys still take precedence
over saved keys. For speech, an account selected on the matching Models connection
takes precedence over the agent’s auth order. A Models connection set to `auth: "none"`
does not disable the saved speech key when you explicitly choose ElevenLabs; it still
prevents saved-key recovery when ElevenLabs is only a configured fallback.

## Text-to-speech

```json5
{
  tts: {
    providers: {
      elevenlabs: {
        apiKey: "${ELEVENLABS_API_KEY}",
        voiceId: "pMsXgVXv3BLzUgSXRplE",
        modelId: "eleven_multilingual_v2",
      },
    },
  },
}
```

Set `modelId` to `eleven_v3` to use ElevenLabs v3 TTS.

If you selected `eleven_monolingual_v1`, OpenClaw uses `eleven_multilingual_v2` instead;
[ElevenLabs announced v1's removal](https://elevenlabs.io/docs/changelog/2026/6/8).

Discord voice channels start playback as the audio streams in. `latencyTier` sets
ElevenLabs' `optimize_streaming_latency`; it has no effect on `eleven_v3`.

## Speech-to-text

Use Scribe v2 for inbound audio attachments and short recorded voice segments:

```json5
{
  tools: {
    media: {
      models: [{ provider: "elevenlabs", model: "scribe_v2", capabilities: ["audio"] }],
      audio: {
        enabled: true,
      },
    },
  },
}
```

### Provider options

Set `providerOptions.elevenlabs` on `tools.media.audio` or a
`tools.media.models[]` audio entry. It accepts `no_verbatim` (`scribe_v2` only), `tag_audio_events`,
and `diarize`. OpenClaw uses only the transcript text, so speaker labels are not shown.

```json5
{
  tools: {
    media: {
      audio: {
        enabled: true,
        providerOptions: {
          elevenlabs: {
            no_verbatim: true,
            tag_audio_events: false,
            diarize: true,
          },
        },
      },
    },
  },
}
```

## Streaming STT

Scribe v2 Realtime works with Voice Call and Google Meet agent mode.

| Setting         | Config path                                                               | Default                                                                                   |
| --------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| API key         | `plugins.entries.voice-call.config.streaming.providers.elevenlabs.apiKey` | Falls back to `ELEVENLABS_API_KEY` / `XI_API_KEY`, then a saved `elevenlabs` auth profile |
| Model           | `...elevenlabs.modelId`                                                   | `scribe_v2_realtime`                                                                      |
| Audio format    | `...elevenlabs.audioFormat`                                               | `ulaw_8000`                                                                               |
| Sample rate     | `...elevenlabs.sampleRate`                                                | `8000`                                                                                    |
| Commit strategy | `...elevenlabs.commitStrategy`                                            | `vad`                                                                                     |
| Language        | `...elevenlabs.languageCode`                                              | (unset)                                                                                   |

With `vad`, Scribe decides when a transcript segment is final. With
[`manual`](https://elevenlabs.io/docs/eleven-api/guides/how-to/speech-to-text/realtime/transcripts-and-commit-strategies#manual-commit),
OpenClaw ends a segment after 800 ms of quiet audio.

The saved auth profile is used only when you set
`streaming.provider: "elevenlabs"`.

```json5
{
  plugins: {
    entries: {
      "voice-call": {
        config: {
          streaming: {
            enabled: true,
            provider: "elevenlabs",
            providers: {
              elevenlabs: {
                apiKey: "${ELEVENLABS_API_KEY}",
                audioFormat: "ulaw_8000",
                commitStrategy: "vad",
                languageCode: "en",
              },
            },
          },
        },
      },
    },
  },
}
```

For Google Meet agent mode, set
`plugins.entries.google-meet.config.realtime.transcriptionProvider` to
`"elevenlabs"` and configure the same provider block under
`plugins.entries.google-meet.config.realtime.providers.elevenlabs`.

## Related

- [Text-to-speech](/tools/tts)
- [Google Meet](/plugins/google-meet)
- [Model selection](/concepts/model-providers)
