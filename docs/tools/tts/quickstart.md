---
summary: "Turn on text-to-speech, pick a provider, and send a first audio reply"
title: "Text-to-speech quickstart"
read_when:
  - You are enabling text-to-speech for the first time
  - You need the list of supported speech providers and their auth env vars
  - You want to confirm TTS works from chat
---

## Quick start

<Steps>
  <Step title="Pick a provider">
    OpenAI and ElevenLabs are the most reliable hosted options. Microsoft and
    Local CLI work without an API key. See the [provider matrix](#supported-providers)
    for the full list.
  </Step>
  <Step title="Set the API key">
    Export the env var for your provider (for example `OPENAI_API_KEY`,
    `ELEVENLABS_API_KEY`). Microsoft and Local CLI need no key.
  </Step>
  <Step title="Enable in config">
    Set `tts.auto: "always"` and `tts.provider`:

    ```json5
    {
      tts: {
        auto: "always",
        provider: "elevenlabs",
      },
    }
    ```

  </Step>
  <Step title="Try it in chat">
    `/tts status` shows the current state. `/tts audio Hello from OpenClaw`
    sends a one-off audio reply.
  </Step>
</Steps>

<Note>
Auto-TTS is **off** by default. Until you turn it on, replies stay text unless you ask
for audio or use `/tts`. When `tts.provider` is unset, OpenClaw picks the first
configured provider.

Feishu and WhatsApp voice notes can need `ffmpeg` on the Gateway host. See
[TTS output](/tools/tts/output).
</Note>

## Supported providers

<!-- openclaw-plugin-inventory:speech-start -->

<!-- Generated from plugin manifests. Run `pnpm plugins:inventory:gen` to rebuild. -->

These repository plugins serve text-to-speech, and availability on your host depends on installation, configuration, and credentials.
Run `openclaw infer tts providers` to see providers on this host.

| Provider id         | Plugin                                                    | Availability                                                            |
| ------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------- |
| `azure`             | [azure-speech](/plugins/reference/azure-speech)           | Included in OpenClaw                                                    |
| `azure-speech`      | [azure-speech](/plugins/reference/azure-speech)           | Included in OpenClaw                                                    |
| `bytedance`         | [volcengine](/plugins/reference/volcengine)               | [Install separately](/plugins/reference/volcengine#distribution)        |
| `clawrouter`        | [clawrouter](/plugins/reference/clawrouter)               | Included in OpenClaw                                                    |
| `cli`               | [tts-local-cli](/plugins/reference/tts-local-cli)         | Included in OpenClaw                                                    |
| `deepinfra`         | [deepinfra](/plugins/reference/deepinfra)                 | [Install separately](/plugins/reference/deepinfra#distribution)         |
| `doubao`            | [volcengine](/plugins/reference/volcengine)               | [Install separately](/plugins/reference/volcengine#distribution)        |
| `edge`              | [microsoft](/plugins/reference/microsoft)                 | Included in OpenClaw                                                    |
| `elevenlabs`        | [elevenlabs](/plugins/reference/elevenlabs)               | Included in OpenClaw                                                    |
| `fish-audio`        | [fish-audio-speech](/plugins/reference/fish-audio-speech) | [Install separately](/plugins/reference/fish-audio-speech#distribution) |
| `google`            | [google](/plugins/reference/google)                       | Included in OpenClaw                                                    |
| `gradium`           | [gradium](/plugins/reference/gradium)                     | [Install separately](/plugins/reference/gradium#distribution)           |
| `inworld`           | [inworld](/plugins/reference/inworld)                     | [Install separately](/plugins/reference/inworld#distribution)           |
| `microsoft`         | [microsoft](/plugins/reference/microsoft)                 | Included in OpenClaw                                                    |
| `mimo`              | [xiaomi](/plugins/reference/xiaomi)                       | [Install separately](/plugins/reference/xiaomi#distribution)            |
| `minimax`           | [minimax](/plugins/reference/minimax)                     | Included in OpenClaw                                                    |
| `openai`            | [openai](/plugins/reference/openai)                       | Included in OpenClaw                                                    |
| `openrouter`        | [openrouter](/plugins/reference/openrouter)               | Included in OpenClaw                                                    |
| `tts-local-cli`     | [tts-local-cli](/plugins/reference/tts-local-cli)         | Included in OpenClaw                                                    |
| `vercel-ai-gateway` | [vercel-ai-gateway](/plugins/reference/vercel-ai-gateway) | [Install separately](/plugins/reference/vercel-ai-gateway#distribution) |
| `volcengine`        | [volcengine](/plugins/reference/volcengine)               | [Install separately](/plugins/reference/volcengine#distribution)        |
| `vydra`             | [vydra](/plugins/reference/vydra)                         | [Install separately](/plugins/reference/vydra#distribution)             |
| `xai`               | [xai](/plugins/reference/xai)                             | Included in OpenClaw                                                    |
| `xiaomi`            | [xiaomi](/plugins/reference/xiaomi)                       | [Install separately](/plugins/reference/xiaomi#distribution)            |

<!-- openclaw-plugin-inventory:speech-end -->

Setup differs by provider. See the linked plugin reference and
[TTS configuration](/tools/tts/configuration).

If several providers are configured, the others are fallbacks for the selected one.
Auto-summary uses `summaryModel` (or `agents.defaults.model.primary`), so that model's
provider also needs working credentials.

<Warning>
The **Microsoft** provider uses Microsoft Edge's public online speech service via
`node-edge-tts`. It has no published SLA or quota, so treat it as best-effort. If you
restrict outbound hosts, allow `api.msedgeservices.com` and
`speech.platform.bing.com`. Use the provider id `microsoft`; `openclaw doctor --fix`
rewrites the legacy id `edge`.
</Warning>
