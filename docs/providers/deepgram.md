---
summary: "Deepgram transcription for inbound voice notes"
read_when:
  - You want Deepgram speech-to-text for audio attachments
  - You want Deepgram streaming transcription for Voice Call
  - You need a quick Deepgram config example
title: "Deepgram"
---

Deepgram is a speech-to-text API. OpenClaw uses it to transcribe inbound voice notes
through `tools.media.audio`, and for live transcription in Voice Call.

| Detail        | Value                                                      |
| ------------- | ---------------------------------------------------------- |
| Docs          | [developers.deepgram.com](https://developers.deepgram.com) |
| Auth          | `DEEPGRAM_API_KEY`                                         |
| Default model | `nova-3`                                                   |

## Getting started

<Steps>
  <Step title="Set your API key">
    ```bash
    export DEEPGRAM_API_KEY=dg_...
    ```
  </Step>
  <Step title="Enable the audio provider">
    ```json5
    {
      tools: {
        media: {
          models: [{ provider: "deepgram", model: "nova-3", capabilities: ["audio"] }],
          audio: {
            enabled: true,
          },
        },
      },
    }
    ```
  </Step>
</Steps>

## Configuration options

| Option     | Path                            | Description                           |
| ---------- | ------------------------------- | ------------------------------------- |
| `model`    | `tools.media.models[].model`    | Deepgram model id (default: `nova-3`) |
| `language` | `tools.media.models[].language` | Language hint (optional)              |

Without a `language`, Deepgram batch models transcribe as English. Set
`detect_language: true` in `providerOptions.deepgram` (shown below) to detect
the spoken language instead.

`providerOptions.deepgram` passes extra parameters to
Deepgram, such as `detect_language`, `punctuate`, and `smart_format`. For one file,
`openclaw infer audio transcribe --language en-GB`
overrides the configured language and skips detection, and
`--model deepgram/nova-3` overrides the model.

Use an array to repeat a parameter:

```json validate=false
{
  "providerOptions": {
    "deepgram": {
      "keyterm": ["OpenClaw", "Deepgram"]
    }
  }
}
```

<Tabs>
  <Tab title="With language hint">
    ```json5
    {
      tools: {
        media: {
          models: [
            { provider: "deepgram", model: "nova-3", language: "en", capabilities: ["audio"] },
          ],
          audio: {
            enabled: true,
          },
        },
      },
    }
    ```
  </Tab>
  <Tab title="With Deepgram options">
    ```json5
    {
      tools: {
        media: {
          models: [{ provider: "deepgram", model: "nova-3", capabilities: ["audio"] }],
          audio: {
            enabled: true,
            providerOptions: {
              deepgram: {
                detect_language: true,
                punctuate: true,
                smart_format: true,
              },
            },
          },
        },
      },
    }
    ```
  </Tab>
</Tabs>

### Flux models

Set `tools.media.models[].model` to `flux-general-en` or `flux-general-multi` to use Deepgram Flux.
It needs `ffmpeg` on the Gateway host.

Flux supports `eager_eot_threshold`, `eot_threshold`, `eot_timeout_ms`,
`keyterm`, `language_hint`, `mip_opt_out`, `numerals`, `profanity_filter`,
`redact`, and `tag` in `providerOptions.deepgram`. Batch-only
options such as `detect_language`, `punctuate`, and `smart_format` are ignored.

The `language` setting works on `flux-general-multi` and its pinned versions, not on
`flux-general-en`. An explicit `language_hint` takes precedence.

## Voice Call streaming STT

| Setting         | Config path                                                             | Default                                                                |
| --------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| API key         | `plugins.entries.voice-call.config.streaming.providers.deepgram.apiKey` | Falls back to `DEEPGRAM_API_KEY`, then a saved `deepgram` auth profile |
| Base URL        | `...deepgram.baseUrl`                                                   | `DEEPGRAM_BASE_URL` or Deepgram's public API                           |
| Model           | `...deepgram.model`                                                     | `nova-3`                                                               |
| Language        | `...deepgram.language`                                                  | (unset)                                                                |
| Encoding        | `...deepgram.encoding`                                                  | `mulaw`                                                                |
| Sample rate     | `...deepgram.sampleRate`                                                | `8000`                                                                 |
| Endpointing     | `...deepgram.endpointingMs`                                             | `800`                                                                  |
| Interim results | `...deepgram.interimResults`                                            | `true`                                                                 |

The saved auth profile is used only when you set
`streaming.provider: "deepgram"`.

A long pause can split one thought into two turns. Raise `endpointingMs` if that happens.

```json5
{
  plugins: {
    entries: {
      "voice-call": {
        config: {
          streaming: {
            enabled: true,
            provider: "deepgram",
            providers: {
              deepgram: {
                apiKey: "${DEEPGRAM_API_KEY}",
                model: "nova-3",
                endpointingMs: 800,
                language: "en-US",
              },
            },
          },
        },
      },
    },
  },
}
```

For a [Deepgram custom endpoint](https://developers.deepgram.com/reference/custom-endpoints),
set `baseUrl` to the endpoint root, without `/listen`. It accepts `http://`, `https://`,
`ws://`, and `wss://`. Connections use the Gateway's `HTTPS_PROXY` and `NO_PROXY` settings.

<a id="notes" />

## Proxy and custom endpoints

For voice notes, override endpoints or headers on the Deepgram `tools.media.models[]` entry.
To transcribe without a Deepgram API key, set `baseUrl`, `request.auth.mode`
(`"authorization-bearer"`), and `request.auth.token` on that entry. If the token is an env
SecretRef, the CLI needs the same variable in its environment.

## Related

<CardGroup cols={2}>
  <Card title="Media tools" href="/tools/media-overview" icon="photo-film">
    Audio, image, and video processing pipeline overview.
  </Card>
  <Card title="Configuration" href="/gateway/configuration" icon="gear">
    Full config reference including media tool settings.
  </Card>
  <Card title="Troubleshooting" href="/help/troubleshooting" icon="wrench">
    Common issues and debugging steps.
  </Card>
  <Card title="FAQ" href="/help/faq" icon="circle-question">
    Frequently asked questions about OpenClaw setup.
  </Card>
</CardGroup>
