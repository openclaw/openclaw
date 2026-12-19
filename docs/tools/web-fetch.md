---
summary: "web_fetch tool -- HTTP fetch with readable content extraction"
read_when:
  - You want to fetch a URL and extract readable content
  - You need to configure web_fetch or its Firecrawl fallback
  - You want to understand web_fetch limits and caching
title: "Web fetch"
sidebarTitle: "Web Fetch"
---

`web_fetch` does a plain HTTP GET and extracts readable content (HTML to
markdown or text). It does **not** execute JavaScript. For JS-heavy sites or
login-protected pages, use the [Web Browser](/tools/browser) instead.

Extraction keeps block boundaries (quotes, figure captions, collapsible sections,
definition lists) and drops text hidden by inline styles, including zero X or Y
scale transforms such as `scale(0, 0)` and `scale3d(0, 0, 0)`.

## Quick start

Enabled by default, no configuration needed:

```javascript
await web_fetch({ url: "https://example.com/article" });
```

## Tool parameters

<ParamField path="url" type="string" required>
URL to fetch. `http(s)` only.
</ParamField>

<ParamField path="extractMode" type="'markdown' | 'text'" default="markdown">
Output format after main-content extraction. Text mode normalizes prose
whitespace but keeps whitespace inside fenced code blocks, removes link
destinations, keeps headings, paragraphs, and list items on separate lines, and
leaves literal Markdown syntax in HTML pages as visible text.
</ParamField>

<ParamField path="maxChars" type="number">
Truncate output to this many characters. Clamped to `tools.web.fetch.maxCharsCap`.
</ParamField>

## Result

`web_fetch` returns a structured result with these fields:

- Request metadata: `url`, `finalUrl`, `status`, `extractMode`, and `extractor`
- Optional response metadata: `contentType`, `title`, and `warning` (omitted when absent)
- Wrapped content metadata: `externalContent`, `truncated`, `length`, `rawLength`,
  `fetchedAt`, `tookMs`, and `text`
