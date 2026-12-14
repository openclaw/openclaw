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

`web_search` searches the web with your configured provider and returns
normalized results, cached by query for 15 minutes (configurable). OpenClaw
also bundles `x_search` for X (formerly Twitter) posts and `web_fetch` for
lightweight URL fetching. `web_fetch` always runs locally; `web_search` routes
through xAI Responses when Grok is the provider, and `x_search` always uses
xAI Responses.

<Info>
  `web_search` is a lightweight HTTP tool, not browser automation. For
  JS-heavy sites or logins, use the [Web Browser](/tools/browser). For
  fetching a specific URL, use [Web Fetch](/tools/web-fetch).
</Info>

## Quick start

<Steps>
  <Step title="Choose a provider">
    Pick a provider and complete any required setup. Some providers are
    key-free, others need an API key. See the provider pages below for
    details.
  </Step>
  <Step title="Configure">
    Open **Settings → Search** in the Control UI to choose a provider, configure
    its credentials, and test a search. Or use the CLI:

    ```bash
    openclaw configure --section web
    ```
    For API-backed providers you can instead set the provider's env var (for
    example `BRAVE_API_KEY`). You can also say `configure web search` to
    [OpenClaw](/cli/openclaw) in `openclaw setup` or **Settings → Ask
    OpenClaw**; API keys are entered in a masked wizard.

  </Step>
  <Step title="Use it">
    ```javascript
    await web_search({ query: "OpenClaw plugin SDK" });
    ```

    For X posts:

    ```javascript
    await x_search({ query: "dinner recipes" });
    ```

  </Step>
</Steps>

## Search settings

**Settings → Search** (Gateway administrator access) shows the effective search
route for a chosen agent and model: native search, a managed provider, disabled,
or unavailable.

- **Automatic** uses the model's native search, or the managed provider chosen by
  credential auto-detection.
- Selecting a managed provider makes it available through `web_search` for any
  model, including open-weight models. Credentials and options are the plugin
  settings.
- **Configured** means setup information is present, not that the provider works.
- **Test search** runs a query through the managed provider (normal billing) and
  shows results or an error with latency. **Test in chat** opens an unsent chat
  with the agent and model selected, to check native search.

When no managed provider is configured, `web_search` is left out of the agent's
tools (including Tool Search and Code Mode), and turns without native search get
a short setup hint instead. Disabled or policy-denied search gets no hint.

## Choosing a provider

`tools.web.search.provider` is matched case-insensitively and ignores surrounding
whitespace. For example, `SearXNG` selects the existing `searxng` provider.

<CardGroup cols={2}>
  <Card title="Brave Search" icon="shield" href="/tools/brave-search">
    Structured results with snippets. Supports `llm-context` mode, country/language filters. Free tier available.
  </Card>
  <Card title="Codex Hosted Search" icon="search" href="/plugins/codex-harness">
    AI-synthesized grounded answers through your Codex app-server account.
  </Card>
  <Card title="DeepSeek" icon="search" href="/providers/deepseek#web-search">
    Structured results with model-oriented summaries. Uses the official installable DeepSeek plugin.
  </Card>
  <Card title="DuckDuckGo" icon="bird" href="/tools/duckduckgo-search">
    Key-free provider. No API key needed. Unofficial HTML-based integration.
  </Card>
  <Card title="Exa" icon="brain" href="/tools/exa-search">
    Neural + keyword search with content extraction (highlights, text, summaries).
  </Card>
  <Card title="Firecrawl" icon="flame" href="/tools/firecrawl">
    Structured results. Best paired with `firecrawl_search` and `firecrawl_scrape` for deep extraction.
  </Card>
  <Card title="Gemini" icon="sparkles" href="/tools/gemini-search">
    AI-synthesized answers with Google Search citations. Uses a Gemini API key or Google AI Ultra plan sign-in.
  </Card>
  <Card title="Grok" icon="zap" href="/tools/grok-search">
    AI-synthesized answers with citations via xAI web grounding.
  </Card>
  <Card title="Kimi" icon="moon" href="/tools/kimi-search">
    Structured results via Moonshot's search endpoint, with titles, URLs, and snippets.
  </Card>
  <Card title="MiniMax Search" icon="globe" href="/tools/minimax-search">
    Structured results via the MiniMax Token Plan search API.
  </Card>
  <Card title="Ollama Web Search" icon="globe" href="/tools/ollama-search">
    Search via a signed-in local Ollama host or the hosted Ollama API.
  </Card>
  <Card title="Parallel" icon="layer-group" href="/tools/parallel-search">
    Paid Parallel Search API (`PARALLEL_API_KEY`); higher rate limits and objective tuning.
  </Card>
  <Card title="Parallel Search (Free)" icon="layer-group" href="/tools/parallel-search">
    Key-free opt-in. Parallel's free Search MCP, with LLM-optimized dense excerpts and no API key.
  </Card>
  <Card title="Perplexity" icon="search" href="/tools/perplexity-search">
    Structured results with content extraction controls and domain filtering.
  </Card>
  <Card title="SearXNG" icon="server" href="/tools/searxng-search">
    Self-hosted meta-search. No API key needed. Aggregates Google, Bing, DuckDuckGo, and more.
  </Card>
  <Card title="Tavily" icon="globe" href="/tools/tavily">
    Structured results with search depth, topic filtering, and `tavily_extract` for URL extraction.
  </Card>
