---
summary: "HIPS setup for chat, image, speech and embedding models"
title: "HIPS"
read_when:
  - You want to run HIPS models in OpenClaw
  - You want open-weight and proprietary models behind one API key
---

[HIPS](https://hips.com) is an AI inference marketplace on a distributed GPU network. The vendor-maintained external [`@hips-ai/openclaw-provider-hips`](https://github.com/hips-ai/openclaw-provider-hips) plugin supplies the runtime; OpenClaw carries its catalog and onboarding metadata.

| Property        | Value                                                                  |
| --------------- | ---------------------------------------------------------------------- |
| Provider id     | `hips`                                                                 |
| Plugin          | vendor-maintained external package (`@hips-ai/openclaw-provider-hips`) |
| Auth env var    | `HIPS_API_KEY`                                                         |
| Onboarding flag | `--auth-choice hips-api-key`                                           |
| Direct CLI flag | `--hips-api-key <key>`                                                 |
| API             | OpenAI-compatible; Claude models use `anthropic-messages`              |
| Base URL        | `https://ai.hips.com/v1`                                               |
| Default model   | `hips/deepseek-v4.1-flash`                                             |

## Requirements

The plugin needs OpenClaw `2026.12.22` or newer.

## Install plugin

```bash
openclaw plugins install hips
openclaw gateway restart
```

The short name `hips`, and onboarding installing the plugin for you, need a release whose plugin catalog lists HIPS. `2026.12.24` and older do not. On those, install the package by name, then restart the gateway:

```bash
openclaw plugins install npm:@hips-ai/openclaw-provider-hips
```

## Getting started

<Steps>
  <Step title="Create an API key">
    Create a key at [console.hips.com/keys](https://console.hips.com/keys).
  </Step>
  <Step title="Run onboarding">
    <CodeGroup>

```bash Onboarding
openclaw onboard --auth-choice hips-api-key
```

```bash Direct flag
openclaw onboard --non-interactive --accept-risk \
  --auth-choice hips-api-key \
  --hips-api-key "$HIPS_API_KEY"
```

```bash Env only
export HIPS_API_KEY=...
```

    </CodeGroup>

    Non-interactive setup needs `--accept-risk`. It acknowledges that OpenClaw agents have real access to your machine; read the [security guide](/gateway/security) first.

  </Step>
  <Step title="Check the model list">
    ```bash
    openclaw models list --refresh --provider hips
    ```

    The plugin reads the chat model list from HIPS while it runs, so new chat models appear without a plugin update. If that list cannot be read, the shipped one is used. Models your key cannot call are left out.

  </Step>
</Steps>

## Where requests run

Models with a Certified pool run in it, with fallback off. The plugin sends the headers `x-hips-pool: certified` and `x-hips-fallback: false` for them; a header you set yourself wins. Proprietary models run on their maker's terms. See [Security at HIPS](https://hips.com/docs/security).

## Models

Chat models with tool use, open-weight and proprietary. The plugin ships more; the command above lists them.

| Model ref                  | Input       | Context | Max output |
| -------------------------- | ----------- | ------: | ---------: |
| `hips/deepseek-v4.1-flash` | text, image |      1M |        32k |
| `hips/deepseek-v4-pro`     | text        |      1M |        32k |
| `hips/kimi-k3.1-pro`       | text, image |      1M |        32k |
| `hips/glm-5.4`             | text, image |      1M |        32k |
| `hips/qwen3.8-27b`         | text, image |    262k |        32k |
| `hips/gpt-oss-120b`        | text        |    131k |        32k |
| `hips/claude-opus-5-5`     | text, image |      1M |        32k |
| `hips/gemini-helium`       | text, image |      1M |        32k |

## Images, speech and embeddings

The same key covers these. Each row names the default model; the plugin ships more.

| Capability             | Default model                 |
| ---------------------- | ----------------------------- |
| Image generation, edit | `hips/ming-image-0.2-design`  |
| Text to speech         | `hips/kokoro-82m`             |
| Transcription          | `hips/whisper-large-v3-turbo` |
| Embeddings             | `hips/qwen3-embedding-8b`     |

```bash
openclaw infer image generate --model hips/ming-image-0.2-design --prompt "a red square"
```

## Related

<CardGroup cols={2}>
  <Card title="Model providers" href="/concepts/model-providers" icon="layers">
    Choosing providers, model refs, and failover behavior.
  </Card>
  <Card title="Thinking modes" href="/tools/thinking" icon="brain">
    Select OpenClaw reasoning effort levels.
  </Card>
  <Card title="Models CLI" href="/cli/models" icon="terminal">
    List, inspect, and select discovered models.
  </Card>
</CardGroup>
