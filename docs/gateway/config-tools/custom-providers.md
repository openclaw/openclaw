---
summary: "models.providers registration, base-URL trust, and the full provider field reference"
read_when:
  - Registering a custom or self-hosted model provider
  - Overriding a provider base URL, transport, or TLS settings
  - Declaring capabilities for a custom endpoint route
title: "Configuration — custom providers and base URLs"
---

How to add your own or a self-hosted model provider. For full configurations, see [Provider examples](/gateway/config-tools/provider-examples).

## Custom providers and base URLs

Add providers under `models.providers`. For most OpenAI-compatible servers, use `api: "openai-completions"`.

OpenClaw can reach the exact address in `baseUrl`, even on a private network. Other private addresses stay blocked.

```json5
{
  models: {
    mode: "merge", // merge (default) | replace
    providers: {
      "custom-proxy": {
        baseUrl: "http://localhost:4000/v1",
        apiKey: "LITELLM_KEY",
        api: "openai-completions", // openai-completions | openai-responses | anthropic-messages | google-generative-ai | etc.
        models: [
          {
            id: "llama-3.1-8b",
            name: "Llama 3.1 8B",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128000,
            contextTokens: 96000,
            maxTokens: 32000,
          },
        ],
      },
    },
  },
}
```

<a id="auth-and-merge-precedence" />

### Per-agent overrides

An agent can have its own `~/.openclaw/agents/<agentId>/agent/models.json`. `OPENCLAW_AGENT_DIR` changes that folder. When a provider is in both places:

- A `baseUrl` in the agent's file wins. If a change to `baseUrl` in your config has no effect, check there.
- An `apiKey` in the agent's file wins, unless the config or auth profile uses a SecretRef.
- Model limits (`contextWindow`, `contextTokens`, `maxTokens`) in your config win over the provider's catalog.
- `models.mode: "replace"` ignores catalogs and uses only your config.

## Provider names and icons

Set `name` and `icon` to change how a provider looks in model pickers and
settings. Nothing else changes, including model IDs and existing sessions.

```json5
{
  models: {
    providers: {
      workstation: {
        baseUrl: "http://127.0.0.1:8080/v1",
        api: "openai-completions",
        auth: "none",
        name: "Workstation",
        icon: { source: "file", path: "icons/workstation.png" },
        models: [{ id: "local-model", name: "Local model" }],
      },
    },
  },
}
```

`name` can have 1–100 characters. Choose one icon source:

| Source   | Example                                                         | Notes                                                                                       |
| -------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| File     | `{ source: "file", path: "icons/workstation.png" }`             | Relative paths start at the config file's folder. The Gateway user must be able to read it. |
| URL      | `{ source: "url", url: "https://images.example.com/icon.png" }` | Public HTTPS only.                                                                          |
| Built-in | `{ source: "builtin", name: "server" }`                         | An icon from the Control UI.                                                                |

Use PNG, JPEG, WebP, or GIF, up to 2 MiB and 4,096 pixels per side. SVG is not
supported. Animations become still images. If an icon cannot be loaded, the
Control UI shows the provider's usual icon or an initial.

## Provider field details

<a id="top-level-catalog" />

To add a provider without replacing the others, use `--merge`:

```bash
openclaw config set models.providers.<id> '<json>' --strict-json --merge
```

`config set` refuses to remove existing entries unless you pass `--replace`.

### Provider connection and auth

Keys under `models.providers.<id>`:

