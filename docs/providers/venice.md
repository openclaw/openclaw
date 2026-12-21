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

| Property        | Value                                        |
| --------------- | -------------------------------------------- |
| Provider id     | `venice`                                     |
| Package         | `@openclaw/venice-provider`                  |
| Auth env var    | `VENICE_API_KEY` (format `vapi_...`)         |
| Onboarding flag | `--auth-choice venice-api-key`               |
| Direct CLI flag | `--venice-api-key <key>`                     |
| API             | OpenAI-compatible (`openai-completions`)     |
| Base URL        | `https://api.venice.ai/api/v1`               |
| Default model   | `venice/deepseek-v4-1-flash-1017-uncensored` |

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
| General chat (default) | `deepseek-v4-1-flash-1017-uncensored`  |
| Best overall quality   | `claude-opus-5` (anonymized)           |
| Privacy + coding       | `qwen3-coder-480b-a35b-instruct-turbo` |
| Fast + cheap           | `google-gemma-4-31b-it`                |
| Complex private tasks  | `deepseek-v3.2`                        |
| Uncensored             | `venice-uncensored-1-2`                |

Private models:

| Model ID                               | Name                                | Context | Notes                       |
| -------------------------------------- | ----------------------------------- | ------- | --------------------------- |
| `deepseek-v4-1-flash-1017-uncensored`  | DeepSeek V4.1 Flash 1017 Uncensored | 1M      | Default, uncensored, vision |
| `zai-org-glm-5-2`                      | GLM 5.2                             | 1M      | Recommended, coding         |
| `zai-org-glm-4.7`                      | GLM 4.7                             | 198k    | Private reasoning           |
| `venice-uncensored-1-2`                | Venice Uncensored 1.2               | 128k    | Most uncensored, vision     |
| `google-gemma-4-31b-it`                | Google Gemma 4 31B Instruct         | 256k    | Recommended, vision         |
| `kimi-k2-6`                            | Kimi K2.6                           | 256k    | Recommended, coding, vision |
| `deepseek-v3.2`                        | DeepSeek V3.2                       | 160k    | Recommended, reasoning      |
| `qwen3-235b-a22b-thinking-2507`        | Qwen3 235B Thinking                 | 128k    | Default reasoning           |
| `qwen3-coder-480b-a35b-instruct-turbo` | Qwen3 Coder 480B Turbo              | 256k    | Default coding              |
| `qwen3-vl-235b-a22b`                   | Qwen3 VL 235B                       | 128k    | Default vision              |
| `grok-4-5`                             | Grok 4.5                            | 500k    | Recommended, coding, vision |

Anonymized models:

| Model ID            | Name                           | Context | Notes                       |
| ------------------- | ------------------------------ | ------- | --------------------------- |
| `qwen-3-7-max`      | Qwen 3.7 Max (via Venice)      | 1M      | Recommended, coding, vision |
| `qwen-3-7-plus`     | Qwen 3.7 Plus (via Venice)     | 1M      | Recommended, coding, vision |
| `claude-fable-5`    | Claude Fable 5 (via Venice)    | 1M      | Recommended, coding, vision |
| `claude-opus-5`     | Claude Opus 5 (via Venice)     | 1M      | Recommended, coding, vision |
| `claude-sonnet-4-6` | Claude Sonnet 4.6 (via Venice) | 1M      | Recommended, coding, vision |
| `openai-gpt-56-sol` | GPT-5.6 Sol (via Venice)       | 1M      | Recommended, vision         |

Deprecated rows stay selectable but are hidden from pickers:
`zai-org-glm-4.6` (use `zai-org-glm-4.7`), `google-gemma-3-27b-it` (use
`google-gemma-4-31b-it`), and `kimi-k2-5` (use `kimi-k2-6`).

The tables above are the seed catalog. At runtime OpenClaw refreshes it from
the Venice `/models` API and falls back to the seed catalog if the API is
unreachable. Listing models needs no auth; inference requires a valid API key.
Venice may keep accepting retired model IDs as provider-owned aliases, but the
OpenClaw catalog advertises only IDs returned by `/models`. Run
`openclaw models list --all --provider venice` to see current models.

