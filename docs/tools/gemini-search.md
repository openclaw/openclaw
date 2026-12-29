---
summary: "Gemini web search with Google Search grounding"
read_when:
  - You want to use Gemini for web_search
  - You want to use your Google AI Ultra plan or a Gemini API key for search
  - You want Google Search grounding
  - Your Gemini gateway requires request headers
title: "Gemini search"
---

Gemini answers `web_search` queries with one AI-written answer, backed by live
[Google Search grounding](https://ai.google.dev/gemini-api/docs/grounding) and
citations.

Use a [Google AI Ultra plan](/providers/google-ai-ultra-plan) sign-in or a Gemini
API key.

## Use your Google AI Ultra plan

[Sign in with Google](/providers/google-ai-ultra-plan#sign-in). To select Gemini
explicitly:

```json5
{
  tools: {
    web: {
      search: {
        provider: "gemini",
      },
    },
  },
}
```

No search API key is needed, and searches use your plan allowance. If a search API
key is configured, OpenClaw uses the key instead.

Google can change what the plan allows during its pilot. If Google refuses a plan
search, use a Gemini API key.

## Get an API key

<Steps>
  <Step title="Create a key">
    Go to [Google AI Studio](https://aistudio.google.com/apikey) and create an
    API key.
  </Step>
  <Step title="Store the key">
    Set `GEMINI_API_KEY` in the Gateway environment, reuse
    `models.providers.google.apiKey`, or configure a dedicated web-search key via:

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
      google: {
        config: {
          webSearch: {
            apiKey: "AIza...", // optional if GEMINI_API_KEY or models.providers.google.apiKey is set
            baseUrl: "https://generativelanguage.googleapis.com/v1beta", // optional; falls back to models.providers.google.baseUrl
            headers: {
              "X-Routing-Target": "staging",
              "X-Gateway-Token": {
                source: "env",
                provider: "default",
                id: "GEMINI_GATEWAY_TOKEN",
              },
            },
            model: "gemini-3.6-flash", // default
          },
        },
      },
    },
  },
  tools: {
    web: {
      search: {
        provider: "gemini",
      },
    },
  },
}
```

OpenClaw uses the first credential it finds, in this order:

1. `plugins.entries.google.config.webSearch.apiKey`
2. `GEMINI_API_KEY`
3. `models.providers.google.apiKey`
4. Your configured Google account, including a Google AI Ultra plan sign-in

For a gateway install, put env keys in `~/.openclaw/.env`.

### Request headers

Set `plugins.entries.google.config.webSearch.headers` when your proxy or gateway
needs extra request headers. If a header contains a secret, use a
[SecretRef](/gateway/secrets) as shown above. OpenClaw does not treat plain string
values as secrets.

- OpenClaw always sets `Content-Type`, `x-goog-api-key`, and `x-goog-api-client`.
  Your values for these are ignored.
- `Content-Length`, `Host`, `Transfer-Encoding`, and similar transport headers make
  the search fail.
- Headers in `models.providers.google.headers` are not used for web search.

<a id="how-it-works" />

## Supported parameters

| Parameter                                               | Support                                                    |
| ------------------------------------------------------- | ---------------------------------------------------------- |
| `query`                                                 | Yes                                                        |
| `count`                                                 | Accepted, but Gemini always returns one synthesized answer |
| `freshness`: `day` (`pd`)                               | Yes. Asks for recent results, not a strict 24-hour range   |
| `freshness`: `week`, `month`, `year` (`pw`, `pm`, `py`) | API key only. Plan searches reject it                      |
| `date_after`, `date_before`                             | API key only. Plan searches reject them                    |
| `country`, `language`, `domain_filter`                  | Not supported                                              |

## Model selection

The API-key default is `gemini-3.6-flash`. Set
`plugins.entries.google.config.webSearch.model` to pin another Gemini model that
supports grounding and is available to your key.

The plan uses your configured search model when it is
[supported by the plan](/providers/google-ai-ultra-plan#choose-a-model).
Otherwise, plan searches use `gemini-4-hydrogen`.

For API-key requests, Gemini 3 grounding is billed per search query, while Gemini
2.5 grounding is billed per prompt. See
[Google Search grounding pricing](https://ai.google.dev/gemini-api/docs/google-search#pricing).

## Base URL overrides

Set `plugins.entries.google.config.webSearch.baseUrl` to route Gemini web search
through a proxy or a custom Gemini-compatible endpoint. If it is unset, OpenClaw
uses `models.providers.google.baseUrl`.

## Related

- [Web Search overview](/tools/web) -- all providers and auto-detection
- [Google AI Ultra plan](/providers/google-ai-ultra-plan) -- sign-in, eligibility, and plan allowance
- [Brave Search](/tools/brave-search) -- structured results with snippets
- [Perplexity Search](/tools/perplexity-search) -- structured results with domain filtering
- [Kimi search](/tools/kimi-search) -- Kimi web search via Moonshot
