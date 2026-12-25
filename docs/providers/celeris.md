---
summary: "Connect Celeris-1.1 Decision as a native Decision model"
title: "Celeris"
read_when:
  - Configuring Celeris credentials for native decisions
  - Selecting Celeris-1.1 Decision for typed decisions
---

# Celeris

Celeris-1.1 Decision answers typed questions with probabilities instead of
generating chat text. It works only as a [Decision model](/concepts/decision-models),
not as a chat model.

## Setup

```bash
openclaw plugins install @openclaw/celeris
openclaw models auth login --provider celeris --method api-key
```

Enter your Celeris API key in the protected prompt, or set
`CELERIS_API_KEY` in the Gateway environment. This does not select a model.

Select the Decision model:

```json5
{
  agents: {
    defaults: { decisionModel: "celeris/celeris-1.1-decision" },
  },
}
```

## Supported decisions

Use `decision_evaluate` with `contractVersion: 2`, or call
`api.runtime.decisions.evaluateV2` from a plugin. Text and JSON evidence are supported.

- Boolean questions return the native probability of true.
- Choice questions return the selected label and all option probabilities.
- Score questions return the native fractional, probability-weighted level and
  its distribution, not a rounded winning level.

Confidence is provider-specific. It is not necessarily the selected option's probability.
OpenClaw does not estimate cost.

Images, sorting, tags, and box questions are rejected. Omit reasoning or use `auto`; `on` and
`off` are not supported.

<a id="limits-and-routing" />

## Limits

| Limit          | Value                                          |
| -------------- | ---------------------------------------------- |
| Questions      | 400                                            |
| Choice options | 255                                            |
| Score levels   | 2–64                                           |
| Context        | 131,072 tokens, with some reserved for answers |
| Request body   | 8 MiB                                          |

Oversized requests are rejected, not truncated.

The default base URL is `https://inference.celeris.ai/celeris-1-decision/v1`. If you override
it, use only a compatible endpoint you control and credentials intended for it.

Sources: [Decisions API](https://docs.celeris.ai/decisions.md) and
[model routing and context](https://docs.celeris.ai/models.md).
