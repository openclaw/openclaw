---
summary: "Agent runtime policy on providers and models, CLI backend selection, and GPT-5 personality"
read_when:
  - Choosing which harness runs a model
  - Selecting a registered CLI backend
  - Setting the OpenAI GPT-5 personality
title: "Configuration — agent runtime and CLI backends"
---

Runtime policy decides which harness runs a model. Set it on providers and models, not on the agent as a whole.

## Runtime policy

```json5
{
  models: {
    providers: {
      openai: {
        agentRuntime: { id: "codex" },
      },
    },
  },
  agents: {
    defaults: {
      model: "openai/gpt-6-astra",
      models: {
        "anthropic/claude-opus-5": {
          agentRuntime: { id: "claude-cli" },
        },
        "vllm/*": {
          agentRuntime: { id: "openclaw" },
        },
      },
    },
  },
}
```

`agentRuntime.id` accepts:

| Value               | Behavior                                                                                                                    |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `auto`              | A registered plugin harness that supports the route runs the model. OpenClaw runs it when none matches.                     |
| `openclaw`          | The built-in runtime. `pi` is a deprecated alias.                                                                           |
| `codex`             | The Codex harness from the bundled Codex plugin. The run stops with an error if Codex or a compatible route is unavailable. |
| `claude-cli`        | The Claude CLI backend from the bundled Anthropic plugin.                                                                   |
| Other registered id | Any other plugin harness or [CLI backend](/gateway/cli-backends).                                                           |

The first match wins:

1. The exact model: `agents.entries.*.models["provider/model"]`, `agents.defaults.models["provider/model"]`, or `models.providers.<provider>.models[]`.
2. The provider wildcard: `agents.entries.*.models["provider/*"]` or `agents.defaults.models["provider/*"]`.
3. The provider: `models.providers.<provider>.agentRuntime`.

- Whole-agent settings are ignored: `agents.defaults.agentRuntime`, `agents.entries.*.agentRuntime`, session runtime pins, and `OPENCLAW_AGENT_RUNTIME`. Run `openclaw doctor --fix` to remove them.
- Official OpenAI routes with no custom request override may use Codex without an explicit setting.
- For Claude CLI, use `anthropic/<model>` refs with `agentRuntime.id: "claude-cli"`. Older `claude-cli/<model>` refs still work.
- The policy covers text turns and tool-free utility completions such as session digests and progress narration. Media generation, vision, PDF, and TTS use their own provider settings.

**Built-in alias shorthands** (only apply when the model is in `agents.defaults.models`):

| Alias               | Model                          |
| ------------------- | ------------------------------ |
| `opus`              | `anthropic/claude-opus-5-5`    |
| `sonnet`            | `anthropic/claude-sonnet-5-5`  |
| `gpt`               | `openai/gpt-5.4`               |
| `gpt-mini`          | `openai/gpt-5.4-mini`          |
| `gpt-nano`          | `openai/gpt-5.4-nano`          |
| `gemini`            | `google/gemini-4-carbon`       |
| `gemini-flash`      | `google/gemini-3.8-flash`      |
| `gemini-flash-lite` | `google/gemini-3.5-flash-lite` |

Your configured aliases always win over these.

Thinking and streaming defaults:

- Z.AI GLM-4.x models enable thinking unless you set `--thinking off` or `agents.defaults.models["zai/<model>"].params.thinking`.
- Z.AI models enable `tool_stream`. Set `agents.defaults.models["zai/<model>"].params.tool_stream: false` to disable it.
- Claude Opus 4.8 keeps thinking off. When you enable adaptive thinking, effort defaults to `high`.
- Claude 4.6 models default to `adaptive`.

## CLI backend selection

Plugins register CLI backends. Select one with a model-scoped `agentRuntime.id`,
as shown above. See [CLI backends](/gateway/cli-backends) to run them and
[building CLI backend plugins](/plugins/cli-backend-plugins) to add one.

## OpenAI GPT-5 personality

`personality` controls the friendly interaction style in GPT-5-family prompts. It does not affect GPT-6 models.

```json5
{
  plugins: {
    entries: {
      openai: {
        config: {
          personality: "friendly", // friendly | on | off
        },
      },
    },
  },
}
```

- `"friendly"` (default) and `"on"` enable the friendly style.
- `"off"` disables only the style. The rest of the GPT-5 prompt guidance stays on.

See [OpenAI GPT-5 prompt contribution](/providers/openai/advanced#gpt-5-prompt-contribution) for provider and native Codex behavior.
