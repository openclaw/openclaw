---
summary: "Worked custom-provider configurations for Cerebras, Kimi, llama.cpp, LM Studio, MiniMax, Moonshot, OpenCode, Plugsky, Synthetic, and Z.AI"
read_when:
  - Copying a working config for a specific provider
  - Pointing a custom provider id at a local llama-server
  - Finding the onboarding shortcut for a provider
title: "Configuration — provider examples"
---

Configurations you can copy. For what each key means, see [Custom providers](/gateway/config-tools/custom-providers).

## Provider examples

<AccordionGroup>
  <Accordion title="Cerebras (GPT OSS)">
    Shortcut: `openclaw onboard --auth-choice cerebras-api-key`. You need this config only to change the defaults.

    ```json5
    {
      env: { vars: { CEREBRAS_API_KEY: "sk-..." } },
      agents: {
        defaults: {
          model: {
            primary: "cerebras/gpt-oss-120b",
          },
          models: {
            "cerebras/gpt-oss-120b": { alias: "Cerebras GPT OSS 120B" },
          },
        },
      },
      models: {
        mode: "merge",
        providers: {
          cerebras: {
            baseUrl: "https://api.cerebras.ai/v1",
            apiKey: "${CEREBRAS_API_KEY}",
            api: "openai-completions",
            models: [
              { id: "gpt-oss-120b", name: "GPT OSS 120B (Cerebras)" },
            ],
          },
        },
      },
    }
    ```

  </Accordion>
  <Accordion title="Kimi Coding">
    ```json5
    {
      env: { vars: { KIMI_API_KEY: "sk-..." } },
      agents: {
        defaults: {
          model: { primary: "kimi/kimi-for-coding" },
          models: { "kimi/kimi-for-coding": { alias: "Kimi Code" } },
        },
      },
    }
    ```

    Shortcut: `openclaw onboard --auth-choice kimi-code-api-key`.

  </Accordion>
  <Accordion title="Local models (llama.cpp / llama-server)">
    The built-in `llama-cpp` provider needs none of this. If you point your own provider ID at `llama-server`, set `compat.toolSchemaProfile: "llamacpp"` on each model. It removes the large `pattern` and `maxLength` limits that llama.cpp cannot handle.

    ```json5
    {
      agents: {
        defaults: {
          model: { primary: "my-llamacpp/qwen35" },
        },
      },
      models: {
        mode: "merge",
        providers: {
          "my-llamacpp": {
            baseUrl: "http://127.0.0.1:8080/v1",
            apiKey: "llamacpp-no-key",
            api: "openai-completions",
            models: [
              {
                id: "qwen35",
                name: "Qwen3.5 (llama-server)",
                contextWindow: 8192,
                maxTokens: 2048,
                compat: {
                  supportsTools: true,
                  toolSchemaProfile: "llamacpp",
                },
              },
            ],
          },
        },
      },
    }
    ```

    If the server still rejects tool definitions, remove more keywords with `compat.unsupportedToolSchemaKeywords: ["pattern", "patternProperties", "format", "propertyNames", "uniqueItems", "contains", "minContains", "maxContains", "minLength", "maxLength"]`.

  </Accordion>
  <Accordion title="Local models (LM Studio)">
    See [Local models](/gateway/local-models).
  </Accordion>
  <Accordion title="MiniMax M3 (direct)">
    ```json5
    {
      agents: {
        defaults: {
          model: { primary: "minimax/MiniMax-M3" },
          models: {
            "minimax/MiniMax-M3": { alias: "Minimax" },
          },
        },
      },
      models: {
        mode: "merge",
        providers: {
          minimax: {
            baseUrl: "https://api.minimax.io/anthropic",
            apiKey: "${MINIMAX_API_KEY}",
            api: "anthropic-messages",
            models: [
              {
                id: "MiniMax-M3",
                name: "MiniMax M3",
                reasoning: true,
                input: ["text", "image"],
                cost: { input: 0.6, output: 2.4, cacheRead: 0.12, cacheWrite: 0 },
                contextWindow: 1000000,
                maxTokens: 131072,
              },
            ],
          },
        },
      },
    }
    ```

    Set `MINIMAX_API_KEY`. Shortcuts: `openclaw onboard --auth-choice minimax-global-api` or `openclaw onboard --auth-choice minimax-cn-api`. MiniMax M3.1 Flash is also available. Thinking is off by default for M2.x models. `/fast on` or `params.fastMode: true` switches `MiniMax-M2.7` to `MiniMax-M2.7-highspeed`.

  </Accordion>
  <Accordion title="Moonshot AI (Kimi)">
    ```json5
    {
      env: { vars: { MOONSHOT_API_KEY: "sk-..." } },
      agents: {
        defaults: {
          model: { primary: "moonshot/kimi-k2.6" },
          models: { "moonshot/kimi-k2.6": { alias: "Kimi K2.6" } },
        },
      },
      models: {
        mode: "merge",
        providers: {
          moonshot: {
            baseUrl: "https://api.moonshot.ai/v1",
            apiKey: "${MOONSHOT_API_KEY}",
            api: "openai-completions",
            models: [
              {
                id: "kimi-k2.6",
                name: "Kimi K2.6",
                reasoning: false,
                input: ["text", "image"],
                cost: { input: 0.95, output: 4, cacheRead: 0.16, cacheWrite: 0 },
                contextWindow: 262144,
                maxTokens: 262144,
              },
            ],
          },
        },
      },
    }
    ```

    For the China endpoint: `baseUrl: "https://api.moonshot.cn/v1"` or `openclaw onboard --auth-choice moonshot-api-key-cn`.

  </Accordion>
  <Accordion title="OpenCode">
    ```json5
    {
      agents: {
        defaults: {
          model: { primary: "opencode/claude-opus-4-6" },
          models: { "opencode/claude-opus-4-6": { alias: "Opus" } },
        },
      },
    }
    ```

    Set `OPENCODE_API_KEY` (or `OPENCODE_ZEN_API_KEY`). Use `opencode/...` refs for the Zen catalog or `opencode-go/...` refs for the Go catalog. Shortcut: `openclaw onboard --auth-choice opencode-zen` or `openclaw onboard --auth-choice opencode-go`.

  </Accordion>
  <Accordion title="Synthetic (Anthropic-compatible)">
    ```json5
    {
      env: { vars: { SYNTHETIC_API_KEY: "sk-..." } },
      agents: {
        defaults: {
          model: { primary: "synthetic/hf:MiniMaxAI/MiniMax-M3" },
          models: { "synthetic/hf:MiniMaxAI/MiniMax-M3": { alias: "MiniMax M3" } },
        },
      },
      models: {
        mode: "merge",
        providers: {
          synthetic: {
            baseUrl: "https://api.synthetic.new/anthropic",
            apiKey: "${SYNTHETIC_API_KEY}",
            api: "anthropic-messages",
            models: [
              {
                id: "hf:MiniMaxAI/MiniMax-M3",
                name: "MiniMax M3",
                reasoning: true,
                input: ["text", "image"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 262144,
                maxTokens: 65536,
              },
            ],
          },
        },
      },
    }
    ```

    Leave `/v1` out of the base URL. Shortcut: `openclaw onboard --auth-choice synthetic-api-key`.

  </Accordion>
  <Accordion title="Z.AI (GLM-4.7)">
    ```json5
    {
      agents: {
        defaults: {
          model: { primary: "zai/glm-4.7" },
          models: { "zai/glm-4.7": {} },
        },
      },
    }
    ```

    Set `ZAI_API_KEY`. Shortcut: `openclaw onboard --auth-choice zai-api-key`. It detects which endpoint your key belongs to, and asks if it cannot tell. You can also choose a CN or Coding Plan option yourself.

    - General endpoint: `https://api.z.ai/api/paas/v4`
    - Coding endpoint: `https://api.z.ai/api/coding/paas/v4`

    To use the general endpoint, define a custom provider with that `baseUrl`.

  </Accordion>
  <Accordion title="Plugsky">
    OpenAI-compatible API at `https://api.plugsky.com/v1`. This snippet targets the Free plan: two model IDs (`plugsky-micro`, `plugsky-lite`) with no card, 100 requests/day, 50K tokens/day, 1 concurrent request, 32K input and 2K output. The Free plan is for evaluation, not sustained agent loops; use Hobby at $8/month or higher for tool-enabled agents. Hobby raises the limits to 1,000 requests/day, 2M tokens/day, 4 concurrent and 64K input / 8K output. Create a key at https://plugsky.com/.

    ```json5
    {
      env: { vars: { PLUGSKY_API_KEY: "sk-..." } },
      agents: {
        defaults: {
          model: { primary: "plugsky/plugsky-lite" },
          models: { "plugsky/plugsky-lite": { alias: "Plugsky Lite" } },
        },
      },
      models: {
        mode: "merge",
        providers: {
          plugsky: {
            baseUrl: "https://api.plugsky.com/v1",
            apiKey: "${PLUGSKY_API_KEY}",
            api: "openai-completions",
            models: [
              {
                id: "plugsky-lite",
                name: "Plugsky Lite",
                contextWindow: 32768,
                maxTokens: 2048,
                input: ["text", "image"],
              },
              {
                id: "plugsky-micro",
                name: "Plugsky Micro",
                contextWindow: 32768,
                maxTokens: 2048,
              },
            ],
          },
        },
      },
    }
    ```

    Plugsky is OpenAI-compatible; no plugin is required.
  </Accordion>
