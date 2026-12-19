---
summary: "Use DeepInfra's unified API to access the most popular open source and frontier models in OpenClaw"
read_when:
  - You want a single API key for the top open source LLMs
  - You want to run models via DeepInfra's API in OpenClaw
title: "DeepInfra"
---

[DeepInfra](https://deepinfra.com/) serves open source and frontier models
behind one OpenAI-compatible endpoint and API key. Follow
[OpenAI-compatible providers](/providers/openai-compatible) for install, auth,
and config; DeepInfra-specific values are below.

| Property        | Value                                                   |
| --------------- | ------------------------------------------------------- |
| Provider id     | `deepinfra`                                             |
| Package         | `@openclaw/deepinfra-provider`                          |
| Auth env var    | `DEEPINFRA_API_KEY` (Dashboard / Keys on deepinfra.com) |
| Onboarding flag | `--auth-choice deepinfra-api-key`                       |
| Direct CLI flag | `--deepinfra-api-key <key>`                             |
| API             | OpenAI-compatible                                       |
| Base URL        | `https://api.deepinfra.com/v1/openai`                   |
| Default model   | `deepinfra/deepseek-ai/DeepSeek-V4-Flash`               |

## Surfaces

| Surface                  | Default model                      | OpenClaw config/tool                                  |
| ------------------------ | ---------------------------------- | ----------------------------------------------------- |
| Chat / model provider    | `deepseek-ai/DeepSeek-V4-Flash`    | `agents.defaults.model`                               |
| Image generation/editing | `black-forest-labs/FLUX-1-schnell` | `image_generate`, `agents.defaults.mediaModels.image` |
| Media understanding      | `moonshotai/Kimi-K2.6` for images  | inbound image understanding                           |
| Speech-to-text           | `openai/whisper-large-v3-turbo`    | inbound audio transcription                           |
| Text-to-speech           | `hexgrad/Kokoro-82M`               | `tts.provider: "deepinfra"`                           |
| Video generation         | `Pixverse/Pixverse-T2V`            | `video_generate`, `agents.defaults.mediaModels.video` |
| Memory embeddings        | `BAAI/bge-m3`                      | `memory.search.provider: "deepinfra"`                 |

With `DEEPINFRA_API_KEY` set, chat, image, and video catalogs refresh live from
`https://api.deepinfra.com/v1/openai/models?sort_by=openclaw&filter=with_meta`
(cached five minutes). Discovery adds selectable models (`image-gen` and
`video-gen` types for media); per-surface defaults stay as above. Other
surfaces use static catalogs. Reranking, classification, object detection, and
other DeepInfra model types are not registered.

Video generation uses the async endpoint
`https://api.deepinfra.com/v1/openai/videos` (submit, then poll) and honors a
configured `baseUrl`. `openclaw doctor --fix` migrates `nativeBaseUrl` or
`/v1/inference` values on `api.deepinfra.com` to `baseUrl`; custom native
endpoints get a doctor notice and need a manual OpenAI-compatible `baseUrl`.
Video generation fails with an actionable error, before sending a request,
while `baseUrl` targets `/v1/inference`.

## Models

Any model on deepinfra.com works as `deepinfra/<provider>/<model>`, for example
`deepinfra/deepseek-ai/DeepSeek-V4-Pro`, `deepinfra/zai-org/GLM-5.2`,
`deepinfra/moonshotai/Kimi-K2.6`,
`deepinfra/nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B`,
`deepinfra/nvidia/NVIDIA-Nemotron-3-Super-120B-A12B`, or
`deepinfra/Qwen/Qwen3-Max`. Use `/models deepinfra` or
`openclaw models list --provider deepinfra` for the current list.

Without credentials, the bundled catalog is used without fetching. With
credentials, live discovery does not append bundled models missing from the
response, and a successful empty response clears discovered chat models. A
failed request marks chat discovery unavailable and keeps the last successful
catalog for the same configuration and credentials. (The plugin's public
`buildDeepInfraProvider` API keeps an advisory default that retains bundled
choices on failure; OpenClaw's registered catalog hook uses
`discoveryMode: "strict"`.)

## Thinking

For `deepinfra/nvidia/NVIDIA-Nemotron-3.5-Super-VL`, thinking `off` sends
`reasoning: { enabled: false }`
([DeepInfra off control](https://docs.deepinfra.com/chat/reasoning)). Enabled
levels use nested `reasoning.effort`; unset thinking keeps the provider default.
Off support is model-specific.

## Prompt caching

On `https://api.deepinfra.com/v1/openai`, OpenClaw sends a stable
`prompt_cache_key` (an explicit request cache key, else the session ID) to
improve automatic prefix cache reuse. `cacheRetention: "none"` suppresses the
hint but does not disable DeepInfra's automatic cache. Custom endpoints keep
their configured behavior. OpenClaw does not enable paid cache retention. See
[DeepInfra prompt caching](https://docs.deepinfra.com/chat/prompt-caching).

## Price estimates

Chat prices come from the anonymous native
[`/models/list`](https://docs.deepinfra.com/api-reference/models/models-list)
catalog, converted from cents per token to USD per million tokens, with the
advertised numeric discount applied once and the native cached-input ratio.
Image and video discovery do not fetch prices.

- Not estimated: schedules qualified by pricing prose, a nonempty pricing
  table, or a scheduled discount expiry; generic cache-write rates; explicit
  5-minute/1-hour retention; priority/flex rates. See
  [cache retention](https://docs.deepinfra.com/chat/prompt-cache-retention).
- A missing or unsupported schedule shows zero cost, which means unknown, not
  free.
- Explicitly configured models and costs win; onboarding does not pin prices.
- Hosted catalog updates follow the
  [hosted catalog publication lifecycle](/concepts/models#hosted-catalog-updates).