</CardGroup>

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

The setup guides above describe authentication and result styles for selected providers.

## Result shape

`web_search` normalizes every bundled and external plugin provider at the core
tool boundary. Callers receive exactly one of these closed shapes:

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

Structured providers use `kind: "results"`; synthesized providers use
`kind: "answer"`. External plugin payloads that match neither pass through as
`kind: "raw"`. Provider-specific fields (scores, excerpts, related searches,
model ids) are dropped; use a provider's dedicated tool when you need them.

Provider prose (`title`, `snippet`, `siteName`, `content`, citation titles,
error `message`) is wrapped once as untrusted external content, so providers
cannot spoof `externalContent.wrapped`. URLs must be http(s), `published` must
be an ISO date, and any payload with an `error` key is reported as
`kind: "error"`.

Structured results share a 20,000-character budget for URLs and prose. URLs come
first, and shorter rows get prose first, so long early snippets cannot starve
later rows. Truncated output sets `truncated: true`.

Perplexity, Tavily, and xAI HTTP errors keep the status code and bounded
diagnostics, with request credentials redacted. Review diagnostics before
sharing them.

When a provider signs in through a model auth profile (for example Grok through
xAI OAuth) and the sign-in cannot refresh, the error says how to sign in again:
send `/login <id>` from a private chat or Control UI session, or run
`openclaw models auth login --provider <id>`. The Control UI Search page
(`webSearch.status`) also reports it.

## Auto-detection

If no `provider` is set, OpenClaw checks providers in this fixed order and uses
the first one that is ready (its credential or endpoint is configured):

API-backed providers first:

1. **Brave** -- `BRAVE_API_KEY` or `plugins.entries.brave.config.webSearch.apiKey` (order 10)
2. **MiniMax Search** -- `MINIMAX_CODE_PLAN_KEY` / `MINIMAX_CODING_API_KEY` / `MINIMAX_OAUTH_TOKEN` / `MINIMAX_API_KEY` or `plugins.entries.minimax.config.webSearch.apiKey` (order 15)
3. **Gemini** -- `plugins.entries.google.config.webSearch.apiKey`, `GEMINI_API_KEY`, `models.providers.google.apiKey`, or a configured Google account (order 20)
4. **Grok** -- xAI OAuth, `XAI_API_KEY`, or `plugins.entries.xai.config.webSearch.apiKey` (order 30)
5. **Kimi** -- `KIMI_API_KEY` / `MOONSHOT_API_KEY` or `plugins.entries.moonshot.config.webSearch.apiKey` (order 40)
6. **Perplexity** -- `PERPLEXITY_API_KEY` / `OPENROUTER_API_KEY` or `plugins.entries.perplexity.config.webSearch.apiKey` (order 50)
7. **Firecrawl** -- `FIRECRAWL_API_KEY` or `plugins.entries.firecrawl.config.webSearch.apiKey` (order 60)
8. **Exa** -- `EXA_API_KEY` or `plugins.entries.exa.config.webSearch.apiKey`; optional `plugins.entries.exa.config.webSearch.baseUrl` overrides the Exa endpoint (order 65)
9. **Tavily** -- `TAVILY_API_KEY` or `plugins.entries.tavily.config.webSearch.apiKey` (order 70)
10. **Parallel** -- paid Parallel Search API via `PARALLEL_API_KEY` or `plugins.entries.parallel.config.webSearch.apiKey`; optional `plugins.entries.parallel.config.webSearch.baseUrl` overrides the endpoint (order 75)

11. **DeepSeek** -- `DEEPSEEK_API_KEY`, `plugins.entries.deepseek.config.webSearch.apiKey`, or `models.providers.deepseek.apiKey` while that provider and its models use `https://api.deepseek.com` (order 80; install the official DeepSeek plugin first)

Configured endpoint providers after that:

12. **SearXNG** -- `SEARXNG_BASE_URL` or `plugins.entries.searxng.config.webSearch.baseUrl` (order 200)

If an auto-detected provider fails, OpenClaw tries the next one and, if all
fail, reports the first provider's error. An explicitly selected provider never
falls back.

