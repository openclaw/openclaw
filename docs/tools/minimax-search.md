---
summary: "MiniMax Search via the Token Plan search API"
read_when:
  - You want to use MiniMax for web_search
  - You need a MiniMax Token Plan key or OAuth token
  - You want MiniMax CN/global search host guidance
title: "MiniMax search"
---

MiniMax is a `web_search` provider that uses the MiniMax Token Plan search API. It
returns titles, URLs, snippets, and related queries.

## Get a Token Plan credential

<Steps>
  <Step title="Create a key">
    Create or copy a MiniMax Token Plan key from
    [MiniMax Platform](https://platform.minimax.io/user-center/basic-information/interface-key).
    OAuth setups can reuse `MINIMAX_OAUTH_TOKEN` instead.
  </Step>
  <Step title="Store the key">
    Set `MINIMAX_CODE_PLAN_KEY` in the Gateway environment, or configure via:

    ```bash
    openclaw configure --section web
    ```

  </Step>
</Steps>

OpenClaw checks these environment variables in order: `MINIMAX_CODE_PLAN_KEY`,
`MINIMAX_CODING_API_KEY`, `MINIMAX_OAUTH_TOKEN`, `MINIMAX_API_KEY`. For a gateway
install, put them in `~/.openclaw/.env`. The search API may not accept an ordinary
MiniMax model API key, so use a Token Plan credential.

## Config

```json5
{
  plugins: {
    entries: {
      minimax: {
        config: {
          webSearch: {
            apiKey: "sk-cp-...", // optional if a MiniMax Token Plan env var is set
            region: "global", // or "cn"
          },
        },
      },
    },
  },
  tools: {
    web: {
      search: {
        provider: "minimax",
      },
    },
  },
}
```

## Region selection

MiniMax Search uses these endpoints:

- Global: `https://api.minimax.io/v1/coding_plan/search`
- CN: `https://api.minimaxi.com/v1/coding_plan/search`

OpenClaw recognizes `api.minimax.cn`, `minimaxi.com`, and subdomains of
`minimaxi.com` as CN hosts. It picks the region in this order:

1. `plugins.entries.minimax.config.webSearch.region`, when set.
2. CN, when `MINIMAX_API_HOST` points to a CN host.
3. CN, when `models.providers.minimax.baseUrl` or
   `models.providers.minimax-portal.baseUrl` points to a CN host.
4. Global.

The search provider id is always `minimax`, also when you signed in with OAuth
(`minimax-portal`).

## Supported parameters

| Parameter | Type    | Constraints     | Description                                                                 |
| --------- | ------- | --------------- | --------------------------------------------------------------------------- |
| `query`   | string  | required        | Search query string.                                                        |
| `count`   | integer | 1-10, default 5 | Number of results to return. OpenClaw trims the returned list to this size. |

Filters are not supported.

## Related

- [Web Search overview](/tools/web) -- all providers and auto-detection
- [MiniMax](/providers/minimax) -- model, image, speech, and auth setup
