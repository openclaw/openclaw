---
summary: "DeepSeek setup (auth + model selection)"
title: "DeepSeek"
read_when:
  - You want to use DeepSeek with OpenClaw
  - You need the API key env var or CLI auth choice
---

[DeepSeek](https://www.deepseek.com) serves its models through an
OpenAI-compatible API. Follow
[OpenAI-compatible providers](/providers/openai-compatible) for install, auth,
and config; DeepSeek-specific values are below. To run DeepSeek V4 Flash
locally, see [ds4](/providers/ds4).

| Property        | Value                                                                    |
| --------------- | ------------------------------------------------------------------------ |
| Provider id     | `deepseek`                                                               |
| Package         | `@openclaw/deepseek-provider`                                            |
| Auth env var    | `DEEPSEEK_API_KEY` ([get a key](https://platform.deepseek.com/api_keys)) |
| Onboarding flag | `--auth-choice deepseek-api-key`                                         |
| Direct CLI flag | `--deepseek-api-key <key>`                                               |
| API             | OpenAI-compatible                                                        |
| Base URL        | `https://api.deepseek.com`                                               |
| Default model   | `deepseek/deepseek-v4-pro`                                               |

With `models.mode: "replace"`, onboarding also writes the built-in catalog. To see it
without a running Gateway, run
`openclaw models list --all --provider deepseek`.

## Models

| Model ref                               | Name                                      | Input       | Context   | Max output | Notes                      |
| --------------------------------------- | ----------------------------------------- | ----------- | --------- | ---------- | -------------------------- |
| `deepseek/deepseek-flash`               | DeepSeek V4.1 Flash                       | text, image | 1,000,000 | 384,000    | Main Flash model           |
| `deepseek/deepseek-v4-flash`            | DeepSeek V4.1 Flash (Legacy Alias)        | text, image | 1,000,000 | 384,000    | Legacy alias of V4.1 Flash |
| `deepseek/deepseek-v4-pro`              | DeepSeek V4 Pro                           | text        | 1,000,000 | 384,000    | Onboarding default         |
| `deepseek/deepseek-v4-flash-vision-exp` | DeepSeek V4.1 Flash (Legacy Vision Alias) | text, image | 1,000,000 | 384,000    | Legacy alias of V4.1 Flash |

<Warning>
DeepSeek retired `deepseek-chat` and `deepseek-reasoner` on July 24, 2026 at
15:59 UTC. Move configured refs to `deepseek/deepseek-flash` or
`deepseek/deepseek-v4-pro` (for example `openclaw models set deepseek/deepseek-flash`).
</Warning>

The legacy aliases keep working at Flash rates. For images, use `deepseek/deepseek-flash` (PNG, JPEG,
GIF, WebP; see [DeepSeek vision](https://api-docs.deepseek.com/guides/vision)).

Local cost estimates use peak rates, per million tokens (off-peak is half):

| Model  | Input | Output | Cached input |
| ------ | ----- | ------ | ------------ |
| Flash  | $0.30 | $1.20  | $0.006       |
| V4 Pro | $1.32 | $3.96  | $0.044       |

DeepSeek's [Models & Pricing](https://api-docs.deepseek.com/quick_start/pricing/)
page is authoritative for billing.

## Thinking and tools

- Thinking is on by default. `minimal` and `low` send low effort; `medium`, `high`, and
  `xhigh` send high; `max` sends max. `/think off` disables it.
- You can switch to DeepSeek in the middle of a session without `/new`.
- DeepSeek has no Fast mode. Flash is a model choice, not a speed tier.

## Web search

The plugin can provide `web_search` for any model through DeepSeek's search
engine (not a chat completion). Choose **DeepSeek** in **Settings → Search** or
`openclaw configure --section web`:

```json5
{
  tools: {
    web: {
      search: { provider: "deepseek" },
    },
  },
  plugins: {
    entries: {
      deepseek: {
        config: {
          webSearch: {
            apiKey: "YOUR_DEEPSEEK_API_KEY", // pragma: allowlist secret
          },
        },
      },
    },
  },
}
```

OpenClaw uses the first key it finds: the plugin search key, `DEEPSEEK_API_KEY`, then
`models.providers.deepseek.apiKey`. The last one works only while your DeepSeek base URLs
are unset or on `https://api.deepseek.com`. A key saved only in a model auth
profile is not used for search. The plugin and provider keys accept SecretRefs.

With no search provider selected, auto-detection can pick DeepSeek. Set `provider: "deepseek"`
to prevent fallback to another service.

Search always calls `api.deepseek.com`, even when chat uses a proxy. In that case, give
search a real DeepSeek key through the plugin key or `DEEPSEEK_API_KEY`, and store the proxy key in a
DeepSeek auth profile or in `models.providers.deepseek.apiKey` with
`auth: "api-key"`.

- `query`: 1–128 characters; longer queries are rejected.
- `count`: 1–10, default `tools.web.search.maxResults` or 5.
- Put operators such as `site:`, `-site:`, `lang:`, `after:`, `before:`, and
  quoted phrases in `query`. Structured filter parameters return an error.
- Results: titles, URLs, summaries, publication dates, and site names. Full pages are not fetched.

```javascript
await web_search({
  query: "OpenClaw site:github.com lang:en after:2026-10-01",
  count: 5,
});
```

DeepSeek limits each account to 100 searches per second and charges $0.75 per
1,000 successful non-empty searches. See
[DeepSeek Search & Fetch](https://api-docs.deepseek.com/guides/search/).
