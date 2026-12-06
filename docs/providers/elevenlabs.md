---
summary: "Use ElevenLabs speech, Scribe STT, and realtime transcription with OpenClaw"
read_when:
  - You want ElevenLabs text-to-speech in OpenClaw
  - You want ElevenLabs Scribe speech-to-text for audio attachments
  - You want ElevenLabs realtime transcription for Voice Call or Google Meet
title: "ElevenLabs"
---

OpenClaw uses ElevenLabs for text-to-speech, batch speech-to-text with Scribe
v2, and streaming STT with Scribe v2 Realtime. The plugin is bundled and
enabled by default; no `plugins install` step is needed.

| Capability               | OpenClaw surface                                                     | Default                  |
| ------------------------ | -------------------------------------------------------------------- | ------------------------ |
| Text-to-speech           | `tts` / `talk`                                                       | `eleven_multilingual_v2` |
| Batch speech-to-text     | `tools.media.audio`                                                  | `scribe_v2`              |
| Streaming speech-to-text | Voice Call streaming or Google Meet `realtime.transcriptionProvider` | `scribe_v2_realtime`     |

## Authentication

Set `ELEVENLABS_API_KEY` in the environment. `XI_API_KEY` is also accepted for
compatibility with existing ElevenLabs tooling.

```bash
export ELEVENLABS_API_KEY="..."
```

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

Set `modelId` to `eleven_v3` to use ElevenLabs v3 TTS. OpenClaw keeps
`eleven_multilingual_v2` as the default for existing installs.

Discord voice channels use ElevenLabs' streaming TTS endpoint when ElevenLabs
is the selected `voice.tts`/`tts` provider: playback starts from the
returned audio stream instead of waiting for OpenClaw to download the whole
audio file first. `latencyTier` maps to ElevenLabs' `optimize_streaming_latency`
query parameter for models that accept it; OpenClaw omits that parameter for
`eleven_v3`, which rejects it.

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

OpenClaw sends multipart audio to ElevenLabs `/v1/speech-to-text` with
`model_id: "scribe_v2"`. Language hints map to `language_code` when present.

### Provider options

Set `providerOptions.elevenlabs` on `tools.media.audio` or a
`tools.media.models[]` audio entry to forward `no_verbatim`, `tag_audio_events`,
and `diarize` to `POST /v1/speech-to-text`. Other keys are ignored.

`no_verbatim` is only supported by `scribe_v2`; other models may ignore it.
`diarize` is forwarded, but OpenClaw currently uses only the transcript text,
so speaker labels are not shown in chat.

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

The bundled `elevenlabs` plugin registers Scribe v2 Realtime for Voice Call and
Google Meet agent-mode streaming transcription.

| Setting         | Config path                                                               | Default                                                                                   |
| --------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| API key         | `plugins.entries.voice-call.config.streaming.providers.elevenlabs.apiKey` | Falls back to `ELEVENLABS_API_KEY` / `XI_API_KEY`, then a saved `elevenlabs` auth profile |
| Model           | `...elevenlabs.modelId`                                                   | `scribe_v2_realtime`                                                                      |
| Audio format    | `...elevenlabs.audioFormat`                                               | `ulaw_8000`                                                                               |
| Sample rate     | `...elevenlabs.sampleRate`                                                | `8000`                                                                                    |
| Commit strategy | `...elevenlabs.commitStrategy`                                            | `vad`                                                                                     |
| Language        | `...elevenlabs.languageCode`                                              | (unset)                                                                                   |

With `vad` (the default), Scribe decides when a transcript segment is final. With
[`manual`](https://elevenlabs.io/docs/eleven-api/guides/how-to/speech-to-text/realtime/transcripts-and-commit-strategies#manual-commit),
OpenClaw streams audio without splitting at packet boundaries. It commits after
speech is followed by 800 ms of quiet audio. Closing the stream still flushes the
last segment, even if the speaker was quiet.

The saved auth profile is used only when ElevenLabs is the named provider, for example
`streaming.provider: "elevenlabs"`. Automatic selection counts only the config and
environment keys.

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

<Note>
Voice Call receives Twilio media as 8 kHz G.711 u-law. The ElevenLabs realtime
provider defaults to `ulaw_8000`, so telephony frames can be forwarded without
transcoding.
</Note>

For Google Meet agent mode, set
`plugins.entries.google-meet.config.realtime.transcriptionProvider` to
`"elevenlabs"` and configure the same provider block under
`plugins.entries.google-meet.config.realtime.providers.elevenlabs`.

## Finite utterances for streaming consumers

The realtime provider also advertises finite mono PCM16 input at 16 kHz for
explicitly selected `scribe_v2_realtime`. SDK consumers use the generic `transcribeAudioStream`
interface; they do not send ElevenLabs commit messages themselves. The adapter
uses manual commits and serial acknowledged segments below the upstream
automatic-commit limit, then returns the combined final transcript after input
ends. Empty committed text is valid; cancellation, connection loss and timeout
fail the request rather than returning an incomplete transcript.

This mode is separate from the existing continuous Voice Call/Google Meet VAD
sessions. Selecting `scribe_v2` keeps the batch model; it is not silently changed
to `scribe_v2_realtime` just to obtain streaming. An omitted media model also
retains batch selection.

## Related

- [Text-to-speech](/tools/tts)
- [Google Meet](/plugins/google-meet)
- [Model selection](/concepts/model-providers)
