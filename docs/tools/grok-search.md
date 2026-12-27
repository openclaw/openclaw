---
summary: "Grok web search via xAI web-grounded responses"
read_when:
  - You want to use Grok for web_search
  - You want to use xAI OAuth or an XAI_API_KEY for web search
title: "Grok search"
---

Grok answers `web_search` queries with one AI-written answer, backed by live search
results and citations from xAI.

Grok uses your xAI OAuth sign-in when you have one, or an xAI API key. The same
credential also powers the `x_search` tool for X (formerly Twitter) posts and the
`code_execution` tool. A key stored at `plugins.entries.xai.config.webSearch.apiKey`
is also a fallback for the bundled xAI model provider.

For post-level X metrics (reposts, replies, bookmarks, views), use
[`x_search`](/tools/web#x_search) with the exact post URL or status ID
instead of a broad search query.

## Onboarding and configure

Choose **Grok** during `openclaw onboard` or `openclaw configure --section web`.
OpenClaw reuses an existing xAI OAuth profile, or asks for an API key if there is none.

It then offers to enable `x_search` with the same credential and to set its model. You
can skip this and configure `x_search` later.

## Sign in or get an API key

The `xai` plugin ships with OpenClaw, so you do not need to install it.

<Steps>
  <Step title="Use xAI OAuth">
    If you already signed in with xAI during onboarding or model auth, choose
    Grok as the `web_search` provider. No separate API key is required:

    ```bash
    openclaw onboard --auth-choice xai-oauth
    openclaw config set tools.web.search.provider grok
    ```

  </Step>
  <Step title="Use an API key fallback">
    Get an API key from [xAI](https://console.x.ai/) when OAuth is unavailable
    or you intentionally want key-backed web-search config.
  </Step>
  <Step title="Store the key">
    Set `XAI_API_KEY` in the Gateway environment, or configure via:

    ```bash
    openclaw configure --section web
    ```

  </Step>
</Steps>

## Config

```json5
{
  plugins: {
    entries: {
      xai: {
        config: {
          webSearch: {
            apiKey: "xai-...", // optional if xAI OAuth or XAI_API_KEY is available
            baseUrl: "https://api.x.ai/v1", // optional Responses API proxy/base URL override
          },
        },
      },
    },
  },
  tools: {
    web: {
      search: {
        provider: "grok",
      },
    },
  },
}
```

**Credential alternatives:** `openclaw models auth login --provider xai
--method oauth`, `XAI_API_KEY` in the Gateway environment, or
`plugins.entries.xai.config.webSearch.apiKey`. For a gateway install, put env
vars in `~/.openclaw/.env`.

<a id="how-it-works" />

## Supported parameters

Grok supports `query`. `count` is accepted, but Grok always returns one synthesized
answer. Filters are not supported.

The default timeout is 60 seconds. Change it with `tools.web.search.timeoutSeconds`.

If the OAuth sign-in cannot be refreshed, sign in again with
`openclaw models auth login --provider xai --method oauth`.

## Base URL overrides

Set `plugins.entries.xai.config.webSearch.baseUrl` to route Grok web search through a
proxy or an xAI-compatible Responses endpoint. OpenClaw posts to
`<baseUrl>/responses`. `x_search` uses the same URL unless
`plugins.entries.xai.config.xSearch.baseUrl` is set.

## Related

- [Web Search overview](/tools/web) -- all providers and auto-detection
- [x_search in Web Search](/tools/web#x_search) -- first-class X search via xAI
- [Gemini Search](/tools/gemini-search) -- AI-synthesized answers via Google grounding
- [Kimi search](/tools/kimi-search) — the Moonshot-backed search tool
