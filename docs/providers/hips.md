---
summary: "HIPS setup for open-weight models"
title: "HIPS"
read_when:
  - You want to run HIPS models in OpenClaw
  - You want open-weight models behind one OpenAI-compatible API
---

[HIPS](https://hips.com) is an AI inference marketplace on a distributed GPU network. The vendor-maintained external [`@hips-ai/openclaw-provider-hips`](https://github.com/hips-ai/openclaw-provider-hips) plugin supplies the runtime; OpenClaw carries its catalog and onboarding metadata.

| Property        | Value                                                                  |
| --------------- | ---------------------------------------------------------------------- |
| Provider id     | `hips`                                                                 |
| Plugin          | vendor-maintained external package (`@hips-ai/openclaw-provider-hips`) |
| Auth env var    | `HIPS_API_KEY`                                                         |
| Onboarding flag | `--auth-choice hips-api-key`                                           |
| Direct CLI flag | `--hips-api-key <key>`                                                 |
| API             | OpenAI-compatible (`openai-completions`)                               |
| Base URL        | `https://ai.hips.com/v1`                                               |
| Default model   | `hips/deepseek-v4.1-flash`                                             |

## Requirements

The plugin needs OpenClaw `2026.12.22` or newer.

## Install plugin

```bash
openclaw plugins install hips
openclaw gateway restart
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

    For non-interactive setup, read the [security guidance](/security) first; `--accept-risk` acknowledges that setup can write credentials without prompting.

  </Step>
  <Step title="Check the model list">
    ```bash
    openclaw models list --refresh --provider hips
    ```

    With a key, the plugin reads the live `/models` list and drops models HIPS no longer serves. Models added to HIPS after a plugin release arrive with the next release.

  </Step>
</Steps>

## Where requests run

Requests go to the Certified pool with fallback off. The plugin sends the headers `x-hips-pool: certified` and `x-hips-fallback: false`; a header you set yourself wins. See [Security at HIPS](https://hips.com/docs/security).

## Models

All of these are open-weight models with tool use. The plugin ships more; the command above lists them.

| Model ref                  | Input       | Context | Max output |
| -------------------------- | ----------- | ------: | ---------: |
| `hips/deepseek-v4.1-flash` | text, image |      1M |        32k |
| `hips/deepseek-v4-pro`     | text        |      1M |        32k |
| `hips/kimi-k3.1-pro`       | text, image |      1M |        32k |
| `hips/glm-5.4`             | text, image |      1M |        32k |
| `hips/qwen3.8-27b`         | text, image |    262k |        32k |
| `hips/gpt-oss-120b`        | text        |    131k |        32k |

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
