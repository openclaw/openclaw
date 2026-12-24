---
summary: "OpenClaw Anthropic Vertex provider plugin for Claude models on Google Vertex AI."
read_when:
  - You are installing, configuring, or auditing the anthropic-vertex plugin
title: "Anthropic Vertex plugin reference"
---

<!-- Generated file. Do not edit by hand.
Run `pnpm plugins:inventory:gen` to rebuild it. Hand-written text survives only
between the openclaw-plugin-reference:manual-start and
openclaw-plugin-reference:manual-end comment markers. -->

OpenClaw Anthropic Vertex provider plugin for Claude models on Google Vertex AI.

## Distribution

- Package: `@openclaw/anthropic-vertex-provider`
- Install route: npm or ClawHub: `@openclaw/anthropic-vertex-provider`

## Surface

- Providers: `anthropic-vertex`

<!-- openclaw-plugin-reference:manual-start -->

## Hosted web search

By default, Vertex turns use the configured managed search provider, if any. To use Claude’s basic
hosted search, check that your project can run the model, permits public web search, and is **not**
inside a VPC Service Controls perimeter. For organization projects, an administrator must allow
the publisher or model’s `web_search` feature in `constraints/vertexai.allowedPartnerModelFeatures`.
[Google’s web search guide](https://docs.cloud.google.com/gemini/platform/models/partner-models/claude/web-search)
lists the supported models and policy settings. Google bills for searches in addition to model usage;
search queries go to a third-party service outside Google’s data-residency commitments.

Set `ANTHROPIC_VERTEX_PROJECT_ID` in the Gateway environment. On the matching model under
`models.providers.anthropic-vertex.models`, add the same project ID:

```json5 validate=false
{
  id: "claude-sonnet-5-5",
  name: "Claude Sonnet 5.5",
  params: { vertexWebSearchProject: "my-project" },
}
```

Leave search on Automatic. OpenClaw admits the exact Google publisher model ID on the official
endpoint documented for that model: global, US/EU multi-region, or a supported single region.
Compatible endpoints and deployment aliases do not qualify. Selecting a
managed search provider or denying `web_search` overrides the opt-in. If Google specifically rejects
the search feature, ordinary chat can retry without it; unrelated errors remain visible. Vertex
does not offer hosted fetch: `web_fetch` remains subject to Gateway tool and network policy.

## Claude Fable 5

Use `anthropic-vertex/claude-fable-5` where the model is available in your Google Cloud region.
Fable 5 always uses adaptive thinking; OpenClaw defaults to `medium` effort. Stored `off`
and `minimal` settings map to `low` because the model does not support disabling thinking.

## Claude Sonnet 5

Use `anthropic-vertex/claude-sonnet-5` with Vertex's `global`, `us`, or `eu`
endpoint. Sonnet 5 defaults to adaptive thinking at `high` effort and supports
`/think off` or the native `/think xhigh|max` levels. OpenClaw publishes its
1,000,000-token context window and 128,000-token output limit automatically.

Catalog pricing follows [Google's current Vertex pricing](https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing#anthropics-claude-models):
`$2/$10` per million input/output tokens for `global`, or `$2.20/$11` for
the `us` and `eu` multi-region endpoints. Cache hits and 5-minute cache writes
cost `$0.20/$2.50` globally or `$0.22/$2.75` in either multi-region endpoint,
per million tokens. These USD rates apply at both 200K input tokens or less
and above 200K input tokens.

<!-- openclaw-plugin-reference:manual-end -->
