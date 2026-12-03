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
Auto-TTS is **off** by default. When `tts.provider` is unset,
OpenClaw picks the first configured provider in registry auto-select order.
The built-in `tts` agent tool is explicit-intent only: ordinary chat stays
text unless the user asks for audio, uses `/tts`, or enables Auto-TTS/directive
speech.

Feishu and WhatsApp voice notes need `ffmpeg` on the Gateway host when the
channel must convert the provider's audio to Ogg/Opus. Already-compatible
audio skips this conversion. If conversion fails, Feishu sends the original
audio as a file attachment; the WhatsApp send fails. See
[TTS output](/tools/tts/output) for the transcoding rules.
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

Authentication requirements vary by provider. See the linked plugin reference
and [TTS configuration](/tools/tts/configuration) for setup.

If multiple providers are configured, the selected one is used first and the
others are fallback options. Auto-summary uses `summaryModel` (or
`agents.defaults.model.primary`), so that provider must also be authenticated
if you keep summaries enabled.

<Warning>
The bundled **Microsoft** provider uses Microsoft Edge's online neural TTS
service via `node-edge-tts`. It is a public web service without a published
SLA or quota — treat it as best-effort. The legacy provider id `edge` is
normalized to `microsoft` and `openclaw doctor --fix` rewrites persisted
config; new configs should always use `microsoft`. Speech synthesis connects to
`api.msedgeservices.com`, and voice discovery uses `speech.platform.bing.com`;
deployments with an outbound hostname allowlist must permit both.
</Warning>
