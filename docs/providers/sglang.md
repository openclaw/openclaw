---
summary: "Run OpenClaw with SGLang (OpenAI-compatible self-hosted server)"
read_when:
  - You want to run OpenClaw against a local SGLang server
  - You want OpenAI-compatible /v1 endpoints with your own models
title: "SGLang"
---

SGLang serves open-weight models through an OpenAI-compatible HTTP API. OpenClaw can discover the models your server offers.

| Property                  | Value                                                        |
| ------------------------- | ------------------------------------------------------------ |
| Provider id               | `sglang`                                                     |
| Auth env var              | `SGLANG_API_KEY` (any non-empty value if server has no auth) |
| Onboarding flag           | `--auth-choice sglang`                                       |
| API                       | OpenAI-compatible (`openai-completions`)                     |
| Default base URL          | `http://127.0.0.1:30000/v1`                                  |
| Default model placeholder | `sglang/Qwen/Qwen3-8B`                                       |

## Getting started

<Steps>
  <Step title="Start SGLang">
    Launch SGLang with an OpenAI-compatible server that exposes `/v1` endpoints.
    The usual base URL is `http://127.0.0.1:30000/v1`.
  </Step>
  <Step title="Set an API key">
    Any value works if no auth is configured on your server:

    ```bash
    export SGLANG_API_KEY="sglang-local"
    ```

  </Step>
  <Step title="Run onboarding or set a model directly">
    ```bash
    openclaw onboard --auth-choice sglang
    ```

    Or configure the model manually:

    ```json5
    {
      agents: {
        defaults: {
          model: { primary: "sglang/your-model-id" },
        },
      },
    }
    ```

  </Step>
</Steps>

## Model discovery (implicit provider)

When `SGLANG_API_KEY` is set (or an auth profile exists) and you **do not**
define `models.providers.sglang`, OpenClaw lists the models from
`http://127.0.0.1:30000/v1/models`.

If you set `models.providers.sglang` yourself, for example for a custom base
URL, OpenClaw uses only the models you declare. Add `"sglang/*": {}` to
`agents.defaults.models` to also include every model the server advertises.

## Explicit configuration (manual models)

Use explicit config when:

- SGLang runs on a different host/port.
- You want to pin `contextWindow`/`maxTokens` values.
- Your server requires a real API key (or you want to control headers).

```json5
{
  models: {
    providers: {
      sglang: {
        baseUrl: "http://127.0.0.1:30000/v1",
        apiKey: "${SGLANG_API_KEY}",
        api: "openai-completions",
        models: [
          {
            id: "your-model-id",
            name: "Local SGLang Model",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128000,
            maxTokens: 8192,
          },
        ],
      },
    },
  },
}
```

## Advanced configuration

<AccordionGroup>
  <Accordion title="Qwen thinking control">
    If your Qwen chat template supports `enable_thinking`, set `reasoning: true` and
    `compat: { thinkingFormat: "qwen-chat-template" }` on its `models.providers.sglang.models[]`
    entry, so OpenClaw can turn thinking off for short background tasks.
  </Accordion>

  <Accordion title="Prompt-cache reporting">
    SGLang reuses cached prompt prefixes by default, but its usage payload
    reports cached prompt tokens only when the server is started with
    `--enable-cache-report`. OpenClaw then maps
    `usage.prompt_tokens_details.cached_tokens` to `cacheRead` and reports the
    uncached remainder as input. Without the flag, `cacheRead` stays `0` even
    when SGLang's own cache hit rate is high.

  </Accordion>

  <Accordion title="Troubleshooting">
    **Server not reachable**

    Verify the server is running and responding:

    ```bash
    curl http://127.0.0.1:30000/v1/models
    ```

    **Auth errors**

    If requests fail with auth errors, set a real `SGLANG_API_KEY` that matches
    your server configuration, or configure the provider explicitly under
    `models.providers.sglang`.

  </Accordion>
</AccordionGroup>

## Related

<CardGroup cols={2}>
  <Card title="Model selection" href="/concepts/model-providers" icon="layers">
    Choosing providers, model refs, and failover behavior.
  </Card>
  <Card title="Configuration reference" href="/gateway/configuration-reference" icon="gear">
    Full config schema including provider entries.
  </Card>
</CardGroup>
