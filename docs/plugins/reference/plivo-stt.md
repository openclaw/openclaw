---
summary: "Plivo Mayna speech-to-text for WAV and MP3 files and live calls."
read_when:
  - You are installing, configuring, or auditing the plivo-stt plugin
title: "Plivo Stt plugin reference"
---

<!-- Generated file. Do not edit by hand.
Run `pnpm plugins:inventory:gen` to rebuild it. Hand-written text survives only
between the openclaw-plugin-reference:manual-start and
openclaw-plugin-reference:manual-end comment markers. -->

Plivo Mayna speech-to-text for WAV and MP3 files and live calls.

## Distribution

- Package: `@openclaw/plivo-stt`
- Install route: npm or ClawHub: `@openclaw/plivo-stt`

## Surface

- Contracts: `mediaUnderstandingProviders`, `realtimeTranscriptionProviders`

<!-- openclaw-plugin-reference:manual-start -->

## Before you start

Set `PLIVO_AUTH_ID` and `PLIVO_AUTH_TOKEN` in the Gateway environment. Both are on the Plivo console home page.

## Transcribe audio files

Mayna accepts WAV and MP3. It rejects Ogg/Opus, so use another provider for WhatsApp and Telegram voice notes.

```bash
openclaw infer audio transcribe --file ./memo.wav --model plivo/mayna-v1
```

## Transcribe live calls

Mayna can be the [streaming transcription](/plugins/voice-call/realtime-and-streaming) provider for Twilio Media Streams calls:

```json5
{
  plugins: {
    entries: {
      "voice-call": {
        config: {
          provider: "twilio",
          streaming: {
            enabled: true,
            provider: "plivo",
            providers: {
              plivo: {
                authId: "YOUR_PLIVO_AUTH_ID",
                apiKey: "${PLIVO_AUTH_TOKEN}",
              },
            },
          },
        },
      },
    },
  },
}
```

`apiKey` is your Plivo auth token and accepts [SecretRefs](/reference/secretref-credential-surface). Leave out both fields to use the environment variables.

Calls carried by Plivo do not support streaming transcription. Use `realtime` for those.

<!-- openclaw-plugin-reference:manual-end -->
