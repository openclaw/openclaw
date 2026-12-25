---
summary: "Use Venice AI privacy-focused models in OpenClaw"
read_when:
  - You want privacy-focused inference in OpenClaw
  - You want Venice AI setup guidance
title: "Venice AI"
---

[Venice AI](https://venice.ai) provides privacy-focused inference: open models
run with no logging, plus anonymized proxy access to Claude, GPT, Gemini, and
Grok. Follow [OpenAI-compatible providers](/providers/openai-compatible) for
install, auth, and config; Venice-specific values are below.

| Property        | Value                                                |
| --------------- | ---------------------------------------------------- |
| Provider id     | `venice`                                             |
| Package         | `@openclaw/venice-provider`                          |
| Auth env var    | `VENICE_API_KEY` (format `VENICE_INFERENCE_KEY_...`) |
| Onboarding flag | `--auth-choice venice-api-key`                       |
| Direct CLI flag | `--venice-api-key <key>`                             |
| API             | OpenAI-compatible (`openai-completions`)             |
| Base URL        | `https://api.venice.ai/api/v1`                       |
| Default model   | `venice/zai-org-glm-4.7`                             |

Create a key at [venice.ai](https://venice.ai) under **Settings > API Keys >
Create new key**. Interactive onboarding reuses an existing `VENICE_API_KEY`,
lists available Venice models, and sets your default model. You can also run
`openclaw configure` and pick **Model/auth provider > Venice AI**.

## Privacy modes

| Mode           | Behavior                                                         | Models                                                          |
| -------------- | ---------------------------------------------------------------- | --------------------------------------------------------------- |
| **Private**    | Prompts/responses are never stored or logged. Ephemeral.         | GLM, Gemma, Grok, Qwen, DeepSeek, Kimi, Venice Uncensored, etc. |
| **Anonymized** | Proxied through Venice with metadata stripped before forwarding. | Claude, GPT, and selected Qwen models                           |

<Warning>
Anonymized models are not fully private. Venice strips metadata before
forwarding, but the underlying provider (OpenAI, Anthropic, Google, xAI) still
processes the request. Use Private models when full privacy is required.
</Warning>

## Model selection

| Use case               | Model                                  |
| ---------------------- | -------------------------------------- |
| General chat (default) | `zai-org-glm-4.7`                      |
| Best overall quality   | `claude-opus-5` (anonymized)           |
| Privacy + coding       | `qwen3-coder-480b-a35b-instruct-turbo` |
| Fast + cheap           | `google-gemma-4-31b-it`                |
| Complex private tasks  | `deepseek-v3.2`                        |
| Uncensored             | `venice-uncensored-1-2`                |

Private models:

| Model ID                               | Name                        | Context | Notes                       |
| -------------------------------------- | --------------------------- | ------- | --------------------------- |
| `zai-org-glm-5-2`                      | GLM 5.2                     | 1M      | Recommended, coding         |
| `zai-org-glm-4.7`                      | GLM 4.7                     | 198k    | Private reasoning           |
| `venice-uncensored-1-2`                | Venice Uncensored 1.2       | 128k    | Most uncensored, vision     |
| `google-gemma-4-31b-it`                | Google Gemma 4 31B Instruct | 256k    | Recommended, vision         |
| `kimi-k2-6`                            | Kimi K2.6                   | 256k    | Recommended, coding, vision |
| `deepseek-v3.2`                        | DeepSeek V3.2               | 160k    | Recommended, reasoning      |
| `qwen3-235b-a22b-thinking-2507`        | Qwen3 235B Thinking         | 128k    | Default reasoning           |
| `qwen3-coder-480b-a35b-instruct-turbo` | Qwen3 Coder 480B Turbo      | 256k    | Default coding              |
| `qwen3-vl-235b-a22b`                   | Qwen3 VL 235B               | 128k    | Default vision              |
| `grok-4-5`                             | Grok 4.5                    | 500k    | Recommended, coding, vision |

Anonymized models:

| Model ID            | Name                           | Context | Notes                       |
| ------------------- | ------------------------------ | ------- | --------------------------- |
| `qwen-3-7-max`      | Qwen 3.7 Max (via Venice)      | 1M      | Recommended, coding, vision |
| `qwen-3-7-plus`     | Qwen 3.7 Plus (via Venice)     | 1M      | Recommended, coding, vision |
| `claude-fable-5`    | Claude Fable 5 (via Venice)    | 1M      | Recommended, coding, vision |
| `claude-opus-5`     | Claude Opus 5 (via Venice)     | 1M      | Recommended, coding, vision |
| `claude-sonnet-4-6` | Claude Sonnet 4.6 (via Venice) | 1M      | Recommended, coding, vision |
| `openai-gpt-56-sol` | GPT-5.6 Sol (via Venice)       | 1M      | Recommended, vision         |

OpenClaw refreshes this list from Venice, and falls back to the tables above when
Venice is unreachable. Run `openclaw models list --all --provider venice` to see
current models.

These deprecated models still work but are hidden from pickers:
`zai-org-glm-4.6` (use `zai-org-glm-4.7`), `google-gemma-3-27b-it` (use
`google-gemma-4-31b-it`), and `kimi-k2-5` (use `kimi-k2-6`).

## Capabilities

| Feature          | Support                                                 |
| ---------------- | ------------------------------------------------------- |
| Streaming        | All models                                              |
| Function calling | All models in the tables above; varies for other models |
| Vision/Images    | Models marked "vision" above                            |
| JSON mode        | Via `response_format`                                   |

- OpenClaw cannot control thinking on DeepSeek V4 models through Venice, because
  Venice rejects DeepSeek's `thinking` control.
- Venice manages prompt caching, including Claude cache markers.
  `cacheRetention: "none"` removes OpenClaw's cache routing hint; it does not
  turn off Venice's automatic cache. See
  [Venice prompt caching](https://docs.venice.ai/guides/features/prompt-caching).

## Pricing

Venice uses a credit-based system; anonymized models cost roughly the direct API
price plus a small Venice fee. See [venice.ai/pricing](https://venice.ai/pricing).

OpenClaw uses Venice's live prices for its cost estimates, and built-in prices
when Venice is unreachable. A model shown at zero may have an unknown price; it
is not necessarily free. When a model has extended pricing and a prompt exceeds
its token threshold, the higher rate applies to the whole request.

To set your own prices, use `models.providers.venice.models[].cost`:

| Value                | Effect                                                          |
| -------------------- | --------------------------------------------------------------- |
| Omitted or `{}`      | Uses Venice's prices                                            |
| Some rates           | Missing base rates come from Venice; extended tiers are removed |
| `tieredPricing: []`  | Flat pricing, no extended tier                                  |
| `tieredPricing` list | Your tiers                                                      |

A `cost` saved in your config never updates by itself. To return to Venice's
prices, back up your config and remove the `cost` fields you do not want. See
[Token use and costs](/reference/token-use).

## Troubleshooting

- **Key not recognized:** run `openclaw models list --provider venice` and
  confirm the key is configured and matches the key at venice.ai **Settings →
  API Keys**. Inference keys start with `VENICE_INFERENCE_KEY_` and admin keys
  with `VENICE_ADMIN_KEY_`; older keys may use hyphens or no prefix. Do not
  print or share its value.
- **Model not available:** the catalog changes as Venice adds or retires models;
  check `openclaw models list --all --provider venice`.
- **Connection issues:** confirm your network allows HTTPS to
  `https://api.venice.ai/api/v1`.
