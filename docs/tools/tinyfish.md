---
summary: "Use TinyFish for keyless web search or API-key search and page fetching"
read_when:
  - You want to use TinyFish Search without an account
  - You want to use a TinyFish API key for search or fetch
title: "TinyFish"
---

[TinyFish](https://tinyfish.ai) provides ranked results with titles, URLs, and snippets through OpenClaw's `web_search` tool. You can search without an account, or use an API key for higher limits and [page fetching](/tools/web-fetch).

## Search without a key

Ask your agent to **install TinyFish** and click **Install** on the official `@tiny-fish` chat card. Without a key, the install selects `tinyfish-free` for search and leaves fetch unchanged. With `TINYFISH_API_KEY` already set, it selects `tinyfish` for both search and fetch. The card can replace existing selections for enabled tools; the agent names the previous providers so you can switch back.

To install the plugin (`@tiny-fish/openclaw-plugin`) and select free search from the CLI:

```bash
openclaw plugins install tinyfish
openclaw config set tools.web.search.provider tinyfish-free
```

Ask your agent to search the web. The `tinyfish-free` provider is shared and rate-limited. It supports search only: there is no keyless TinyFish fetch provider.

## Use an API key

Create a [TinyFish API key](https://agent.tinyfish.ai/api-keys) and set `TINYFISH_API_KEY` in the Gateway environment. Switch the search provider to `tinyfish` to use the key; if you leave it on `tinyfish-free`, search still uses the shared service.

```bash
openclaw config set tools.web.search.provider tinyfish
```

TinyFish fetch requires an API key even when you use free search. To use TinyFish for fetch without changing your search provider:

```bash
openclaw config set tools.web.fetch.provider tinyfish
```

To check which providers are available without sending a search or fetch request, run `openclaw infer web providers`.

## Search options

Both search providers accept `count` from 1 to 10 (default 5 unless you set `tools.web.search.maxResults`). Narrow results by country, language, or domain. For time filters, use either `freshness` or a date range (`date_after`, `date_before`), not both.

See the [web search guide](/tools/web) for shared search arguments and the [TinyFish plugin documentation](https://github.com/tinyfish-io/tinyfish-web-agent-integrations/tree/main/openclaw) for TinyFish's web agent and other tools.
