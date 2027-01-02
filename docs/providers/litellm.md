---
summary: "Run OpenClaw through LiteLLM Proxy for unified model access and cost tracking"
title: "LiteLLM"
read_when:
  - You want to route OpenClaw through a LiteLLM proxy
  - You need cost tracking, logging, or model routing through LiteLLM
---

[LiteLLM](https://litellm.ai) is an open-source LLM gateway with one API for 100+ model providers.
Use it for central cost tracking, logging, virtual keys with spend limits, and backend failover.

## Quick start

<Tabs>
  <Tab title="Onboarding (recommended)">
    ```bash
    openclaw onboard --auth-choice litellm-api-key
    ```

    Onboarding prompts for the proxy base URL (default `http://localhost:4000`) and the API key.
    Then choose a model returned by the proxy's `/v1/models` endpoint, or enter a model ID yourself.
    The first available chat model is preselected.

    Setup saves the model's `max_input_tokens` and `max_output_tokens` as `contextWindow` and
    `maxTokens`.

    For non-interactive setup against a remote proxy, pass the proxy URL explicitly:

    ```bash
    openclaw onboard --non-interactive --accept-risk --skip-health --auth-choice litellm-api-key \
      --litellm-api-key "$LITELLM_API_KEY" --custom-base-url "https://litellm.example/v1"
    ```

    The URL must be a full `http://` or `https://` URL. An invalid URL exits with status 1 and saves nothing.

  </Tab>

  <Tab title="Manual setup">
    <Steps>
      <Step title="Start LiteLLM Proxy">
        LiteLLM calls the upstream provider on your behalf, so export that
        provider's key before starting it — `ANTHROPIC_API_KEY` for the model
        below. See [Model routing](#advanced) for multi-backend setups.

        ```bash
        pip install 'litellm[proxy]'
        export ANTHROPIC_API_KEY=sk-ant-...
        litellm --model claude-opus-4-6
        ```
      </Step>
      <Step title="Point OpenClaw to LiteLLM">
        ```bash
        export LITELLM_API_KEY="your-litellm-key"
        openclaw
        ```
      </Step>
    </Steps>

  </Tab>
</Tabs>

## Configuration

```json5
{
  models: {
    providers: {
      litellm: {
        baseUrl: "http://localhost:4000",
        apiKey: "${LITELLM_API_KEY}",
        api: "openai-completions",
        models: [
          {
            id: "claude-opus-4-6",
            name: "Claude Opus 4.6",
            reasoning: true,
            input: ["text", "image"],
            contextWindow: 200000,
            maxTokens: 64000,
          },
          {
            id: "local-qwen",
            name: "Local Qwen",
            reasoning: false,
            input: ["text"],
            contextWindow: 32768,
            maxTokens: 4096,
          },
        ],
      },
    },
  },
  agents: {
    defaults: {
      model: { primary: "litellm/claude-opus-4-6" },
    },
  },
}
```

Onboarding keeps model settings you wrote for the same ID. Signing in again keeps your current
default model. Non-interactive onboarding uses `litellm/claude-opus-4-6` as the default. To change
it after setup:

```bash
openclaw models list --provider litellm --refresh --json
openclaw models set litellm/your-model-id
```

`--refresh` rereads the proxy's model list, including context and output limits.

To record token usage for streamed replies, set `compat: { supportsUsageInStreaming: true }` on each
model row you write under `models.providers.litellm.models`. OpenClaw then sends
`stream_options.include_usage`. The setting keeps applying after the model list is refreshed, and
`false` turns the request off. A model found only through the proxy's model list needs its own row
before the setting applies. Rows marked `metadataSource: "models-add"` follow the proxy's model list
instead, so changing the setting there has no effect.

Chat model choices include `claude-opus-4-6` and the models the proxy lists with `mode: "chat"`.
Models with another mode are left out. Models without a mode follow the
[shared listing rule](/plugins/sdk-provider-plugins/model-catalogs#live-model-discovery). To classify
a deployment, set `model_info.mode` in the LiteLLM config.

Non-interactive reauthentication without `--custom-base-url` keeps the configured proxy URL.

## Image generation

LiteLLM can back the `image_generate` tool through OpenAI-compatible `/images/generations` and
`/images/edits` routes. Default image model is `gpt-image-2`; configure a different one under
`agents.defaults.mediaModels.image`:

```json5
{
  models: {
    providers: {
      litellm: {
        baseUrl: "http://localhost:4000",
        apiKey: "${LITELLM_API_KEY}",
      },
    },
  },
  agents: {
    defaults: {
      mediaModels: {
        image: {
          primary: "litellm/gpt-image-2",
          timeoutMs: 180000,
        },
      },
    },
  },
}
```

Loopback LiteLLM URLs (`localhost`, `127.0.0.1`, `::1`, `host.docker.internal`) work without a
private-network override. For a proxy on your LAN, set
`models.providers.litellm.request.allowPrivateNetwork: true`.

Backends that return image URLs, such as `dall-e-3`, also work. OpenClaw downloads images from the
proxy's own origin automatically. Other private image hosts, including another port on loopback,
need the same setting. `agents.defaults.mediaMaxMb` limits the download size. OpenClaw does not send
your LiteLLM key to the image host.

## Advanced

<AccordionGroup>
  <Accordion title="Virtual keys">
    Create a dedicated key for OpenClaw with spend limits:

    ```bash
    curl -X POST "http://localhost:4000/key/generate" \
      -H "Authorization: Bearer $LITELLM_MASTER_KEY" \
      -H "Content-Type: application/json" \
      -d '{
        "key_alias": "openclaw",
        "max_budget": 50.00,
        "budget_duration": "monthly"
      }'
    ```

    Use the generated key as `LITELLM_API_KEY`.

  </Accordion>

  <Accordion title="Model routing">
    LiteLLM can route model requests to different backends. Configure in your LiteLLM `config.yaml`:

    ```yaml
    model_list:
      - model_name: claude-opus-4-6
        litellm_params:
          model: claude-opus-4-6
          api_key: os.environ/ANTHROPIC_API_KEY

      - model_name: gpt-6-astra
        litellm_params:
          model: gpt-6-astra
          api_key: os.environ/OPENAI_API_KEY
    ```

    OpenClaw keeps requesting `claude-opus-4-6`; LiteLLM handles the routing.

  </Accordion>

  <Accordion title="Viewing usage">
    ```bash
    # Key info
    curl "http://localhost:4000/key/info" \
      -H "Authorization: Bearer sk-litellm-key"

    # Spend logs
    curl "http://localhost:4000/spend/logs" \
      -H "Authorization: Bearer $LITELLM_MASTER_KEY"
    ```

  </Accordion>

  <Accordion title="Proxy behavior notes">
    OpenClaw does not send OpenAI-only fields through LiteLLM: no `service_tier`, no Responses
    `store`, no prompt-cache hints, and no OpenAI reasoning-effort payload.
  </Accordion>
</AccordionGroup>

## Related

<CardGroup cols={2}>
  <Card title="LiteLLM Docs" href="https://docs.litellm.ai" icon="book">
    Official LiteLLM documentation and API reference.
  </Card>
  <Card title="Model selection" href="/concepts/model-providers" icon="layers">
    Overview of all providers, model refs, and failover behavior.
  </Card>
  <Card title="Configuration" href="/gateway/configuration" icon="gear">
    Full config reference.
  </Card>
  <Card title="Models" href="/concepts/models" icon="brain">
    How to choose and configure models.
  </Card>
</CardGroup>
