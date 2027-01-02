---
summary: "Connect Drex Max v2.5 as a native Decision model"
title: "Nace"
read_when:
  - Configuring Nace credentials for native decisions
  - Selecting Drex Max v2.5 for typed decisions
---

# Nace

Drex Max v2.5 answers typed questions with probabilities instead of
generating chat text.

## Setup

```bash
openclaw plugins install @openclaw/nace
openclaw models auth login --provider nace --method api-key
```

Enter your Nace API key in the prompt, or set `NACE_API_KEY` in the Gateway
environment. Connecting stores credentials only. It does not select a model.

Select the [Decision model](/concepts/decision-models):

```json5
{
  agents: {
    defaults: { decisionModel: "nace/drex-max-v2.5" },
  },
}
```

Nace retired Drex Max v1.1 on 2026-11-25. If a config still selects
`nace/drex-max-v1.1`, run `openclaw doctor --fix` to replace it with
`nace/drex-max-v2.5`. Until then, that selection returns `unsupported-input`.

## Supported decisions

Use `decision_evaluate` with `contractVersion: 2`, or call
`api.runtime.decisions.evaluateV2` from a plugin. Text and JSON evidence are
supported.

- Boolean questions return the probability of true.
- Choice questions return the selected label and all option probabilities.
- Score questions return a fractional, probability-weighted level and its
  distribution, not a rounded winning level.

Confidence is provider-specific. It is not necessarily the selected option's
probability. OpenClaw does not report a cost unless Nace does.

Images, stable-ID lists, sorting, tags, and box questions are not supported. Omit
reasoning or use `auto`; explicit `on` or `off` is rejected.

## Limits and routing

| Limit                 | Value                                              |
| --------------------- | -------------------------------------------------- |
| Questions per request | 400                                                |
| Choice options        | 2–255                                              |
| Score levels          | 2–10                                               |
| Tokens per request    | 262,144, covering state and all questions together |
| Request body          | 4 MiB                                              |

Nace rejects oversized requests. OpenClaw does not truncate or split evidence.

Model availability can vary by environment and API key, so a catalog entry does
not guarantee access.

The default base URL is `https://console.nace.ai/v1`. If you override it, use an
endpoint you control that implements `POST /decisions`, with credentials intended
for it.

Sources: [OpenAI Decisions API](https://console.nace.ai/docs/drex/api-reference/decisions),
[Drex Max](https://console.nace.ai/docs/drex/guides/drex-max), and
[request limits](https://console.nace.ai/docs/drex/reference/limits).
