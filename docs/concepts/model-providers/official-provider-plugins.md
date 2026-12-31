---
summary: "Per-provider setup for the bundled provider plugins, the bundled provider table, and provider quirks."
read_when:
  - You are setting up a bundled provider such as OpenAI, Anthropic, or Google
  - You need the bundled provider id, auth env, and example model
  - You hit a provider-specific quirk
title: "Official provider plugins"
---

## Official provider plugins

These providers have a plugin with its own model list. Enable the plugin, add your sign-in or key, and pick a model. You do not need `models.providers` entries, except to change request settings such as timeouts.

### OpenAI

| Item          | Value                                                                                                                        |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Provider      | `openai`                                                                                                                     |
| Auth          | `OPENAI_API_KEY`                                                                                                             |
| Several keys  | `OPENAI_API_KEYS`, `OPENAI_API_KEY_1`, `OPENAI_API_KEY_2`, or `OPENCLAW_LIVE_OPENAI_KEY` to override them                    |
| Default model | `openai/gpt-6-astra`                                                                                                         |
| Other models  | `openai/gpt-5.6-sol`, `openai/gpt-5.6-terra`, `openai/gpt-5.6-luna`, `openai/gpt-5.5`; the alias `openai/gpt-5.6` also works |
| CLI           | `openclaw onboard --auth-choice openai-api-key`                                                                              |

- To see which models your account has, run `openclaw models list --provider openai`.
- `openai/gpt-5.3-codex-spark` works only with ChatGPT/Codex sign-in, not with an API key.

Settings under `agents.defaults.models["openai/<model>"].params`:

| Key                            | Meaning                                                                          |
| ------------------------------ | -------------------------------------------------------------------------------- |
| `transport`                    | `"sse"` (default for API keys), `"websocket"`, `"websocket-cached"`, or `"auto"` |
| `serviceTier` / `service_tier` | OpenAI service tier. It wins over Fast mode                                      |
| `fastMode` / `fast_mode`       | Fast mode, the same as `/fast`. Sends `service_tier=priority`                    |

For a custom `openai-responses` model, you can set `models.providers.<provider>.models[].compat.supportsResponsesContinuation: true` to send only new input on each turn. Check first that the endpoint supports stored responses and `previous_response_id`. This sends `store: true`, so the server can keep your requests. `compat.supportsStore: false` turns it off. Azure and ChatGPT connections do not support it.

```json5
{
  agents: { defaults: { model: { primary: "openai/gpt-6-astra" } } },
}
```

If your API organization does not have GPT-5.6 or later, set `openai/gpt-5.5`. Onboarding and signing in again keep a primary model that you already set.

### Anthropic

| Item         | Value                                                                                                                 |
| ------------ | --------------------------------------------------------------------------------------------------------------------- |
| Provider     | `anthropic`                                                                                                           |
| Auth         | `ANTHROPIC_API_KEY`                                                                                                   |
| Several keys | `ANTHROPIC_API_KEYS`, `ANTHROPIC_API_KEY_1`, `ANTHROPIC_API_KEY_2`, or `OPENCLAW_LIVE_ANTHROPIC_KEY` to override them |
| Model        | `anthropic/claude-opus-5-5`                                                                                           |
| CLI          | `openclaw onboard --auth-choice apiKey`                                                                               |