Key-free providers (**Parallel Search (Free)**, **DuckDuckGo**, **Ollama Web
Search**, **Codex Hosted Search**) never win auto-detection; select them with
`tools.web.search.provider` or `openclaw configure --section web`.

Auto-detection runs only when the turn's runtime has no native search. With
`tools.web.search.provider` unset, direct OpenAI Responses models, Codex, and
Claude Code's `WebSearch` on `claude-cli` turns use their own search, even if a
credential such as a Google key is configured. Set `tools.web.search.provider`
(for example `parallel-free`) to use a managed provider instead.

<Note>
  Provider key fields support SecretRef objects, including
  `plugins.entries.<plugin>.config.webSearch.apiKey`. In auto-detect mode, only
  the selected provider's SecretRef is resolved.
</Note>

## Native OpenAI web search

Direct OpenAI Responses models (`api: "openai-responses"`, provider `openai`,
no base URL or an official OpenAI API base URL) use OpenAI's hosted
`web_search` tool automatically when OpenClaw web search is enabled and no
managed provider is pinned. It does not apply to OpenAI-compatible proxy base
URLs or Azure routes. Set `tools.web.search.provider` (for example `brave`) to
use managed search for OpenAI models, or `tools.web.search.enabled: false` to
disable both. If plugin policy disables the OpenAI plugin, managed search stays
available.

Denying `web_search` in [tool policy](/gateway/sandbox-vs-tool-policy-vs-elevated)
(for example `tools.deny: ["web_search"]`) also removes the hosted tool from
every request for that agent, on local and Gateway runs and on retries. Hosted
search runs on OpenAI's servers, so sandbox network settings such as
`network: "none"` do not turn it off: they limit what commands in the sandbox
can reach, not what the provider does. The hosted tool can increase input-token
usage on requests that carry it. In one measurement on `gpt-6.2-sol` it added
about 4.4k input tokens per request; other models and cache states can differ.
Denying `web_search` on agents that don't need it avoids that overhead.

Managed provider failures name the provider and give an actionable diagnostic
without upstream response bodies. Authentication failures show the HTTP status.
A provider timeout is reported as a search timeout with its limit when known.

## Native Codex web search

The Codex app-server runtime uses Codex's hosted `web_search` tool automatically
when web search is enabled and no managed provider is selected. Hosted search and
OpenClaw's managed `web_search` are never offered together, so managed search
cannot bypass native domain restrictions. Codex's standalone `web.run` extension
stays disabled (`features.standalone_web_search: false`).

- Configure native search under `tools.web.search.openaiCodex`.
- `tools.web.search.provider: "codex"` makes Codex Hosted Search the managed
  `web_search` provider for any parent model. Each call runs a short Codex
  app-server turn and fails if Codex does not perform a hosted search.
- `mode: "cached"` is the default, but unrestricted app-server turns resolve it
  to live access; set `"live"` to request live access explicitly.
- Set `tools.web.search.provider` to a managed provider such as `brave` to use
  managed `web_search` instead.
- `tools.web.search.openaiCodex.enabled: false` opts out of Codex-hosted search;
  managed providers remain available, also when the Codex native tool surface
  is restricted.
- `allowedDomains` restricts both hosted `web_search` and managed `web_fetch` on
  turns with native hosted search, and blocks automatic managed fallback.
- Tool-disabled LLM-only runs and `tools.web.search.enabled: false` disable both
  native and managed search.

Direct OpenAI ChatGPT Responses traffic (`openai/*` models with
`api: "openai-chatgpt-responses"`) can use OpenAI's hosted `web_search` when
`tools.web.search.openaiCodex.enabled: true`. A selected managed provider takes
precedence.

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

Selecting `provider: "codex"` enables the bundled `codex` plugin with the same
`tools.web.search.openaiCodex` restrictions. Authenticate first with
`openclaw models auth login --provider openai`. Only the search worker runs
through Codex; the parent agent can use any model.

## CLI harness search

OpenClaw's Claude Code, Codex CLI, and Gemini CLI adapters disable their native
search when `tools.web.search.provider` selects a managed provider, which is then
offered through OpenClaw's MCP connection under normal tool policy. If that is
unavailable, native search is not restored. Omit `tools.web.search.provider` to
keep native search (not `"auto"` or `"openai"`; provider IDs must be declared by
a search plugin). `tools.web.search.enabled: false` disables search, including
for resumed CLI sessions.

