---
summary: "Connect Fastino GLiDE to the separate Decision model role"
title: "Fastino"
read_when:
  - Configuring Fastino credentials
  - Using GLiDE Boolean probabilities, choices, or rubric scores
---

# Fastino

The `fastino` plugin connects to [Fastino's native GLiDE API](https://docs.fastino.ai/inference/systemone).
Install it and connect your key:

```bash
openclaw plugins install @openclaw/fastino-provider
openclaw models auth login --provider fastino --method api-key
```

Enter the API key in the protected prompt, or provide `FASTINO_API_KEY` to the
Gateway process. This does not select a model.
Choose `fastino/fastino/GLiDE` in the **Decision** picker or merge this role setting:

```json5
{
  agents: { defaults: { decisionModel: "fastino/fastino/GLiDE" } },
}
```

The repeated prefix is intentional: `fastino` is the OpenClaw provider and
`fastino/GLiDE` is Fastino's model id. That id is not pinned to a model version.

## Supported decisions

| Rule          | Value                                                     |
| ------------- | --------------------------------------------------------- |
| Input         | Text or JSON (sent as text)                               |
| Questions     | Up to 256: Boolean, Choice, and Score                     |
| Options       | 2–255 Choice options, 2–255 Score levels                  |
| Prompt size   | 65,536 tokens for the state plus each question            |
| Not supported | Images, sorting, tags, bounding boxes, reasoning controls |

Fastino counts shared state again for each question, so check reported usage to track cost.
OpenClaw always sends **`store: false`**, which turns off input and output retention at Fastino.
Failed requests are not retried.

## Interpret results

A Score result is the fractional `expected_level` from
[GLiDE's Score contract](https://docs.fastino.ai/concepts/glide-score.md), not the winning level.
Confidence for Choice and Score is the margin between the top two options. Do not compare it
with another provider's confidence.

Check [Fastino's current pricing](https://docs.fastino.ai/pricing.md) and test your
thresholds on representative data. See [Decision models](/concepts/decision-models) for
configuration and privacy.
