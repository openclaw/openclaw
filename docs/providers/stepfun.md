---
summary: "Use StepFun models with OpenClaw"
read_when:
  - You want StepFun models in OpenClaw
  - You need StepFun setup guidance
title: "StepFun"
---

StepFun ships as an external official plugin with two providers on an
OpenAI-compatible API. Follow
[OpenAI-compatible providers](/providers/openai-compatible) for install, auth,
and config; StepFun-specific values are below.

| Property        | Value                                                                                                          |
| --------------- | -------------------------------------------------------------------------------------------------------------- |
| Provider ids    | `stepfun` (models.dev alias `stepfun-ai`), `stepfun-plan` (Step Plan, models.dev alias `stepfun-ai-step-plan`) |
| Package         | `@openclaw/stepfun-provider`                                                                                   |
| Auth env var    | `STEPFUN_API_KEY` (both providers)                                                                             |
| Direct CLI flag | `--stepfun-api-key <key>`                                                                                      |
| API             | OpenAI-compatible (`openai-completions`)                                                                       |
| Default models  | `stepfun/step-3.5-flash`, `stepfun-plan/step-3.5-flash`                                                        |

<Warning>
Standard and Step Plan are **separate providers** with different endpoints and
model ref prefixes (`stepfun/...` vs `stepfun-plan/...`). Use a China key with
the `.com` endpoints and a global key with the `.ai` endpoints.
</Warning>

## Endpoints and auth choices

| Auth choice                     | Provider       | Base URL                               | Region        |
| ------------------------------- | -------------- | -------------------------------------- | ------------- |
| `stepfun-standard-api-key-intl` | `stepfun`      | `https://api.stepfun.ai/v1`            | International |
| `stepfun-standard-api-key-cn`   | `stepfun`      | `https://api.stepfun.com/v1`           | China         |
| `stepfun-plan-api-key-intl`     | `stepfun-plan` | `https://api.stepfun.ai/step_plan/v1`  | International |
| `stepfun-plan-api-key-cn`       | `stepfun-plan` | `https://api.stepfun.com/step_plan/v1` | China         |

```bash
openclaw onboard --auth-choice stepfun-standard-api-key-intl
```

A single auth flow writes region-matched profiles for both `stepfun` and
`stepfun-plan`, so both surfaces are discovered after one onboarding run.

## Built-in catalog

Setup saves connection settings and aliases without copying generated catalog
rows into your config. Explicit `models.mode: "replace"` keeps catalog seeding
enabled; custom model rows stay intact.

| Model ref                          | Context | Max output | Input       | Cost in/out/cache read (USD per 1M) | Notes                   |
| ---------------------------------- | ------- | ---------- | ----------- | ----------------------------------- | ----------------------- |
| `stepfun/step-3.5-flash`           | 262,144 | 65,536     | text        | 0.10 / 0.30 / 0.02                  | Default standard model  |
| `stepfun/step-3.7-flash`           | 262,144 | 262,144    | text, image | 0.20 / 1.15 / 0.04                  |                         |
| `stepfun-plan/step-3.5-flash`      | 262,144 | 65,536     | text        | 0                                   | Default Step Plan model |
| `stepfun-plan/step-3.7-flash`      | 262,144 | 262,144    | text, image | 0                                   |                         |
| `stepfun-plan/step-3.5-flash-2603` | 262,144 | 65,536     | text        | 0                                   | Step Plan only          |

All models are reasoning models.

- `step-3.7-flash` accepts text and image input through OpenClaw. StepFun's API
  also supports video, which OpenClaw does not declare as an input modality for
  StepFun models.
- Step 3.7 supports `low`, `medium`, and `high` reasoning effort. Because the
  model has no non-reasoning mode, `/think off` maps to `low`. Its
  `thinkingLevelMap` is
  `{ off: "low", minimal: "low", xhigh: "high", max: "high" }`.

See [StepFun Platform](https://platform.stepfun.com) for keys and API docs.