On Claude Code (`claude-cli`) turns, native `WebSearch` is kept by default,
billed to the Claude login, when tool policy allows `web_search` (so
`tools.deny: ["group:web"]` removes it), search is enabled, and no provider is
pinned. Managed `web_search` is then left out so the agent sees one search tool.
Pin `tools.web.search.provider` to use a managed provider, or set
`plugins.entries.anthropic.config.managedNativeTools.default: []` to turn native
search off and restore auto-detection. Native `WebFetch` stays unavailable; use
`web_fetch`. See
[CLI backends](/gateway/cli-backends#keeping-claude-code-orchestration-tools-on-managed-turns).

Other external harnesses own their native tools; a managed provider setting does
not mean they use it.

## Network safety

Managed HTTP `web_search` provider calls use OpenClaw's guarded fetch. For the
provider's own hostname only, Surge, Clash, and sing-box fake-IP DNS answers in
`198.18.0.0/15` and `fc00::/7` are allowed; other private, loopback, link-local,
and metadata destinations stay blocked. Codex Hosted Search uses Codex's own
network access.

For `web_fetch`, enable `tools.web.fetch.ssrfPolicy.allowRfc2544BenchmarkRange`
and `tools.web.fetch.ssrfPolicy.allowIpv6UniqueLocalRange` only when a trusted
proxy owns those ranges.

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

<Tabs>
  <Tab title="Config file">
    Run `openclaw configure --section web` or set the key directly:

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
    Set the provider env var in the Gateway process environment:

    ```bash
    export BRAVE_API_KEY="YOUR_KEY"
    ```

    For a gateway install, put it in `~/.openclaw/.env`.
    See [Env vars](/help/faq#env-vars-and-env-loading).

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

<Warning>
  Not all parameters work with all providers. Brave `llm-context` mode
  rejects `ui_lang`; `date_before` also needs `date_after` because Brave custom
  freshness ranges require both start and end dates.
  Gemini and Grok return one synthesized answer with citations. They
  accept `count` for shared-tool compatibility, but it does not change the
  grounded answer shape. Gemini treats `day` freshness as a recency hint with
  either a Gemini API key or a Google AI Ultra plan sign-in. Wider freshness
  values and explicit dates set Google Search grounding time ranges only with
  an API key. Plan searches reject those filters. See [Gemini search](/tools/gemini-search#supported-parameters).
  Perplexity behaves the same way when you use the Sonar/OpenRouter
  compatibility path (`plugins.entries.perplexity.config.webSearch.baseUrl` /
  `model` or `OPENROUTER_API_KEY`); that path also drops `max_tokens` and
  `max_tokens_per_page` support.
  SearXNG accepts `http://` only for trusted private-network or loopback hosts;
  public SearXNG endpoints must use `https://`.
  Firecrawl and Tavily only support `query` and `count` through `web_search`
  -- use their dedicated tools for advanced options.
</Warning>

## x_search

`x_search` queries X (formerly Twitter) posts using xAI and returns
AI-synthesized answers with citations. It accepts natural-language queries and
optional structured filters.

<Warning>
  `x_search` runs on xAI's servers. xAI bills $5 per 1,000 tool calls, plus the
  model's input and output tokens.
</Warning>

<Note>
  `x_search` supports keyword, semantic, and user search and thread fetch. For
  per-post stats such as reposts, replies, bookmarks, or views, locate the post
  first, then query its exact URL or status ID.
</Note>

### x_search config

xAI credentials are always required. With `enabled` omitted, `x_search` is
exposed when the active model provider is `xai`, or for another known provider
when you signed in with Grok OAuth (using only your SuperGrok or X Premium
subscription, never an API key). Set `plugins.entries.xai.config.xSearch.enabled`
to `true` to use an xAI API key with a non-xAI model, or `false` to disable it
everywhere. If the model provider is unresolved, the tool stays hidden.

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

`x_search` posts to `<baseUrl>/responses`, using `xSearch.baseUrl`, then
`webSearch.baseUrl`, then `https://api.x.ai/v1`.
`plugins.entries.xai.config.xSearch.cacheTtlMinutes` sets the local result
cache; `0` bypasses it.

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

`allowed_x_handles` and `excluded_x_handles` are mutually exclusive.

Date bounds are inclusive UTC calendar days.

### x_search example

```javascript
await x_search({
  query: "dinner recipes",
  allowed_x_handles: ["nytfood"],
  from_date: "2026-03-01",
});
```

```javascript
// Per-post stats: use the exact status URL or status ID when possible
await x_search({
  query: "https://x.com/huntharo/status/1905678901234567890",
});
```

## Examples

```javascript
// Basic search
await web_search({ query: "OpenClaw plugin SDK" });

// German-specific search
await web_search({ query: "TV online schauen", country: "DE", language: "de" });

// Recent results (past week)
await web_search({ query: "AI developments", freshness: "week" });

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

If you use tool profiles or allowlists, add `web_search`, `x_search`, or `group:web`:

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