## Capabilities

| Feature          | Support                                                |
| ---------------- | ------------------------------------------------------ |
| Streaming        | All models                                             |
| Function calling | All visible seed models; live rows follow API metadata |
| Vision/Images    | Models marked "vision" above                           |
| JSON mode        | Via `response_format`                                  |

- Grok-backed Venice models (`grok-4-5` and similar) get the same tool-schema
  compat patch as the native xAI provider.
- For DeepSeek V4 models such as `deepseek-v4-pro` or `deepseek-v4-flash`,
  OpenClaw fills the required `reasoning_content` replay field on assistant
  messages when Venice omits it, and strips `thinking`/`reasoning`/
  `reasoning_effort` from the request (Venice rejects DeepSeek's native
  `thinking` control on these models).
- **Prompt caching:** for the native `https://api.venice.ai/api/v1` endpoint,
  OpenClaw sends a stable `prompt_cache_key` for related requests. An explicit
  request cache key takes precedence over the session ID. `cacheRetention: "none"`
  suppresses this routing hint; it does not disable Venice's automatic cache.
  Custom endpoints keep their configured behavior. Venice manages
  provider-specific caching, including Claude cache markers. See
  [Venice prompt caching](https://docs.venice.ai/guides/features/prompt-caching).

## Pricing

Venice uses a credit-based system; anonymized models cost roughly the direct API
price plus a small Venice fee. See [venice.ai/pricing](https://venice.ai/pricing).

OpenClaw reads live prices from Venice's public
[`GET /api/v1/models`](https://docs.venice.ai/api-reference/endpoint/models/list)
response during model discovery, in USD per million tokens. Seed catalog prices
are the offline fallback:

- Missing or invalid live prices keep the full seed schedule for known models.
  Unknown models without valid pricing show zero estimates; that does not mean
  the model is free. Explicit API zero rates are valid.
- Extended pricing applies to the entire request only when total prompt input
  (uncached input, cache reads, and cache writes) **exceeds**
  `context_token_threshold`. Output tokens do not select the tier, and a request
  exactly at the threshold uses base rates. Base and extended rates always come
  from one schedule; an invalid extended schedule is not combined with seed
  catalog or other-source prices.
- Explicit `models.providers.venice.models[].cost` entries override catalog
  estimates, including zero. Omitted `cost` or `{}` inherits the catalog
  schedule. Partial flat overrides inherit missing base rates and remove
  inherited tiers; explicit `tieredPricing` wins, and `tieredPricing: []`
  selects flat pricing. Agent-local root `models.json` prices keep highest
  priority.

In `models.mode: "merge"`, onboarding leaves generated catalog rows out of your
config so they cannot become price pins; re-onboarding preserves existing model
entries, aliases, and selection. In `models.mode: "replace"`, onboarding keeps
explicit seed rows because that mode disables discovery. Existing serialized
costs are never removed or migrated automatically: to resume catalog pricing in
merge mode, back up your config and remove only unwanted `cost` fields.

Make sizing-only edits in your source config without copying generated model
rows back into it; replacing a whole model array from a runtime snapshot can
persist inherited costs as explicit overrides. Discovery reuses its existing
fetched rows and cache, and usage display makes no price requests, so a running
Gateway does not immediately adopt every upstream price change. Hosted catalog
rows and prices activate together with the next
[hosted catalog update](/concepts/models#hosted-catalog-updates), without a
restart. Historical recorded costs are preserved; current pricing
fills only missing costs or unknown-price zero placeholders. See
[Token use and costs](/reference/token-use).

## Troubleshooting

- **Key not recognized:** run `openclaw models list --provider venice` and
  confirm the key is configured and starts with `vapi_`. Do not print or share
  its value.
- **Model not available:** the catalog changes as Venice adds or retires models;
  check `openclaw models list --all --provider venice`.
- **Connection issues:** confirm your network allows HTTPS to
  `https://api.venice.ai/api/v1`.
