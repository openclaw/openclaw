---
summary: "Connect Liquid AI d1 and d1 Ultra as native Decision models"
title: "Liquid AI"
read_when:
  - Configuring native Liquid AI credentials
  - Selecting d1 or d1 Ultra for typed decisions
---

# Liquid AI

[Liquid AI's Decision models](https://docs.liquid.ai/lfm/models/d1) return
Boolean probabilities, choices, and rubric scores from text, JSON, or images.
They are not chat models.

## Set up the provider

```bash
openclaw plugins install @openclaw/liquid-ai-provider
openclaw models auth login --provider liquid-ai --method api-key
```

Enter your Liquid AI API key in the prompt, or set `LIQUIDAI_API_KEY` in the
Gateway environment. Connecting stores credentials only. It does not select a
model.

[Architect Inference](/providers/architect-inference) is a separate provider
(`liquid`) with its own key, `LIQUID_API_KEY`.

Select a [Decision model](/concepts/decision-models):

```json5
{
  agents: {
    defaults: { decisionModel: "liquid-ai/d1-ultra" },
  },
}
```

You can also use `liquid-ai/d1`. Both models appear in the Decision picker.

## Evaluate a decision

Use the core `decision_evaluate` tool with `contractVersion: 2`, or call
`api.runtime.decisions.evaluateV2` from a plugin:

```json
{
  "contractVersion": 2,
  "state": { "type": "text", "text": "Checkout is failing for all customers." },
  "questions": {
    "escalate": { "type": "boolean", "instructions": "Does this need incident response?" },
    "route": {
      "type": "choice",
      "criteria": { "support": "Service failures", "billing": "Payment questions" }
    },
    "urgency": {
      "type": "score",
      "criteria": ["No disruption", "One workflow blocked", "Widespread outage"]
    }
  }
}
```

- **Evidence:** text, JSON, or one inline PNG, JPEG, or WebP image with optional
  text. Remote image URLs are not fetched.
- **Choice and Score:** at least two alternatives. Instructions and criterion
  descriptions are optional.
- **Boolean:** needs instructions or at least one true/false criterion.
- **Not supported:** box, sorting, and tags questions, and explicit `on` or `off`
  reasoning. Omit reasoning or use `auto`.
- **Parameters:** generation or routing parameters are rejected, including those
  inherited from agent defaults.

OpenClaw returns Liquid's own probabilities, scores, and confidence. It does not
report a cost unless Liquid does.

## Limits and routing

| Limit              | Value                                                            |
| ------------------ | ---------------------------------------------------------------- |
| Request size       | Under 4,500,000 bytes, including base64 image data and questions |
| Decoded image size | 4 MiB                                                            |
| Image patches      | 10,000, calculated as `ceil(width / 32) * ceil(height / 32)`     |
| Image aspect ratio | 100:1                                                            |

OpenClaw rejects larger images. It does not resize them or split a batch. An image
under 4 MiB can still exceed the request size limit.

Evaluations send your evidence to
`https://api.liquid.ai/decisions/v1/systemone` and incur Liquid usage charges.
Decisions do not work if you change `models.providers["liquid-ai"].baseUrl` to an
endpoint that no plugin declares as compatible. OpenClaw does not fall back to a
chat endpoint or another account.

See [Liquid's hosted API contract](https://docs.liquid.ai/lfm/models/d1) and
[d1 Ultra announcement](https://www.liquid.ai/blog/d1-ultra) for current model
availability, billing, and upstream limits.