- `/fast` and `params.fastMode` work on direct Anthropic connections. They set `service_tier` to `auto` or `standard_only`.
- To use your local Claude CLI login, keep the standard model ref and set `agentRuntime.id: "claude-cli"` on that model. Older `claude-cli/...` refs still work. Anthropic setup-tokens also work, but OpenClaw prefers the Claude CLI when it is available. See [Anthropic Claude CLI reuse](/concepts/oauth#anthropic-claude-cli-reuse).

```json5
{
  agents: { defaults: { model: { primary: "anthropic/claude-opus-5-5" } } },
}
```

### OpenAI ChatGPT/Codex OAuth

| Item          | Value                                                                                     |
| ------------- | ----------------------------------------------------------------------------------------- |
| Provider      | `openai`                                                                                  |
| Auth          | ChatGPT sign-in (OAuth)                                                                   |
| Default model | `openai/gpt-6-astra`, with `medium` reasoning when the account supports it                |
| CLI           | `openclaw onboard --auth-choice openai` or `openclaw models auth login --provider openai` |

- If your workspace does not have Astra, choose `openai/gpt-5.5`. The available GPT-5.6 models depend on your account, and the short `gpt-5.6` alias does not work here.
- The [Codex harness](/plugins/codex-harness) can run these models. To choose the runtime yourself, set `agentRuntime.id` to `"openclaw"` or `"codex"` on the provider or model. Setting `params.transport` or `params.serviceTier` keeps the model on OpenClaw. See [OpenAI implicit agent runtime](/providers/openai/runtimes#implicit-agent-runtime).
- On OpenClaw, the transport defaults to `auto`: WebSocket first, then SSE.
- `openai/gpt-5.5` has a 400,000-token window, and OpenClaw uses 272,000 by default. Change this with `models.providers.openai.models[].contextTokens`.
- Old `codex/gpt-*` and `openai-codex/gpt-*` refs are not used for new setups. `openclaw doctor --fix` changes them to `openai/*`.

**Fast mode costs more.** With an API key, GPT-5.6 Sol Fast mode costs 2× the Standard token price, and long-context multipliers add to it. With ChatGPT sign-in, GPT-5.6 and GPT-5.5 use 2.5× the Standard credits. See [Fast mode](https://openai.com/api-priority-processing/), [API pricing](https://developers.openai.com/api/docs/pricing), and [Codex speed](https://learn.chatgpt.com/docs/agent-configuration/speed). For precedence, see [Thinking levels](/tools/thinking#fast-mode-%2Ffast).

```json5
{
  plugins: { entries: { codex: { enabled: true } } },
  agents: {
    defaults: {
      model: { primary: "openai/gpt-6-astra" },
    },
  },
}
```

To change the token limit for one model:

```json5
{
  models: {
    providers: {
      openai: {
        models: [{ id: "gpt-5.5", name: "GPT-5.5", contextTokens: 160000 }],
      },
    },
  },
}
```

### Other subscription-style hosted options

<CardGroup cols={3}>
  <Card title="MiniMax" href="/providers/minimax">
    MiniMax Coding Plan OAuth or API key access.
  </Card>
  <Card title="Qwen Cloud" href="/providers/qwen">
    Qwen Cloud provider surface plus Alibaba DashScope and Coding Plan endpoint mapping.
  </Card>
  <Card title="Z.AI (GLM)" href="/providers/zai">
    Z.AI Coding Plan or general API endpoints.
  </Card>
</CardGroup>

### OpenCode

- Auth: `OPENCODE_API_KEY` (or `OPENCODE_ZEN_API_KEY`)
- Zen runtime provider: `opencode`
- Go runtime provider: `opencode-go`
- Example models: `opencode/claude-opus-4-6`, `opencode-go/kimi-k2.7-code`
- CLI: `openclaw onboard --auth-choice opencode-zen` or `openclaw onboard --auth-choice opencode-go`

```json5
{
  agents: { defaults: { model: { primary: "opencode/claude-opus-4-6" } } },
}
```

### Google Gemini (API key)

| Item          | Value                                                                                                     |
| ------------- | --------------------------------------------------------------------------------------------------------- |
| Provider      | `google`                                                                                                  |
| Auth          | `GEMINI_API_KEY`, or `GOOGLE_API_KEY` as a fallback                                                       |
| Several keys  | `GEMINI_API_KEYS`, `GEMINI_API_KEY_1`, `GEMINI_API_KEY_2`, or `OPENCLAW_LIVE_GEMINI_KEY` to override them |
| Default model | `google/gemini-4-carbon`                                                                                  |
| Other models  | `google/gemini-3.8-flash`, `google/gemini-3.5-flash-lite`                                                 |
| CLI           | `openclaw onboard --auth-choice gemini-api-key`                                                           |

- `google/gemini-3.1-pro` means `google/gemini-3.1-pro-preview`. The older `google/gemini-3.1-flash-preview` becomes `google/gemini-3-flash-preview`.
- Gemini 2.5 supports `/think adaptive`. Gemini 3, Gemini 4, Gemini Helium, and Gemma 4 use fixed thinking levels.
- To use a cache that you created at Google, set `agents.defaults.models["google/<model>"].params.cachedContent` to its `cachedContents/...` name.

### Google Vertex and Gemini CLI runtime

- **`google-vertex`** uses Google Cloud through gcloud Application Default Credentials (ADC). Set `GOOGLE_CLOUD_PROJECT` (or `GCLOUD_PROJECT`) and `GOOGLE_CLOUD_LOCATION` in the Gateway's environment. With an ADC file, OpenClaw finds the provider automatically. With metadata-only credentials, save the exact text `gcp-vertex-credentials` as the key. Any other saved value is sent as an API key, so do not paste an OAuth access token.
- **`google-gemini-cli`** is an optional local runtime for a standard `google/*` model. It can use your saved Google API key.

New Gemini CLI and Antigravity sign-ins are not supported. Existing valid Gemini CLI sign-ins still work. See [Google provider setup](/providers/google).

### Z.AI (GLM)

- Provider: `zai`
- Auth: `ZAI_API_KEY`
- Example model: `zai/glm-5.2`
- CLI: `openclaw onboard --auth-choice zai-api-key` finds the right endpoint for your key. To choose one yourself, use `zai-coding-global`, `zai-coding-cn`, `zai-global`, or `zai-cn`.

### Vercel AI Gateway

- Provider: `vercel-ai-gateway`
- Auth: `AI_GATEWAY_API_KEY`
- Example models: `vercel-ai-gateway/anthropic/claude-opus-4.6`, `vercel-ai-gateway/moonshotai/kimi-k2.6`
- CLI: `openclaw onboard --auth-choice ai-gateway-api-key`

### Other bundled provider plugins

| Provider                                | Id                               | Auth env                                       | Example model                                              |
| --------------------------------------- | -------------------------------- | ---------------------------------------------- | ---------------------------------------------------------- |
| [Abliteration](/providers/abliteration) | `abliteration`                   | `ABLITERATION_API_KEY` or `ABLIT_KEY`          | `abliteration/abliterated-model-large-flash`               |
| [Arcee](/providers/arcee)               | `arcee`                          | `ARCEEAI_API_KEY` or `OPENROUTER_API_KEY`      | `arcee/trinity-large-thinking`                             |
| BytePlus                                | `byteplus` / `byteplus-plan`     | `BYTEPLUS_API_KEY`                             | `byteplus-plan/ark-code-latest`                            |
| Cerebras                                | `cerebras`                       | `CEREBRAS_API_KEY`                             | `cerebras/gpt-oss-120b`                                    |
| Chutes                                  | `chutes`                         | `CHUTES_API_KEY` or `CHUTES_OAUTH_TOKEN`       | `chutes/zai-org/GLM-5-TEE`                                 |
| ClawRouter                              | `clawrouter`                     | `CLAWROUTER_API_KEY`                           | `clawrouter/anthropic/claude-sonnet-4-6`                   |
| Cohere                                  | `cohere`                         | `COHERE_API_KEY`                               | `cohere/command-a-plus-05-2026`                            |
| DeepInfra                               | `deepinfra`                      | `DEEPINFRA_API_KEY`                            | `deepinfra/deepseek-ai/DeepSeek-V4-Flash`                  |
| DeepSeek                                | `deepseek`                       | `DEEPSEEK_API_KEY`                             | `deepseek/deepseek-v4-flash`                               |
| Featherless AI                          | `featherless`                    | `FEATHERLESS_API_KEY`                          | `featherless/Qwen/Qwen3-32B`                               |
| GitHub Copilot                          | `github-copilot`                 | `COPILOT_GITHUB_TOKEN`                         | -                                                          |
| GMI Cloud                               | `gmi`                            | `GMI_API_KEY`                                  | `gmi/google/gemini-3.1-flash-lite`                         |
| Groq                                    | `groq`                           | `GROQ_API_KEY`                                 | `groq/openai/gpt-oss-120b`                                 |
| Hugging Face Inference                  | `huggingface`                    | `HUGGINGFACE_HUB_TOKEN` or `HF_TOKEN`          | `huggingface/deepseek-ai/DeepSeek-R1`                      |
| [Malibu](/providers/malibu)             | `malibu`                         | `MALIBU_API_KEY`                               | `malibu/deepseek/deepseek-v4.1-flash`                      |
| MiniMax                                 | `minimax` / `minimax-portal`     | `MINIMAX_API_KEY` / `MINIMAX_OAUTH_TOKEN`      | `minimax/MiniMax-M3`                                       |
| Mistral                                 | `mistral`                        | `MISTRAL_API_KEY`                              | `mistral/mistral-large-latest`                             |
| Moonshot                                | `moonshot`                       | `MOONSHOT_API_KEY`                             | `moonshot/kimi-k2.6`                                       |
| NVIDIA                                  | `nvidia`                         | `NVIDIA_API_KEY`                               | `nvidia/nvidia/nemotron-3-ultra-550b-a55b`                 |
| NovitaAI                                | `novita`                         | `NOVITA_API_KEY`                               | `novita/deepseek/deepseek-v3-0324`                         |
| [Ollama Cloud](/providers/ollama-cloud) | `ollama-cloud`                   | `OLLAMA_API_KEY`                               | `ollama-cloud/kimi-k2.6`                                   |
| [omp pass](/providers/stencil)          | `stencil`                        | `STENCIL_API_KEY`                              | `stencil/deepseek/deepseek-v4.1-flash`                     |
| OpenRouter                              | `openrouter`                     | OpenRouter OAuth or `OPENROUTER_API_KEY`       | `openrouter/auto`                                          |
| Qianfan                                 | `qianfan`                        | `QIANFAN_API_KEY`                              | `qianfan/deepseek-v3.2`                                    |
| [Requesty](/providers/requesty)         | `requesty`                       | `REQUESTY_API_KEY`                             | `requesty/requesty-free`                                   |
| Tencent TokenHub                        | `tencent-tokenhub`               | `TOKENHUB_API_KEY`                             | `tencent-tokenhub/hy3-preview`                             |
| Together                                | `together`                       | `TOGETHER_API_KEY`                             | `together/meta-llama/Llama-3.3-70B-Instruct-Turbo`         |
| Venice                                  | `venice`                         | `VENICE_API_KEY`                               | -                                                          |
| Vercel AI Gateway                       | `vercel-ai-gateway`              | `AI_GATEWAY_API_KEY`                           | `vercel-ai-gateway/anthropic/claude-opus-4.6`              |
| Volcano Engine (Doubao)                 | `volcengine` / `volcengine-plan` | `VOLCANO_ENGINE_API_KEY`                       | `volcengine-plan/ark-code-latest`                          |
| xAI                                     | `xai`                            | SuperGrok/X Premium OAuth or `XAI_API_KEY`     | `xai/grok-4.7`                                             |
| Xiaomi                                  | `xiaomi` / `xiaomi-token-plan`   | `XIAOMI_API_KEY` / `XIAOMI_TOKEN_PLAN_API_KEY` | `xiaomi/mimo-v2.6-pro` / `xiaomi-token-plan/mimo-v2.6-pro` |

#### Quirks worth knowing

<a id="openrouter" />
<a id="kilo-gateway" />
<a id="minimax" />
<a id="nvidia" />
<a id="xai" />

- **OpenRouter:** Anthropic cache markers and app attribution are sent only to `openrouter.ai`. OpenAI-only options such as `serviceTier` are not sent.
- **Kilo Gateway:** some models, such as `kilocode/kilo-auto/balanced`, do not get reasoning settings.
- **NVIDIA:** model IDs include the vendor, so a full ref looks like `nvidia/nvidia/nemotron-...`.
- **xAI:** SuperGrok or X Premium sign-in is recommended. An API key in `XAI_API_KEY` or plugin config also works, and `web_search` uses the same account. Run `openclaw doctor --fix` to repair old `xai/auto` choices. To turn off tool streaming, set `agents.defaults.models["xai/<model>"].params.tool_stream=false`.

## Related

- [Custom providers and local runtimes](/concepts/model-providers/custom-providers)
- [Provider setup guides](/providers)
- [Model failover](/concepts/model-failover)