</AccordionGroup>

## Route interactive and background requests to different URLs

If your model gateway has separate URLs for interactive and background traffic, define two providers for the same model:

1. Copy the provider under a second ID and change only `baseUrl`.
2. Use the interactive provider as the default model and the background provider for sub-agents.
3. Copy the model's settings to the second model key. Give only the interactive one an alias.

```json5
{
  models: {
    mode: "merge",
    providers: {
      "acme-interactive": {
        baseUrl: "https://interactive.example/v1",
        apiKey: "${ACME_API_KEY}",
        api: "openai-completions",
        models: [
          {
            id: "acme-model",
            name: "Acme model",
            input: ["text", "image"],
            contextWindow: 131072,
            maxTokens: 16384,
          },
        ],
      },
      "acme-background": {
        baseUrl: "https://background.example/v1",
        apiKey: "${ACME_API_KEY}",
        api: "openai-completions",
        models: [
          {
            id: "acme-model",
            name: "Acme model (background)",
            input: ["text", "image"],
            contextWindow: 131072,
            maxTokens: 16384,
          },
        ],
      },
    },
  },
  agents: {
    defaults: {
      model: {
        primary: "acme-interactive/acme-model",
        fallbacks: ["acme-background/acme-model"],
      },
      subagents: {
        model: {
          primary: "acme-background/acme-model",
          fallbacks: ["acme-interactive/acme-model"],
        },
      },
      models: {
        "acme-interactive/acme-model": {
          alias: "Acme model",
          params: { temperature: 0.2 },
        },
        "acme-background/acme-model": {
          params: { temperature: 0.2 },
        },
      },
    },
  },
}
```

An explicit model in a spawn request wins, then the agent's sub-agent model, then `agents.defaults.subagents.model`. For automations, set the model yourself:

```bash
openclaw automations add ... --model acme-background/acme-model --fallbacks acme-interactive/acme-model
```

A `baseUrl` in an agent's `models.json` wins over the config, so update it there too.

See [Sub-agents](/tools/subagents), [Model configuration](/gateway/config-agents/models), and [Automation payloads](/automation/cron-jobs/payloads).
