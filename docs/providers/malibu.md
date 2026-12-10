---
summary: "Malibu setup, model catalog, live discovery, and reasoning levels"
title: "Malibu"
read_when:
  - You want to use Malibu models with OpenClaw
  - You need Malibu model capabilities, rate card pricing, or reasoning mappings
---

[Malibu](https://malibu.tech) serves uncensored and frontier coding models behind
a single OpenAI-compatible Chat Completions API. OpenClaw provides it as an
official external provider plugin with API-key authentication and refreshable
live model discovery.

| Property        | Value                                 |
| --------------- | ------------------------------------- |
| Provider id     | `malibu`                              |
| Package         | `@openclaw/malibu-provider`           |
| Auth env var    | `MALIBU_API_KEY`                      |
| Onboarding flag | `--auth-choice malibu-api-key`        |
| Direct CLI flag | `--malibu-api-key <key>`              |
| API             | OpenAI-compatible (`openai-completions`) |
| Base URL        | `https://api.malibu.tech/v1`          |
| Default model   | `malibu/deepseek/deepseek-v4.1-flash` |

## Setup

Install the plugin:

```bash
openclaw plugins install @openclaw/malibu-provider
```

Create a key at [malibu.tech/console/keys](https://malibu.tech/console/keys).
Signing up includes 1M free tokens/day on GLM 5.3 Flash Uncensored with no card
required.

Run onboarding:

```bash
openclaw onboard --auth-choice malibu-api-key
```

For non-interactive setup:

```bash
openclaw onboard --non-interactive --accept-risk --skip-health \
  --mode local \
  --auth-choice malibu-api-key \
  --malibu-api-key "$MALIBU_API_KEY"
```

Or expose the key to the Gateway process:

```bash
export MALIBU_API_KEY="mp_example_key_not_real"
```

Verify the provider and live catalog:

```bash
openclaw models list --provider malibu
```

## Curated catalog and live discovery

The plugin seeds Malibu's core models statically and enables refreshable live
discovery against `https://api.malibu.tech/v1/models`, so newly added Malibu
models become available without an OpenClaw upgrade.

Use the canonical model id after the `malibu/` prefix:

| Model id                                               | Name                              | Context   | Max output | Input       | PAYG input / output (1M) |
| ------------------------------------------------------ | --------------------------------- | --------- | ---------- | ----------- | ------------------------ |
| `deepseek/deepseek-v4.1-flash`                         | DeepSeek V4.1 Flash               | 1,048,576 | 131,072    | Text, image | $0.02 / $0.12            |
| `Solstice-AI/GLM-5.3-Flash-UNCENSORED-mlx-oQ4e-DFlash2` | GLM 5.3 Flash Uncensored         | 200,000   | 65,536     | Text        | $0.096 / $0.32 (1M free/day) |
| `deepseek/deepseek-v4.1-flash-uncensored`              | DeepSeek V4.1 Flash Uncensored    | 1,048,576 | 131,072    | Text, image | $0.12 / $0.48            |
| `deepseek/deepseek-v4.1-flash-uncensored-tee`          | DeepSeek V4.1 Flash Uncensored (TEE) | 1,048,576 | 131,072 | Text, image | $0.29 / $1.19            |
| `google/gemini-4-neon`                                 | Gemini 4 Neon                     | 1,000,000 | 65,536     | Text, image | $1.85 / $9.25            |
| `anthropic/claude-opus-5.5`                            | Claude Opus 5.5                   | 200,000   | 64,000     | Text, image | $2.10 / $10.50           |
| `anthropic/claude-sonnet-5.5`                          | Claude Sonnet 5.5                 | 200,000   | 64,000     | Text, image | $1.20 / $6.00            |
| `openai/gpt-6.2-astra`                                 | GPT 6.2 Astra                     | 400,000   | 128,000    | Text, image | $3.99 / $19.99           |
| `moonshotai/kimi-k3.1-pro-uncensored`                  | Kimi K3.1 Pro Uncensored          | 1,048,576 | 131,072    | Text, image | $0.40 / $1.60            |
| `zai-org/glm-5.3-uncensored`                           | GLM 5.3 Uncensored                | 1,048,576 | 131,072    | Text        | $0.40 / $1.60            |
| `qwen/qwen-4-35b-a3b-uncensored`                       | Qwen 4 35B A3B Uncensored         | 1,048,576 | 131,072    | Text, image | $0.12 / $0.72            |

On Malibu Plans (`Starter Plan`, `Builder Plan`, `Pro Plan`, `Max Plan`),
DeepSeek V4.1 Flash drops to $0.014/$0.105 per 1M tokens on Builder+. See the
[Malibu docs](https://malibu.tech/docs), [model catalog](https://malibu.tech/models),
and live [rate card](https://api.malibu.tech/v1/rate-card) for full availability
and rates across all active models.

## Reasoning effort

Malibu uses the standard top-level OpenAI `reasoning_effort` parameter and
returns reasoning traces in `reasoning_content`:

- Models advertising `"none"` in `supported_reasoning_efforts` (such as
  `Solstice-AI/GLM-5.3-Flash-UNCENSORED-mlx-oQ4e-DFlash2`, `openai/gpt-6.2-astra`,
  and `qwen/qwen-4-35b-a3b-uncensored`) disable reasoning with `none`.
- Models requiring active reasoning effort (such as `deepseek/deepseek-v4.1-flash`,
  `google/gemini-4-neon`, and `moonshotai/kimi-k3.1-pro-uncensored`) clamp `off`
  to `low`.

## Troubleshooting

- Missing provider: install `@openclaw/malibu-provider` and run
  `openclaw models list --provider malibu`.
- Authentication failed: verify `MALIBU_API_KEY` or re-run onboarding with
  `openclaw onboard --auth-choice malibu-api-key`.
