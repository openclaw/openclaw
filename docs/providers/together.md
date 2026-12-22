---
summary: "Together AI setup (auth + model selection)"
title: "Together AI"
read_when:
  - You want to use Together AI with OpenClaw
  - You need the API key env var or CLI auth choice
---

[Together AI](https://together.ai) serves open-source models including Llama,
DeepSeek, Kimi, and more through an OpenAI-compatible API. Follow
[OpenAI-compatible providers](/providers/openai-compatible) for auth and
config; Together-specific values are below. Create an API key at
[api.together.ai/settings/api-keys](https://api.together.ai/settings/api-keys).

| Property        | Value                                    |
| --------------- | ---------------------------------------- |
| Provider id     | `together` (alias: `togetherai`)         |
| Package         | Bundled with OpenClaw (no install step)  |
| Auth env var    | `TOGETHER_API_KEY`                       |
| Onboarding flag | `--auth-choice together-api-key`         |
| Direct CLI flag | `--together-api-key <key>`               |
| API             | OpenAI-compatible (`openai-completions`) |
| Base URL        | `https://api.together.xyz/v1`            |
| Default model   | `together/zai-org/GLM-5.2`               |

## Built-in catalog

Cost is USD per million tokens.

| Model ref                                          | Name                         | Input | Context | Max output | Cost (in/out) | Notes         |
| -------------------------------------------------- | ---------------------------- | ----- | ------- | ---------- | ------------- | ------------- |
| `together/meta-llama/Llama-3.3-70B-Instruct-Turbo` | Llama 3.3 70B Instruct Turbo | text  | 131,072 | 8,192      | 1.04 / 1.04   | General model |
| `together/zai-org/GLM-5.2`                         | GLM 5.2 FP4                  | text  | 262,144 | 131,072    | 1.40 / 4.40   | Default model |

## Prompt caching

Together automatically reuses matching prompt prefixes. OpenClaw sends a stable
`prompt_cache_key` on native Together requests to improve routing across turns.
Cache usage is read from both `usage.prompt_tokens_details.cached_tokens` and
`usage.cached_tokens`, depending on the model's response format. Keep the model,
tool definitions, reasoning settings, and earlier messages stable for the best
reuse. See [Together prompt caching](https://docs.together.ai/docs/inference/chat/prompt-caching).

## Video generation

The same plugin registers Together for the
[video generation tool](/tools/video-generation).

| Property             | Value                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------ |
| Default video model  | `Wan-AI/wan2.7-t2v`                                                                        |
| Other models         | `Wan-AI/wan2.7-i2v`, `minimax/hailuo-02` (examples; any Together video id is sent)         |
| Modes                | text-to-video; image-to-video with one first-frame image (for example `Wan-AI/wan2.7-i2v`) |
| Duration             | Wan 2.7: 2-10 seconds in OpenClaw; Hailuo duration support is model-specific               |
| Supported parameters | `size` (see below); `aspectRatio`/`resolution` are not read                                |

For Wan 2.7, OpenClaw translates `size` into Together's `resolution` and `ratio`
fields. Supported sizes follow [Together's Wan 2.7 guide](https://docs.together.ai/docs/wan2.7-quickstart):

| Aspect ratio | 720P size  | 1080P size  |
| ------------ | ---------- | ----------- |
| 16:9         | `1280x720` | `1920x1080` |
| 9:16         | `720x1280` | `1080x1920` |
| 1:1          | `960x960`  | `1440x1440` |
| 4:3          | `1104x832` | `1648x1248` |
| 3:4          | `832x1104` | `1248x1648` |

Other Wan sizes are rejected before submission. Omit `size` to use Together's
defaults. Hailuo receives pixel `width` and `height` from `size`. Wan image
input is sent as `media.frame_images` with `frame: "first"`, not as a style
reference in `media.reference_images`.

```json5
{
  agents: {
    defaults: {
      mediaModels: {
        video: {
          primary: "together/Wan-AI/wan2.7-t2v",
        },
      },
    },
  },
}
```
