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

- `hy4` accepts JPEG, PNG, WebP, and GIF images, with a 960,000-token input
  limit.
- `hy4-flash` is the faster, cheaper tier. It takes the same image formats, with
  a 983,040-token input limit.
- For `hy4-preview`, `hy4`, and `hy4-flash`, thinking is either off or `high`;
  every other level maps to `high`. `high` is the default for `hy4` and
  `hy4-flash`.

Tencent's model list does not mark which models chat. Models OpenClaw does not
recognize stay out of the default model picker. Find them with
`openclaw models list --provider <id>`; you can still use them by typing the
model ref.

## Existing TokenHub configurations

`hy3-preview` is deprecated. When a TokenHub model allowlist is configured,
`openclaw doctor --fix` changes a `tencent-tokenhub/hy3-preview` primary model to
`tencent-tokenhub/hy3`. Your fallbacks and aliases stay unchanged.

To move to `hy4-preview`, set it yourself. Check its pricing and your access
first.

See [Tencent TokenHub](https://cloud.tencent.com/product/tokenhub) and the
[Hy3 preview model card](https://huggingface.co/tencent/Hy3-preview).
