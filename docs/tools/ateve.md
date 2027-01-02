---
summary: "Use Ateve for web search without an account or with an optional API key"
read_when:
  - You want to search the web with Ateve
  - You want to limit search results by freshness
title: "Ateve"
---

[Ateve](https://ateve.ai/) provides ranked results with titles, URLs, and snippets through
`web_search`. The Ateve team maintains the [community plugin on ClawHub](https://clawhub.ai/zoe-ateve/plugins/ateve).

## Search without a key

If your Gateway is running and Ateve is ready to use (for example, if
`ATEVE_API_KEY` is already set), installing the plugin can replace your current
search provider. The [install result](/plugins/manage-plugins#install-plugins)
tells you what changed and how to switch back.

Install the plugin in an interactive terminal. Review the release and requested
capabilities at the prompt before you approve the installation.

```bash
openclaw plugins install @zoe-ateve/openclaw-ateve-search
```

Select Ateve explicitly to use it without a key. This replaces your current selection.

```bash
openclaw config set tools.web.search.provider ateve
```

With no Ateve key configured, the plugin sends your query and search options to
Ateve's hosted MCP service. Anonymous searches are rate-limited by public IP address.

Run `openclaw infer web providers` to check your selection without sending a search.
In the `search` list, look for `ateve` with `available: true` and `selected: true`.
Without an API key, `configured` can be `false` even when search works.

Start a new chat and ask your agent to search for two results about the latest
Python release. To limit results by time, set `freshness` to `day`, `week`, `month`,
or `year`.

## Use an API key

For higher limits, set `ATEVE_API_KEY` in the Gateway environment. Keep the same
`ateve` provider selected. The plugin then sends searches to the Ateve API.

See [Web search](/tools/web) for provider selection and shared search options.
