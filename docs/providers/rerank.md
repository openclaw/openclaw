---
summary: "Use any /rerank endpoint (vLLM, TEI, Infinity, Cohere, Jina, Voyage) as a Decision model"
read_when:
  - You already run a reranker and want to use it as a Decision model
  - You want a local, keyless Decision model for the Knowledge recall gate
title: "Rerank (Decision models)"
---

# Rerank

The bundled `rerank` plugin turns any reranker behind a `/rerank` endpoint into
a [Decision model](/concepts/decision-models). It ships with OpenClaw and is
enabled by default; it does nothing until you configure an endpoint.

A reranker answers one question: how relevant is this document to this query?
That is the shape of many Decision questions, such as the
[Knowledge recall gate](/plugins/knowledge/memory-provider#recall-gate) asking
"would this page help answer the message?". If you already run a reranker,
it works as a Decision model with no extra plugin.

## Supported servers

Any server that speaks the common `/rerank` API:

| Server                | Base URL example              |
| --------------------- | ----------------------------- |
| vLLM (`--task score`) | `http://127.0.0.1:8000/v1`    |
| Hugging Face TEI      | `http://127.0.0.1:8080`       |
| Infinity              | `http://127.0.0.1:7997`       |
| Cohere                | `https://api.cohere.com/v2`   |
| Jina                  | `https://api.jina.ai/v1`      |
| Voyage                | `https://api.voyageai.com/v1` |

OpenClaw posts to `<baseUrl>/rerank`. Scores must be relevance probabilities
from 0 to 1. Cohere, Jina, and Voyage return them, as does TEI with `raw_scores`
off; check the score setting of other servers. OpenClaw rejects a score outside
that range as `invalid-response`. Put raw-logit models (for example llama.cpp's
`--reranking`) behind a sigmoid.

## Configure

List the endpoint and the model under `models.providers.rerank`, then select
it as the Decision model:

```json5
{
  models: {
    providers: {
      rerank: {
        baseUrl: "http://127.0.0.1:8000/v1",
        models: [
          { id: "Alibaba-NLP/gte-reranker-modernbert-base", name: "GTE reranker ModernBERT" },
        ],
      },
    },
  },
  agents: {
    defaults: { decisionModel: "rerank/Alibaba-NLP/gte-reranker-modernbert-base" },
  },
}
```

- The model `id` is sent as `model` in each request. Use the name your server
  expects.
- A self-hosted server needs no credential. For a hosted API, set
  `models.providers.rerank.apiKey` (a [SecretRef](/gateway/secrets) is
  recommended) or the `RERANK_API_KEY` environment variable. OpenClaw sends it
  as `Authorization: Bearer <key>`.
- Private and LAN addresses are allowed. Set
  `models.providers.rerank.request.allowPrivateNetwork: false` to refuse them.
- These models work only as Decision models, not as chat models.
- The plugin supports one server, under the provider id `rerank`. List every
  model it hosts under `models.providers.rerank.models`.

## What a reranker can answer

| Question type | Query                         | Documents                                               | Answer                                             |
| ------------- | ----------------------------- | ------------------------------------------------------- | -------------------------------------------------- |
| `boolean`     | The state text                | The question's `instructions` (or its `true` criterion) | `probabilityTrue` is the relevance score           |
| `choice`      | The state text                | Each option's description, or its label                 | Highest-scoring option; per-option `probabilities` |
| `sort`        | The question's `instructions` | Each item of a `list` state                             | Items ordered by score                             |

- Choice probabilities are independent relevance scores, not a distribution
  that sums to 1.
- `score`, `tags`, and `box` questions and image state are not supported and
  return `unsupported-input`.

A reranker suits "does this text match that one" judgments. For rubric scoring
or multi-step logic, use a native Decision provider.

## Recall gate example

The Knowledge [recall gate](/plugins/knowledge/memory-provider#recall-gate) asks
whether each candidate page helps answer the message. Use
[`Alibaba-NLP/gte-reranker-modernbert-base`](https://huggingface.co/Alibaba-NLP/gte-reranker-modernbert-base);
the gate's default thresholds are tuned for it:

```json5
{
  models: {
    providers: {
      rerank: {
        baseUrl: "http://127.0.0.1:8080",
        models: [
          { id: "Alibaba-NLP/gte-reranker-modernbert-base", name: "GTE reranker ModernBERT" },
        ],
      },
    },
  },
  agents: {
    defaults: { decisionModel: "rerank/Alibaba-NLP/gte-reranker-modernbert-base" },
  },
  plugins: {
    entries: { knowledge: { config: { recallGate: { mode: "shadow" } } } },
  },
}
```

Each model scores on its own scale. With a different model, run the gate in
`shadow` mode first and tune `highThreshold` against its logged scores before
switching to `live`.

## Privacy

Every evaluation sends the state text and the question documents to the
configured endpoint. Use a local server for private conversations.
