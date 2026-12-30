---
summary: "Connect Levanto Sage for native typed decisions"
read_when:
  - You want to use Sage as a decision model
  - You need Sage's supported operations and billing limitations
title: "Levanto Sage"
---

The optional Levanto plugin connects Sage to OpenClaw's
[decision model](/concepts/decision-models) role. Sage does not provide chat
completions, so do not set it as your primary model.

## Connect and select

```bash
openclaw plugins install @openclaw/levanto
openclaw models auth login --provider levanto
```

Enter your key in the masked prompt. You can also set `LEVANTO_API_KEY` in the
Gateway environment. Do not paste keys into chat. Connecting a key does not
select a model or start background evaluation.

Then select Sage for all agents, or use an agent's own `decisionModel`:

```json5
{
  agents: {
    defaults: { decisionModel: "levanto/levanto-sage" },
  },
}
```

Use `levanto/levanto-sage@<profile>` to pin a credential profile.

The default endpoint is `https://sage.levanto.ai`. A different `baseUrl` does not
get Sage capabilities unless a plugin declares that endpoint in its
[model catalog](/plugins/manifest/models#task-specific-inference-metadata).

## Native operations

Plugins call [`api.runtime.decisions.evaluateV2`](/plugins/sdk-overview/capabilities#prepared-decision-execution-contract-version-2).
The V1 API refuses results it cannot represent. One question uses
`POST /decide`; several questions use one `POST /decide/batch`.

| OpenClaw kind | Sage kind | Semantics and bounds                                                                                           |
| ------------- | --------- | -------------------------------------------------------------------------------------------------------------- |
| Boolean       | Yes/No    | `probabilityTrue` is P(yes). `answer: null` means Sage abstained.                                              |
| Choice        | Choice    | 2–120 options; at most 20 for images. Returns the chosen option, a nullable probability, and the distribution. |
| Score         | Scale     | 2–26 rubric levels, indexed from zero. Returns a fractional score, confidence, and any per-level distribution. |
| Sort          | Sort      | A list of 2–120 items. Returns the order and optional confidence. No images.                                   |
| Tags          | Tags      | 1–120 labels. Text verdicts may be null; image verdicts are Boolean.                                           |

Inline PNG, JPEG, and WebP images are supported: at most 4 MiB decoded, a longest
edge of 8192 pixels, and an area of 4096² pixels. Remote image URLs, file paths,
and images inside lists are not accepted.

Set reasoning to `auto`, `off`, or `on`. The default is `off`. Reasoning can take
ten seconds, so allow more than that in your deadline.

Grounding is not available: this plugin performs no web search. OpenClaw does not
retry failed evaluations or abstentions.

## Results, usage and limitations

`metadata.native` holds the full Sage response, including usage, the reported
model version, and partial batch errors. A failed batch question becomes an error
answer, not a negative decision. Successful questions are kept.

You cannot pin a Sage version. A response may report a version such as
`levanto-sage-v1.3`.

Sage charges per input and output token at your plan's rates. Output tokens
include reasoning. OpenClaw reports token usage but not a dollar cost.

See the vendor [decision documentation](https://docs.levanto.ai/llms.txt),
[pricing](https://docs.levanto.ai/pricing.md) and [OpenAPI](https://sage.levanto.ai/openapi.json).
