---
summary: "Use NovitaAI's OpenAI-compatible API with OpenClaw"
read_when:
  - You want to run OpenClaw with NovitaAI models
  - You need the Novita provider id, key, or endpoint
title: "NovitaAI"
---

NovitaAI is a hosted AI infrastructure provider with an OpenAI-compatible API.
Follow [OpenAI-compatible providers](/providers/openai-compatible) for install,
auth, and config; Novita-specific values are below. Create an API key at
[novita.ai/settings/key-management](https://novita.ai/settings/key-management).

| Property        | Value                                       |
| --------------- | ------------------------------------------- |
| Provider id     | `novita` (aliases: `novita-ai`, `novitaai`) |
| Package         | `@openclaw/novita-provider`                 |
| Auth env var    | `NOVITA_API_KEY`                            |
| Onboarding flag | `--auth-choice novita-api-key`              |
| Direct CLI flag | `--novita-api-key <key>`                    |
| API             | OpenAI-compatible (`openai-completions`)    |
| Base URL        | `https://api.novita.ai/openai/v1`           |
| Default model   | `novita/deepseek/deepseek-v4-pro`           |

Chat completions sent to the Novita endpoint use `system` messages and
`max_tokens`, including for reasoning models. This applies to catalog,
configured, and discovered models without per-model compatibility settings.

## Model catalog

- `novita/moonshotai/kimi-k3`
- `novita/moonshotai/kimi-k2.7-code`
- `novita/minimax/minimax-m3`
- `novita/zai-org/glm-5.2`
- `novita/deepseek/deepseek-v4-pro`
- `novita/qwen/qwen3.7-max`

`novita/minimax/minimax-m2.7` stays selectable as a deprecated compatibility
entry but is hidden from model pickers. This is a starting point, not a live
catalog: your account, region, or Novita's offering can add, remove, or
restrict routes. Check `openclaw models list --provider novita` before setting
a long-lived default.

## Video generation

The same plugin and `NOVITA_API_KEY` support the
[video generation tool](/tools/video-generation) through Novita's native
asynchronous API at `https://api.novita.ai`.

| Model                         | Modes                      | Duration | Resolution  |
| ----------------------------- | -------------------------- | -------- | ----------- |
| `wan2.6-t2v` (default)        | Text or one image to video | 5/10/15s | 720P, 1080P |
| `wan2.6-i2v`                  | One image to video         | 5/10/15s | 720P, 1080P |
| `minimax-hailuo-2.3-t2v`      | Text or one image to video | 6/10s    | 768P, 1080P |
| `minimax-hailuo-2.3-i2v`      | One image to video         | 6/10s    | 768P, 1080P |
| `minimax-hailuo-2.3-fast-i2v` | One image to video         | 6/10s    | 768P, 1080P |

- Supplying one image with a `-t2v` model selects the same family's `-i2v`
  route. Both families accept remote image URLs and local image files (sent as
  data URIs). Video reference inputs are unsupported.
- Hailuo supports 1080P only for 6-second videos; use 768P for 10 seconds.
- Other Novita video model ids go out unchanged with the Hailuo-style request
  body (Wan-style when the id starts with `wan`); Novita's own error reaches
  you if it does not serve one.
- Wan defaults to silent output; set `audio: true` to generate audio. It also
  accepts one remote HTTP(S) audio reference. Text-to-video supports `16:9`,
  `9:16`, `1:1`, `4:3`, and `3:4`; image-to-video inherits the source aspect
  ratio.
- Wan options: `negative_prompt`, `prompt_extend`, `shot_type` (`single` or
  `multi`), and `seed`. Hailuo options: `enable_prompt_expansion` and
  `fast_pretreatment` (unavailable on the Fast model).

```json5
{
  agents: {
    defaults: {
      mediaModels: {
        video: {
          primary: "novita/wan2.6-t2v",
        },
      },
    },
  },
}
```