- Optional `cached: true` on a cache hit
- Optional `spill: { path, chars, truncated? }` when truncated content was saved
  to a file (see [Saved output](#saved-output))

`length` is the wrapped `text` length; `rawLength` is the length before
external-content wrapping. The model does not see `extractor`, `length`,
`rawLength`, `fetchedAt`, and `tookMs`; tool details, hooks, and Code Mode keep
them.

`text`, `title`, and `warning` share `maxChars`. Titles and warnings keep at most
256 characters each, and together at most 512 characters or half of `maxChars`;
warnings win over titles. `truncated` is also true when metadata is shortened.
`contentType`, `extractor`, and `fetchedAt` are capped at 256, 128, and 64
characters. A redirect or provider URL longer than 2,048 characters is replaced
by the requested `url` and marks the result truncated.

## How it works

<Steps>
  <Step title="Fetch">
    Sends an HTTP GET with a Chrome-like User-Agent and `Accept-Language`
    header. Blocks private/internal hostnames and re-checks redirects.
  </Step>
  <Step title="Extract">
    Runs Readability (main-content extraction) on a background worker so HTML
    parsing does not block the Gateway.
  </Step>
  <Step title="Fallback (optional)">
    If Readability fails and a fetch provider is available, retries through
    that provider (for example Firecrawl's bot-circumvention mode). The same
    retry runs for pages that need JavaScript; see
    [JavaScript-rendered pages](#javascript-rendered-pages).
  </Step>
  <Step title="Cache">
    Results are cached for 15 minutes (configurable). A result is reused only
    if it was fetched with the same `maxResponseBytes` limit.
  </Step>
</Steps>

Set `tools.web.fetch.cacheTtlMinutes: 0` to bypass the fetch cache for reads and
writes. A positive value limits reuse to the current request's TTL; cached
entries still expire at their original deadline. Provider-side caching, such as Firecrawl's `maxAgeMs`, is configured
separately.

Decoding uses the byte-order mark first, then the HTTP `Content-Type` charset,
then the XML declaration or HTML charset metadata (ignoring commented-out
declarations), then UTF-8. ASCII-compatible documents that claim UTF-16 in their
metadata are decoded as UTF-8; declared legacy encodings such as Windows-1252
are supported.

If a fetch is still pending after five seconds, the channel shows
`Fetching page content...`. The line never contains page content. Cancelling the
call (or reaching its timeout) stops the fetch, any provider fallback, and
Readability extraction, and the call fails without writing to the cache.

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

Some pages return 200 but show content only after JavaScript runs, so Readability
sees a placeholder such as "Loading…" or "You need to enable JavaScript".
`web_fetch` treats a result as incomplete when the extracted text is under 2,000
characters and one of these is true:

- the page has an empty app mount point (`<div id="root">`, `#__next`, or `#app`)
- the text is a JavaScript or loading placeholder
- the text only comes from a `<noscript>` block
- the text is under 500 characters and the page loads scripts

If a fetch provider is available, `web_fetch` retries through it and uses the
provider result only when it has more text and is not a placeholder. Otherwise
it returns the direct result; for the first three cases it adds a `warning` that
the page needs JavaScript, a cue to use the [browser tool](/tools/browser).

This retry is skipped for requests with
[custom request headers](#custom-request-headers), because a provider cannot send
them. When Readability extracts no text at all, the provider fallback still runs,
including with custom headers.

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
`FIRECRAWL_API_KEY` env fallback, Gateway startup fails. `openclaw doctor --fix`
moves legacy `tools.web.fetch.firecrawl` options to
`plugins.entries.firecrawl.config.webFetch`; existing plugin values win.

<Warning>
  Doctor removes the old `tools.web.fetch.firecrawl.enabled: false` switch, which
  disabled only the fetch fallback. Migrating other Firecrawl settings, or
  existing `webFetch` settings while `plugins.entries.firecrawl.enabled` is
  unset, can enable the plugin. Review `tools.web.fetch.provider` first. To
  disable Firecrawl entirely (search and scrape too), set
  `plugins.entries.firecrawl.enabled: false`.
</Warning>

Hosted Firecrawl traffic uses `https://api.firecrawl.dev`. A `baseUrl` override
must target a private or internal endpoint, and `http://` is accepted only there.

**Documents.** PDF, Word (`.doc`, `.docx`), Excel (`.xls`, `.xlsx`), and
PowerPoint (`.ppt`, `.pptx`) downloads, including legacy Office files served as
`application/x-cfb`, are sent to the fetch provider to read. The format is
detected from the content type, the filename (including the original link after
a redirect), or the first bytes of the download. Without a provider, `web_fetch`
reports that it cannot read the document. CSV files served as
`application/vnd.ms-excel` are read directly.

Provider selection:

- `tools.web.fetch.provider` selects the provider explicitly.
- Without it, OpenClaw uses the first ready provider from configured
  credentials. Enabled plugins such as Firecrawl provide one by declaring
  `contracts.webFetchProviders`.
- On releases that include [#226471](https://github.com/openclaw/openclaw/pull/226471),
  sandboxed `web_fetch` calls can use the same providers as non-sandboxed
  sessions. Releases before that change, including
  `2026.12.15`, allow bundled providers and installed providers with verified
  official npm or ClawHub provenance; third-party external fetch plugins stay
  excluded. Provider plugins run on the Gateway, outside the agent's sandbox.
- With Readability disabled, `web_fetch` goes straight to the provider. If no
  provider is available, the request fails.
- Providers follow redirects outside the host policy. When
  `ssrfPolicy.blockedHostnames` or a hostname allowlist is set, the provider
  fallback is skipped and the direct-fetch error is returned. A provider result
  whose final URL is on a blocked or private host is refused.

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
- Invalid entries are dropped per request and logged by name; the rest still
  apply. Dropped names: `Accept`, `Accept-Language`, and `User-Agent` (use
  `tools.web.fetch.userAgent`), framing and hop-by-hop names such as
  `Content-Length`, `Transfer-Encoding`, `Connection`, and `Upgrade`, and names
  that are not valid HTTP tokens, such as `"X Routing Target"`. Values with CR,
  LF, NUL, or characters above `U+00FF` are dropped.
- Names that differ only in case collapse to the later entry. If that entry is
  unusable, neither is sent.
- The fetch cache is keyed on the headers actually sent.
- On a cross-origin redirect, only safe headers such as `Cache-Control`,
  `Content-Type`, and `Range` are kept.

## Trusted env proxy

To send `web_fetch` through a trusted outbound HTTP(S) proxy, set
`tools.web.fetch.useTrustedEnvProxy: true`. OpenClaw still applies hostname SSRF
checks, but lets the proxy resolve DNS instead of pinning it locally. Enable this
only when the proxy is operator-controlled and enforces outbound policy after DNS
resolution.

<Note>
  If no HTTP(S) proxy env var is configured, or the target host is excluded by
  `NO_PROXY`, `web_fetch` falls back to the normal strict path with local DNS
  pinning. Hostname matching ignores case and a single trailing DNS dot in
  either the URL or the `NO_PROXY` entry.
</Note>

## Saved output

When content exceeds the inline limit, the result includes `spill.path` and a
**Full output** location. Use `read` with that path and bounded `offset`/`limit`
to get the rest, including the rest of a document Firecrawl extracted. Saved
output keeps the untrusted-content warning and is capped at 2,000,000 characters;
`spill.truncated` marks an incomplete save.

Local Docker and Podman sandboxes save the file in their private input-staging
area, readable through the sandbox reader, even with a read-only workspace. Other
backends, including remote-shell sandboxes, need an input-staging capability;
without it, the result says full output is unavailable.

## Limits and safety

- `maxChars` is clamped to `tools.web.fetch.maxCharsCap` (default `20000`)
- Response body is capped at `maxResponseBytes` (default `750000`, clamped to
  32000-10000000) before parsing; oversized responses are truncated with a warning
- Private/internal hostnames are blocked
- `tools.web.fetch.ssrfPolicy.allowedHostnames` allows exact trusted hosts while leaving other private/internal targets blocked
- `tools.web.fetch.ssrfPolicy.blockedHostnames` denies exact hosts and wildcard subdomains before DNS and allow rules, including on redirects and with private-network access enabled. For example, `["tracker.example.com", "*.ads.example.com"]` blocks those hosts without requiring a full allowlist. Wildcards do not match the apex; add `ads.example.com` separately to block it. Matching ignores case and trailing dots; use ASCII/Punycode for internationalized domains. Empty or unset adds no denials. The same deny list also applies when OpenClaw downloads remote media to send to a channel, including `message` tool attachments and sends and channel reply media; the other `ssrfPolicy` settings do not
- `tools.web.fetch.ssrfPolicy.dangerouslyAllowPrivateNetwork` broadly permits private-network targets; enable it only when model-selected URLs are trusted in this deployment
- `tools.web.fetch.ssrfPolicy.allowRfc2544BenchmarkRange` and
  `tools.web.fetch.ssrfPolicy.allowIpv6UniqueLocalRange` are narrow opt-ins
  for trusted fake-IP proxy stacks; leave them unset unless your proxy owns
  those synthetic ranges and enforces its own destination policy
- Redirects are checked and limited by `maxRedirects` (default `3`)
- `web_fetch` is best-effort -- some sites need the [Web Browser](/tools/browser)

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
