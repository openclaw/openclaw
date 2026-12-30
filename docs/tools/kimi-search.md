---
summary: "Kimi web search via Moonshot web search"
read_when:
  - You want to use Kimi for web_search
  - You need a KIMI_API_KEY or MOONSHOT_API_KEY
title: "Kimi search"
---

Kimi is a `web_search` provider backed by Moonshot. It returns a list of results with
titles, URLs, and descriptions, not an AI-written answer.

## Setup

The `moonshot` plugin does not ship with OpenClaw, so install it first.

<Steps>
  <Step title="Install the plugin">
    ```bash
    openclaw plugins install @openclaw/moonshot-provider
    ```

    Installation applies to a running Gateway automatically; otherwise it takes effect
    on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

  </Step>
  <Step title="Create a key">
    Get an API key from [Moonshot AI](https://platform.moonshot.cn/).
  </Step>
  <Step title="Store the key">
    Set `KIMI_API_KEY` or `MOONSHOT_API_KEY` in the Gateway environment (for a
    gateway install, add it to `~/.openclaw/.env`), or configure via:

    ```bash
    openclaw configure --section web
    ```

  </Step>
</Steps>

Choosing **Kimi** during `openclaw onboard` or `openclaw configure --section web`
also prompts for the Moonshot API region: `https://api.moonshot.ai/v1` or
`https://api.moonshot.cn/v1`.

## Config

```json5
{
  plugins: {
    entries: {
      moonshot: {
        config: {
          webSearch: {
            apiKey: "sk-...", // optional if KIMI_API_KEY or MOONSHOT_API_KEY is set
            baseUrl: "https://api.moonshot.ai/v1",
          },
        },
      },
    },
  },
  tools: {
    web: {
      search: {
        provider: "kimi",
      },
    },
  },
}
```

When `tools.web.search.provider` is omitted, OpenClaw picks a provider from the
available API keys. Set it to `kimi` if you have several search credentials.

If Kimi's `baseUrl` is unset, OpenClaw uses the China host when
`models.providers.moonshot.baseUrl` is `https://api.moonshot.cn/v1`, and
`https://api.moonshot.ai/v1` otherwise. `.cn` keys fail with HTTP 401 on the
international host.

`plugins.entries.moonshot.config.webSearch.model` is deprecated and ignored, so you can
remove it. If your config still has a `tools.web.search.kimi` block, run
`openclaw doctor --fix` to move it into the plugin config.

<a id="grounding-requirement" />

## Search results

Each result has `title`, `url`, `description`, `siteName`, and `published` when
available. Searches are billed at Moonshot's
[web-search pricing](https://platform.kimi.ai/docs/pricing/websearch), not the price of
your chat model.

## Tool parameters

| Parameter                                                       | Supported                            |
| --------------------------------------------------------------- | ------------------------------------ |
| `query`                                                         | Yes                                  |
| `count`                                                         | Number of results (1–10, default: 5) |
| `country`, `language`, `freshness`, `date_after`, `date_before` | No                                   |

When `count` is omitted, `tools.web.search.maxResults` applies.

## Related

- [Web Search overview](/tools/web) - all providers and auto-detection
- [Moonshot AI](/providers/moonshot) - Moonshot model + Kimi Coding provider docs
- [Gemini Search](/tools/gemini-search) - AI-synthesized answers via Google grounding
- [Grok Search](/tools/grok-search) - AI-synthesized answers via xAI grounding
