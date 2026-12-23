---
summary: "web_fetch tool -- HTTP fetch with readable content extraction"
read_when:
  - You want to fetch a URL and extract readable content
  - You need to configure web_fetch or its Firecrawl fallback
  - You want to understand web_fetch limits and caching
title: "Web fetch"
sidebarTitle: "Web Fetch"
---

OpenClaw's built-in `web_fetch` does a plain HTTP GET and extracts readable content (HTML to
markdown or text). It does **not** execute JavaScript. For JS-heavy sites or
login-protected pages, use the [Web Browser](/tools/browser) instead.

## Quick start

Enabled by default, no configuration needed:

```javascript
await web_fetch({ url: "https://example.com/article" });
```

## Tool parameters

These parameters apply to the built-in tool, including its `openclaw_web_fetch` alias.

<ParamField path="url" type="string" required>
URL to fetch. `http(s)` only.
</ParamField>

<ParamField path="extractMode" type="'markdown' | 'text'" default="markdown">
Output format after main-content extraction. Text mode removes link destinations.
</ParamField>

<ParamField path="maxChars" type="number">
Truncate output to this many characters. Clamped to `tools.web.fetch.maxCharsCap`.
</ParamField>

## Result

| Field                                | Meaning                                                                                 |
| ------------------------------------ | --------------------------------------------------------------------------------------- |
| `url`, `finalUrl`, `status`          | The request, the final address after redirects, and the HTTP status.                    |
| `extractMode`, `extractor`           | How the content was extracted.                                                          |
| `contentType`, `title`, `warning`    | Included when available.                                                                |
| `text`                               | The content, marked as untrusted external content (`externalContent`).                  |
| `truncated`, `length`, `rawLength`   | Whether content was cut, and its length with and without the untrusted-content wrapper. |
| `fetchedAt`, `tookMs`, `cached`      | When it was fetched, how long it took, and whether it came from the cache.              |
| `spill: { path, chars, truncated? }` | Where the rest was saved. See [Saved output](#saved-output).                            |

The model does not see `extractor`, `length`, `rawLength`, `fetchedAt`, and `tookMs`.
Hooks and Code Mode do. `text`, `title`, and `warning` share the `maxChars` limit.

## How it works

For the built-in tool:

1. OpenClaw sends an HTTP GET with a Chrome-like User-Agent. It blocks private and internal hosts, and checks every redirect.
2. It extracts the main content with Readability.
3. If that fails, or the page needs JavaScript, it tries a fetch provider such as Firecrawl when one is available.
4. It caches the result for 15 minutes. Set `tools.web.fetch.cacheTtlMinutes: 0` to turn the cache off. A provider can have its own cache, such as Firecrawl's `maxAgeMs`.

If a fetch takes more than five seconds, the channel shows
`Fetching page content...`.

## Native Anthropic web fetch

On the official Anthropic Messages API, Claude uses Anthropic's hosted `web_fetch` first
for public URLs already in the conversation, including links returned by tools. It can read
web pages and PDFs without a separate fetch-provider key. [ClawRouter Claude routes](/providers/clawrouter#hosted-web-fetch)
use it when the catalog for your key admits fetch on the selected Messages route. Bedrock,
Vertex, compatible proxies, and Claude Code CLI are not included.

On these turns, Claude sees OpenClaw's built-in tool as `openclaw_web_fetch`. It uses
the built-in tool for a new public URL or when hosted fetch fails. Never send localhost,
private-network, tailnet, or other internal URLs to hosted fetch. The built-in tool can
fetch them only when `tools.web.fetch.ssrfPolicy` permits; report a policy denial without
retrying. Hooks and tool policy still use the name `web_fetch`.

If Claude pauses before answering and a fetched document is too large to retain, its
continuation receives `content_too_large` and can use the local fallback. Later turns keep
an omission marker for over-budget documents from completed responses, not a partial PDF.

Set `tools.web.fetch.provider` to select a plugin provider instead. If an older installation
automatically found a fallback provider from its credentials, select that provider explicitly
to retain Gateway-first fetching on upgrade. Configured hostname
blocks also keep fetch local so OpenClaw can check redirects. Custom request headers, a custom
user agent, or a trusted environment proxy keep fetch local; those settings are not sent to Anthropic.
Explicit character limits (`maxChars` or `maxCharsCap`) stay local: a token budget cannot enforce a character ceiling.
Explicit redirect, download-size, timeout, cache, or extraction settings also keep fetch local, as does a tool already named `openclaw_web_fetch`.
When the Gateway’s [managed outbound proxy](/security/network-proxy) is active, the Gateway fetches the page so the proxy can enforce its destination policy. A prior call or result from a plugin named `openclaw_web_fetch` also reserves that name while it remains in replayed history.
If a before-call hook or trusted
tool policy covers `web_fetch`, fetch stays local so the hook can veto the URL or request approval.
Set `tools.web.fetch.enabled: false`
or deny `web_fetch` in [tool policy](/gateway/sandbox-vs-tool-policy-vs-elevated) to remove
both options. When hosted fetch is off, the built-in tool keeps its ordinary name.

## Config

```json5
{
  tools: {
    web: {
      fetch: {
        enabled: true, // default: true
        provider: "firecrawl", // optional; omit for auto-detect
        maxChars: 20000, // default output chars; capped by maxCharsCap
        maxCharsCap: 20000, // hard cap for maxChars param
        maxResponseBytes: 750000, // max download size before truncation (32000-10000000)
        timeoutSeconds: 30,
        cacheTtlMinutes: 15,
        maxRedirects: 3,
        useTrustedEnvProxy: false, // let a trusted HTTP(S) env proxy resolve DNS
        readability: true, // use Readability extraction
        userAgent: "Mozilla/5.0 ...", // override User-Agent
        headers: {
          // optional; every value is treated as sensitive
          "X-Routing-Target": "staging",
        },
        ssrfPolicy: {
          dangerouslyAllowPrivateNetwork: false, // broad private-network opt-in; keep false by default
          allowedHostnames: ["internal.example"], // narrow exact host exception
          allowRfc2544BenchmarkRange: true, // opt-in for trusted fake-IP proxies using 198.18.0.0/15
          allowIpv6UniqueLocalRange: true, // opt-in for trusted fake-IP proxies using fc00::/7
        },
      },
    },
  },
}
```

## JavaScript-rendered pages

Some pages show their content only after JavaScript runs. If `web_fetch` gets only a
placeholder such as "Loading…", it retries through a fetch provider when one is
available. Otherwise it returns what it found, usually with a `warning` that the page
needs JavaScript. Use the [browser tool](/tools/browser) for those pages.

This retry is skipped when you set [custom request headers](#custom-request-headers),
because a provider cannot send them.

## Firecrawl fallback

If Readability extraction fails, `web_fetch` can fall back to
[Firecrawl](/tools/firecrawl) for bot-circumvention and better extraction:

```json5
{
  tools: {
    web: {
      fetch: {
        provider: "firecrawl", // optional; omit for auto-detect from available credentials
      },
    },
  },
  plugins: {
    entries: {
      firecrawl: {
        enabled: true,
        config: {
          webFetch: {
            // apiKey: "fc-...", // optional; omit for keyless starter access
            baseUrl: "https://api.firecrawl.dev",
            onlyMainContent: true,
            maxAgeMs: 172800000, // cache duration (2 days)
            timeoutSeconds: 60,
          },
        },
      },
    },
  },
}
```

`plugins.entries.firecrawl.config.webFetch.apiKey` is optional and supports
SecretRef objects. If a SecretRef is unresolved and there is no
`FIRECRAWL_API_KEY` env fallback, the Gateway still starts, but Firecrawl is unavailable
until you fix the reference. `openclaw doctor --fix`
moves legacy `tools.web.fetch.firecrawl` options to
`plugins.entries.firecrawl.config.webFetch`; existing plugin values win.

<Warning>
  This migration removes the old `tools.web.fetch.firecrawl.enabled: false` switch
  and can enable the Firecrawl plugin. To keep Firecrawl off, including search and
  scrape, set `plugins.entries.firecrawl.enabled: false`.
</Warning>

Hosted Firecrawl traffic uses `https://api.firecrawl.dev`. A `baseUrl` override
must target a private or internal endpoint, and `http://` is accepted only there.

**Documents.** PDF, Word (`.doc`, `.docx`), Excel (`.xls`, `.xlsx`), and
PowerPoint (`.ppt`, `.pptx`) files are sent to the fetch provider to read. Without a
provider, `web_fetch` reports that it cannot read the document.

Provider selection:

- `tools.web.fetch.provider` selects the provider explicitly.
- Without it, OpenClaw uses the first provider that is ready.
- Providers run on the Gateway, outside the agent's sandbox.
- With Readability disabled, `web_fetch` goes straight to the provider. If no
  provider is available, the request fails.
- When `ssrfPolicy.blockedHostnames` or a hostname allowlist is set, the provider
  fallback is skipped, because providers follow redirects that OpenClaw cannot check.

## Custom request headers

Set `tools.web.fetch.headers` to add request metadata to outbound fetches, such
as a routing header for a gateway you control.

```json5
{
  tools: {
    web: {
      fetch: {
        headers: {
          "X-Routing-Target": "${WEB_FETCH_ROUTING_TARGET}",
        },
      },
    },
  },
}
```

<Warning>
  Every configured value is treated as sensitive and redacted from exposed config
  and debug captures. The headers are still sent to every initial URL `web_fetch`
  requests, and the model chooses that URL. Configure credential headers only when
  that is the intended trust boundary.
</Warning>

- Values are plain strings with `${VAR}` substitution. SecretRef values are not
  accepted. Use `$${VAR}` for a literal `${VAR}`.
- Headers apply only to the direct request. Provider fallbacks such as
  [Firecrawl](/tools/firecrawl) never receive them.
- Invalid entries are dropped and logged by name; the rest still apply. You cannot
  set `Accept`, `Accept-Language`, `User-Agent` (use `tools.web.fetch.userAgent`), or
  connection headers such as `Content-Length`, `Transfer-Encoding`, `Connection`,
  and `Upgrade`.
- If two names differ only in case, the later entry is used.
- On a cross-origin redirect, only safe headers such as `Cache-Control`,
  `Content-Type`, and `Range` are kept.

## Trusted env proxy

To send `web_fetch` through a trusted outbound HTTP(S) proxy, set
`tools.web.fetch.useTrustedEnvProxy: true`. OpenClaw still applies hostname SSRF
checks, but lets the proxy resolve DNS. Enable this
only when the proxy is operator-controlled and enforces outbound policy after DNS
resolution.

<Note>
  If no HTTP(S) proxy env var is configured, or the target host is excluded by
  `NO_PROXY`, `web_fetch` uses its normal direct path with local DNS checks.
</Note>

## Saved output

When content exceeds the inline limit, the result includes `spill.path` and a
**Full output** location. Use `read` with that path and bounded `offset`/`limit`
to get the rest, including the rest of a document Firecrawl extracted. Saved
output keeps the untrusted-content warning and is capped at 2,000,000 characters;
`spill.truncated` marks an incomplete save.

This also works in local Docker and Podman sandboxes. Some other sandbox backends cannot
save the file; the result then says full output is unavailable.

## Limits and safety

- `maxChars` cannot exceed `tools.web.fetch.maxCharsCap` (default `20000`).
- Response bodies are cut at `maxResponseBytes` (default `750000`, range 32000-10000000), with a warning.
- Redirects are limited by `maxRedirects` (default `3`).
- Private and internal hosts are blocked unless `ssrfPolicy` allows them.

| Key under `tools.web.fetch.ssrfPolicy` | Effect                                                                                                                                                                                                                            |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `allowedHostnames`                     | Allows exact trusted hosts. Other private targets stay blocked.                                                                                                                                                                   |
| `blockedHostnames`                     | Always denies these hosts, including on redirects. `*.ads.example.com` blocks subdomains only; add `ads.example.com` to block it too. Use Punycode for internationalized domains. Also applies to remote media sent to a channel. |
| `dangerouslyAllowPrivateNetwork`       | Allows private-network targets. Enable it only when you trust the URLs the model picks.                                                                                                                                           |
| `allowRfc2544BenchmarkRange`           | Allows `198.18.0.0/15`, for a trusted fake-IP proxy that owns this range and enforces its own policy.                                                                                                                             |
| `allowIpv6UniqueLocalRange`            | The same for `fc00::/7`.                                                                                                                                                                                                          |

## Tool profiles

If you use tool profiles or allowlists, add `web_fetch` or `group:web`:

```json5
{
  tools: {
    allow: ["web_fetch"],
    // or: allow: ["group:web"]  (includes web_fetch, web_search, and x_search)
  },
}
```

## Related

- [Web Search](/tools/web) -- search the web with multiple providers
- [Web Browser](/tools/browser) -- full browser automation for JS-heavy sites
- [Firecrawl](/tools/firecrawl) -- Firecrawl search and scrape tools
