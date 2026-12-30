---
summary: "SenseAudio batch speech-to-text for inbound voice notes"
read_when:
  - You want SenseAudio speech-to-text for audio attachments
  - You need the SenseAudio API key env var or audio config path
title: "SenseAudio"
---

SenseAudio transcribes inbound audio and voice-note attachments. The transcript reaches the agent in an `[Audio]` block, and is available as `{{Transcript}}` in templates.

| Property      | Value                                            |
| ------------- | ------------------------------------------------ |
| Provider id   | `senseaudio`                                     |
| Plugin        | Included with OpenClaw, enabled by default       |
| Auth env var  | `SENSEAUDIO_API_KEY`                             |
| Default model | `senseaudio-asr-pro-1.5-260319`                  |
| Default URL   | `https://api.senseaudio.cn/v1`                   |
| Website       | [senseaudio.cn](https://senseaudio.cn)           |
| Docs          | [docs.senseaudio.cn](https://docs.senseaudio.cn) |

## Getting started

<Steps>
  <Step title="Set your API key">
    ```bash
    export SENSEAUDIO_API_KEY="..."
    ```
  </Step>
  <Step title="Enable the audio provider">
    ```json5
    {
      tools: {
        media: {
          models: [
            {
              provider: "senseaudio",
              model: "senseaudio-asr-pro-1.5-260319",
              capabilities: ["audio"],
            },
          ],
          audio: {
            enabled: true,
          },
        },
      },
    }
    ```
  </Step>
  <Step title="Send a voice note">
    Send an audio message through any connected channel. OpenClaw uploads the
    audio to SenseAudio and uses the transcript in the reply pipeline.
  </Step>
</Steps>

## Options

| Option     | Path                            | Description                         |
| ---------- | ------------------------------- | ----------------------------------- |
| `model`    | `tools.media.models[].model`    | SenseAudio ASR model id             |
| `language` | `tools.media.models[].language` | Optional language hint              |
| `prompt`   | `tools.media.models[].prompt`   | Optional transcription prompt       |
| `baseUrl`  | `tools.media.models[].baseUrl`  | Override the OpenAI-compatible base |
| `headers`  | `tools.media.models[].headers`  | Extra request headers               |

<Note>
SenseAudio transcribes complete recordings only. For
[Voice Call](/plugins/voice-call) realtime transcription, use a provider with
streaming speech-to-text.
</Note>

## Related

- [Media understanding (audio)](/nodes/audio)
- [Model providers](/concepts/model-providers)
