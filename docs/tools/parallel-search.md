---
summary: "Parallel Search and web-grounded typed Decisions"
read_when:
  - You want web search without an API key
  - You want Parallel's paid Search API
  - You want web-grounded typed Decisions
  - You want dense excerpts ranked for LLM context efficiency
title: "Parallel search"
---

The Parallel plugin provides two [Parallel](https://parallel.ai/) `web_search`
providers. Both return ranked text excerpts:

| Provider               | id              | Auth                                                                                       |
| ---------------------- | --------------- | ------------------------------------------------------------------------------------------ |
| Parallel Search (Free) | `parallel-free` | None -- Parallel's free [Search MCP](https://docs.parallel.ai/integrations/mcp/search-mcp) |
| Parallel Search        | `parallel`      | `PARALLEL_API_KEY` -- paid Search API, higher rate limits and objective tuning             |

Paid Parallel can be auto-detected from its API key. To use the free provider, set
`tools.web.search.provider` to `parallel-free`.

<Note>
  Official OpenAI Responses models use OpenAI's own web search unless you select another
  provider. Set `tools.web.search.provider` to `parallel-free` or `parallel` to use
  Parallel with them. See [Web Search overview](/tools/web).
</Note>

## Install plugin

```bash
openclaw plugins install @openclaw/parallel-plugin
```

Installation applies to a running Gateway automatically; otherwise it takes effect
on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

## API key (paid provider)

The paid `parallel` provider needs an API key. `parallel-free` does not.

<Steps>
  <Step title="Create an account">
    Sign up at [platform.parallel.ai](https://platform.parallel.ai) and
    generate an API key from your dashboard.
  </Step>
  <Step title="Store the key">
    Set `PARALLEL_API_KEY` in the Gateway environment, or configure via:

    ```bash
    openclaw configure --section web
    ```

  </Step>
</Steps>

## Config

```json5
{
  plugins: {
    entries: {
      parallel: {
        config: {
          webSearch: {
            apiKey: "par-...", // optional if PARALLEL_API_KEY is set
            baseUrl: "https://api.parallel.ai", // optional; OpenClaw appends /v1/search
          },
        },
      },
    },
  },
  tools: {
    web: {
      search: {
        // "parallel-free" for the free Search MCP, or "parallel" for the
        // paid API-backed provider shown here.
        provider: "parallel",
      },
    },
  },
}
```

**Environment alternative:** set `PARALLEL_API_KEY` in the Gateway
environment. For a gateway install, put it in `~/.openclaw/.env`.

## Base URL override

Set `plugins.entries.parallel.config.webSearch.baseUrl` to route paid requests through a
proxy or another compatible endpoint. OpenClaw adds `/v1/search` unless the path already
ends there. `parallel-free` always uses `https://search.parallel.ai/mcp`.

## Tool parameters

Both providers take a goal in plain language plus a few short keyword queries.

<ParamField path="objective" type="string" required>
Natural-language description of the underlying question or goal (max 5000
chars). Should be self-contained.
</ParamField>

<ParamField path="search_queries" type="string[]" required>
Concise keyword search queries, 3-6 words each (1-5 entries, max 200 chars
each). Provide 2-3 diverse queries for best results.
</ParamField>

<ParamField path="count" type="number">
Results to return (1-40). Defaults to `tools.web.search.maxResults`, or 5 if unset.
</ParamField>

<ParamField path="session_id" type="string">
Session id from a previous result's `sessionId`. Pass it on follow-up searches in the same
task to improve results. Max 1000 chars on `parallel`, 100 on `parallel-free`.
</ParamField>

<ParamField path="client_model" type="string">
Exact slug of the model making the call (e.g. `claude-opus-4-7`, `gpt-6-astra`), max 100
chars. Parallel uses it to tune the results.
</ParamField>

<a id="notes" />

Each result has an `excerpts` array, also joined into `description`. Results are cached
for 15 minutes by default (`cacheTtlMinutes`).

## Decisions

The plugin also provides Parallel's web-grounded Decisions API, for boolean, choice, and
score questions. It works only with the `decision_evaluate` tool, not as a chat model.

1. Enable the plugin.
2. Set `PARALLEL_API_KEY`, or use `/login parallel`.
3. Select `parallel/decisions-fast` for `decision_evaluate`, with `contractVersion: 2`.

To use an OpenRouter credential instead, select `openrouter/parallel/decisions-fast`.

<Warning>
Parallel searches the web for these requests. Do not use this route for data you do not
want to send to a web-search provider.
</Warning>

| Limit                 | Value                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------- |
| Questions per request | 100                                                                                     |
| State plus question   | 32,000 estimated tokens                                                                 |
| Rendered question     | 5,000 characters                                                                        |
| Choices               | 2-255 options                                                                           |
| Scores                | 2-10 levels                                                                             |
| Not supported         | Images, list state, sort, tags, and box questions, and generation or reasoning controls |

If Parallel refuses a question, that question returns an error, not a false or zero answer.
Citations apply to the whole request, not to each answer. Billing is per request. See the
[Decisions reference](https://docs.parallel.ai/api-reference/decisions/decisions) and
[pricing](https://docs.parallel.ai/getting-started/pricing).

## Related

- [Web Search overview](/tools/web) -- all providers and auto-detection
- [Exa search](/tools/exa-search) -- neural search with content extraction
- [Perplexity Search](/tools/perplexity-search) -- structured results with domain filtering
