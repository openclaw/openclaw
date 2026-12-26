---
summary: "web_fetch tool -- HTTP fetch with readable content extraction"
read_when:
  - You want to fetch a URL and extract readable content
  - You need to configure web_fetch or choose a fallback provider
  - You want to understand web_fetch limits and caching
title: "Web fetch"
sidebarTitle: "Web Fetch"
---

`web_fetch` does a plain HTTP GET and extracts readable content (HTML to
markdown or text). It does **not** execute JavaScript. For JS-heavy sites or
login-protected pages, use the [Web Browser](/tools/browser) instead.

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
| `nextStep`                           | What to try when the response contains no readable content.                             |
| `truncated`, `length`, `rawLength`   | Whether content was cut, and its length with and without the untrusted-content wrapper. |
| `fetchedAt`, `tookMs`, `cached`      | When it was fetched, how long it took, and whether it came from the cache.              |
| `spill: { path, chars, truncated? }` | Where the rest was saved. See [Saved output](#saved-output).                            |

The model does not see `extractor`, `length`, `rawLength`, `fetchedAt`, and `tookMs`.
Hooks and Code Mode do. `text`, `title`, and `warning` share the `maxChars` limit.

## How it works

1. OpenClaw sends a direct HTTP GET. It checks the destination and every redirect against your network policy.
2. A `204 No Content` or `205 Reset Content` response returns directly without a provider call. For HTML, OpenClaw extracts the main content locally with Readability.
3. If the request fails, the page yields no useful text (for example, only a JavaScript placeholder), or the response is a PDF or Office document, OpenClaw can retry the public URL through your [selected fetch provider](#provider-selection).
4. If the page is still unreadable, the agent tries the [browser tool](/tools/browser) first if it is available. If the browser is unavailable or cannot read the page, the agent tells you. If no fetch provider is available for a public URL, you can set one up in **Plugins, Web category**. If the selected provider reports a rate limit, retry later or check its quota. If its credential is unavailable, repair it and run `openclaw secrets reload`.
5. It caches the result for 15 minutes. Set `tools.web.fetch.cacheTtlMinutes: 0` to turn the cache off. A provider can have its own cache, such as Firecrawl's `maxAgeMs`.

Local, private, and tailnet URLs are never sent to a provider. If your network policy allows one, OpenClaw can fetch it directly; a blocked URL stays blocked. A hostname allowlist or `ssrfPolicy.blockedHostnames` also disables provider fallback, because OpenClaw cannot check redirects followed by the provider.

If a fetch takes more than five seconds, the channel shows
`Fetching page content...`.

## Provider selection

If `tools.web.fetch.provider` is unset, `web_fetch` uses only the built-in fetcher. Changing the search provider or adding an API key does not select a fetch fallback. For example, you can use Brave for search and TinyFish for fetch.

Installing a ready plugin from a chat card, the Control UI, or the CLI with a running Gateway can replace the search provider, fetch provider, or both. The install result tells you what changed. See [Install plugins](/plugins/manage-plugins#install-plugins) for readiness checks and exceptions.

To choose a different fallback, or select one after adding credentials:

- **Settings:** Open **Agents → Agent defaults → Tools → Web tools → Fetch** and enter the provider ID in **Web fetch provider**. The [search provider setting](/tools/web#search-settings) is separate.
- **CLI:** Run `openclaw infer web providers` to list IDs, then `openclaw config set tools.web.fetch.provider <id>`. To explicitly choose no plugin fallback, run `openclaw config unset tools.web.fetch.provider`. This records the choice even if the field was already empty; Doctor will not select a provider later. If an included file owns the provider and the root still needs to record the opt-out, the command refuses without changing either file. Remove only the named field from the named include, keep the `$include` in place, then immediately rerun the same command. If OpenClaw cannot identify a single safe file, ask the config owner to locate the authoritative setting rather than guessing. If only the include selected a provider, the Gateway keeps serving between steps without a plugin fallback or hosted fetch, even after restart. If a root override hides another provider in the include, remove the included field first: the root override stays active until the retry clears it. OpenClaw never reports a successful opt-out with the hidden fallback still selected.

When upgrading from a credential-ordered release (2026.12.21 or earlier), OpenClaw preserves an explicit provider or recorded opt-out. If there is no saved choice, the released plugin registry does not say which provider won. Refreshing it can erase a previous registration, and a matching install receipt identifies the installed package, not the earlier recipient. Even if only one provider is ready now, startup and Doctor leave an unverifiable slot unset. Built-in fetch keeps working. To restore an optional plugin fallback, select its provider. To allow the normal hosted-tool policy without a plugin fallback, explicitly clear the slot with the updated CLI. A later key does not make Doctor select a provider. A new fetch capability that reuses a search credential is not selected on your behalf.

Upgrade and Doctor do not run executable secret providers to infer an earlier selection. An unreadable credential is not a reason to choose another provider. If no current legacy candidate has a configured credential or secret reference, missing history is a warning, not a reason to stop a managed update. A shared search key does not block a newly added fetch capability when the earlier inventory identifies the same plugin as search-only and the current search descriptor declares that credential. Without that evidence, a usable fetch credential still needs a choice, even if it is stored under search settings. A separate fetch-only key or reference also needs a choice. Built-in fetch continues, and hosted fetch stays off across restart. An unavailable saved choice or a currently configured, unresolved candidate still needs attention before a managed update can switch releases. Recording a choice does not guarantee the next build still has that plugin. If it disappears, restore it, select another provider, or explicitly clear the slot; OpenClaw will not replace it on your behalf. To retain a plugin fallback, make sure its plugin is installed and enabled on the current release (`openclaw plugins enable <plugin-id>`), select its fetch provider, then retry the update. To update with no plugin fallback, run `openclaw config set tools.web.fetch.enabled false` on the installed release, then retry the update. This temporarily pauses web fetch, not the Gateway. After the update succeeds, run `openclaw config unset tools.web.fetch.provider` with the updated CLI. Only then restore `tools.web.fetch.enabled`: unset it if it previously used the default, or set it back to `true` if it was explicitly enabled. For externally managed config, use your normal writable deployment source. An ordinary start keeps the Gateway available; uncertainty does not enable hosted fetch.

If your config uses `$include`, is read-only, or is mounted as a single file, a managed update stops before switching releases when that fallback needs to be saved. Set `tools.web.fetch.provider` in the file or managed config source that owns your fetch settings, then retry the update. For an externally managed image, make the same change before replacing it. If you start the new Gateway without that edit, startup names the setting and provider in its warning; the valid config stays untouched, and fetch stays direct-only until you select a fallback.

If a write fails, the Gateway keeps serving. It does not switch to model-hosted fetch while the previous choice is unverified. Restore an unreadable secret source before explicitly selecting its provider. Neither a current environment key nor a config value or file reference proves which service was used before. A verified fresh writable profile records completion without selecting or enabling a plugin, even if fetch or plugins start disabled. Enabling them later then uses the normal hosted-tool policy. Creating a missing config file does not establish freshness by itself: existing database contents or earlier migration records are evidence of a retained installation. An unrelated write leaves its fetch choice unsettled. Managed preflight also checks for a current fetch source when the config is missing but the installation still has a state database or legacy files. This also works when the root owns the completion record and fetch settings live in an include; OpenClaw leaves that included file unchanged. If history was lost before completion could be saved, the Gateway stays direct-only until you select a provider or explicitly record no plugin fallback with the command above.

## Config

```json5
{
  tools: {
    web: {
      fetch: {
        enabled: true, // default: true
        provider: "firecrawl", // optional fetch fallback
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
placeholder such as "Loading…", it can retry through your selected fetch provider.
Otherwise it returns what it found, usually with a `warning` that the page
needs JavaScript. Use the [browser tool](/tools/browser) for those pages.

This retry is skipped when you set [custom request headers](#custom-request-headers),
because a provider cannot send them.

<a id="firecrawl-fallback" />

## Provider fallback

A selected provider can retry eligible public URLs when direct extraction is insufficient. Providers have their own credentials, limits and configuration; see [Firecrawl](/tools/firecrawl) and [TinyFish](/tools/tinyfish#use-an-api-key) for examples.

**Documents.** PDF, Word (`.doc`, `.docx`), Excel (`.xls`, `.xlsx`), and
PowerPoint (`.ppt`, `.pptx`) files cannot be extracted locally. For a public document,
`web_fetch` can ask the selected provider to read it. Without one, it reports that it cannot read the document.

Provider limits:

- Providers run on the Gateway, outside the agent's sandbox.
- With Readability disabled, HTML still gets a direct GET, but extracting its text requires a selected provider.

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
  [Firecrawl](/tools/firecrawl) never receive them. If a request with custom headers succeeds but returns a text or HTML response with an empty or whitespace-only body, `web_fetch` keeps the direct result and includes guidance rather than replacing it with a provider’s copy.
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
`spill.truncated` marks an incomplete save. Outside
sandboxes, it is [removed after 30 days without activity](/tools#large-tool-results) in the conversation.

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
