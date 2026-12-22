---
summary: "SearXNG web search -- self-hosted, key-free meta-search provider"
read_when:
  - You want a self-hosted web search provider
  - You want to use SearXNG for web_search
  - You need a privacy-focused or air-gapped search option
title: "SearXNG search"
---

[SearXNG](https://docs.searxng.org/) is an open-source search engine that you host yourself. It
combines results from Google, Bing, DuckDuckGo, and other sources. It needs no API key, and
your queries go only to your own instance and the engines it uses.

## Setup

<Steps>
  <Step title="Install the plugin">
    ```bash
    openclaw plugins install @openclaw/searxng-plugin
    ```

    Installation applies to a running Gateway automatically; otherwise it takes effect
    on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

  </Step>
  <Step title="Run a SearXNG instance">
    ```bash
    docker run -d -p 8888:8080 searxng/searxng
    ```

    Or use an existing SearXNG instance. Enable the `json` format under `search.formats` in
    its `settings.yml`. OpenClaw needs it.

  </Step>
  <Step title="Configure">
    ```bash
    openclaw configure --section web
    # Select "searxng" as the provider
    ```

    Or set `SEARXNG_BASE_URL` in the Gateway environment.

  </Step>
</Steps>

## Config

```json5
{
  tools: {
    web: {
      search: {
        provider: "searxng",
      },
    },
  },
}
```

`tools.web.search.maxResults` sets the default result count, and
`tools.web.search.timeoutSeconds` sets the timeout.

Settings for your SearXNG instance:

```json5
{
  plugins: {
    entries: {
      searxng: {
        config: {
          webSearch: {
            baseUrl: "http://localhost:8888",
            categories: "general,news", // optional
            language: "en", // optional
          },
        },
      },
    },
  },
}
```

## Environment variable

`SEARXNG_BASE_URL` applies only when `baseUrl` is not set. If no search provider is selected,
OpenClaw can pick SearXNG automatically once it has a base URL.

## Plugin config reference

| Field        | Default   | Description                                                        |
| ------------ | --------- | ------------------------------------------------------------------ |
| `baseUrl`    | required  | URL of your SearXNG instance. Also accepts a SecretRef.            |
| `categories` | `general` | Comma-separated categories such as `general`, `news`, or `science` |
| `language`   | unset     | Language code for results such as `en`, `de`, or `fr`              |

A `web_search` call also accepts `count` (1-10 results), `categories`, and `language`.

## Notes

- `http://` base URLs work only for private or loopback hosts. Public hosts need `https://`.
- If a search in another category returns nothing, OpenClaw tries once more with `general`.
- If SearXNG returns no results because its engines are blocked or rate-limited, the search
  fails with an error that names them.
- Image results include `img_src` when SearXNG provides a direct image URL.
- The plugin needs OpenClaw `2026.6.9` or later.

## Related

- [Web Search overview](/tools/web) -- all providers and auto-detection
- [DuckDuckGo Search](/tools/duckduckgo-search) -- another key-free provider
- [Brave Search](/tools/brave-search) -- structured results with free tier
