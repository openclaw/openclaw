---
summary: "Default model, fallback chain, per-purpose model slots, and model selection scope"
read_when:
  - Setting the default model or its fallback chain
  - Pointing image, TTS, or summary work at a different model
  - Choosing how far a model change applies
title: "Configuration — agent models"
---

Choose which models your agents use, what they fall back to, and how far a model change applies.

## `agents.defaults.model`

```json5
{
  agents: {
    defaults: {
      models: {
        "anthropic/claude-opus-4-6": { alias: "opus" },
        "minimax/MiniMax-M3": { alias: "minimax" },
      },
      model: {
        primary: "anthropic/claude-opus-4-6",
        fallbacks: ["minimax/MiniMax-M3"],
      },
      utilityModel: {
        primary: "openai/gpt-5.4-mini",
        fallbacks: ["ollama/qwen3:4b"],
      },
      imageModel: {
        primary: "openrouter/qwen/qwen-2.5-vl-72b-instruct:free",
        fallbacks: ["openrouter/google/gemini-2.0-flash-vision:free"],
      },
      mediaModels: {
        image: {
          primary: "openai/gpt-image-2",
          fallbacks: ["google/gemini-nano-banana-2.1"],
        },
        video: {
          primary: "qwen/wan2.6-t2v",
          fallbacks: ["qwen/wan2.6-i2v"],
        },
      },
      pdfModel: {
        primary: "anthropic/claude-opus-4-6",
        fallbacks: ["openai/gpt-5.4-mini"],
      },
      params: { cacheRetention: "long" }, // global default provider params
      pdfMaxMb: 10,
      pdfMaxPages: 20,
      thinkingDefault: "low",
      fastModeDefault: false,
      verboseDefault: "off",
      toolProgressDetail: "explain",
      reasoningDefault: "off",
      elevatedDefault: "on",
      mediaMaxMb: 5,
      maxConcurrent: 4,
    },
  },
}
```

Every model setting accepts a string (`"provider/model"`) or an object (`{ primary, fallbacks }`). A string sets only the primary model.

### Model for each kind of work

