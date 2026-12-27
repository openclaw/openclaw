---
summary: "Tavily search and extract tools, and web_fetch fallback"
read_when:
  - You want Tavily-backed web search
  - You need a Tavily API key
  - You want Tavily as a web_search provider
  - You want Tavily to read pages web_fetch cannot
  - You want content extraction from URLs
title: "Tavily"
---

[Tavily](https://tavily.com) is a search API for AI applications. OpenClaw uses it in three ways:

- as the `web_search` provider for the generic search tool
- as a fallback for [`web_fetch`](/tools/web-fetch) when it cannot read a page itself
- as explicit plugin tools: `tavily_search` and `tavily_extract`

| Property  | Value                                                                                         |
| --------- | --------------------------------------------------------------------------------------------- |
| Plugin id | `tavily`                                                                                      |
| Package   | `@openclaw/tavily-plugin`                                                                     |
| Auth      | `TAVILY_API_KEY` env var or config `apiKey`                                                   |
| Base URL  | `https://api.tavily.com` (default); `TAVILY_BASE_URL` env var or config `baseUrl` to override |
| Timeouts  | 30s search, 60s extract (default)                                                             |
| Tools     | `tavily_search`, `tavily_extract`                                                             |

## Getting started

<Steps>
  <Step title="Install the plugin">
    ```bash
    openclaw plugins install @openclaw/tavily-plugin
    ```
  </Step>
  <Step title="Get an API key">
    Create a Tavily account at [tavily.com](https://tavily.com), then generate an API key in the dashboard.
  </Step>
  <Step title="Configure the plugin and provider">
    ```json5
    {
      plugins: {
        entries: {
          tavily: {
            enabled: true,
            config: {
              webSearch: {
                apiKey: "tvly-...", // optional if TAVILY_API_KEY is set
                baseUrl: "https://api.tavily.com",
              },
            },
          },
        },
      },
      tools: {
        web: {
          search: {
            provider: "tavily",
          },
        },
      },
    }
    ```
  </Step>
  <Step title="Verify search runs">
    Trigger a `web_search` from any agent, or call `tavily_search` directly.
  </Step>
</Steps>

<Tip>
Choosing Tavily in onboarding or `openclaw configure --section web` installs and enables the official Tavily plugin when needed.
</Tip>

## Use Tavily for web_fetch

`web_fetch` reads a page itself first. When that fails, for example because the site
blocks it or the page needs JavaScript, it can ask Tavily to read the page instead.
This uses the same API key as search and Tavily's `advanced` extraction, which
Tavily bills at a higher rate than `basic`.

If you have a Tavily API key and no other fetch provider is ready, OpenClaw uses
Tavily automatically. To choose it explicitly:

```bash
openclaw config set tools.web.fetch.provider tavily
```

To keep `web_fetch` from using Tavily, select another provider. Run
`openclaw infer web providers` to see which fetch providers are ready.

## Tool reference

### `tavily_search`

Use this when you want Tavily-specific search controls instead of generic `web_search`.

| Parameter         | Type         | Constraints / default                  | Description                                   |
| ----------------- | ------------ | -------------------------------------- | --------------------------------------------- |
| `query`           | string       | required                               | Search query string.                          |
| `search_depth`    | enum         | `basic` (default), `advanced`          | `advanced` is slower but higher relevance.    |
| `topic`           | enum         | `general` (default), `news`, `finance` | Filter by topic family.                       |
| `max_results`     | integer      | 1-20, default `5`                      | Number of results.                            |
| `include_answer`  | boolean      | default `false`                        | Include a Tavily AI-generated answer summary. |
| `time_range`      | enum         | `day`, `week`, `month`, `year`         | Filter results by recency.                    |
| `include_domains` | string array | (none)                                 | Only include results from these domains.      |
| `exclude_domains` | string array | (none)                                 | Exclude results from these domains.           |

For publication dates, use `topic: "news"`. Results include `published` only when Tavily
supplies a date. `time_range` does not prove a publication date.

### `tavily_extract`

Use this to extract clean content from one or more URLs, including JavaScript-rendered pages.

| Parameter           | Type         | Constraints / default         | Description                                                             |
| ------------------- | ------------ | ----------------------------- | ----------------------------------------------------------------------- |
| `urls`              | string array | required, 1-20                | URLs to extract content from.                                           |
| `query`             | string       | (optional)                    | Rerank extracted chunks by relevance to this query.                     |
| `extract_depth`     | enum         | `basic` (default), `advanced` | Try `basic` first. Use `advanced` for JS-heavy pages or dynamic tables. |
| `chunks_per_source` | integer      | 1-5; **requires `query`**     | Chunks returned per URL. Errors if set without `query`.                 |
| `include_images`    | boolean      | default `false`               | Include image URLs in results.                                          |

<Tip>
Batch larger URL lists into multiple `tavily_extract` calls (max 20 per request). Use `query` plus `chunks_per_source` to get only relevant content instead of full pages.
</Tip>

## Choosing the right tool

| Need                                 | Tool             |
| ------------------------------------ | ---------------- |
| Quick web search, no special options | `web_search`     |
| Search with depth, topic, AI answers | `tavily_search`  |
| Read one page                        | `web_fetch`      |
| Extract content from specific URLs   | `tavily_extract` |

<Note>
The generic `web_search` tool with Tavily as provider supports `query` and `count` (up to 20 results). For Tavily-specific controls (`search_depth`, `topic`, `include_answer`, domain filters, time range), use `tavily_search` instead.
</Note>

## Advanced configuration

`tools.web.search.cacheTtlMinutes` (default: 15) controls the local result cache for
`web_search` and `tavily_search`. Set it to `0` to turn the cache off. It does not
affect `tavily_extract`.

<AccordionGroup>
  <Accordion title="API key resolution order">
    The Tavily client looks up its API key in this order:

    1. `plugins.entries.tavily.config.webSearch.apiKey` (resolved through SecretRefs).
    2. `TAVILY_API_KEY` from the gateway environment.

    `tavily_search` and `tavily_extract` both raise a setup error if neither is present.
    The `web_fetch` fallback uses the same key.

  </Accordion>

  <Accordion title="Custom base URL">
    To use a proxy in front of Tavily, set `plugins.entries.tavily.config.webSearch.baseUrl` or `TAVILY_BASE_URL`. Config takes priority. A private, internal, or loopback host is allowed when you enter it directly. Cloud-metadata addresses are always refused, and so are hostnames that resolve to a loopback, link-local, or cloud-metadata address.

    An invalid URL fails; it does not fall back to hosted Tavily.

  </Accordion>
</AccordionGroup>

## Related

<CardGroup cols={2}>
  <Card title="Web Search overview" href="/tools/web" icon="magnifying-glass">
    All providers and auto-detection rules.
  </Card>
  <Card title="Firecrawl" href="/tools/firecrawl" icon="fire">
    Search plus scraping with content extraction.
  </Card>
  <Card title="Exa Search" href="/tools/exa-search" icon="binoculars">
    Neural search with content extraction.
  </Card>
  <Card title="Configuration" href="/gateway/configuration" icon="gear">
    Full config schema for plugin entries and tool routing.
  </Card>
</CardGroup>
