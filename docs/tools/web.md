---
summary: "web_search, x_search, and web_fetch -- search the web, search X posts, or fetch page content"
title: "Web search"
sidebarTitle: "Web Search"
read_when:
  - You want to enable or configure web_search
  - You want to enable or configure x_search
  - You need to choose a search provider
  - You want to understand auto-detection and provider selection
---

`web_search` searches the web with your configured provider. OpenClaw also bundles
`x_search` for X (formerly Twitter) posts and [`web_fetch`](/tools/web-fetch) for fetching a
specific URL. For JS-heavy sites or logins, use the [Web Browser](/tools/browser).

## Quick start

<Steps>
  <Step title="Choose a provider">
    Some providers need no key, others need an API key. See
    [Choosing a provider](#choosing-a-provider).
  </Step>
  <Step title="Configure">
    Open **Settings → Search** in the Control UI to choose a provider, configure
    its credentials, and test a search. Or use the CLI:

    ```bash
    openclaw configure --section web
    ```
    You can instead set the provider's env var (for example `BRAVE_API_KEY`), or
    say `configure web search` to [OpenClaw](/cli/openclaw) in `openclaw setup` or
    **Settings → Ask OpenClaw**.

  </Step>
  <Step title="Use it">
    ```javascript
    await web_search({ query: "OpenClaw plugin SDK" });
    await x_search({ query: "dinner recipes" });
    ```

  </Step>
</Steps>

## Search settings

**Settings → Search** (Gateway administrator access) shows the effective search route for a
chosen agent and model: native search, a managed provider, disabled, or unavailable.

- **Automatic** uses the model's native search, or the managed provider chosen by [auto-detection](#auto-detection).
- A managed provider works through `web_search` for any model.
- **Configured** means setup information is present, not that the provider works.
- **Test search** runs a query through the managed provider (normal billing). **Test in chat** opens an unsent chat to check native search.

When no managed provider is configured, `web_search` is left out of the agent's tools, and turns
without native search direct you to **Plugins** in the Control UI to choose a web search plugin.
When a public HTTPS link is available, the hint opens the Web category with the web-search filter. Otherwise, it names the Plugins page without a link. A Control UI without capability filters shows the full Web category.
In a terminal, run `openclaw configure --section web`. If the Control UI is disabled, the hint gives only this command.

## Choosing a provider

Each guide covers authentication and options.

| Provider                                         | Results and access                                                                     |
| ------------------------------------------------ | -------------------------------------------------------------------------------------- |
| [Brave Search](/tools/brave-search)              | Structured results; `llm-context` mode, country and language filters. Free tier.       |
| [Codex Hosted Search](/plugins/codex-harness)    | AI-synthesized answers through your Codex account.                                     |
| [DeepSeek](/providers/deepseek#web-search)       | Structured results with model-oriented summaries.                                      |
| [DuckDuckGo](/tools/duckduckgo-search)           | No API key. Unofficial HTML-based integration.                                         |
| [Exa](/tools/exa-search)                         | Neural and keyword search with content extraction.                                     |
| [Firecrawl](/tools/firecrawl)                    | Structured results; pair with `firecrawl_search` and `firecrawl_scrape`.               |
| [Gemini](/tools/gemini-search)                   | AI-synthesized answers with citations. Gemini API key or Google AI Ultra plan sign-in. |
| [Grok](/tools/grok-search)                       | AI-synthesized answers with citations via xAI.                                         |
| [Kimi](/tools/kimi-search)                       | Structured results via Moonshot.                                                       |
| [MiniMax Search](/tools/minimax-search)          | Structured results via the MiniMax Token Plan.                                         |
| [Ollama Web Search](/tools/ollama-search)        | Signed-in local Ollama host or the hosted Ollama API.                                  |
| [Parallel](/tools/parallel-search)               | Paid API with higher rate limits and objective tuning.                                 |
| [Parallel Search (Free)](/tools/parallel-search) | No API key. Free Search MCP with dense excerpts.                                       |
| [Perplexity](/tools/perplexity-search)           | Structured results with extraction controls and domain filtering.                      |
| [SearXNG](/tools/searxng-search)                 | Self-hosted meta-search. No API key.                                                   |
| [Tavily](/tools/tavily)                          | Structured results with depth and topic filters, plus `tavily_extract`.                |
| [TinyFish](/tools/tinyfish)                      | Search without a key; use an API key for higher limits and page fetching.              |

### Provider comparison

<!-- openclaw-plugin-inventory:web-start -->

<!-- Generated from plugin manifests. Run `pnpm plugins:inventory:gen` to rebuild. -->

These repository plugins serve web search, and availability on your host depends on installation, configuration, and credentials.
Run `openclaw infer web providers` to see providers on this host.

| Provider id      | Plugin                                      | Availability                                                     |
| ---------------- | ------------------------------------------- | ---------------------------------------------------------------- |
| `brave`          | [brave](/plugins/reference/brave)           | [Install separately](/plugins/reference/brave#distribution)      |
| `clawrouter`     | [clawrouter](/plugins/reference/clawrouter) | Included in OpenClaw                                             |
| `codex`          | [codex](/plugins/reference/codex)           | [Install separately](/plugins/reference/codex#distribution)      |
| `deepseek`       | [deepseek](/plugins/reference/deepseek)     | [Install separately](/plugins/reference/deepseek#distribution)   |
| `duckduckgo`     | [duckduckgo](/plugins/reference/duckduckgo) | [Install separately](/plugins/reference/duckduckgo#distribution) |
| `exa`            | [exa](/plugins/reference/exa)               | [Install separately](/plugins/reference/exa#distribution)        |
| `firecrawl`      | [firecrawl](/plugins/reference/firecrawl)   | [Install separately](/plugins/reference/firecrawl#distribution)  |
| `firecrawl-free` | [firecrawl](/plugins/reference/firecrawl)   | [Install separately](/plugins/reference/firecrawl#distribution)  |
| `gemini`         | [google](/plugins/reference/google)         | Included in OpenClaw                                             |
| `grok`           | [xai](/plugins/reference/xai)               | Included in OpenClaw                                             |
| `kimi`           | [moonshot](/plugins/reference/moonshot)     | [Install separately](/plugins/reference/moonshot#distribution)   |
| `minimax`        | [minimax](/plugins/reference/minimax)       | Included in OpenClaw                                             |
| `ollama`         | [ollama](/plugins/reference/ollama)         | Included in OpenClaw                                             |
| `parallel`       | [parallel](/tools/parallel-search)          | [Install separately](/tools/parallel-search)                     |
| `parallel-free`  | [parallel](/tools/parallel-search)          | [Install separately](/tools/parallel-search)                     |
| `perplexity`     | [perplexity](/plugins/reference/perplexity) | [Install separately](/plugins/reference/perplexity#distribution) |
| `searxng`        | [searxng](/plugins/reference/searxng)       | [Install separately](/plugins/reference/searxng#distribution)    |
| `tavily`         | [tavily](/plugins/reference/tavily)         | [Install separately](/plugins/reference/tavily#distribution)     |

<!-- openclaw-plugin-inventory:web-end -->

## Result shape

`web_search` returns exactly one of these shapes for every provider:

```typescript
type WebSearchOutput =
  | {
      kind: "error";
      provider: string;
      error: "provider_error";
      message: string;
      docs?: string;
    }
  | {
      kind: "results";
      provider: string;
      query: string;
      count: number;
      tookMs?: number;
      results: Array<{
        title: string;
        url: string;
        snippet?: string;
        published?: string;
        siteName?: string;
      }>;
      externalContent: {
        untrusted: true;
        source: "web_search";
        wrapped: true;
        provider: string;
      };
      cached?: true;
    }
  | {
      kind: "answer";
      provider: string;
      query: string;
      tookMs?: number;
      content: string;
      citations?: Array<{ url: string; title?: string }>;
      externalContent: {
        untrusted: true;
        source: "web_search";
        wrapped: true;
        provider: string;
      };
      cached?: true;
    }
  | {
      kind: "raw";
      provider: string;
      data: unknown;
    };
```

`raw` is used for external plugins with another format.
Provider-specific fields such as scores and excerpts are dropped; use the provider's own tool when
you need them.

Provider text is marked as untrusted external content. Results share a 20,000-character budget;
cut output sets `truncated: true`.

If a provider signs in through a model auth profile (for example Grok through xAI OAuth) and the
sign-in expires, send `/login <id>` from a private chat or Control UI session, or run
`openclaw models auth login --provider <id>`.

## Auto-detection

Auto-detection runs only when the turn's runtime has no native search and
`tools.web.search.provider` is unset. OpenClaw uses the first provider in this order whose credential
or endpoint is configured.

| Order | Provider       | Env var                                                                                        | Config key                                                                                                                                   |
| ----- | -------------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 10    | Brave          | `BRAVE_API_KEY`                                                                                | `plugins.entries.brave.config.webSearch.apiKey`                                                                                              |
| 15    | MiniMax Search | `MINIMAX_CODE_PLAN_KEY`, `MINIMAX_CODING_API_KEY`, `MINIMAX_OAUTH_TOKEN`, or `MINIMAX_API_KEY` | `plugins.entries.minimax.config.webSearch.apiKey`                                                                                            |
| 20    | Gemini         | `GEMINI_API_KEY`                                                                               | `plugins.entries.google.config.webSearch.apiKey`, `models.providers.google.apiKey`, or a configured Google account                           |
| 30    | Grok           | `XAI_API_KEY`                                                                                  | xAI OAuth or `plugins.entries.xai.config.webSearch.apiKey`                                                                                   |
| 40    | Kimi           | `KIMI_API_KEY` or `MOONSHOT_API_KEY`                                                           | `plugins.entries.moonshot.config.webSearch.apiKey`                                                                                           |
| 50    | Perplexity     | `PERPLEXITY_API_KEY` or `OPENROUTER_API_KEY`                                                   | `plugins.entries.perplexity.config.webSearch.apiKey`                                                                                         |
| 60    | Firecrawl      | `FIRECRAWL_API_KEY`                                                                            | `plugins.entries.firecrawl.config.webSearch.apiKey`                                                                                          |
| 65    | Exa            | `EXA_API_KEY`                                                                                  | `plugins.entries.exa.config.webSearch.apiKey`; optional `plugins.entries.exa.config.webSearch.baseUrl`                                       |
| 70    | Tavily         | `TAVILY_API_KEY`                                                                               | `plugins.entries.tavily.config.webSearch.apiKey`                                                                                             |
| 75    | Parallel       | `PARALLEL_API_KEY`                                                                             | `plugins.entries.parallel.config.webSearch.apiKey`; optional `plugins.entries.parallel.config.webSearch.baseUrl`                             |
| 80    | DeepSeek       | `DEEPSEEK_API_KEY`                                                                             | `plugins.entries.deepseek.config.webSearch.apiKey`, or `models.providers.deepseek.apiKey` when that provider uses `https://api.deepseek.com` |
| 200   | SearXNG        | `SEARXNG_BASE_URL`                                                                             | `plugins.entries.searxng.config.webSearch.baseUrl`                                                                                           |

If an auto-detected provider fails, OpenClaw tries the next one and, if all fail, reports the first
error. An explicitly selected provider never falls back.

**Parallel Search (Free)**, **DuckDuckGo**, **Ollama Web Search**, and **Codex Hosted Search** never win
auto-detection; select them with `tools.web.search.provider` or `openclaw configure --section web`.

<Note>
  Provider key fields support SecretRef objects. In auto-detect mode, only the selected provider's
  SecretRef is resolved.
</Note>

## Native Anthropic web search

Claude models using the direct Anthropic Messages API (provider `anthropic`, API `anthropic-messages`)
use Anthropic's hosted `web_search` automatically. No separate search-provider key is needed;
Anthropic charges per search on its API. If a search fee is not included in the reported cost,
OpenClaw marks the token-cost estimate as partial. If your organization disables web search in
Claude Console, ordinary chat can still answer without hosted search.
This applies to Anthropic's official API endpoint, not compatible proxies, Bedrock, or Vertex.
[ClawRouter Claude routes](/providers/clawrouter#hosted-web-search) use hosted search only when the
catalog for your key includes it on the selected Messages route.

Set `tools.web.search.provider` to a managed provider such as `brave` to use it instead.
Set `tools.web.search.enabled: false` or deny `web_search` in
[tool policy](/gateway/sandbox-vs-tool-policy-vs-elevated) to remove both options. Sandbox network
settings do not disable hosted search: Anthropic runs the search on its servers.

## Native OpenAI web search

Direct OpenAI Responses models (`api: "openai-responses"`, provider `openai`, no base URL or an official
OpenAI API base URL) use OpenAI's hosted `web_search` automatically. It does not apply to
OpenAI-compatible proxies or Azure routes. Set `tools.web.search.provider` (for example `brave`) to use
managed search instead, or `tools.web.search.enabled: false` to disable both.

Denying `web_search` in [tool policy](/gateway/sandbox-vs-tool-policy-vs-elevated) (for example
`tools.deny: ["web_search"]`) also removes the hosted tool. Sandbox network settings such as
`network: "none"` do not, because hosted search runs on OpenAI's servers. The hosted tool adds
input tokens to each request, so deny it on agents that don't need it.

## Native Codex web search

The Codex app-server runtime uses Codex's hosted `web_search` automatically when web search is enabled and
no managed provider is selected. Configure hosted search with
`tools.web.search.openaiCodex.*`:

| Key              | Effect                                                                                                                                                                     |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`        | `false` opts out of Codex-hosted search; managed providers stay available. `true` also enables hosted search for `openai/*` models with `api: "openai-chatgpt-responses"`. |
| `mode`           | `"cached"` (default) or `"live"`. Unrestricted app-server turns resolve `"cached"` to live access.                                                                         |
| `allowedDomains` | Restricts hosted `web_search`, and `web_fetch` on turns with hosted search, to these domains. Also turns off automatic fallback to a managed provider.                     |
| `contextSize`    | Search context size hint: `"low"`, `"medium"`, or `"high"`.                                                                                                                |
| `userLocation`   | Approximate `country`, `region`, `city`, and `timezone`.                                                                                                                   |

Set `tools.web.search.provider: "codex"` to use Codex Hosted Search from any parent model. This enables the
`codex` plugin; authenticate first with `openclaw models auth login --provider openai`. Each call runs
a short Codex turn and fails if Codex does not perform a hosted search.

```json5
{
  tools: {
    web: {
      search: {
        enabled: true,
        // Optional: use Codex Hosted Search from non-Codex parent models too.
        provider: "codex",
        openaiCodex: {
          enabled: true,
          mode: "cached",
          allowedDomains: ["example.com"],
          contextSize: "high",
          userLocation: {
            country: "US",
            city: "New York",
            timezone: "America/New_York",
          },
        },
      },
    },
  },
}
```

## CLI harness search

OpenClaw's Claude Code, Codex CLI, and Gemini CLI adapters keep native search unless
`tools.web.search.provider` selects a managed provider, which is then offered through OpenClaw's MCP
connection. To keep native search, omit the key; `"auto"` and `"openai"` are not valid provider IDs.
`tools.web.search.enabled: false` disables search.

On Claude Code (`claude-cli`) turns, native `WebSearch` is billed to the Claude login and follows tool policy
(`tools.deny: ["group:web"]` removes it). Set
`plugins.entries.anthropic.config.managedNativeTools.default: []` to turn it off and restore auto-detection.
Native `WebFetch` is unavailable; use `web_fetch`. See
[CLI backends](/gateway/cli-backends#keeping-claude-code-orchestration-tools-on-managed-turns).

## Network safety

Managed `web_search` calls block private, loopback, link-local, and metadata destinations. They still
work behind fake-IP proxies such as Surge, Clash, and sing-box. For `web_fetch` behind such a proxy, see
[Limits and safety](/tools/web-fetch#limits-and-safety). Codex Hosted Search uses Codex's own network access.

## Config

```json5
{
  tools: {
    web: {
      outputBudget: { maxChars: 20000 }, // default: 20000
      search: {
        enabled: true, // default: true
        provider: "brave", // or omit for auto-detection
        maxResults: 5,
        timeoutSeconds: 30,
        cacheTtlMinutes: 15,
      },
    },
  },
}
```

| Key                                | Default     | Description                                                                                                                                        |
| ---------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tools.web.search.enabled`         | `true`      | `false` disables managed and native search.                                                                                                        |
| `tools.web.search.provider`        | auto-detect | Provider id, matched case-insensitively. Must be declared by an installed plugin; typos such as `"brvae"` fail validation.                         |
| `tools.web.search.cacheTtlMinutes` | `15`        | Local result cache. `0` bypasses reads and writes; a longer TTL does not extend existing entries.                                                  |
| `tools.web.outputBudget.maxChars`  | `20000`     | Character budget shared by structured `web_search` results and answers. Results are trimmed one by one; `truncated: true` reports dropped content. |

If a configured provider's plugin was uninstalled but its
`plugins.entries.<plugin>` block remains, startup continues with a warning;
reinstall the plugin or run `openclaw doctor --fix`.

`tools.web.outputBudget.maxChars` is the character budget for the structured
`web_search` results and answers returned to the model (default `20000`). Result
URLs and sanitized prose share it, results are trimmed one by one, and the
payload reports `truncated: true` when the budget drops content. Lower it when
long search pages crowd out the conversation window; raise it when you want more
snippet text at a higher token cost.

The setting covers structured results and answers. Code Mode reads the same
budgeted payload, so the structured value it sees is trimmed by this budget too.
The setting does not bound the compatibility path used when a provider returns
an unrecognized shape, which keeps its own separate `20000`-character cap on the
serialized text before wrapping.

`tools.web` is a strict object, so `outputBudget` is a core-owned namespace that
never fell through the `tools.web.search` catchall. Nothing saved under
`tools.web.search` changes meaning: an `outputMaxChars` or
`normalizedOutputMaxChars` value written by an earlier release, including a
positive integer such as `1` or an extension record, keeps loading unchanged and
stays inert.

`tools.web.search.cacheTtlMinutes` controls OpenClaw's local search-result
caches. Set it to `0` to bypass reads and writes, even for previously cached
queries. A shorter positive TTL limits reuse by entry age; a longer TTL does
not extend an entry's original expiry. Provider-side caching is separate.

Provider-specific config (API keys, base URLs, modes) lives under
`plugins.entries.<plugin>.config.webSearch.*`. Gemini uses its search API key,
then `GEMINI_API_KEY`, then `models.providers.google.apiKey`, then a Google AI
Ultra plan sign-in; both can reuse `models.providers.google.baseUrl` (see
[Gemini search](/tools/gemini-search)). Grok can reuse an xAI OAuth profile from
`openclaw models auth login --provider xai --method oauth`, with API-key config
as the fallback.

`web_fetch` provider selection is separate: set `tools.web.fetch.provider` or let
OpenClaw auto-detect the first ready [fetch provider](/tools/web-fetch).

Sandboxed agents need [permission to use each tool](/gateway/config-tools/tool-policy).
Once allowed, `web_search` and `web_fetch` use the same provider selection and
fallback rules as in non-sandboxed sessions.

Choosing **Kimi** in `openclaw onboard` or `openclaw configure --section web` can
also ask for the Moonshot region (`https://api.moonshot.ai/v1` or
`https://api.moonshot.cn/v1`). `plugins.entries.moonshot.config.webSearch.model`
is deprecated and ignored. See [Kimi search](/tools/kimi-search).

For `x_search`, configure `plugins.entries.xai.config.xSearch.*`; it uses the
same xAI credentials as Grok. `openclaw doctor --fix` migrates legacy
`tools.web.x_search.*` config. Choosing Grok during setup also offers optional
`x_search` setup with the same credential.

### Storing API keys

Run `openclaw configure --section web`, or set the key directly:

<Tabs>
  <Tab title="Config file">
    ```json5
    {
      plugins: {
        entries: {
          brave: {
            config: {
              webSearch: {
                apiKey: "YOUR_KEY", // pragma: allowlist secret
              },
            },
          },
        },
      },
    }
    ```

  </Tab>
  <Tab title="Environment variable">
    Set the provider env var in the Gateway process environment. For a gateway
    install, put it in `~/.openclaw/.env`. See [Env vars](/help/faq#env-vars-and-env-loading).

    ```bash
    export BRAVE_API_KEY="YOUR_KEY"
    ```

  </Tab>
</Tabs>

## Tool parameters

| Parameter             | Description                                                        |
| --------------------- | ------------------------------------------------------------------ |
| `query`               | Search query (required)                                            |
| `count`               | Results to return (1-10, default: 5)                               |
| `country`             | 2-letter ISO country code (e.g. "US", "DE")                        |
| `language`            | ISO 639-1 language code (e.g. "en", "de")                          |
| `search_lang`         | Search-language code (Brave only)                                  |
| `freshness`           | Time filter: `day`, `week`, `month`, or `year`                     |
| `date_after`          | Results after this date (YYYY-MM-DD)                               |
| `date_before`         | Results before this date (YYYY-MM-DD)                              |
| `ui_lang`             | UI language code (Brave only)                                      |
| `domain_filter`       | Domain allowlist/denylist array (Perplexity only)                  |
| `max_tokens`          | Total content token budget, native Perplexity Search API only      |
| `max_tokens_per_page` | Per-page extraction token limit, native Perplexity Search API only |

Not all parameters work with all providers:

- **Brave:** `llm-context` mode rejects `ui_lang`, and `date_before` also needs `date_after`.
- **Gemini and Grok** return one synthesized answer; `count` has no effect. Gemini treats `day` freshness as a hint. Wider freshness values and explicit dates need a Gemini API key; a Google AI Ultra plan sign-in rejects them. See [Gemini search](/tools/gemini-search#supported-parameters).
- **Perplexity** also returns one synthesized answer on the Sonar/OpenRouter path (`plugins.entries.perplexity.config.webSearch.baseUrl` / `model` or `OPENROUTER_API_KEY`), without `max_tokens` and `max_tokens_per_page`.
- **SearXNG** accepts `http://` only for trusted private-network or loopback hosts; public endpoints must use `https://`.
- **Firecrawl and Tavily** support only `query` and `count`; use their own tools for more.

## x_search

`x_search` queries X posts using xAI and returns AI-synthesized answers with citations. It supports keyword,
semantic, and user search and thread fetch.

<Warning>
  `x_search` runs on xAI's servers. xAI bills $5 per 1,000 tool calls, plus the
  model's input and output tokens.
</Warning>

### x_search config

xAI credentials are always required. With `enabled` omitted, `x_search` is available when the active model
provider is `xai`, or for another known provider when you signed in with Grok OAuth (using only your SuperGrok or
X Premium subscription, never an API key). Set `plugins.entries.xai.config.xSearch.enabled` to `true` to use an
xAI API key with a non-xAI model, or `false` to disable it everywhere.

```json5
{
  plugins: {
    entries: {
      xai: {
        config: {
          xSearch: {
            enabled: true, // API-key billing with a non-xAI model; Grok OAuth needs no opt-in
            model: "grok-4.3",
            baseUrl: "https://api.x.ai/v1", // optional, overrides webSearch.baseUrl
            inlineCitations: false,
            maxTurns: 2,
            timeoutSeconds: 60,
            cacheTtlMinutes: 15,
          },
          webSearch: {
            apiKey: "xai-...", // optional if an xAI auth profile or XAI_API_KEY is set
            baseUrl: "https://api.x.ai/v1", // optional shared xAI Responses base URL
          },
        },
      },
    },
  },
}
```

The base URL is `xSearch.baseUrl`, then `webSearch.baseUrl`, then `https://api.x.ai/v1`. Set
`plugins.entries.xai.config.xSearch.cacheTtlMinutes` to `0` to bypass the local cache. `openclaw doctor --fix` migrates legacy
`tools.web.x_search.*` config.

### x_search parameters

| Parameter                    | Description                                            |
| ---------------------------- | ------------------------------------------------------ |
| `query`                      | Search query (required)                                |
| `allowed_x_handles`          | Restrict results to at most 20 X handles               |
| `excluded_x_handles`         | Exclude at most 20 X handles                           |
| `from_date`                  | Only include posts on or after this date (YYYY-MM-DD)  |
| `to_date`                    | Only include posts on or before this date (YYYY-MM-DD) |
| `enable_image_understanding` | Let xAI inspect images attached to matching posts      |
| `enable_video_understanding` | Let xAI inspect videos attached to matching posts      |

`allowed_x_handles` and `excluded_x_handles` are mutually exclusive. Date bounds are inclusive UTC calendar days.

### x_search example

```javascript
await x_search({
  query: "dinner recipes",
  allowed_x_handles: ["nytfood"],
  from_date: "2026-03-01",
});

// Per-post stats (reposts, replies, bookmarks, views): use the exact status URL or status ID
await x_search({
  query: "https://x.com/huntharo/status/1905678901234567890",
});
```

## Examples

```javascript
// Date range
await web_search({
  query: "climate research",
  date_after: "2024-01-01",
  date_before: "2024-06-30",
});

// Domain filtering (Perplexity only)
await web_search({
  query: "product reviews",
  domain_filter: ["-reddit.com", "-pinterest.com"],
});
```

## Tool profiles

With tool profiles or allowlists, add `web_search`, `x_search`, or `group:web`:

```json5
{
  tools: {
    allow: ["web_search", "x_search"],
    // or: allow: ["group:web"]  (includes web_search, x_search, and web_fetch)
  },
}
```

## Related

- [Web Fetch](/tools/web-fetch) -- fetch a URL and extract readable content
- [Web Browser](/tools/browser) -- full browser automation for JS-heavy sites
- [Grok Search](/tools/grok-search) -- Grok as the `web_search` provider
- [Ollama Web Search](/tools/ollama-search) -- key-free web search through your Ollama host
- [Moonshot AI](/providers/moonshot) -- Kimi as the `web_search` provider
