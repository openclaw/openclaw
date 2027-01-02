---
summary: "Choose decision models and define typed choices, scores, and Boolean judgments"
title: "Decision models"
read_when:
  - Choosing between a chat, utility, or decision model
  - Defining classification or scoring rubrics
  - Calling or implementing the decision model plugin API
---

# Decision models

A **decision model** answers a narrow question about the evidence you give it. The
answer is a choice, a score, or a yes/no probability. Use it to route a request,
score its urgency, or check a condition.

| Role            | Typical work                                      | Result                          |
| --------------- | ------------------------------------------------- | ------------------------------- |
| Primary model   | Conversation and agent work                       | Messages and tool calls         |
| `utilityModel`  | Short language tasks such as titles and summaries | Generated text                  |
| `decisionModel` | Classification, scoring, and yes/no checks        | Typed answers and probabilities |

Pick one in the **Decision** picker in the Control UI, or set `decisionModel` in
config. This does not change your chat model.

A decision model is used in these ways:

- The agent can call the [`decision_evaluate` tool](#agent-evaluation-tool).
- With [Decision assistance](/concepts/experimental-features#decision-assistance)
  turned on, OpenClaw uses it for [group participation](#group-participation) and
  [filtering optional lookups](/concepts/experimental-features#conversational-tool-filtering).
- Plugins can call it. For example, the Knowledge
  [recall gate](/plugins/knowledge/memory-provider#recall-gate) has its own setting and
  does not need Decision assistance.

## Group participation

In groups where the agent reads every message, the decision model can decide whether
a message without a mention needs a response. If it does not, OpenClaw records the
message and does not run the primary model. If it does, the primary model replies or
reacts as usual.

This needs Decision assistance and a `decisionModel`. Without them, the primary model
decides. Mentions, commands, media, and CLI backends are not affected.

Hosted Decision providers receive the message, recent conversation with tool calls
and results, and some workspace identity, and may charge for it. Each check takes at
most 30 seconds.

## Choose a provider and model

Set up the provider first. Hosted providers receive the evidence you send and may charge
for it.

| Provider                                                     | Notes                                                                                                                                                                                    |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Baseten](/providers/baseten#decision-models)                | Hosted Elephant 9B and Mammoth 27B.                                                                                                                                                      |
| [Celeris](/providers/celeris)                                | Hosted. Not a chat model.                                                                                                                                                                |
| [Fastino](/providers/fastino)                                | Hosted GLiDE. The selector is unversioned, so the model behind it can change.                                                                                                            |
| [Google](/providers/google#decision-models)                  | Text, JSON, or an inline image. Decision 2 also accepts audio, video, and PDFs.                                                                                                          |
| [Liquid AI](/providers/liquid-ai)                            | Hosted d1 and d1 Ultra. Text, JSON, or an inline image.                                                                                                                                  |
| [Nace](/providers/nace)                                      | Hosted Drex Max v2.5.                                                                                                                                                                    |
| [ONNX](/plugins/onnx)                                        | Runs on your CPU. No API key. Download a model first.                                                                                                                                    |
| [OpenAI](/providers/openai#decision-models)                  | Needs an OpenAI Platform API key. A ChatGPT or Codex subscription does not work.                                                                                                         |
| [OpenRouter](/providers/openrouter)                          | Hosted Jev 1.14.                                                                                                                                                                         |
| [Perplexity](/providers/perplexity-provider#decision-models) | Hosted Decider v1.2. Needs its own key setup, separate from search. No web grounding.                                                                                                    |
| [Rerank](/providers/rerank)                                  | Any reranker with a `/rerank` endpoint: Cohere, Hugging Face TEI, Infinity, Jina, llama.cpp, vLLM, or Voyage. Good for matching, not for rubric scores. Self-hosted servers need no key. |
| [SubQ](/plugins/subq)                                        | Text and JSON only. Snap (latest) follows SubQ releases.                                                                                                                                 |
| [TypeSafe AI](/plugins/typesafe)                             | Hosted Jev, or Kev on your own [System One server](/plugins/typesafe#custom-endpoint-and-provider-request-settings).                                                                     |

The plugins declare these model references:

| Model reference                                      | Model                  | Preparation                                            |
| ---------------------------------------------------- | ---------------------- | ------------------------------------------------------ |
| `baseten/decision-models/baseten-elephant-9b-latest` | Elephant 9B            | Baseten credential                                     |
| `baseten/decision-models/baseten-mammoth-27b-latest` | Mammoth 27B            | Baseten credential                                     |
| `celeris/celeris-1.1-decision`                       | Celeris-1.1 Decision   | Celeris credential                                     |
| `fastino/fastino/GLiDE`                              | GLiDE (hosted)         | Fastino credential; unversioned hosted selector        |
| `google/gemini-decision-1`                           | Gemini Decision 1      | Gemini API key                                         |
| `google/gemini-decision-2`                           | Gemini Decision 2      | Gemini API key                                         |
| `nace/drex-max-v2.5`                                 | Drex Max v2.5          | Nace credential and model access                       |
| `onnx/deberta-v3-base-zeroshot-v2.0`                 | DeBERTa Zero-shot v2   | Download pinned ONNX artifacts                         |
| `onnx/gliclass-base-v3.0`                            | GLiClass Base v3       | Download pinned ONNX artifacts                         |
| `onnx/gliclass-edge-v3.0`                            | GLiClass Edge v3       | Download pinned ONNX artifacts                         |
| `onnx/gliclass-instruct-base-v1.0`                   | GLiClass Instruct Base | Local export                                           |
| `onnx/gliclass-instruct-edge-v1.0`                   | GLiClass Instruct Edge | Local export                                           |
| `onnx/gliner2.5-base-v1`                             | GLiNER 2.5 Base        | Download pinned ONNX artifacts                         |
| `onnx/gliner2.5-small-v1`                            | GLiNER 2.5 Small       | Download pinned ONNX artifacts                         |
| `openai/gpt-6-luna`                                  | GPT-6 Luna             | OpenAI Platform API key and Decisions API access       |
| `openrouter/typesafe/jev-1.14`                       | Jev 1.14               | OpenRouter credential                                  |
| `perplexity-decisions/pplx-decider-v1.2`             | Decider v1.2           | Perplexity credential                                  |
| `subq/subq-snap-latest`                              | SubQ Snap (latest)     | SubQ credential                                        |
| `subq/subq-snap-1.3`                                 | SubQ Snap 1.3          | SubQ credential                                        |
| `typesafe/jev-1.13.0`                                | Jev 1.13.0             | TypeSafe credential                                    |
| `typesafe/jev-latest`                                | Jev                    | TypeSafe credential; follows the vendor's latest model |
| `typesafe/kev-latest`                                | Kev (local server)     | Running System One server and explicit loopback URL    |

Any model you configure under `models.providers.rerank` works as `rerank/<model id>`.

The ONNX, SubQ, and TypeSafe AI plugins are installed separately. See their setup pages.

Then set the model:

```json5
{
  agents: {
    ownership: "explicit",
    defaults: { decisionModel: "onnx/gliclass-edge-v3.0" },
    entries: {
      support: { decisionModel: "typesafe/jev-latest" },
      quiet: { decisionModel: "" },
    },
  },
}
```

An agent without its own `decisionModel` uses the default. An empty string turns
decisions off for that agent. OpenClaw never falls back to a chat model.

If the agent uses both chat and decisions, leave `modelProfile` on `"auto"`. A named
profile meant only for chat stops decisions.

To test a local setup, run `openclaw onnx models` to list the presets and
`openclaw onnx probe gliclass-edge-v3.0` to run a sample evaluation.

## Define a decision

Each request has a shared `state` (the evidence) and a `questions` map. State can be
text, a JSON object or array, or `null`. `instructions` and `criteria` define each
question.

| Question type | Criteria                                 | Answer                                                     |
| ------------- | ---------------------------------------- | ---------------------------------------------------------- |
| `choice`      | An object mapping labels to descriptions | `choice` and a `probabilities` object with the same labels |
| `score`       | An ordered array of rubric descriptions  | Fractional `score` and index-aligned `probabilities`       |
| `boolean`     | Descriptions under `true` and `false`    | `probabilityTrue`, from 0 to 1                             |

Describe each option clearly, and use score levels that you can observe. For ONNX,
describe both `true` and `false`, and keep the evidence short.

## Agent evaluation tool

An agent gets the `decision_evaluate` tool when it has a `decisionModel` and tool
policy allows it. It does not depend on Decision assistance.

The tool sees only what is in the call, not the conversation or files:

```json
{
  "state": { "message": "Checkout is failing for all customers." },
  "questions": {
    "escalate": {
      "type": "boolean",
      "instructions": "Does this need incident response?",
      "criteria": {
        "true": { "includes": ["Widespread service outages"] },
        "false": "A routine request can follow normal handling"
      }
    },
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

Questions in one call cannot see each other's answers. If one depends on another, use
a second call. The call cannot choose a different provider or model.

For media and lists, add `contractVersion: 2` and give the state a `type`: `text`,
`json`, `image`, `audio`, `video`, `document`, or `list`:

```json
{
  "contractVersion": 2,
  "state": { "type": "image", "dataUri": "data:image/png;base64,...", "text": "Listing photo" },
  "questions": {
    "present": { "type": "boolean", "instructions": "Is the product visible?" },
    "region": { "type": "box", "instructions": "the product in the listing photo" }
  }
}
```

The provider must support the input and question types.

- Media state takes one inline base64 `dataUri` and optional `text`, up to 4 MiB
  decoded. Use PNG, JPEG, or WebP for images and `application/pdf` for documents.
- `box` questions need an image and return normalized edges. A box does not prove that
  the object is there.
- `sort` orders list items by ID, and `tags` applies named criteria, if the provider
  supports them.

Results can include probabilities, an abstention (`null`), an error per question,
confidence, usage, and cost. Missing fields are left out.

<Warning>
The evidence goes to the selected provider. Send only data that you may share with it.
</Warning>

If the provider cannot answer, for example because of missing credentials or a rate
limit, the tool returns an unavailable result. That is not a "no". Requests that are
too large are rejected, not shortened. If Google reports `API_KEY_INVALID`, the reason
is `authentication`.

`models.list.decisionModels` lists what each model supports.

## Call from a plugin

Call from a tool, hook, or other active operation. `api` is the plugin API, `agentId`
is the agent that owns the work, and `signal` cancels the call.

```ts
const outcome = await api.runtime.decisions.evaluate(
  {
    state: { message: "Checkout is failing for all customers." },
    questions: {
      route: {
        type: "choice",
        instructions: "Which team should handle this?",
        criteria: {
          support: "Technical problems and service outages",
          billing: "Invoices, refunds, and incorrect charges",
          sales: "Pricing and purchasing questions",
        },
      },
      urgency: {
        type: "score",
        instructions: "Assess the operational impact.",
        criteria: [
          "No service disruption",
          "Minor inconvenience with a workaround",
          "An important workflow is blocked",
          "A widespread production outage",
        ],
      },
      escalate: {
        type: "boolean",
        instructions: "Does this require human incident response?",
        criteria: {
          true: "A serious service incident needs human attention",
          false: "A routine request can follow normal handling",
        },
      },
    },
  },
  {
    agentId,
    purpose: "support.triage",
    rubricVersion: "1",
    timeoutMs: 30000,
    signal,
  },
);
```

- `agentId`: always pass it. Without it, OpenClaw uses the global decision model, which
  can send the evidence to a different provider.
- `purpose` and `rubricVersion`: labels for your call and rubric. Change the version
  when the rubric's meaning changes.
- `assertCurrent` (optional): your own permission check. OpenClaw runs it before each
  send. If it throws, no more data is sent.

An `ok` outcome contains `outcome.result.answers`, keyed by question ID, plus the
model and usage when reported. For example:

```json
{
  "route": {
    "type": "choice",
    "choice": "support",
    "probabilities": { "support": 0.97, "billing": 0.02, "sales": 0.01 }
  },
  "urgency": {
    "type": "score",
    "score": 2.85,
    "probabilities": [0, 0, 0.15, 0.85]
  },
  "escalate": { "type": "boolean", "probabilityTrue": 0.96 }
}
```

In TypeScript, check an answer's `type` before you read its other fields.

## Interpret scores and probabilities

Scores start at **zero**. The four urgency levels above give a scale from 0 to 3, so
2.85 is close to the highest level. To show it out of 100, divide by the last index,
`criteria.length - 1`:

```ts
if (outcome.status === "ok") {
  const urgency = outcome.result.answers.urgency;
  if (urgency?.type === "score") {
    const scoreOutOf100 = (100 * urgency.score) / 3;
  }
}
```

This is a position on your scale, not a confidence value.

- `probabilityTrue` near 0 means false, and near 0.5 means undecided. Missing evidence
  does not always give 0.5. If that matters, add an "insufficient evidence" choice.
- Choices compete with each other. For independent labels, use separate Boolean
  questions.
- Probabilities and `confidence` are estimates. Test your threshold, such as 0.9, on
  real examples. Probabilities may not add up to exactly 1.

## Limits and unavailable results

To work with most providers, use at most 16 questions, 2–64 choices, and 2–10 score
levels. Providers have their own limits:

| Provider    | Choice alternatives | Score levels | Additional limits                                                                  |
| ----------- | ------------------- | ------------ | ---------------------------------------------------------------------------------- |
| ONNX        | 2–64                | 2–64         | Up to 32 questions; 512 tokens per encoded input; one MiB of compiled batch inputs |
| SubQ        | 2–255               | 2–10         | Up to 128 questions; text/JSON state; question IDs at most 100 characters          |
| TypeSafe AI | 2–255               | 2–10         | The OpenClaw and vendor limits                                                     |

OpenClaw's own limits:

| Limit                          | Value                         |
| ------------------------------ | ----------------------------- |
| JSON evidence                  | 1 MiB, 20,000 nodes, depth 32 |
| Questions, version 1 input     | 256                           |
| Questions, version 2 input     | 400                           |
| Media, version 2 input         | 4 MiB decoded                 |
| Requests at once, per provider | 4                             |
| Time per request               | 30 seconds                    |

An `unavailable` outcome includes a reason such as `disabled`, `not-configured`,
`unsupported-input`, `overloaded`, or `deadline`. OpenClaw does not retry or try
another provider. Your code decides what to do next, such as its normal behavior
without a decision. Cancellation and contract errors reject the call instead. See the
[SDK contract](/plugins/sdk-overview/capabilities#decision-models-contract-version-1).

With DEBUG logging, the `decisions` logger records outcomes, time, question count,
size, and usage. It never logs the submitted text, rubrics, or credentials.

A large ONNX model can miss the time limit the first time it loads. Use a smaller
model or keep it loaded; see [ONNX lifecycle and runtime](/plugins/onnx#lifecycle-and-runtime).

<a id="native-provider-live-verification" />

## Provide models from a plugin

New providers should use the [V2 contract](/plugins/sdk-overview/capabilities#prepared-decision-execution-contract-version-2).
It is needed for media, `box`, `sort`, and `tags`.

A V1 provider implements `DecisionProviderV1` from `openclaw/plugin-sdk/decisions` and
registers with `api.registerDecisionProvider(provider)`. See the
[V1 contract](/plugins/sdk-overview/capabilities#decision-models-contract-version-1).

Declare the provider and its models in the plugin manifest:

```json
{
  "contracts": { "decisionProviders": ["example-decisions"] },
  "decisionModels": [{ "provider": "example-decisions", "id": "fast", "name": "Fast decisions" }]
}
```

Users then select `example-decisions/fast`. See the
[manifest reference](/plugins/manifest/capabilities#decision-models-reference).

Registration and the optional `isReady()` must be synchronous and must not use the
network. `isReady()` reports whether credentials are available. Returning `false`
blocks evaluation. Return the model's real estimates; do not invent certainty from a
label.

<a id="contract-ownership" />

To check a result without calling a provider:

```ts
import { validateDecisionResultV2 } from "openclaw/plugin-sdk/decisions";

const valid = validateDecisionResultV2(batch, response, { confidence: "none" });
```

## Related

- [Experimental features](/concepts/experimental-features#decision-assistance)
- [ONNX](/plugins/onnx)
- [Plugin SDK capabilities](/plugins/sdk-overview/capabilities)
- [TypeSafe AI](/plugins/typesafe)
