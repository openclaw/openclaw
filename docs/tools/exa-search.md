---
summary: "Exa web search with query-relevant highlights"
read_when:
  - You want to use Exa for web_search
  - You need an EXA_API_KEY
  - You want search highlights or content extraction
title: "Exa search"
---

[Exa](https://exa.ai/) provides agent-optimized search with query-relevant
highlights. The [Exa Search API](https://exa.ai/docs/reference/search) also
supports people and company search.
Choose a [search mode](#search-modes) and extract text, highlights, or summaries.

## Install plugin

```bash
openclaw plugins install @openclaw/exa-plugin
```

Installation applies to a running Gateway automatically; otherwise it takes effect
on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

## Use Exa without an API key

If you have an older Exa plugin, [update it](/plugins/manage-plugins#update-plugins)
before selecting `exa-free`. Otherwise, `openclaw configure --section web` may
only offer the version that requires an API key.

To use Exa without a key, select `exa-free` as your search provider.

```bash
openclaw config set tools.web.search.provider exa-free
```

`exa-free` supports `query` and `count` for general web search. It uses Exa's
hosted free tier, which has rate limits and requires direct IPv4 access from
the gateway. Select `exa` with an API key to use the Search API.
See [Exa MCP troubleshooting](https://exa.ai/docs/get-started/exa-mcp#troubleshooting).

## Get an API key

<Steps>
  <Step title="Create an account">
    Sign up at [exa.ai](https://exa.ai/) and generate an API key from your
    dashboard.
  </Step>
  <Step title="Store the key">
    Set `EXA_API_KEY` in the Gateway environment, or configure via:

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
      exa: {
        config: {
          webSearch: {
            apiKey: "exa-...", // optional if EXA_API_KEY is set
            baseUrl: "https://api.exa.ai", // optional; OpenClaw appends /search
          },
        },
      },
    },
  },
  tools: {
    web: {
      search: {
        provider: "exa",
      },
    },
  },
}
```

You can set `EXA_API_KEY` in the Gateway environment instead of `apiKey`, for example in
`~/.openclaw/.env`. See [Env vars](/help/faq#env-vars-and-env-loading).

## Base URL override

Set `plugins.entries.exa.config.webSearch.baseUrl` to use a compatible proxy or another endpoint. OpenClaw
adds `https://` and `/search` if they are missing.

## Tool parameters

<ParamField path="query" type="string" required>
Search query.
</ParamField>

<ParamField path="count" type="number" default="5">
Results to return (1-100, subject to Exa search-type limits).
</ParamField>

<ParamField path="type" type="'auto' | 'lite' | 'deep-lite' | 'deep' | 'neural' | 'fast' | 'instant' | 'deep-reasoning'" default="auto">
Search mode.
</ParamField>

<ParamField path="freshness" type="'day' | 'week' | 'month' | 'year'">
Time filter. Cannot be combined with `date_after`/`date_before`.
</ParamField>

<ParamField path="date_after" type="string">
Results after this date (`YYYY-MM-DD`).
</ParamField>

<ParamField path="date_before" type="string">
Results before this date (`YYYY-MM-DD`).
</ParamField>

<ParamField path="contents" type="object">
Content extraction options (see below).
Omit `contents.summary` when using `lite`.
</ParamField>

### Content extraction

Pass a `contents` object to control extracted content in results:

```javascript
await web_search({
  query: "transformer architecture explained",
  type: "auto",
  contents: {
    text: true, // full page text
    highlights: { numSentences: 3 }, // key sentences
    summary: true, // AI summary
  },
});
```

| Contents option | Type                                                                  | Description            |
| --------------- | --------------------------------------------------------------------- | ---------------------- |
| `text`          | `boolean \| { maxCharacters }`                                        | Extract full page text |
| `highlights`    | `boolean \| { maxCharacters, query, numSentences, highlightsPerUrl }` | Extract key sentences  |
| `summary`       | `boolean \| { query }`                                                | AI-generated summary   |

Without `contents`, results include highlights.

### Search modes

| Mode        | Description                                                  |
| ----------- | ------------------------------------------------------------ |
| `auto`      | Balances quality and speed (default)                         |
| `lite`      | Low-latency search with text and highlights from Exa's index |
| `deep-lite` | Lightweight research with synthesized results                |
| `deep`      | Multi-step research with synthesis                           |

OpenClaw still forwards explicit requests for the legacy modes `neural`, `fast`,
`instant`, and `deep-reasoning` to compatible endpoints.

## Notes

Results are cached for 15 minutes. To change caching or the 30-second timeout for all `web_search` providers,
set `tools.web.search.cacheTtlMinutes` and `tools.web.search.timeoutSeconds`.

## Related

- [Web Search overview](/tools/web) -- all providers and auto-detection
- [Brave Search](/tools/brave-search) -- structured results with country/language filters
- [Perplexity Search](/tools/perplexity-search) -- structured results with domain filtering
