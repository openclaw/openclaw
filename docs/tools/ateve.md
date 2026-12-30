---
summary: "Use Ateve for web search without an account or with an optional API key"
read_when:
  - You want to search the web with Ateve
  - You want to filter search results by domain or freshness
title: "Ateve"
---

[Ateve](https://ateve.ai/) provides ranked results with titles, URLs, and snippets through
`web_search`. The Ateve team maintains the [community plugin on ClawHub](https://clawhub.ai/zoe-ateve/plugins/ateve).

## Search without a key

Review the plugin on ClawHub, install it, and select `ateve` as your web search provider.
The second command replaces your current provider selection.

```bash
openclaw plugins install @zoe-ateve/openclaw-ateve-search --accept-capabilities
openclaw config set tools.web.search.provider ateve
```

With no Ateve key configured, the plugin sends your query and search options to
Ateve's hosted MCP service. Anonymous searches are rate-limited by public IP address.

Run `openclaw infer web providers` to check your selection without sending a search.
In the `search` list, look for `ateve` with `available: true` and `selected: true`.
Without an API key, `configured` can be `false` even when search works.

Start a new chat and ask your agent to search for two pages about Python on
`docs.python.org`.

## Use an API key

For higher limits, set `ATEVE_API_KEY` in the Gateway environment. Keep the same
`ateve` provider selected. The plugin then sends searches to the Ateve API.

## Filter results

Use `include_domains` to restrict results to specific sites or `exclude_domains` to
omit sites. Set `freshness` to `day`, `week`, `month`, or `year` to limit the time range.

See [Web search](/tools/web) for provider selection and shared search options.
