---
summary: "Use Ollama as the OpenClaw web_search provider"
read_when:
  - You want Ollama to serve the web_search tool
  - You need the host, auth, and requirement rules for Ollama search
title: "Ollama Web Search"
sidebarTitle: "Web search"
---

## Ollama Web Search

Ollama can serve the `web_search` tool. A local host needs `ollama signin`, but no
API key. Hosted search needs `baseUrl: "https://ollama.com"` and a real
`OLLAMA_API_KEY`.

Choose it during `openclaw onboard` or `openclaw configure --section web`, or set:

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

See [Ollama Web Search](/tools/ollama-search) for hosted search, a separate search host, and result limits.
