---
summary: "Ollama Web Search via a local Ollama host or the hosted Ollama API"
read_when:
  - You want to use Ollama for web_search
  - You want a key-free web_search provider
  - You want to use hosted Ollama Web Search with OLLAMA_API_KEY
  - You need Ollama Web Search setup guidance
title: "Ollama web search"
---

**Ollama Web Search** is a bundled `web_search` provider that returns titles, URLs, and
snippets. Use it in one of two ways:

- **Local Ollama:** no API key. You need a running Ollama host and `ollama signin`.
- **Hosted search:** no local Ollama. You need an `OLLAMA_API_KEY`.

## Setup

### Local Ollama

<Steps>
  <Step title="Start Ollama">
    Make sure Ollama is installed and running.
  </Step>
  <Step title="Sign in">
    ```bash
    ollama signin
    ```
  </Step>
  <Step title="Choose Ollama Web Search">
    ```bash
    openclaw configure --section web
    ```

    Select **Ollama Web Search** as the provider.

  </Step>
</Steps>

### Hosted Ollama

1. Create an [Ollama API key](https://docs.ollama.com/api/authentication#api-keys)
   and set `OLLAMA_API_KEY` in the Gateway environment.
2. Set `plugins.entries.ollama.config.webSearch.baseUrl` to `https://ollama.com`. To send
   your Ollama **model** traffic there too, set `models.providers.ollama.baseUrl` instead.
3. Run `openclaw configure --section web` and select **Ollama Web Search**.

<Note>
  OpenClaw does not select Ollama Web Search over another provider that has credentials.
  To use it, set `tools.web.search.provider: "ollama"`.
</Note>

## Config

```json5
{
  tools: {
    web: {
      search: {
        provider: "ollama",
      },
    },
  },
}
```

`tools.web.search.maxResults` sets the default result count (5 when unset). A search's
`count` argument overrides it. `tools.web.search.timeoutSeconds` sets the timeout (15
seconds when unset).

To set the host for web search only:

```json5
{
  plugins: {
    entries: {
      ollama: {
        config: {
          webSearch: {
            baseUrl: "http://ollama-host:11434",
          },
        },
      },
    },
  },
}
```

To use the same host for models and web search:

```json5
{
  models: {
    providers: {
      ollama: {
        baseUrl: "http://ollama-host:11434",
      },
    },
  },
}
```

Write `baseUrl`, not `baseURL`, which config validation rejects. The default host is
`http://127.0.0.1:11434`.

Hosted search and models, without local Ollama:

```json5
{
  models: {
    providers: {
      ollama: {
        baseUrl: "https://ollama.com",
        apiKey: { source: "env", provider: "default", id: "OLLAMA_API_KEY" },
      },
    },
  },
  tools: {
    web: {
      search: {
        provider: "ollama",
      },
    },
  },
}
```

`models.providers.ollama.apiKey` takes a literal key or a SecretRef object. OpenClaw sends
a bare `"OLLAMA_API_KEY"` string as the key itself and does not read the environment.

## Auth and request routing

Web search has no API key field of its own. It uses `models.providers.ollama.apiKey` or
`OLLAMA_API_KEY`.

With a local host, OpenClaw sends searches through that host. If they fail and
`OLLAMA_API_KEY` is set, it tries `https://ollama.com` with that key. It does not send the
key to the local host.

Setup warns you if the local host is unreachable or not signed in, or if hosted search has
no API key. You can still select the provider.

## Related

- [Web Search overview](/tools/web) -- all providers and auto-detection
- [Ollama](/providers/ollama) -- Ollama model setup and cloud/local modes
