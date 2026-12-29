---
summary: "DuckDuckGo web search -- key-free provider (experimental, HTML-based)"
read_when:
  - You want a web search provider that requires no API key
  - You want to use DuckDuckGo for web_search
  - You want an explicitly selected key-free search provider
title: "DuckDuckGo search"
---

DuckDuckGo is a **key-free** `web_search` provider. You do not need an API key or account.

<Warning>
  This integration is **experimental and unofficial**. It reads DuckDuckGo's HTML search pages, not an API. It can break when the pages change, and DuckDuckGo may block requests or show a CAPTCHA under heavy use. For production, use [Brave Search](/tools/brave-search) or another provider with an API.
</Warning>

## Setup

OpenClaw never selects DuckDuckGo automatically. Install and select it yourself:

<Steps>
  <Step title="Install the plugin">
    ```bash
    openclaw plugins install @openclaw/duckduckgo-plugin
    ```

    Installation applies to a running Gateway automatically; otherwise it takes effect
    on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

  </Step>
  <Step title="Configure">
    ```bash
    openclaw configure --section web
    # Select "duckduckgo" as the provider
    ```
  </Step>
</Steps>

## Config

Set the provider directly in config:

```json5
{
  tools: {
    web: {
      search: {
        provider: "duckduckgo",
      },
    },
  },
}
```

Optional plugin-level settings for region and SafeSearch:

```json5
{
  plugins: {
    entries: {
      duckduckgo: {
        config: {
          webSearch: {
            region: "us-en", // DuckDuckGo region code
            safeSearch: "moderate", // "strict", "moderate", or "off"
          },
        },
      },
    },
  },
}
```

<a id="notes" />

## Tool parameters

<ParamField path="query" type="string" required>
Search query.
</ParamField>

<ParamField path="count" type="number" default="5">
Results to return (1-10).
</ParamField>

<ParamField path="region" type="string">
DuckDuckGo region code (e.g. `us-en`, `uk-en`, `de-de`).
</ParamField>

<ParamField path="safeSearch" type="'strict' | 'moderate' | 'off'" default="moderate">
SafeSearch level.
</ParamField>

`region` and `safeSearch` override the plugin config for that query.

## Related

- [Web Search overview](/tools/web) -- all providers and auto-detection
- [Brave Search](/tools/brave-search) -- structured results with free tier
- [Exa Search](/tools/exa-search) -- neural search with content extraction
