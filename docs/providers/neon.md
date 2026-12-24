---
summary: "Route OpenClaw through Neon AI Gateway with one branch-scoped Neon credential"
title: "Neon AI Gateway"
read_when:
  - You already use Neon and want one credential for LLM access
  - You want per-branch isolation for model requests
  - You want to reach OpenAI, Anthropic, Google, Meta, Databricks and Alibaba models without separate provider accounts
---

[Neon AI Gateway](https://neon.com/docs/ai-gateway/overview) is an OpenAI-compatible inference
gateway. One Neon credential reaches models from OpenAI, Anthropic, Google, Meta, Databricks and
Alibaba. Each Neon branch has its own gateway host, so requests are scoped to that branch.

| Property    | Value                                                                                             |
| ----------- | ------------------------------------------------------------------------------------------------- |
| Provider id | `neon` (custom; configure under `models.providers.neon`)                                          |
| Plugin      | none; `openclaw onboard` has no Neon option, so you write the config yourself                     |
| Auth        | Neon credential with the `ai_gateway:invoke` scope, sent as a bearer token                        |
| API         | `openai-completions`, plus `openai-responses` and `anthropic-messages` for specific models        |
| Base URL    | `$NEON_AI_GATEWAY_BASE_URL/v1`, `/openai/v1` for Responses or `/anthropic` for Anthropic Messages |

Neon AI Gateway requires a paid Neon plan and is not available in every
[region](https://neon.com/docs/introduction/regions).

## Quick start

<Steps>
  <Step title="Create a credential">
    In the [Neon Console](https://console.neon.tech/), select your branch and click **Credentials**
    under **APP BACKEND**. Click **Create credential** and check `ai_gateway:invoke`. The token
    starts with `nt_live_`, and Neon shows it only once.

    With the `neon` CLI, `neon env pull --file .env` writes the credential and the branch host instead.

  </Step>
  <Step title="Find the branch host">
    The Neon Console shows it on the AI Gateway page as `NEON_AI_GATEWAY_BASE_URL`:

    ```bash
    export NEON_AI_GATEWAY_BASE_URL="https://<your-neon-branch-host>"
    export NEON_AI_GATEWAY_TOKEN="example-neon-gateway-token-not-real"
    ```

    This is not the database connection string. Paste the bare host from the Console, with no path.

  </Step>
  <Step title="Add the provider to your config">
    Copy the [Configuration](#configuration) block below and replace `<your-neon-branch-host>` with
    your host. Keep the `/v1` suffix. Do this before you select a model.
  </Step>
  <Step title="Select a model">
    ```bash
    openclaw models set neon/gpt-5-mini
    openclaw models list --provider neon
    ```

    `Unknown model provider "neon"` means the provider entry is missing or misspelled. An unknown
    model ID saves with a warning, so check it in the list.

  </Step>
</Steps>

## Configuration

```json5
{
  models: {
    providers: {
      neon: {
        baseUrl: "https://<your-neon-branch-host>/v1",
        apiKey: "${NEON_AI_GATEWAY_TOKEN}",
        api: "openai-completions",
        models: [
          {
            id: "gpt-5-mini",
            name: "GPT-5 Mini",
            reasoning: true,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 400000,
          },
          {
            id: "gemini-3-flash",
            name: "Gemini 3 Flash",
            reasoning: true,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 1000000,
          },
          {
            id: "qwen3-next-80b-a3b-instruct",
            name: "Qwen3-Next 80B Instruct",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 131000,
          },
        ],
      },
    },
  },
  agents: {
    defaults: {
      model: { primary: "neon/gpt-5-mini" },
    },
  },
}
```

### Cost and output limits

Set `cost` from the [Neon model catalog](https://neon.com/docs/ai-gateway/models), in USD per million
tokens. Neon charges the model provider's published rate with no markup, billed from prepaid credits.
For the models above:

| Model                         | Input | Output |
| ----------------------------- | ----- | ------ |
| `gpt-5-mini`                  | $0.25 | $2.00  |
| `gemini-3-flash`              | $0.50 | $3.00  |
| `qwen3-next-80b-a3b-instruct` | $0.15 | $1.20  |

Without `maxTokens`, OpenClaw limits output to 32,768 tokens, or half the `contextWindow` for windows
below 65,536 tokens. Set `maxTokens` if you want longer completions.

`input` accepts `text`, `image`, `video` and `audio`. Neon lists PDF input for some models, but
OpenClaw model entries do not support it.

### OpenClaw does not ask Neon for streamed token usage

Streamed turns can show zero tokens, because OpenClaw does not request usage from Neon by default. To
request it, set `compat: { supportsUsageInStreaming: true }` on a model. First check that the model
accepts `stream_options` and returns usage. Support differs between models.

## Models

Neon uses short model IDs with no vendor prefix, such as `gpt-5-mini`. To list what a branch can reach:

```bash
curl "$NEON_AI_GATEWAY_BASE_URL/v1/models" \
  -H "Authorization: Bearer $NEON_AI_GATEWAY_TOKEN"
```

Check the `enabled` field before you select a model. If a project with a paid plan and prepaid credits
has a model disabled, contact Neon support. The response does not include context limits, so take
`contextWindow` from the [Neon model catalog](https://neon.com/docs/ai-gateway/models).

## Advanced

<AccordionGroup>
  <Accordion title="Branch-scoped credentials">
    A credential works on the branch where you created it and on every branch forked from that one. On
    other branches the gateway returns `403` with `credential not authorized for this branch`.

    To rotate, create the new credential first, update the environment, then revoke the old one.

  </Accordion>

  <Accordion title="Models that require the Responses API">
    Some OpenAI models work only through the
    [OpenAI Responses API](https://neon.com/docs/ai-gateway/openai-responses). Check Neon's
    [endpoint guide](https://neon.com/docs/ai-gateway/models#which-endpoint-to-use). For those models,
    add a second provider entry with the `/openai/v1` base URL:

    ```json5
    {
      models: {
        providers: {
          "neon-responses": {
            baseUrl: "https://<your-neon-branch-host>/openai/v1",
            apiKey: "${NEON_AI_GATEWAY_TOKEN}",
            api: "openai-responses",
            models: [
              {
                id: "gpt-5-3-codex",
                name: "GPT-5.3 Codex",
                reasoning: true,
                input: ["text", "image"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 400000,
              },
            ],
          },
        },
      },
    }
    ```

    This endpoint accepts OpenAI model IDs only.

  </Accordion>

  <Accordion title="Claude models through the Anthropic Messages endpoint">
    Neon's [Anthropic Messages API](https://neon.com/docs/ai-gateway/anthropic-messages) gives Claude
    models extended thinking and prompt caching. Add a second provider entry with the `/anthropic` base
    URL:

    ```json5
    {
      models: {
        providers: {
          "neon-anthropic": {
            baseUrl: "https://<your-neon-branch-host>/anthropic",
            apiKey: "${NEON_AI_GATEWAY_TOKEN}",
            authHeader: true,
            api: "anthropic-messages",
            models: [
              {
                id: "claude-sonnet-4-6",
                name: "Claude Sonnet 4.6",
                reasoning: true,
                input: ["text", "image"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 200000,
              },
            ],
          },
        },
      },
      agents: {
        defaults: {
          model: { primary: "neon-anthropic/claude-sonnet-4-6" },
          models: {
            "neon-anthropic/claude-sonnet-4-6": {
              params: { cacheRetention: "short" },
            },
          },
        },
      },
    }
    ```

    - `authHeader: true` is required, because Neon expects a bearer credential.
    - `cacheRetention` is `"short"` (5 minutes), `"long"` (1 hour), or `"none"`. See
      [Prompt caching](/reference/prompt-caching).
    - This endpoint accepts Claude model IDs only.
    - OpenClaw does not send `anthropic-beta` headers here by default. If you need a beta, set it in
      the provider's `headers`.

  </Accordion>

  <Accordion title="Rate limits and quota">
    `429 Too Many Requests` means you reached an account token-per-minute limit, including output
    tokens. `429` with `REQUEST_LIMIT_EXCEEDED` means you reached the account spend cap.

  </Accordion>

  <Accordion title="Reasoning models">
    With `reasoning: true`, a thinking level can send `reasoning_effort` to Neon. If the model rejects
    that field, set `compat.supportsReasoningEffort: false` on the model entry.

    If a response contains reasoning but no answer, it can have reached the output limit. Check the
    finish reason, then raise `maxTokens`.

  </Accordion>

  <Accordion title="Common errors and troubleshooting">
    - **Credential errors:** check the `ai_gateway:invoke` scope and the branch.
    - **`400 model "<model-id>" is not available on the <endpoint> endpoint`:** the model does not
      belong to the API you called. Use the provider entry that matches the model.
    - **Access errors:** check the model's `enabled` field, your plan, and your region.

    See Neon's [troubleshooting guide](https://neon.com/docs/ai-gateway/troubleshooting).

  </Accordion>
</AccordionGroup>

## Related

<CardGroup cols={2}>
  <Card title="Neon AI Gateway docs" href="https://neon.com/docs/ai-gateway/overview" icon="book">
    Official Neon documentation for the gateway, authentication and models.
  </Card>
  <Card title="Model selection" href="/concepts/model-providers" icon="layers">
    Overview of all providers, model refs and failover behavior.
  </Card>
  <Card title="Configuration" href="/gateway/configuration" icon="gear">
    Full config reference.
  </Card>
  <Card title="Models" href="/concepts/models" icon="brain">
    How to choose and configure models.
  </Card>
</CardGroup>
