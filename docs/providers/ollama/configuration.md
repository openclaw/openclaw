---
summary: "The basic, explicit, and custom base URL config shapes for the Ollama provider"
read_when:
  - You are writing the Ollama provider entry in your config
  - You want implicit discovery, a manual model list, or a custom base URL
title: "Ollama configuration"
sidebarTitle: "Configuration"
---

## Configuration

<Tabs>
  <Tab title="Basic (implicit discovery)">
    ```bash
    export OLLAMA_API_KEY="ollama-local"
    ```

    OpenClaw then finds the models on `http://127.0.0.1:11434`. With `OLLAMA_API_KEY` set, you can omit `apiKey` from a provider entry.

  </Tab>

  <Tab title="Explicit (manual models)">
    Use explicit config for hosted cloud setup, a non-default host/port, forced
    context windows, or per-model settings. Hosted `https://ollama.com` uses only
    the listed models; a self-hosted endpoint also lists its other installed models:

    ```json5
    {
      models: {
        providers: {
          ollama: {
            baseUrl: "https://ollama.com",
            apiKey: "OLLAMA_API_KEY",
            api: "ollama",
            models: [
              {
                id: "kimi-k2.6:cloud",
                name: "kimi-k2.6:cloud",
                reasoning: false,
                input: ["text", "image"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128000,
                maxTokens: 8192
              }
            ]
          }
        }
      }
    }
    ```

  </Tab>

  <Tab title="Custom base URL">
    The listed model keeps these settings; other models installed on that host are
    still discovered:

    ```json5
    {
      models: {
        providers: {
          ollama: {
            apiKey: "ollama-local",
            baseUrl: "http://ollama-host:11434", // No /v1 - native Ollama API URL
            api: "ollama", // Explicit: guarantees native tool-calling behavior
            timeoutSeconds: 600, // First event and chunk gaps: 10 minutes
            models: [
              {
                id: "qwen3:32b",
                name: "qwen3:32b",
                params: {
                  keep_alive: "15m", // Optional: keep the model loaded between turns
                },
              },
            ],
          },
        },
      },
    }
    ```

    Do not add `/v1`. Tool calling is not reliable in OpenAI-compatible mode. To send
    one model to a different server, set `baseUrl` on that model entry. It overrides the
    provider URL.

  </Tab>
</Tabs>
