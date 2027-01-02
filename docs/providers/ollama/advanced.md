---
summary: "Context windows, thinking control, costs, embeddings, and streaming for Ollama"
read_when:
  - You are tuning context windows, num_ctx, or thinking control
  - You need Ollama memory embeddings or streaming configuration
  - You are using the legacy OpenAI-compatible mode
title: "Ollama advanced configuration"
sidebarTitle: "Advanced"
---

## Advanced configuration

### Cloud quota in `/status`

With Ollama 0.40.1 or later, chat `/status` and `openclaw status --usage` can show
your Ollama Cloud balance. The local server must be signed in to Ollama Cloud, and
the `ollama` provider must have `apiKey: "ollama-local"`. If you set
`plugins.allow`, include `ollama`.

<AccordionGroup>
  <Accordion title="Legacy OpenAI-compatible mode">
    <Warning>
    **Tool calling is not reliable in this mode.** Use it only when a proxy needs OpenAI format and you do not depend on native tool calling.
    </Warning>

    Set `api: "openai-completions"` for a proxy behind `/v1/chat/completions`:

    ```json5
    {
      models: {
        providers: {
          ollama: {
            baseUrl: "http://ollama-host:11434/v1",
            api: "openai-completions",
            injectNumCtxForOpenAICompat: true, // default: true
            apiKey: "ollama-local",
            models: [...]
          }
        }
      }
    }
    ```

    If the proxy cannot stream and call tools at the same time, set
    `params: { streaming: false }` on the model.

    Ordinary Ollama `/v1` servers ignore `num_ctx`. To set the context there,
    [set `PARAMETER num_ctx` in a Modelfile](https://docs.ollama.com/api/openai-compatibility#setting-the-local-context-size),
    create the model, and select it in OpenClaw. Set `contextWindow` and
    `contextTokens` to match.

    If your proxy rejects unknown `options` fields, turn off forwarding:

    ```json5
    {
      models: {
        providers: {
          ollama: {
            baseUrl: "http://ollama-host:11434/v1",
            api: "openai-completions",
            injectNumCtxForOpenAICompat: false,
            apiKey: "ollama-local",
            models: [...]
          }
        }
      }
    }
    ```

  </Accordion>

  <Accordion title="Context windows">
    OpenClaw reads each discovered model's context window from Ollama and caps
    active input at 32,768 tokens, or less for smaller models. Use these keys on a
    model entry to change that:

    | Key | Effect |
    | --- | --- |
    | `contextWindow` | Declares the model's full window. |
    | `contextTokens` | Caps active input. Ollama also receives it as `num_ctx`. |
    | `maxTokens` | Caps output. You can also set a default on the provider. |
    | `params.num_ctx` | Sets Ollama's request context. Wins over `contextTokens`. |

    After upgrading an older configuration, run `openclaw doctor --fix`. If a large
    `params.num_ctx` remains, lower or remove it.

    `params` also accepts these Ollama options: `num_keep`, `seed`,
    `num_predict`, `top_k`, `top_p`, `min_p`, `typical_p`, `repeat_last_n`,
    `temperature`, `repeat_penalty`, `presence_penalty`, `frequency_penalty`,
    `stop`, `num_batch`, `num_gpu`, `main_gpu`, `use_mmap`, and `num_thread`.
    It also accepts the request fields `format`, `keep_alive`, `truncate`, and
    `shift`. OpenClaw omits `format` when it offers tools.

    The native Ollama API (`api: "ollama"`) forwards `params.num_thread` unchanged.
    Keep it within the server's CPU limit. Exceeding a container's CPU quota can
    slow decoding by an order of magnitude or more without warning.
    [llmman](/providers/llmman#advanced-configuration) derives its default thread
    count from the quota and warns on a fresh model load if a request exceeds it.

    Local chat requests default to `truncate: false` and `shift: false`, so Ollama
    rejects input that is too long instead of dropping history. OpenClaw then
    compacts the session and retries. Older Ollama servers can ignore these fields.

    ```json5
    {
      models: {
        providers: {
          ollama: {
            models: [
              {
                id: "llama3.3",
                name: "Llama 3.3",
                contextWindow: 131072,
                contextTokens: 32768,
                maxTokens: 65536,
                params: {
                  num_ctx: 32768,
                  temperature: 0.7,
                  top_p: 0.9,
                  thinking: false,
                },
              }
            ]
          }
        }
      }
    }
    ```

    You can also set `params.num_ctx` in
    `agents.defaults.models["ollama/<model>"]`. The provider model entry wins if you
    set both.

  </Accordion>

  <Accordion title="Thinking control">
    Models that report thinking support offer `/think low`, `medium`, `high`, and
    `max`. Some also offer `xhigh`. Other models offer only `/think off`. The default
    is off. OpenClaw uses the nearest level the model supports. If a model cannot
    turn thinking off, `off` uses its lowest level.

    Test a level in a separate session. Replace `main` with an agent ID from
    `openclaw agents list`:

    ```bash
    openclaw agent --agent main --session-key thinking-demo --model ollama/gemma4 --thinking off --message "Reply with exactly: pong"
    openclaw agent --agent main --session-key thinking-demo --model ollama/gemma4 --thinking low --message "Reply with exactly: pong"
    ```

    Or set a model default:

    ```json5
    {
      agents: {
        defaults: {
          models: {
            "ollama/gemma4": {
              params: { thinking: "low" },
            },
          },
        },
      },
    }
    ```

    `params.think` or `params.thinking` set to `false` turns thinking off for that
    model. A command such as `/think medium` overrides it. Compaction summaries on
    local Ollama run with thinking off by default.

    If the Gateway log or `openclaw status` warns that a model returned hidden
    reasoning, set `reasoning: true` on that model under
    `models.providers.<provider>.models`, or choose a non-thinking model. If the model
    reaches its token limit before it answers, raise its output limit.

  </Accordion>

  <Accordion title="Reasoning models">
    A model is reasoning-capable when Ollama reports the `thinking` capability, for
    example `deepseek-r1:32b`. If Ollama does not report it, set `reasoning: true` on
    the model under `models.providers.ollama.models`.

  </Accordion>

  <Accordion title="Model costs">
    Model costs are `0` for discovered models.
  </Accordion>

  <Accordion title="Memory embeddings">
    Ollama can create embeddings for [memory search](/concepts/memory). The default
    model is `nomic-embed-text`. OpenClaw does not download it, so pull the model on
    the Ollama host first:

    ```bash
    ollama pull nomic-embed-text
    ```

    A missing model returns HTTP 404. By default, embeddings use the Ollama
    provider's base URL and API key. For a separate embedding host, set
    `remote.baseUrl` and `remote.apiKey`. OpenClaw sends that key only to that host.
    With a managed proxy, see
    [Managed proxy](/security/network-proxy#gateway-loopback-mode) for loopback
    traffic.

    ```json5
    {
      memory: {
        search: {
          provider: "ollama",
          model: "nomic-embed-text",
          remote: {
            baseUrl: "http://gpu-box.local:11434",
            apiKey: "ollama-local",
          },
        },
      },
    }
    ```

  </Accordion>

  <Accordion title="Streaming configuration">
    The native API supports streaming and tool calling together, so you do not need
    any configuration. For how replies are split into messages, see
    [Text phases and final replies](/concepts/streaming#pending-text-phases).

    `/think max` sends the `max` level only to Ollama Cloud models that support it,
    through `ollama-cloud` or an `ollama` provider at `https://ollama.com`. A `:cloud`
    model through a local server gets `high`.

    GLM 5.3 and GLM 5.3 Flash on Ollama Cloud cannot turn thinking off. `/think off`
    uses `low` for them.

  </Accordion>
</AccordionGroup>
