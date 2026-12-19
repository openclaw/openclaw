---
summary: "Use Qianfan's unified API to access many models in OpenClaw"
read_when:
  - You want a single API key for many LLMs
  - You need Baidu Qianfan setup guidance
title: "Qianfan"
---

Qianfan is Baidu's MaaS platform: a unified, OpenAI-compatible API that routes
requests to many models behind one endpoint and API key. Follow
[OpenAI-compatible providers](/providers/openai-compatible) for install, auth,
and config; Qianfan-specific values are below.

| Property        | Value                                    |
| --------------- | ---------------------------------------- |
| Provider id     | `qianfan`                                |
| Package         | `@openclaw/qianfan-provider`             |
| Auth env var    | `QIANFAN_API_KEY` (`bce-v3/ALTAK-...`)   |
| Onboarding flag | `--auth-choice qianfan-api-key`          |
| Direct CLI flag | `--qianfan-api-key <key>`                |
| API             | OpenAI-compatible (`openai-completions`) |
| Base URL        | `https://qianfan.baidubce.com/v2`        |
| Default model   | `qianfan/deepseek-v4-pro`                |
| Default alias   | `QIANFAN`                                |

Create the key in the
[Qianfan Console](https://console.bce.baidu.com/qianfan/ais/console/apiKey):
enable Qianfan API access, pick or create an application, and generate a key.
Onboarding writes the provider config, adds the `QIANFAN` alias, and sets
`qianfan/deepseek-v4-pro` as the default model when none is configured.

## Built-in catalog

| Model ref                            | Input       | Context   | Max output | Reasoning | Notes                                                                      |
| ------------------------------------ | ----------- | --------- | ---------- | --------- | -------------------------------------------------------------------------- |
| `qianfan/deepseek-v4-pro`            | text        | 1,000,000 | 393,216    | Yes       | Current DeepSeek flagship                                                  |
| `qianfan/ernie-5.1`                  | text        | 128,000   | 65,536     | No        | Latest ERNIE text flagship                                                 |
| `qianfan/ernie-5.0`                  | text, image | 128,000   | 65,536     | Yes       | Current multimodal and thinking model                                      |
| `qianfan/deepseek-v3.2`              | text        | 128,000   | 32,768     | No        | Deprecated onboarding compatibility default; replaced by `deepseek-v4-pro` |
| `qianfan/ernie-5.0-thinking-preview` | text, image | 128,000   | 65,536     | Yes       | Deprecated alias; replaced by `ernie-5.0`                                  |

The catalog is static; there is no live model discovery. Setup saves
connection settings and aliases without copying catalog rows into your config.
Explicit `models.mode: "replace"` keeps catalog seeding enabled; custom model
rows stay intact.

Qianfan uses the OpenAI-compatible transport, not native OpenAI request
shaping. Standard OpenAI SDK features work, but provider-specific parameters
may not be forwarded. Override `models.providers.qianfan` only for a custom
base URL or model metadata:

```json5
{
  models: {
    providers: {
      qianfan: {
        baseUrl: "https://qianfan.baidubce.com/v2",
        api: "openai-completions",
        models: [
          {
            id: "deepseek-v4-pro",
            name: "DeepSeek V4 Pro",
            reasoning: true,
            input: ["text"],
            cost: {
              input: 1.771957,
              output: 3.543915,
              cacheRead: 0.147663,
              cacheWrite: 0,
            },
            contextWindow: 1000000,
            maxTokens: 393216,
          },
        ],
      },
    },
  },
}
```

## Memory embeddings

Select `qianfan` as the memory embedding provider to apply its model-specific
request limits. Configurations using `openai-compatible` for Qianfan should
change `memory.search.provider` to `qianfan` and keep their endpoint and key.

```json5
{
  memory: {
    search: {
      provider: "qianfan",
      model: "bge-large-zh",
    },
  },
}
```

The plugin reuses your Qianfan connection and resolves credentials from your
saved profile or `QIANFAN_API_KEY`. An explicit remote API key or
Authorization header takes precedence; a different remote endpoint requires
its own credentials. Each memory embedding request is limited to 16 inputs for
`bge-large-zh`, `bge-large-en`, and `Embedding-V1`, following
[Baidu's documented batch limits](https://ai.baidu.com/ai-doc/WENXINWORKSHOP/Ultiovtgu).
Other models keep the compatible transport's batching behavior.

## Troubleshooting

- Check that your API key starts with `bce-v3/ALTAK-` and has Qianfan API
  access enabled in the Baidu Cloud console.
- If models are not listed, confirm your account has the Qianfan service
  activated.
- See the [Qianfan API docs](https://cloud.baidu.com/doc/qianfan-api/s/3m7of64lb).
