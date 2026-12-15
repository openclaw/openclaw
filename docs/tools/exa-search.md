---
summary: "Exa AI search -- neural and keyword search with content extraction"
read_when:
  - You want to use Exa for web_search
  - You need an EXA_API_KEY
  - You want neural search or content extraction
title: "Exa search"
---

[Exa AI](https://exa.ai/) is a `web_search` provider with several [search modes](#search-modes). It can also
extract text, highlights, and summaries from the results.

## Install plugin

```bash
openclaw plugins install @openclaw/exa-plugin
```

Installation applies to a running Gateway automatically; otherwise it takes effect
on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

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

<ParamField path="category" type="'company' | 'people'">
Search company pages or people profiles. Both the Gateway and the Exa plugin must support category selection. [Exa](https://exa.ai/docs/reference/search)
marks this field as legacy and recommends describing the target in your query.
If you set a category, omit `freshness`, `date_after`, and `date_before`.
</ParamField>

<ParamField path="type" type="'auto' | 'neural' | 'fast' | 'deep' | 'deep-reasoning' | 'instant'">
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
</ParamField>

### People search

```javascript
await web_search({
  query: "VP Engineering at Series B fintech startups in London",
  category: "people",
});
```

After you switch providers, Code Mode and Tool Search remember the Exa categories
listed earlier in the session. If the new provider allows extra fields but
doesn't declare `category`, OpenClaw returns `unsupported_category` for those
values. Omit `category` for a general search or start a new session to use the
new provider's own arguments.

### Content extraction

Pass a `contents` object to control extracted content in results:

```javascript
await web_search({
  query: "transformer architecture explained",
  type: "neural",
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

| Mode             | Description                       |
| ---------------- | --------------------------------- |
| `auto`           | Exa picks the best mode (default) |
| `neural`         | Semantic/meaning-based search     |
| `fast`           | Quick keyword search              |
| `deep`           | Thorough deep search              |
| `deep-reasoning` | Deep search with reasoning        |
| `instant`        | Fastest results                   |

## Notes

Results are cached for 15 minutes. To change caching or the 30-second timeout for all `web_search` providers,
set `tools.web.search.cacheTtlMinutes` and `tools.web.search.timeoutSeconds`.

## Related

- [Web Search overview](/tools/web) -- all providers and auto-detection
- [Brave Search](/tools/brave-search) -- structured results with country/language filters
- [Perplexity Search](/tools/perplexity-search) -- structured results with domain filtering
