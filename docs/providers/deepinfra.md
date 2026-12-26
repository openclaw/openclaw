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

With `DEEPINFRA_API_KEY` set, the chat, image, and video lists refresh from DeepInfra
(cached five minutes). The defaults above do not change. Reranking, classification, and
object detection models are not supported.

If video generation fails because `baseUrl` targets `/v1/inference`, or your config still has
`nativeBaseUrl`, run `openclaw doctor --fix`. For a custom endpoint, set an OpenAI-compatible `baseUrl` yourself.

## Models

Any model on deepinfra.com works as `deepinfra/<provider>/<model>`, for example
`deepinfra/deepseek-ai/DeepSeek-V4-Pro`, `deepinfra/zai-org/GLM-5.2`,
`deepinfra/moonshotai/Kimi-K2.6`,
`deepinfra/nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B`,
`deepinfra/nvidia/NVIDIA-Nemotron-3-Super-120B-A12B`, or
`deepinfra/Qwen/Qwen3-Max`. Use `/models deepinfra` or
`openclaw models list --provider deepinfra` for the current list.

Without credentials, OpenClaw shows its bundled list. If a refresh fails, the last
list stays.

## Thinking

For `deepinfra/nvidia/NVIDIA-Nemotron-3.5-Super-VL`, `/think off` turns
[reasoning off](https://docs.deepinfra.com/chat/reasoning). Not every
model supports that.

## Prompt caching

DeepInfra caches prompts automatically, and OpenClaw sends a hint to improve reuse.
`cacheRetention: "none"` stops the hint but not the cache. OpenClaw does not enable
paid cache retention. See
[DeepInfra prompt caching](https://docs.deepinfra.com/chat/prompt-caching).

## Price estimates

Chat price estimates come from DeepInfra's public model list. Costs you configure win.

- A zero cost means unknown, not free.
- Not estimated: conditional pricing, cache-write rates,
  [cache retention](https://docs.deepinfra.com/chat/prompt-cache-retention), and
  priority or flex rates.
- Image and video models have no price estimate.
