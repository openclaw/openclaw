---
summary: "DeepSeek setup (auth + model selection)"
title: "DeepSeek"
read_when:
  - You want to use DeepSeek with OpenClaw
  - You need the API key env var or CLI auth choice
---

[DeepSeek](https://www.deepseek.com) serves its models through an
OpenAI-compatible API. Follow
[OpenAI-compatible providers](/providers/openai-compatible) for install, auth,
and config; DeepSeek-specific values are below. To run DeepSeek V4 Flash
locally, see [ds4](/providers/ds4).

| Property        | Value                                                                    |
| --------------- | ------------------------------------------------------------------------ |
| Provider id     | `deepseek`                                                               |
| Package         | `@openclaw/deepseek-provider`                                            |
| Auth env var    | `DEEPSEEK_API_KEY` ([get a key](https://platform.deepseek.com/api_keys)) |
| Onboarding flag | `--auth-choice deepseek-api-key`                                         |
| Direct CLI flag | `--deepseek-api-key <key>`                                               |
| API             | OpenAI-compatible                                                        |
| Base URL        | `https://api.deepseek.com`                                               |
| Default model   | `deepseek/deepseek-v4-pro`                                               |

Onboarding keeps your model entries and leaves catalog rows to discovery; with
`models.mode: "replace"` it also writes the built-in catalog. To inspect the
static catalog without a running Gateway, run
`openclaw models list --all --provider deepseek`.

## Models

| Model ref                               | Name                                      | Input       | Context   | Max output | Notes                      |
| --------------------------------------- | ----------------------------------------- | ----------- | --------- | ---------- | -------------------------- |
| `deepseek/deepseek-flash`               | DeepSeek V4.1 Flash                       | text, image | 1,000,000 | 384,000    | Main Flash model           |
| `deepseek/deepseek-v4-flash`            | DeepSeek V4.1 Flash (Legacy Alias)        | text, image | 1,000,000 | 384,000    | Legacy alias of V4.1 Flash |
| `deepseek/deepseek-v4-pro`              | DeepSeek V4 Pro                           | text        | 1,000,000 | 384,000    | Onboarding default         |
| `deepseek/deepseek-v4-flash-vision-exp` | DeepSeek V4.1 Flash (Legacy Vision Alias) | text, image | 1,000,000 | 384,000    | Legacy alias of V4.1 Flash |

<Warning>
DeepSeek retired `deepseek-chat` and `deepseek-reasoner` on July 24, 2026 at
15:59 UTC. Move configured refs to `deepseek/deepseek-flash` or
`deepseek/deepseek-v4-pro` (for example `openclaw models set deepseek/deepseek-flash`).
</Warning>

DeepSeek routes the legacy aliases `deepseek-v4-flash` and
`deepseek-v4-flash-vision-exp` to V4.1 Flash and bills them at Flash rates;
OpenClaw gives them the same prices and image support, and existing selections
stay valid. Exact older bundled pricing snapshots are refreshed; custom prices
and token limits are kept. For images, select `deepseek/deepseek-flash` (PNG, JPEG,
GIF, WebP; see [DeepSeek vision](https://api-docs.deepseek.com/guides/vision)).

Local cost estimates use peak rates, per million tokens (off-peak is half):

| Model  | Input | Output | Cached input |
| ------ | ----- | ------ | ------------ |
| Flash  | $0.30 | $1.20  | $0.006       |
| V4 Pro | $1.32 | $3.96  | $0.044       |

DeepSeek's [Models & Pricing](https://api-docs.deepseek.com/quick_start/pricing/)
page is authoritative for billing.

## Thinking and tools

- Thinking is on by default. `/think minimal` and `/think low` send `"low"`
  effort; `medium`, `high`, and `xhigh` send `"high"`; `/think max` sends
  `"max"`. Disabling thinking (including the UI **None** option) sends
  `thinking: { type: "disabled" }` and strips replayed `reasoning_content`.
- V4 thinking sessions need `reasoning_content` on replayed assistant messages.
  The plugin backfills it on all four models, even when history came from
  another provider or a plain assistant message, so tool use continues after a
  mid-session provider switch without `/new`.
- DeepSeek has no priority service tier for Fast mode; Flash is a model choice,
  not a speed tier.
- When a DeepSeek model emits DSML tool markup as text (including through
  OpenRouter or another OpenAI-compatible provider), OpenClaw recovers valid
  `calls`, `tool_calls`, `tool_call`, and `function_calls` blocks into tool
  calls, including doubled fullwidth markers with a separator space. Direct
  provider calls and tool-free finalization hide these blocks without running
  tools. Malformed or unfinished blocks are hidden, not run. Tool permissions
  still apply, and native tool calls in the same response take precedence.
  OpenRouter routes keep OpenRouter's reasoning request format.

## Web search

The plugin can provide `web_search` for any model through DeepSeek's search
engine (not a chat completion). Choose **DeepSeek** in **Settings → Search** or
`openclaw configure --section web`:

```json5
{
  tools: {
    web: {
      search: { provider: "deepseek" },
    },
  },
  plugins: {
    entries: {
      deepseek: {
        config: {
          webSearch: {
            apiKey: "YOUR_DEEPSEEK_API_KEY", // pragma: allowlist secret
          },
        },
      },
    },
  },
}
```

Credentials, in precedence order: plugin search key, `DEEPSEEK_API_KEY`, then
`models.providers.deepseek.apiKey`. The provider key is reused only while
`models.providers.deepseek.baseUrl` and every model `baseUrl` under it are unset
or on `https://api.deepseek.com` (any path); a key for another base URL is not
sent and does not enable auto-detection. Only `models.providers` routes count,
not routes only in an agent's `models.json`, and keys stored only in model auth
profiles are not reused. The plugin key and provider fallback accept
SecretRefs. With DeepSeek selected as the search provider, changing its search
key or SecretRef hot-applies without a plugin reload; plugin enablement and
explicit reloads still use normal lifecycle settlement.

With no explicit search provider, auto-detection tries DeepSeek after Parallel
(order 80), before configured endpoint providers. Set `provider: "deepseek"` to
prevent fallback to another service.

Search always calls `https://api.deepseek.com/v1/tools/search`; a chat proxy
base URL does not redirect it. When chat uses a proxy, store the proxy key in a
DeepSeek auth profile or in `models.providers.deepseek.apiKey` with
`auth: "api-key"` (otherwise auth profiles and `DEEPSEEK_API_KEY` win over the
config key), and give search a real DeepSeek key through the plugin key or
`DEEPSEEK_API_KEY`. A proxy that forwards a DeepSeek key also needs that key
set for search.

- `query`: 1–128 Unicode characters; longer queries are rejected, not
  truncated.
- `count`: 1–10, default `tools.web.search.maxResults` or 5.
- Put operators such as `site:`, `-site:`, `lang:`, `after:`, `before:`, and
  quoted phrases in `query`. Structured filter parameters return an error.
- Results: titles, URLs, model-oriented summaries (or short snippets),
  publication dates, site names. URLs and dates are validated and prose is
  wrapped as untrusted web content. Full page content is not fetched.

```javascript
await web_search({
  query: "OpenClaw site:github.com lang:en after:2026-10-01",
  count: 5,
});
```

Search uses the shared timeout and cache settings; the cache is keyed by query,
count, and credential. Errors are not cached or retried. DeepSeek limits each
account to 100 search and 25 fetch requests per second and charges $0.75 per
1,000 successful non-empty searches (empty and failed requests are free). See
[DeepSeek Search & Fetch](https://api-docs.deepseek.com/guides/search/).
`web_fetch` keeps its local extraction and configured fallbacks.
