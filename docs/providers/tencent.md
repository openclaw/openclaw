---
summary: "Tencent Cloud TokenHub and TokenPlan setup for hy4-preview"
title: "Tencent Cloud (TokenHub / TokenPlan)"
read_when:
  - You want to use Tencent hy4-preview with OpenClaw
  - You need the TokenHub or TokenPlan API key setup
---

The official Tencent Cloud provider plugin serves Tencent Hunyuan chat models
(`hy4-preview`, `hy4`, `hy4-flash`, `hy3`) through two OpenAI-compatible
endpoints: TokenHub and TokenPlan. Follow
[OpenAI-compatible providers](/providers/openai-compatible) for install, auth,
and config; Tencent-specific values are below.

| Property                  | Value                                                 |
| ------------------------- | ----------------------------------------------------- |
| Provider ids              | `tencent-tokenhub`, `tencent-tokenplan`               |
| Package                   | `@openclaw/tencent-provider`                          |
| TokenHub auth env var     | `TOKENHUB_API_KEY`                                    |
| TokenPlan auth env var    | `TOKENPLAN_API_KEY`                                   |
| TokenHub onboarding flag  | `--auth-choice tokenhub-api-key`                      |
| TokenPlan onboarding flag | `--auth-choice tokenplan-api-key`                     |
| TokenHub direct CLI flag  | `--tokenhub-api-key <key>`                            |
| TokenPlan direct CLI flag | `--tokenplan-api-key <key>`                           |
| API                       | OpenAI-compatible (`openai-completions`)              |
| TokenHub base URL         | `https://tokenhub.tencentmaas.com/v1`                 |
| TokenHub global base URL  | `https://tokenhub-intl.tencentmaas.com/v1` (override) |
| TokenPlan base URL        | `https://api.lkeap.cloud.tencent.com/plan/v3`         |
| Default model             | `tencent-tokenhub/hy4-preview`                        |

If you give the API key a limited access scope, include **hy4 preview** (and
**hy4** / **hy4 flash** / **hy3** / **hy3 preview** if you plan to use them on
TokenHub) in the allowed models.

To use a different TokenHub endpoint, such as the global one:

```bash
openclaw config set models.providers.tencent-tokenhub.baseUrl "https://your-endpoint/v1"
```

To use a different TokenPlan endpoint, such as an enterprise one:

```bash
openclaw config set models.providers.tencent-tokenplan.baseUrl "https://your-endpoint/plan/v3"
```

## Built-in catalog

| Model ref                       | Name                    | Input       | Context   | Max output | Notes                                |
| ------------------------------- | ----------------------- | ----------- | --------- | ---------- | ------------------------------------ |
| `tencent-tokenhub/hy4-preview`  | hy4 preview (TokenHub)  | text        | 1,024,000 | 64,000     | reasoning-enabled; **default**       |
| `tencent-tokenhub/hy4`          | hy4 (TokenHub)          | text, image | 1,024,000 | 64,000     | reasoning-enabled; vision            |
| `tencent-tokenhub/hy4-flash`    | hy4 flash (TokenHub)    | text, image | 1,048,576 | 65,536     | reasoning-enabled; vision; fast tier |
| `tencent-tokenhub/hy3`          | hy3 (TokenHub)          | text        | 256,000   | 128,000    | reasoning-enabled; previous GA       |
| `tencent-tokenhub/hy3-preview`  | hy3 preview (TokenHub)  | text        | 256,000   | 128,000    | deprecated; use `hy4-preview`        |
| `tencent-tokenplan/hy4-preview` | hy4 preview (TokenPlan) | text        | 1,024,000 | 64,000     | reasoning-enabled; **default**       |
| `tencent-tokenplan/hy4`         | hy4 (TokenPlan)         | text, image | 1,024,000 | 64,000     | reasoning-enabled; vision            |
| `tencent-tokenplan/hy4-flash`   | hy4 flash (TokenPlan)   | text, image | 1,048,576 | 65,536     | reasoning-enabled; vision; fast tier |
| `tencent-tokenplan/hy3`         | hy3 (TokenPlan)         | text        | 256,000   | 128,000    | reasoning-enabled; previous GA       |

- `hy4-preview` is Tencent Hunyuan's large MoE model for reasoning,
  long-context instruction following, code, and agent workflows. It supports
  standard chat-completions tool calling and `reasoning_effort`.
- `hy4` is the first Hy model that accepts image input (JPEG, PNG, WebP, GIF;
  text output), with a 960,000-token input ceiling.
- `hy4-flash` is the speed- and cost-optimized tier for high-throughput agent
  and tool-use loops. It takes the same image formats as `hy4`, with a
  983,040-token input ceiling.
- For `hy4-preview`, `hy4`, and `hy4-flash`, OpenClaw sends `reasoning_effort`
  as `none` or `high`; other thinking levels map to `high`. `high` is also the
  default thinking level for `hy4` and `hy4-flash`.

Tencent's model list includes speech models and does not mark which models
chat. A listed model that OpenClaw's catalog does not describe yet stays out of
the default model picker; `openclaw models list --provider <id>` and
`openclaw models list --all` list it, and a typed or configured reference to it
still runs.

Onboarding preserves your model entries and leaves generated catalog rows to
discovery. With `models.mode: "replace"`, it also writes the built-in catalog
because that mode skips discovery.

## Existing TokenHub configurations

Fresh onboarding selects `hy4-preview` on both endpoints. When a TokenHub model
allowlist is configured, `openclaw doctor --fix` changes a deprecated
`tencent-tokenhub/hy3-preview` primary to `tencent-tokenhub/hy3`, not Hy4. This
applies to string and object primary settings and preserves fallbacks, custom
aliases, and unrelated settings. Explicit `hy3` and `hy4-preview` primaries
stay unchanged.

The catalog recommendation for `hy3-preview` remains `hy4-preview`, but moving
to Hy4 is an explicit choice: review its different pricing and verify model
access for the selected endpoint.

See [Tencent TokenHub](https://cloud.tencent.com/product/tokenhub) and the
[Hy3 preview model card](https://huggingface.co/tencent/Hy3-preview).
