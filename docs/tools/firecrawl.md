---
summary: "Firecrawl search, scrape, and web_fetch fallback"
read_when:
  - You want Firecrawl-backed web extraction
  - You want keyless Firecrawl Search (Free) or keyless web_fetch
  - You need a Firecrawl API key for search or higher limits
  - You want Firecrawl as a web_search provider
  - You want anti-bot extraction for web_fetch
title: "Firecrawl"
---

OpenClaw can use [Firecrawl](https://www.firecrawl.dev/) in three ways:

- as the `web_search` provider
- as explicit plugin tools: `firecrawl_search` and `firecrawl_scrape`
- as a fallback extractor for `web_fetch`

Firecrawl is a hosted service. It helps with sites that need JavaScript or that block simple requests.

For structured data such as company filings or court records, see [Firecrawl Alexandria](https://alexandria.firecrawl.dev/). It uses the same Firecrawl API key but is separate from the OpenClaw plugin.

## Install plugin

```bash
openclaw plugins install @openclaw/firecrawl-plugin
```

Installation applies to a running Gateway automatically; otherwise it takes effect
on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

## Keyless access and API keys

| Feature                                         | API key                                                                     |
| ----------------------------------------------- | --------------------------------------------------------------------------- |
| **Firecrawl Search** (`firecrawl`)              | Required for keyed search.                                                  |
| **Firecrawl Search (Free)** (`firecrawl-free`)  | Not needed. Searches use Firecrawl's free tier.                             |
| `web_fetch` fallback                            | Optional, for higher limits. Set `tools.web.fetch.provider` to `firecrawl`. |
| `firecrawl_search` and `firecrawl_scrape` tools | Required.                                                                   |

Get a key from the [Firecrawl dashboard](https://www.firecrawl.dev/app/api-keys). Set `FIRECRAWL_API_KEY` in the
Gateway environment, or add it to the config.

## Configure Firecrawl search

```json5
{
  tools: {
    web: {
      search: {
        provider: "firecrawl",
      },
    },
  },
  plugins: {
    entries: {
      firecrawl: {
        enabled: true,
        config: {
          webSearch: {
            apiKey: "FIRECRAWL_API_KEY_HERE",
            baseUrl: "https://api.firecrawl.dev",
          },
        },
      },
    },
  },
}
```

Notes:

- You can also choose Firecrawl in onboarding or with `openclaw configure --section web`.
- For the free tier, set `provider: "firecrawl-free"`.
- `web_search` with Firecrawl supports `query` and `count`. For more options, use `firecrawl_search`.
- Searches time out after 30 seconds. `firecrawl_search` accepts `timeoutSeconds` per call.
- Results are cached for 15 minutes. Set `tools.web.search.cacheTtlMinutes` to change this, or to `0` to turn
  the cache off. Firecrawl's own cache is separate.
- Search uses the `webSearch` key and base URL, and fetch uses `webFetch`. If one block has neither, it uses the
  other block. If it has only one of the two, the missing value comes from the environment or the default.

## Configure Firecrawl web_fetch fallback

```json5
{
  tools: {
    web: {
      fetch: {
        provider: "firecrawl",
      },
    },
  },
  plugins: {
    entries: {
      firecrawl: {
        enabled: true,
        config: {
          webFetch: {
            baseUrl: "https://api.firecrawl.dev",
            onlyMainContent: true,
            maxAgeMs: 172800000,
            timeoutSeconds: 60,
          },
        },
      },
    },
  },
}
```

| Key under `webFetch` | Default                     | Description                                 |
| -------------------- | --------------------------- | ------------------------------------------- |
| `apiKey`             | unset                       | Falls back to `FIRECRAWL_API_KEY`           |
| `baseUrl`            | `https://api.firecrawl.dev` | Falls back to `FIRECRAWL_BASE_URL`          |
| `onlyMainContent`    | `true`                      | Leave out navigation and similar page parts |
| `maxAgeMs`           | `172800000` (2 days)        | Maximum age of a cached page                |
| `timeoutSeconds`     | `60`                        | Request timeout                             |

`firecrawl_scrape` needs an API key, but Firecrawl does not need to be the built-in `web_fetch` provider. If you configured only a `webSearch` connection with a file-backed key, standalone scrape uses that key with the same endpoint after you clear or change the fetch provider. No second connection is needed. Clearing the slot does not start an otherwise unused executable credential provider; for a standalone scrape connection that uses an executable SecretRef, configure the key and its endpoint under `webFetch`. The tool rejects private, loopback, metadata, and non-HTTP(S) addresses.

`openclaw doctor --fix` migrates the old `tools.web.fetch.firecrawl.*` and `tools.web.search.firecrawl.*` config to the corresponding Firecrawl plugin blocks. Existing plugin settings win. The old `tools.web.fetch.firecrawl.enabled: false` switch is removed; to keep the whole plugin off, set `plugins.entries.firecrawl.enabled: false`.

### Self-hosted Firecrawl

If you run Firecrawl yourself, set `webSearch.baseUrl`, `webFetch.baseUrl`, or `FIRECRAWL_BASE_URL`. The address must be private: loopback, a private network, `.local`, `.internal`, or `.localhost`. `http://` is allowed for these. Other public hosts are rejected, so that your API key is not sent to them.

## Firecrawl plugin tools

### `firecrawl_search`

Search with Firecrawl's own options. Requires an API key.

Parameters:

- `query`
- `count` (1-100)
- `sources`
- `categories`
- `includeDomains` / `excludeDomains` (hostnames only; mutually exclusive)
- `tbs` (time filter, for example `qdr:d`, `qdr:w`, `sbd:1`)
- `location` and `country` (geo-targeting)
- `scrapeResults`
- `timeoutSeconds`

### `firecrawl_scrape`

Read a page that needs JavaScript or that blocks `web_fetch`. Requires an API key.

Parameters:

- `url`
- `extractMode`
- `maxChars`
- `onlyMainContent`
- `maxAgeMs`
- `proxy`
- `storeInCache`
- `timeoutSeconds`

## Stealth / bot circumvention

The `proxy` parameter of `firecrawl_scrape` can be `basic`, `stealth`, or `auto`. `auto` is the default, also for
the `web_fetch` fallback. It retries with a stealth proxy if the basic attempt fails, which can use more
credits. Searches have no `proxy` option. `storeInCache` is `true` by default.

## How `web_fetch` uses Firecrawl

`web_fetch` extraction order:

1. Readability (local)
2. Selected fetch provider, if any
3. Basic HTML cleanup (last fallback)

You can use Firecrawl for fetch with any search provider. Choosing Firecrawl for search does not select it for fetch. See [fetch provider selection](/tools/web-fetch#provider-selection).

## Related

- [Web Search overview](/tools/web) -- all providers and auto-detection
- [Web Fetch](/tools/web-fetch) -- web_fetch tool with Firecrawl fallback
- [Tavily](/tools/tavily) -- search + extract tools