| Key                 | Used for                                          | When unset                                                                                                   |
| ------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `model`             | Agent replies                                     | The first configured provider model. With none, [you must choose one](/concepts/models#no-model-configured). |
| `utilityModel`      | Short internal tasks; see [below](#utility-model) | The provider's small model, if it has one                                                                    |
| `imageModel`        | Reading images when the active model cannot       | -                                                                                                            |
| `pdfModel`          | The `pdf` tool                                    | `imageModel`, then the session's model                                                                       |
| `mediaModels.image` | `image_generate`                                  | A signed-in provider, starting with your default one                                                         |
| `mediaModels.music` | `music_generate`                                  | Same                                                                                                         |
| `mediaModels.video` | `video_generate`                                  | Same                                                                                                         |

Use the full `provider/model` form. Without a provider, OpenClaw tries an alias, then a unique match in your configured models, then `openai` (deprecated).

Each media model needs credentials for its provider, such as `GEMINI_API_KEY`, `OPENAI_API_KEY`, or `FAL_KEY`. Typical values:

- **Image:** `openai/gpt-image-2`, `openai/gpt-image-1.5` (transparent backgrounds), `google/gemini-3.1-flash-image`, `fal/fal-ai/flux/dev`
- **Music:** `google/lyria-3-clip-preview`, `google/lyria-3-pro-preview`, `minimax/music-2.6`
- **Video:** `qwen/wan2.6-t2v`, `qwen/wan2.6-i2v`, `qwen/wan2.6-r2v`, `qwen/wan2.6-r2v-flash`, `qwen/wan2.7-r2v`

The Qwen video plugin makes one video of up to 10 seconds from up to 1 image or 4 videos. It also accepts `size`, `aspectRatio`, `resolution`, `audio`, and `watermark`.

### Utility model

`utilityModel` handles short tasks: chat and thread titles, [Activity recaps](/web/control-ui/settings#activity-tab), [detailed notifications](/web/notifications#choose-what-reaches-each-device), [progress narration](/concepts/progress-drafts#status-headline), and transcript summaries. It also [summarizes a long chat](/reference/prompt-caching#idle-summary) when you return after its cache expired and no summary is ready, but only if the utility model or one of its fallbacks uses the chat's own provider and account.

<Warning>
These tasks send content to the utility model's provider: up to the first 1,000 characters of your message for titles, your request and tool summaries for narration, recent messages for recaps, and the final reply for notifications. Secrets in narration are not masked. Choose a provider that meets your privacy and cost needs.
</Warning>

- Its fallbacks are separate from `model.fallbacks`. Use `fallbacks: []` to clear inherited ones.
- When unset, OpenClaw uses the provider's small model. If there is none, titles use the main model and narration is off.
- `utilityModel: ""` turns it off. Titles then use the session's model; recaps and detailed notifications stop.
- If a title fails on the utility model, OpenClaw tries once with the main model.
- During setup, a `utilityModel` alone can run the setup assistant, but you still need a main model to chat.
- If setup says the primary model was never set explicitly, run `openclaw doctor --fix` or choose one.

If a slow utility model needs more time, set `activityRecapTimeoutSeconds: 60` next to `utilityModel`. The limit includes model preparation and streaming. A longer limit can delay queued recaps but does not change chat or other utility timeouts.

| Key                                               | Type             | Default   | Effect                                                                                                     |
| ------------------------------------------------- | ---------------- | --------- | ---------------------------------------------------------------------------------------------------------- |
| `timeouts.session-title`                          | Positive integer | `15000`   | Milliseconds per Gateway title attempt when unset; one shared deadline when configured.                    |
| `timeouts.conversation-label`                     | Positive integer | `15000`   | Milliseconds per channel label attempt, such as Telegram DM topic naming. An explicit caller timeout wins. |
| `agents.defaults.activityRecapTimeoutSeconds`     | Positive integer | `20`      | Seconds per Activity recap attempt.                                                                        |
| `agents.entries.<id>.activityRecapTimeoutSeconds` | Positive integer | Inherited | Override for one agent.                                                                                    |

By default, a failed title request can retry after the opening reply finishes. Setting `timeouts.session-title` gives setup, model attempts and any wait for the opening reply one shared deadline. If a chat starts with only a link and the reply arrives too late, the Dashboard keeps the opening excerpt instead of generating a title.

Worktree creation waits up to 30 seconds by default, or the configured `session-title` budget plus 5 seconds, up to the platform timer limit. If that wait ends first, the session can still receive its title later. Waiting for a busy project checkout has a [separate limit](/gateway/configuration-reference#operation-timeouts).

Opening a discussion and naming an unnamed automation have [independent waits](/gateway/configuration-reference#operation-timeouts) of 10 and 5 seconds by default. Raising either does not extend the visible browser’s 60-second first-reply limit.

### Defaults for each run

| Key                  | Default                        | Values and effect                                                                                                                             |
| -------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `timeoutSeconds`     | 48 hours                       | Time limit for each model attempt. Each fallback gets the full time again. `0` means no limit. See [timeouts](/concepts/agent-loop#timeouts). |
| `maxConcurrent`      | 4 × available CPUs, at least 8 | Agent runs at the same time across sessions. One session runs one at a time.                                                                  |
| `thinkingDefault`    | Depends on the model           | See [thinking resolution order](/tools/thinking#resolution-order).                                                                            |
| `fastModeDefault`    | Depends on the model           | `"auto"`, `"ultrafast"`, `true`, `false`. See [fast mode](/tools/thinking).                                                                   |
| `verboseDefault`     | `"off"`                        | `"off"`, `"on"`, `"full"`                                                                                                                     |
| `toolProgressDetail` | `"explain"`                    | `"explain"` shows short labels. `"raw"` adds the command.                                                                                     |
| `reasoningDefault`   | -                              | `"off"`, `"on"`, `"stream"`. Applies only to owners, authorized senders, and administrators.                                                  |
| `elevatedDefault`    | `"on"`                         | `"off"`, `"on"`, `"ask"`, `"full"`                                                                                                            |
| `pdfMaxMb`           | `10`                           | PDF size limit when a call does not set `maxBytesMb`.                                                                                         |
| `pdfMaxPages`        | `20`                           | Most pages read when text is extracted from a PDF.                                                                                            |

Agents can override the thinking, fast mode, verbose, reasoning, and tool progress defaults. See [per-agent entries](/gateway/config-agents/entries-and-multi-agent).

### Aliases and per-model settings

`models` holds aliases and settings for each model. Adding an entry does not restrict which models people can use.

| Entry key      | Effect                                                                                                                                                            |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `alias`        | Short name for the model.                                                                                                                                         |
| `params`       | Request settings; see [below](#request-parameters).                                                                                                               |
| `agentRuntime` | Runtime for this model. An exact entry wins over `provider/*`.                                                                                                    |
| `codeMode`     | `true` or `false` overrides `tools.codeMode` for this model. It does not affect Codex. See [per-model Code Mode](/tools/code-mode/quickstart#override-one-model). |

Use `"openai/*": {}` to show every model a provider offers. To add entries safely:

```bash
openclaw config set agents.defaults.models '<json>' --strict-json --merge
```

Without `--merge`, a change that would remove entries is refused unless you pass `--replace`.

**Restrict models.** `modelPolicy.allow` limits which models people can select. It accepts aliases, `provider/model`, and wildcards such as `openai/*`. Omit it or use `[]` to allow all. `agents.entries.*.modelPolicy.allow` replaces it for one agent.

**Choose a runtime.** Set `agentRuntime` on a provider (`models.providers.<provider>.agentRuntime`) or on a model. It is not a setting of `agents.defaults` itself. See [agent runtime](/gateway/config-agents/runtime-and-cli-backends) and [OpenAI implicit agent runtime](/providers/openai/runtimes#implicit-agent-runtime).

### Request parameters

`params` can be set in four places. Later ones win, key by key:

1. `agents.defaults.params`
2. `agents.defaults.models["provider/model"].params`
3. `agents.entries.*.models["provider/model"].params`
4. `agents.entries.*.params`

| Parameter                          | Effect                                                                                                                                                                                                                |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `temperature`, `maxTokens`         | Passed to the provider.                                                                                                                                                                                               |
| `topP` (or `top_p`)                | Nucleus sampling. `topP` wins if both are set.                                                                                                                                                                        |
| `seed`                             | Repeatable output where supported, such as Google and Mistral.                                                                                                                                                        |
| `cacheRetention`, `promptCacheTtl` | See [Prompt caching](/reference/prompt-caching).                                                                                                                                                                      |
| `context1m`                        | Provider-specific long context.                                                                                                                                                                                       |
| `thinking`                         | Default thinking level for the model.                                                                                                                                                                                 |
| `repetitionGuard`                  | `"standard"` (default) or `"aggressive"`, which stops loops earlier but can cut off intended repetition. Built-in agent loop only. See [repetition stops](/gateway/local-models#output-budgets-and-repetition-stops). |
| `repetitionRecovery`               | `"stop"` (default) or `"continue-once"`, which makes one more request if the model starts repeating after its tools finish. Set it on a model entry only. It can cost another call.                                   |
| `provider`                         | OpenRouter routing. Set a default at `models.providers.openrouter.params.provider`. See [OpenRouter](/providers/openrouter#advanced-configuration).                                                                   |
| `extra_body` (or `extraBody`)      | JSON merged into `openai-completions` requests, for example a [safety identifier](/providers/openai/advanced#native-vs-openai-compatible-routes). It overrides generated keys subject to provider limits.             |
| `chat_template_kwargs`             | Chat template arguments for vLLM and compatible servers.                                                                                                                                                              |
| `preserveThinking`                 | Z.AI only. Keeps earlier reasoning. See [Z.AI](/providers/zai#advanced-configuration).                                                                                                                                |

For direct requests to the [Xiaomi MiMo](/providers/xiaomi#reasoning-models)
V2.5 and V2.6 text models in the catalog, the resolved model capabilities
can limit a saved `extra_body.reasoning_effort` of `"max"` on both native and
custom URLs.

- When the declared list excludes `max`, OpenClaw keeps `high` if the
  list permits it and the request already selected it. Otherwise it omits
  the field.
- With an empty list or `compat.supportsReasoningEffort: false`, OpenClaw
  omits the field.

OpenClaw keeps the saved `max`. It applies again when the resolved model
permits it or declares no effort restriction.

Google does not receive `presencePenalty` or `frequencyPenalty`.

### Provider and model entries

These keys belong under `models.providers.<id>`, or on an entry in its `models` list:

| Key                                | Level    | Effect                                                                                                                                                                                   |
| ---------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contextTokens`                    | Model    | Limit the input for one model. See [OpenAI context defaults](/providers/openai/setup#context-window-defaults-and-long-context-opt-in).                                                   |
| `contextWindow`                    | Model    | The model's real context size.                                                                                                                                                           |
| `compat.thinkingFormat`            | Model    | How to turn on thinking: `"together"` (`reasoning.enabled`), `"qwen"` (`enable_thinking`), or `"qwen-chat-template"` (`chat_template_kwargs.enable_thinking`, for servers such as vLLM). |
| `compat.supportedReasoningEfforts` | Model    | Effort levels the endpoint accepts. Add `"xhigh"` to offer `/think xhigh`.                                                                                                               |
| `compat.reasoningEffortMap`        | Model    | Translate an OpenClaw level to the endpoint's own value.                                                                                                                                 |
| `localService`                     | Provider | Start a local model server when needed. See [Local model services](/gateway/local-model-services).                                                                                       |
| `remote`                           | Provider | Set `true` for a local relay in front of a hosted API, so hosted timeouts apply and replies do not show local generation speed.                                                          |

vLLM Qwen and Nemotron models offer only `/think off` and `/think on`.

## `agents.defaults.modelProfile`

A model profile supplies behavior defaults, such as prompt parts and runtime settings. It does not change the model, provider, or credentials. Omit this key or set `"auto"` to let OpenClaw choose. To name one, use its full `namespace/name`, such as `"openclaw/base"`.

```json5
{
  agents: {
    defaults: { modelProfile: "openclaw/base" },
    entries: {
      research: { modelProfile: "auto" },
    },
  },
}
```

An agent's own `modelProfile` overrides the default, and `"auto"` restores automatic selection for that agent. Your message, session, and parameter settings still win over the profile. An unknown or incompatible profile is an error, with one exception: when the default names a profile that the run's runtime doesn't support, such as `openclaw/small` for a Codex subagent, that run uses automatic selection instead. Changes apply on the next run.

With automatic selection, models that report at most 20 billion parameters can get `openclaw/small`, a [shorter prompt](/gateway/local-models#small-model-profile). If your model does not report its size, select that profile yourself.

Run `/context detail` or `/context json` to see which profile was used and why.

<a id="agentsdefaultsmodelselectionscope" />

## `agents.defaults.modelSelectionScope`

How far a model change reaches when you do not say. By default, changing the model in one chat affects only that chat.

```json5
{
  agents: { defaults: { modelSelectionScope: "session" } },
}
```

| Value                 | Effect                                                                                 |
| --------------------- | -------------------------------------------------------------------------------------- |
| `"session"` (default) | Change only this session.                                                              |
| `"agent"`             | Also change this agent's primary model at `agents.entries.<agent>.model`.              |
| `"global"`            | Also change `agents.defaults.model`. Agents and sessions with their own model keep it. |

The `/model` flags `-s`/`--session`, `-a`/`--agent`, and `-g`/`--global` override this setting. Agent and global changes need owner or administrator access. The Telegram model picker and the local TUI always change only the session.

Agent and global changes also affect sessions and cron jobs that inherit the default, from their next run. Use `/model default -s` to return a session to the default.

See [Model selection in chat](/concepts/models#model-in-chat) for persistence,
permissions, and picker behavior.

## Related

- [Models](/concepts/models)
- [Model failover](/concepts/model-failover)
- [Configuration — agents](/gateway/config-agents)
