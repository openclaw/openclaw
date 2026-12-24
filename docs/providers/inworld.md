---
summary: "Inworld streaming text-to-speech for OpenClaw replies"
read_when:
  - You want Inworld speech synthesis for outbound replies
  - You need PCM telephony or OGG_OPUS voice-note output from Inworld
title: "Inworld"
---

Inworld is a text-to-speech (TTS) provider for reply audio, voice notes, and telephony channels such as Voice Call.

| Property      | Value                                                           |
| ------------- | --------------------------------------------------------------- |
| Provider id   | `inworld`                                                       |
| Plugin        | official external package (`@openclaw/inworld-speech`)          |
| Auth env var  | `INWORLD_API_KEY` (HTTP Basic, Base64 dashboard credential)     |
| Base URL      | `https://api.inworld.ai`                                        |
| Default voice | `Sarah`                                                         |
| Default model | `inworld-tts-1.5-max`                                           |
| Output        | MP3 (default), OGG_OPUS (voice notes), PCM 22050 Hz (telephony) |
| Website       | [inworld.ai](https://inworld.ai)                                |
| Docs          | [docs.inworld.ai/tts/tts](https://docs.inworld.ai/tts/tts)      |

## Install plugin

```bash
openclaw plugins install @openclaw/inworld-speech
```

Installation applies to a running Gateway automatically; otherwise it takes effect
on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

## Getting started

<Steps>
  <Step title="Set your API key">
    Copy the credential from your Inworld dashboard (Workspace > API Keys). It is already Base64-encoded, so do not encode it again or convert it to a bearer token.

    ```bash
    INWORLD_API_KEY=<base64-credential-from-dashboard>
    ```

  </Step>
  <Step title="Select Inworld in tts">
    ```json5
    {
      tts: {
        auto: "always",
        provider: "inworld",
        providers: {
          inworld: {
            voiceId: "Sarah",
            modelId: "inworld-tts-1.5-max",
          },
        },
      },
    }
    ```
  </Step>
  <Step title="Send a message">
    OpenClaw replies with MP3 audio, or OGG_OPUS when the channel expects a voice note.
  </Step>
</Steps>

<a id="authentication" />
<a id="custom-endpoints" />

## Configuration options

| Path                                 | Default                  | Description                                                                                |
| ------------------------------------ | ------------------------ | ------------------------------------------------------------------------------------------ |
| `tts.providers.inworld.apiKey`       | `INWORLD_API_KEY`        | Base64 dashboard credential.                                                               |
| `tts.providers.inworld.baseUrl`      | `https://api.inworld.ai` | Inworld API base URL.                                                                      |
| `tts.providers.inworld.voiceId`      | `Sarah`                  | Voice identifier. Legacy alias: `speakerVoiceId`.                                          |
| `tts.providers.inworld.modelId`      | `inworld-tts-1.5-max`    | TTS model id.                                                                              |
| `tts.providers.inworld.temperature`  | unset                    | Sampling temperature, above `0` and up to `2`. Ignored by `inworld-tts-2`.                 |
| `tts.providers.inworld.speakingRate` | unset                    | `0.5` to `1.5`; `1.0` is the native speed. Inworld recommends values above `0.8`.          |
| `tts.providers.inworld.deliveryMode` | unset                    | `STABLE`, `BALANCED`, or `CREATIVE`. Used only by `inworld-tts-2`, not by the Flash model. |

<a id="models" />
<a id="speaking-rate" />

## Notes

Telephony audio is raw PCM at 22,050 Hz.

Supported model ids: `inworld-tts-1.5-max`, `inworld-tts-1.5-mini`, `inworld-tts-1-max`, `inworld-tts-1`, `inworld-tts-2`, `inworld-tts-2-flash`.

Directives override settings for one message:

- `[[tts:delivery=creative]]` sets the delivery mode.
- `[[tts:speed=1.3]]` or `[[tts:speaking_rate=1.3]]` sets the speaking rate. Out-of-range values are ignored with a warning.

## Related

<CardGroup cols={2}>
  <Card title="Text-to-speech" href="/tools/tts" icon="waveform-lines">
    TTS overview, providers, and `tts` config.
  </Card>
  <Card title="Configuration" href="/gateway/configuration" icon="gear">
    Full config reference including `tts` settings.
  </Card>
  <Card title="Providers" href="/providers" icon="grid">
    All supported OpenClaw providers.
  </Card>
  <Card title="Troubleshooting" href="/help/troubleshooting" icon="wrench">
    Common issues and debugging steps.
  </Card>
</CardGroup>