| Key                           | Default                                      | Description                                                                                      |
| ----------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `baseUrl`                     | per provider                                 | API address.                                                                                     |
| `api`                         | `openai-completions` with a custom `baseUrl` | API type. See the list below.                                                                    |
| `apiKey`                      | unset                                        | Credential. Use a SecretRef or `${VAR}`.                                                         |
| `auth`                        | per provider                                 | `api-key`, `token`, `oauth`, `aws-sdk`, or `none`.                                               |
| `authHeader`                  | unset                                        | `true` sends the credential in the `Authorization` header.                                       |
| `headers`                     | unset                                        | Extra headers.                                                                                   |
| `name`, `icon`                | per provider                                 | See [Provider names and icons](/gateway/config-tools/custom-providers#provider-names-and-icons). |
| `maxTokens`                   | unset                                        | Output limit for models that do not set their own.                                               |
| `timeoutSeconds`              | unset                                        | Timeout for the whole request.                                                                   |
| `injectNumCtxForOpenAICompat` | `true`                                       | For Ollama with `openai-completions`, send the context size.                                     |

`api` values: `openai-completions`, `openai-responses`, `openai-chatgpt-responses`, `azure-openai-responses`, `anthropic-messages`, `google-generative-ai`, `google-vertex`, `github-copilot`, `bedrock-converse-stream`, `ollama`, and `pi-messages` (for [Radius](/providers/radius)). Use `openai-responses` only when the server supports `/v1/responses`.

### Request transport overrides

Keys under `models.providers.<id>.request`:

| Key                   | Description                                                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `headers`             | Extra headers. Values accept a SecretRef.                                                                                                                          |
| `auth`                | `"provider-default"`, `"authorization-bearer"` (with `token`), or `"header"` (with `headerName`, `value`, and optional `prefix`). An empty credential is an error. |
| `proxy`               | `"env-proxy"` uses `HTTP_PROXY` and `HTTPS_PROXY`. `"explicit-proxy"` uses `url`. Both accept `tls`.                                                               |
| `tls`                 | `ca`, `cert`, `key`, `passphrase` (each accepts a SecretRef), `serverName`, and `insecureSkipVerify`.                                                              |
| `allowPrivateNetwork` | `true` allows requests to any private address, not only `baseUrl`. `false` also blocks a private `baseUrl`. Metadata and link-local addresses always need `true`.  |

### Model catalog entries

Keys under `models.providers.<id>.models[]`:

| Key                       | Description                                                                                                            |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `id`, `name`              | Model ID and display name.                                                                                             |
| `input`                   | `["text"]` or `["text", "image"]`. Images are sent only to models marked for them.                                     |
| `contextWindow`           | The model's context size.                                                                                              |
| `contextTokens`           | A lower limit, if you want to use less.                                                                                |
| `maxTokens`               | Output limit.                                                                                                          |
| `cost`                    | Token prices in USD per million. See [Model prices](/gateway/config-tools/custom-providers#model-prices).              |
| `responseModelEquivalent` | Set `true` if the endpoint is a router that picks the real model itself. OpenClaw then does not report a model change. |

Listing a model does not hide the others from that provider. To restrict models, use `agents.defaults.modelPolicy.allow`, or `models.mode: "replace"`.

### Model prices

`cost` sets `input`, `output`, `cacheRead`, and `cacheWrite` prices in USD per million tokens. A price of `0` means free. If you do not know a price, list its name in `unpriced`:

```json5
cost: { input: 0.8, output: 3.1, cacheRead: 0.05, cacheWrite: 0, unpriced: ["cacheWrite"] }
```

Tokens with an unknown price are still counted, but usage reports mark the total as partial or unpriced.

When you override a model from a provider's catalog, each price you set, including `0`, replaces the catalog's unknown price. Prices you leave out stay unknown. `tieredPricing` sets all four prices, so it replaces every unknown price from the catalog.

### Custom provider capability declarations

Use `compat` on a model entry when your endpoint needs a different request format or returns replies in an unusual one. Set only what you have verified. Known providers do not need it, and `openclaw doctor --fix` removes settings that match their defaults.

| Key                                           | Meaning                                                                                                                                                                                         |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supportsStore`                               | Accepts `store`.                                                                                                                                                                                |
| `supportsPromptCacheKey`                      | Accepts prompt cache keys.                                                                                                                                                                      |
| `supportsDeveloperRole`                       | Accepts `developer` messages.                                                                                                                                                                   |
| `supportsReasoningEffort`                     | Accepts a reasoning effort. On by default for `openai-completions` models with `reasoning: true`.                                                                                               |
| `supportedReasoningEfforts`                   | The effort names it accepts. Default: `low`, `medium`, `high`.                                                                                                                                  |
| `reasoningEffortMap`                          | Maps OpenClaw thinking levels to the endpoint's names. Map `off` if the endpoint needs a value to disable thinking.                                                                             |
| `supportsTemperature`                         | Accepts `temperature`.                                                                                                                                                                          |
| `supportsUsageInStreaming`                    | Reports token usage while streaming. Off by default for remote `openai-completions` endpoints.                                                                                                  |
| `supportsInstructions`                        | Responses API: accepts the system prompt in `instructions`. On by default only for OpenAI and xAI.                                                                                              |
| `cachesInstructions`                          | `false` sends the prompt as input for caching. ChatGPT keeps `instructions` if reasoning is off or `supportsDeveloperRole` is `false`, because it rejects `system` input.                       |
| `supportsTools`                               | `false` turns off tools.                                                                                                                                                                        |
| `supportsStrictMode`                          | Accepts `strict` on tools. Set `false` if the endpoint rejects it.                                                                                                                              |
| `requiresStringContent`                       | Needs message content as plain text.                                                                                                                                                            |
| `strictMessageKeys`                           | Rejects unknown message fields.                                                                                                                                                                 |
| `emitsReasoningInContent`                     | The model writes its reasoning into the reply text. Off by default. See [Reasoning in the reply text](/gateway/config-tools/custom-providers#reasoning-in-the-reply-text).                      |
| `visibleReasoningDetailTypes`                 | Reasoning types that can be shown in transcripts.                                                                                                                                               |
| `maxTokensField`                              | `max_tokens` or `max_completion_tokens`.                                                                                                                                                        |
| `thinkingFormat`                              | The endpoint's format for thinking settings.                                                                                                                                                    |
| `requiresToolResultName`                      | Needs a tool name on tool results.                                                                                                                                                              |
| `requiresAssistantAfterToolResult`            | Needs an assistant message after tool results.                                                                                                                                                  |
| `requiresThinkingAsText`                      | Needs earlier reasoning sent as text.                                                                                                                                                           |
| `requiresReasoningContentOnAssistantMessages` | Needs `reasoning_content` sent back, as DeepSeek does.                                                                                                                                          |
| `toolSchemaProfile`                           | `llamacpp` or `gemini`. Set `llamacpp` when a custom provider points at llama-server. See the [llama.cpp example](/gateway/config-tools/provider-examples#local-models-llama-cpp-llama-server). |
| `unsupportedToolSchemaKeywords`               | JSON Schema keywords to remove from tool definitions.                                                                                                                                           |
| `toolCallArgumentsEncoding`                   | How tool call arguments are encoded.                                                                                                                                                            |
| `requiresOpenAiAnthropicToolPayload`          | Needs tool calls converted to the Anthropic format.                                                                                                                                             |

**The server rejects `reasoning_effort`:** set `compat.supportsReasoningEffort: false` on the model. See [custom endpoint thinking](/tools/thinking#custom-openai-compatible-endpoints).

**The log says `<provider>/<model> returned no token usage`:** set `compat.supportsUsageInStreaming: true` if the server supports it. Without usage, context size is estimated and costs are unknown.

### Reasoning in the reply text

Some OpenAI-compatible servers put a model's reasoning in the normal reply text, so Telegram shows it as if it were the answer. If your server has a reasoning parser, turn that on instead: it fixes every channel. If it does not, set `emitsReasoningInContent` on the model:

```json5 validate=false
{
  id: "local-model",
  name: "Local model",
  compat: { emitsReasoningInContent: true },
}
```

It changes only what Telegram shows for that model:

- No live preview of the answer, no text blocks with block streaming, and no notes from the model before tool calls. You see the reply when it is finished.
- Reasoning between tags such as `<think>` and `</think>` is removed from the final reply. If the model wrote only reasoning, you may get a notice that no answer was returned.
- Files sent before the final reply arrive without a caption, and automatic speech does not read text that contained reasoning.
- If the final reply has only buttons, they appear under "Choose an option."

It cannot hide reasoning without tags in the final reply, or reasoning that ends with a lone `</think>` and no answer after it. Other channels are not affected.

Older OpenClaw versions reject this key. Before you go back to one, remove it or run that version's `openclaw doctor --fix`.

### Amazon Bedrock discovery

Keys under `plugins.entries.amazon-bedrock.config.discovery`:

| Key                    | Description                                  |
| ---------------------- | -------------------------------------------- |
| `enabled`              | Find Bedrock models automatically.           |
| `region`               | AWS region.                                  |
| `providerFilter`       | Limit results to these provider ids.         |
| `refreshInterval`      | How often to check for new models.           |
| `defaultContextWindow` | Context size when Bedrock does not give one. |
| `defaultMaxTokens`     | Output limit when Bedrock does not give one. |

## Image support during onboarding

Onboarding recognizes common vision models and asks when it is not sure. Non-interactive onboarding assumes text only for unknown models and warns. Pass `--custom-image-input` or `--custom-text-input` to decide.
