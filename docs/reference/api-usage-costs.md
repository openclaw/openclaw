---
summary: "Audit what can spend money, which keys are used, and how to view usage"
read_when:
  - You want to understand which features may call paid APIs
  - You need to audit keys, costs, and usage visibility
  - You're explaining /status or /usage cost reporting
title: "API usage and costs"
---

OpenClaw features that can call paid provider APIs, where each reads its credentials, and where the cost shows up.

## Where costs show up

| Where                     | What it shows                                                                                                                       |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `/status`                 | Current session model, context usage, last-response tokens, and an **estimated cost** when a price is known                         |
| `/usage full`             | A footer on every reply, with estimated cost when a price is known. Subscription sign-ins and CLI runtimes usually show tokens only |
| `/usage tokens`           | A footer with tokens only                                                                                                           |
| `/usage cost`             | A local cost summary                                                                                                                |
| `/usage off`              | Turns the footer off                                                                                                                |
| Control UI → **Usage**    | Token and estimated-cost totals for a date range, by provider, model, agent, channel, and token type                                |
| `openclaw status --usage` | Provider quota left, as `X% left`                                                                                                   |

Control UI totals come from local session history. They are not a provider invoice. The page warns when prices are missing for some entries. A `√` badge on the daily chart means the scale is compressed so low-usage days stay visible.

Providers that report quota include Anthropic, ClawRouter, DeepSeek, GitHub Copilot, Google, MiniMax, Ollama, OpenAI (ChatGPT/Codex sign-in), OpenRouter, Stencil, Venice, xAI, Xiaomi, Xiaomi Token Plan, and z.ai. Installed provider plugins can add more.

See [Token use and costs](/reference/token-use) for detailed examples.

<Note>
`/usage full` cannot show cost for Claude CLI usage, because Anthropic does not provide a per-message dollar estimate. Anthropic permits Claude CLI reuse (including `claude -p`); check its current terms before you rely on it.
</Note>

## How keys are discovered

- **Auth profiles**: SQLite stores, with agent-local profiles overriding the shared read-through base. See [Auth credential semantics](/auth-credential-semantics#agent-copy-portability).
- **Environment variables**: for example `OPENAI_API_KEY`, `BRAVE_API_KEY`, `FIRECRAWL_API_KEY`.
- **Config**: `models.providers.*.apiKey`, `plugins.entries.*.config.webSearch.apiKey`, `plugins.entries.firecrawl.config.webFetch.apiKey`, `memory.search.*`, `talk.providers.*.apiKey`.
- **Skills**: `skills.entries.<name>.apiKey`, which may export the key to the skill process env.

## Features that can spend keys

### Core model responses (chat + tools)

Every reply or tool call runs on the current model provider. This is the main source of cost. Some subscription plans bill outside OpenClaw: OpenAI Codex, Alibaba Cloud Model Studio Coding Plan, MiniMax Coding Plan, Z.AI/GLM Coding Plan, and Anthropic's Claude login with Extra Usage enabled.

See [Models](/providers/models) for pricing config and [Token use and costs](/reference/token-use) for display.

### Media understanding (audio/image/video)

Inbound media can be summarized or transcribed through a provider API before the agent replies. See [Media understanding](/nodes/media-understanding) for providers and config.

### Image and video generation

`image_generate` and `video_generate` use an authenticated provider, even when their `agents.defaults.mediaModels` entry is unset. See [Image generation](/tools/image-generation) and [Video generation](/tools/video-generation) for providers.

### Memory embeddings and semantic search

Memory search uses a paid embedding API when `memory.search.provider` names a remote provider (for example `openai`, `gemini`, `voyage`, `mistral`, `deepinfra`, `github-copilot`, `amazon-bedrock`). `"lmstudio"` and `"ollama"` use your own server. `"local"` stays on the device with no API usage. If you set `memory.search.fallback` to a remote provider, local failures can also cost money.

See [Memory](/concepts/memory).

### Web search tool

`web_search` can incur usage charges depending on the selected provider. Each provider reads its key from an env var first, then `plugins.entries.<id>.config.webSearch.apiKey`:

| Provider               | Env var(s)                                                                                                                                                             |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Brave Search           | `BRAVE_API_KEY`                                                                                                                                                        |
| DuckDuckGo             | key-free; unofficial, HTML-based, no billing                                                                                                                           |
| Exa                    | `EXA_API_KEY`                                                                                                                                                          |
| Firecrawl              | `FIRECRAWL_API_KEY`                                                                                                                                                    |
| Gemini (Google Search) | `GEMINI_API_KEY`                                                                                                                                                       |
| Grok (xAI)             | xAI OAuth profile or `XAI_API_KEY`                                                                                                                                     |
| Kimi (Moonshot)        | `KIMI_API_KEY` or `MOONSHOT_API_KEY`                                                                                                                                   |
| MiniMax Search         | `MINIMAX_CODE_PLAN_KEY`, `MINIMAX_CODING_API_KEY`, `MINIMAX_OAUTH_TOKEN`, or `MINIMAX_API_KEY`                                                                         |
| Ollama Web Search      | key-free for a reachable signed-in local host; direct `https://ollama.com` search uses `OLLAMA_API_KEY`; auth-protected hosts reuse normal Ollama provider bearer auth |
| Parallel               | `PARALLEL_API_KEY`                                                                                                                                                     |
| Perplexity Search API  | `PERPLEXITY_API_KEY` or `OPENROUTER_API_KEY`                                                                                                                           |
| SearXNG                | `SEARXNG_BASE_URL`; key-free/self-hosted, no hosted billing                                                                                                            |
| Tavily                 | `TAVILY_API_KEY`                                                                                                                                                       |

**Brave Search free credit**: each plan includes $5 of free credit every month. The Search plan costs $5 per 1,000 requests, so the credit covers 1,000 requests a month. Set a usage limit in the Brave dashboard to avoid unexpected charges.

See [Web tools](/tools/web).

### Web fetch tool (Firecrawl)

Pages the built-in fetcher can read use no provider quota. When Firecrawl is the selected [fetch fallback](/tools/web-fetch#provider-selection), `web_fetch` can use it without a key at low limits. Add `FIRECRAWL_API_KEY` (or `plugins.entries.firecrawl.config.webFetch.apiKey`) for higher limits. Without a selected fallback, `web_fetch` makes no provider API calls.

See [Web tools](/tools/web).

### Provider usage snapshots (status/health)

`openclaw status --usage` and `openclaw models status --json` call provider usage endpoints to show quota or auth health.

See [Models CLI](/cli/models).

### Compaction safeguard summarization

Compaction can summarize session history with the current model, which calls the provider's API.

See [Session management and compaction](/reference/session-management-compaction).

<a id="model-scan-probe" />

### Model scan / check

`openclaw models scan` can check OpenRouter models with `OPENROUTER_API_KEY`.

See [Models CLI](/cli/models).

### Talk (speech)

Talk mode can use ElevenLabs when you set `ELEVENLABS_API_KEY` or `talk.providers.elevenlabs.apiKey`.

See [Talk mode](/nodes/talk).

### Skills (third-party APIs)

If a skill uses the key in `skills.entries.<name>.apiKey` with an external API, that provider bills you.

See [Skills](/tools/skills).

## Related

- [Token use and costs](/reference/token-use)
- [Prompt caching](/reference/prompt-caching)
- [Usage tracking](/concepts/usage-tracking)
