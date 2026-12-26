---
summary: "Default model, fallback chain, per-purpose model slots, and model selection scope"
read_when:
  - Setting the default model or its fallback chain
  - Pointing image, TTS, or summary work at a different model
  - Choosing how far a model change applies
title: "Configuration — agent models"
---

`agents.defaults.model` and `agents.defaults.modelSelectionScope`: which model an agent uses, what it falls back to, and how far a model change applies.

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

Leaving `agents.defaults.timeoutSeconds` unset gives each model attempt the 48-hour default. Each configured fallback receives a fresh budget, so a run with fallbacks can take longer than this setting. Set `0` for unlimited execution; user cancellation still stops the entire run. See [Agent runtime](/concepts/agent-loop#timeouts).

- `model`: accepts either a string (`"provider/model"`) or an object (`{ primary, fallbacks }`).
  - String form sets only the primary model.
  - Object form sets primary plus ordered failover models.
- `utilityModel`: optional `provider/model` ref, alias, or `{ primary, fallbacks }` object for short internal tasks. It currently powers generated Control UI session titles, Telegram DM topic titles, Discord auto-thread titles, rolling [Activity recaps](/web/control-ui/settings#activity-tab), [Detailed notification](/web/notifications#choose-what-reaches-each-device) summaries, [progress-draft narration](/concepts/progress-drafts#status-headline), and saved transcript summaries. Utility fallbacks run in order under the same retry policy as regular model fallbacks, independently of `model.fallbacks`. Utility fallbacks use the same alias resolution and model-selection policy as configured model fallbacks. Explicit utility fallbacks remain reachable even when `modelPolicy.allow` narrows model overrides; operator model policy still applies to utility tasks performed under an operator's authority. Activity recaps honor the session owner's [operator model policy](/gateway/operator-scopes#named-operator-roles), including revocation; sessions without an assigned human owner or authenticated profile creator retain service authority. With no explicit or inherited primary, OpenClaw uses automatic utility selection; if that yields no route, the first utility fallback starts the chain. When unset, OpenClaw derives the primary provider's declared small-model default when one exists. A multi-vendor router such as ClawRouter declares one per vendor of the primary model (for example `clawrouter/openai/gpt-6-luna` for `clawrouter/openai/gpt-6.1-sol`), used only when the router's current model catalog lists it. Otherwise title tasks use the agent's primary model, and narration stays off. If a distinct utility chain cannot prepare or complete a generated title, OpenClaw retries that title once with the primary model. For dashboard titles, automatic utility derivation and the regular fallback use the effective session provider and auth profile; an explicit utility model keeps its configured provider/auth. Set `utilityModel: ""` to skip the alternate utility route; dashboard title generation still proceeds directly to the regular session model. Per-agent `agents.entries.*.utilityModel` follows the same inheritance rules as `model`: an omitted setting inherits the default chain, a fallback-only object inherits the primary, and an explicit primary without `fallbacks` clears the inherited list. Use `fallbacks: []` to clear inherited utility fallbacks explicitly. An operation-specific model override wins over both. Utility tasks make separate model calls and send task-specific content to the selected model provider. Dashboard title generation sends at most the first 1,000 characters of the first non-command message; narration sends the inbound request plus compact tool summaries without secret masking. Activity recaps send the previous recap and bounded excerpts of new transcript messages. Recaps stay on the utility route, retain cached text when the chain is exhausted, and stop generating when utility routing is disabled. Detailed notification summaries send the agent's final reply and the request it answered, or the pending question, under the session owner's model policy; they also stay on the utility route and are skipped when it is disabled. Choose providers that match your cost and data-handling requirements.
  Each operation retains its existing timeout and cancellation behavior. A retryable
  provider timeout may advance to the next candidate while the caller remains active;
  cancellation of the operation does not start another candidate.
  During fresh setup, an explicit nonempty `utilityModel` can power the OpenClaw
  setup assistant before a regular primary model is configured. Selecting the
  utility role leaves regular agent chat unconfigured. Automatic provider-derived utility
  models are not used to bootstrap setup. Once a primary model is configured, the
  system assistant uses it, while short utility tasks retain their utility route.
  Older configs retain their previous implicit primary, even when it matches the
  utility model or alias. Doctor, eligible start-up upgrades, and the model setup
  flows preserve that route as an explicit primary before recording utility-model
  separation; ordinary config saves never choose a model or record that separation.
  Setup uses the config from before provider preparation, so a newly added utility
  provider cannot become the preserved primary. After migration, implicit fallback
  to a configured provider skips the explicit utility model; an explicit primary
  or fallback selection remains authoritative. When a configured provider row supplies
  the utility model, a generic utility-only config write without the separation marker
  keeps that model available for chat and counts setup as complete until Doctor or a
  model setup flow applies separation; without a chat-resolvable row, setup stays pending.
  Dynamic catalog IDs and ambiguous auth-profile suffixes keep their legacy
  routing until you choose an explicit primary; migration does not freeze those values.
  If utility setup encounters an unconverted legacy primary, it asks you to run
  `openclaw doctor --fix` or choose an explicit primary before authenticating the
  utility provider. Existing model routing stays available during that repair.

- `imageModel`: accepts either a string (`"provider/model"`) or an object (`{ primary, fallbacks }`).
  - Used by the `view_image` tool path as its vision-model config when the active model cannot accept images. Native-vision models receive loaded image bytes directly instead.
  - Also used as fallback routing when the selected/default model cannot accept image input.
  - Prefer explicit `provider/model` refs. Bare IDs are accepted for compatibility; if a bare ID uniquely matches a configured image-capable entry in `models.providers.*.models`, OpenClaw qualifies it to that provider. Ambiguous configured matches require an explicit provider prefix.
- `mediaModels.image`: accepts either a string (`"provider/model"`) or an object (`{ primary, fallbacks }`).
  - Used by the shared image-generation capability and any future tool/plugin surface that generates images.
  - Typical values: `google/gemini-3.1-flash-image` for native Gemini image generation, `fal/fal-ai/flux/dev` for fal, `openai/gpt-image-2` for OpenAI Images, or `openai/gpt-image-1.5` for transparent-background OpenAI PNG/WebP output.
  - If you select a provider/model directly, configure matching provider auth too (for example `GEMINI_API_KEY` or `GOOGLE_API_KEY` for `google/*`, `OPENAI_API_KEY` or OpenAI Codex OAuth for `openai/gpt-image-2` / `openai/gpt-image-1.5`, `FAL_KEY` for `fal/*`).
  - If omitted, `image_generate` can still infer an auth-backed provider default. It tries the current default provider first, then the remaining registered image-generation providers in provider-id order.
- `mediaModels.music`: accepts either a string (`"provider/model"`) or an object (`{ primary, fallbacks }`).
  - Used by the shared music-generation capability and the built-in `music_generate` tool.
  - Typical values: `google/lyria-3-clip-preview`, `google/lyria-3-pro-preview`, or `minimax/music-2.6`.
  - If omitted, `music_generate` can still infer an auth-backed provider default. It tries the current default provider first, then the remaining registered music-generation providers in provider-id order.
  - If you select a provider/model directly, configure the matching provider auth/API key too.
- `mediaModels.video`: accepts either a string (`"provider/model"`) or an object (`{ primary, fallbacks }`).
  - Used by the shared video-generation capability and the built-in `video_generate` tool.
  - Typical values: `qwen/wan2.6-t2v`, `qwen/wan2.6-i2v`, `qwen/wan2.6-r2v`, `qwen/wan2.6-r2v-flash`, or `qwen/wan2.7-r2v`.
  - If omitted, `video_generate` can still infer an auth-backed provider default. It tries the current default provider first, then the remaining registered video-generation providers in provider-id order.
  - If you select a provider/model directly, configure the matching provider auth/API key too.
  - The official Qwen video-generation plugin supports up to 1 output video, 1 input image, 4 input videos, 10 seconds duration, and provider-level `size`, `aspectRatio`, `resolution`, `audio`, and `watermark` options.
- `pdfModel`: accepts either a string (`"provider/model"`) or an object (`{ primary, fallbacks }`).
  - Used by the `pdf` tool for model routing.
  - If omitted, the PDF tool falls back to `imageModel`, then to the resolved session/default model.
- `pdfMaxMb`: default PDF size limit for the `pdf` tool when `maxBytesMb` is not passed at call time.
- `pdfMaxPages`: default maximum pages considered by extraction fallback mode in the `pdf` tool.
- `fastModeDefault`: default fast mode for agents. Values: `"auto"`, `true`, `false`. Per-agent `agents.entries.*.fastModeDefault` overrides it when no per-message or session fast-mode override is set.
- `verboseDefault`: default verbose level for agents. Values: `"off"`, `"on"`, `"full"`. Default: `"off"`. Per-agent `agents.entries.*.verboseDefault` overrides it when no per-message or session verbose override is set.
- `toolProgressDetail`: detail mode for `/verbose` tool summaries and progress-draft tool lines. Values: `"explain"` (default, compact human labels) or `"raw"` (append raw command/detail when available). Per-agent `agents.entries.*.toolProgressDetail` overrides this default.
- `reasoningDefault`: default reasoning visibility for agents. Values: `"off"`, `"on"`, `"stream"`. Per-agent `agents.entries.*.reasoningDefault` overrides this default. Configured reasoning defaults are only applied for owners, authorized senders, or operator-admin gateway contexts when no per-message or session reasoning override is set.
- `elevatedDefault`: default elevated-output level for agents. Values: `"off"`, `"on"`, `"ask"`, `"full"`. Default: `"on"`.
- `model.primary`: format `provider/model` (e.g. `openai/gpt-6-astra` for Codex OAuth access). If you omit the provider, OpenClaw tries an alias first, then a unique configured-provider match for that exact model id, and only then falls back to the `openai` provider (deprecated compatibility behavior, so prefer explicit `provider/model`). With no primary, OpenClaw uses the first configured provider/model; if no provider lists a model, the agent has no model and turns ask you to choose one (see [No model configured](/concepts/models#no-model-configured)).
- To cap active input for one model, set `models.providers.<provider>.models[].contextTokens`; use `contextWindow` on the same entry for its native window. See [OpenAI context window defaults](/providers/openai/setup#context-window-defaults-and-long-context-opt-in).
- `models`: configured aliases and per-model settings. Each entry can include `alias` (shortcut) and `params` (provider-specific, for example `temperature`, `maxTokens`, `cacheRetention`, `promptCacheTtl`, `context1m`, OpenRouter `provider` routing, `chat_template_kwargs`, `extra_body`/`extraBody`). Adding entries does not restrict model overrides.
  - Use `provider/*` entries such as `"openai/*": {}` or `"vllm/*": {}` to show all discovered models for selected providers without manually listing every model id.
  - Add `agentRuntime` to a `provider/*` entry when every dynamically discovered model for that provider should use the same runtime. Exact `provider/model` runtime policy still wins over the wildcard.
  - Add `codeMode: true` or `codeMode: false` to an exact `provider/model` entry to override OpenClaw Code Mode activation. Omit it to inherit the global `tools.codeMode` default, including `"auto"`; agent-specific activation settings take precedence. This changes neither runtime selection nor Codex native Code Mode. The Control UI model editor offers **Default**, **On**, and **Off** alongside runtime settings. See [per-model Code Mode](/tools/code-mode/quickstart#override-one-model) for precedence and an example.
  - Safe metadata edits: use `openclaw config set agents.defaults.models '<json>' --strict-json --merge` to add entries. `config set` refuses replacements that would remove existing entries unless you pass `--replace`.
- `modelPolicy.allow`: explicit override allowlist. Accepts aliases, exact `provider/model` refs, and trailing prefix wildcards such as `openai/*` or `clawrouter/anthropic/*`. Omit it or use `[]` to allow any model. `agents.entries.*.modelPolicy.allow` replaces the default policy for that agent; an explicit empty list opts that agent into allow-any.
  - Provider-scoped configure/onboarding flows merge selected provider models into this map and preserve unrelated providers already configured.
- `params`: global default provider parameters applied to all models. Set at `agents.defaults.params` (e.g. `{ cacheRetention: "long" }`).
- `params` merge precedence (config): `agents.defaults.params` (global base), then `agents.defaults.models["provider/model"].params` (shared per-model), then `agents.entries.*.models["provider/model"].params` (agent-specific per-model), then `agents.entries.*.params` (agent-wide). Later layers override by key. See [Prompt Caching](/reference/prompt-caching) for details.
- Nucleus sampling accepts `params.topP` or `params.top_p`. If both are present after config merging, `topP` wins; a per-request `topP` overrides either spelling. Google forwards the value on Interactions, GenerateContent, and Vertex routes. Provider-specific sampling restrictions still apply.
- `params.seed` requests reproducible sampling where the provider supports it. Google forwards it on Interactions, GenerateContent, and Vertex routes, and Mistral receives it as `random_seed`. Google does not forward `presencePenalty` or `frequencyPenalty`.
- `params.repetitionRecovery`: `"stop"` (default) or `"continue-once"` for the built-in agent loop. For example, set `agents.defaults.models["ollama/qwen3"].params.repetitionRecovery` to `"continue-once"` to opt in for that model. An agent-specific model entry can override it; global and agent-wide `params` do not enable recovery. If the repetition detector stops output after tools have finished but before delivering an answer, OpenClaw can make one more request to the same model from the saved tool results. That request includes a one-time internal reminder to return to the outstanding task and use recorded results rather than repeat completed actions. The reminder is kept as hidden session history, so later requests extend the same prompt instead of rewriting it. It adds latency and may incur another model charge. A second repetition stop ends the run; disabling retries or cancelling the run still stops it. This setting does not change repetition detection.
- `params.repetitionGuard`: `"standard"` (default) or `"aggressive"` for the built-in agent loop. Aggressive mode can stop irregular multi-line loops earlier, but can also truncate intentional repetitive records. Native/external harnesses are unaffected. See [output budgets and repetition stops](/gateway/local-models#output-budgets-and-repetition-stops).
- Model `params.thinking` sets that model's thinking default; an agent-specific model entry overrides the shared entry. Per-message and session choices, followed by the agent's `thinkingDefault`, take precedence over either model setting. See [thinking resolution order](/tools/thinking#resolution-order).
- `models.providers.openrouter.params.provider`: OpenRouter-wide default provider-routing policy. OpenClaw forwards this to OpenRouter's request `provider` object; per-model `agents.defaults.models["openrouter/<model>"].params.provider` and agent params override by key. See [OpenRouter provider routing](/providers/openrouter#advanced-configuration).
- `params.extra_body`/`params.extraBody`: advanced pass-through JSON merged into `api: "openai-completions"` request bodies for native OpenAI and OpenAI-compatible proxies. For example, `extraBody: { safety_identifier: "<stable-user-id-hash>" }` sends an explicitly configured [safety identifier](/providers/openai/advanced#native-vs-openai-compatible-routes). If it collides with generated request keys, the extra body wins subject to provider limits, except that `extra_body.tool_choice` is omitted when the final request has no tools; non-native completions routes still strip OpenAI-only `store` afterward.

  For direct requests to the [Xiaomi MiMo](/providers/xiaomi#reasoning-models)
  V2.5 and V2.6 text models in the catalog, three settings can override a saved
  `extra_body.reasoning_effort` of `"max"` on both native and custom URLs.

  - With `compat.supportedReasoningEfforts: ["high"]`, OpenClaw keeps `high`
    if the request would already include it. Otherwise it omits the field.
  - With an empty list or `compat.supportsReasoningEffort: false`, OpenClaw
    omits the field.

  OpenClaw keeps the saved `max`. It applies again when the resolved model's
  `compat` settings no longer declare any of these restrictions.

- `params.chat_template_kwargs`: vLLM/OpenAI-compatible chat-template arguments merged into top-level `api: "openai-completions"` request bodies. For `vllm/nemotron-3-*` with thinking off, the bundled vLLM plugin automatically sends `enable_thinking: false` and `force_nonempty_content: true`; explicit `chat_template_kwargs` override generated defaults, and `extra_body.chat_template_kwargs` still has final precedence. Configured vLLM Qwen and Nemotron thinking models expose binary `/think` choices (`off`, `on`) instead of the multi-level effort ladder.
- `compat.thinkingFormat`: OpenAI-compatible thinking payload style. Use `"together"` for Together-style `reasoning.enabled`, `"qwen"` for Qwen-style top-level `enable_thinking`, or `"qwen-chat-template"` for `chat_template_kwargs.enable_thinking` on Qwen-family backends that support request-level chat-template kwargs, such as vLLM. OpenClaw maps disabled thinking to `false` and enabled thinking to `true`. With `"qwen-chat-template"`, a selected enabled level also sends `chat_template_kwargs.reasoning_effort` when the model declares `compat.supportedReasoningEfforts`. The level is resolved against that list and `compat.reasoningEffortMap`. Turn, session, configured, and inherited explicit selections count; without a selection, the nested effort is omitted so the template keeps its own default. The logical fallback remains `medium`. Configured vLLM Qwen models expose their plugin-owned thinking controls.
- `compat.supportedReasoningEfforts`: per-model OpenAI-compatible reasoning effort list. Include `"xhigh"` for custom endpoints that truly accept it; OpenClaw then exposes `/think xhigh` in command menus, Gateway session rows, session patch validation, agent CLI validation, and `llm-task` validation for that configured provider/model. Use `compat.reasoningEffortMap` when the backend wants a provider-specific value for an OpenClaw level.
- `params.preserveThinking`: Z.AI-only opt-in for preserved thinking. When enabled and thinking is on, OpenClaw sends `thinking.clear_thinking: false` and replays prior `reasoning_content`; see [Z.AI thinking and preserved thinking](/providers/zai#advanced-configuration).
- `localService`: optional provider-level process manager for local/self-hosted model servers. When the selected model belongs to that provider, OpenClaw checks `healthUrl` (or `baseUrl + "/models"`), starts `command` with `args` if the endpoint is down, waits up to `readyTimeoutMs`, then sends the model request. `command` must be an absolute path. `idleStopMs: 0` keeps the process alive until OpenClaw exits; a positive value stops the OpenClaw-spawned process after that many idle milliseconds. See [Local model services](/gateway/local-model-services).
- `remote`: optional boolean that marks a provider as remote. Chat reply details omit generation speed for these providers, even when the relay reports it. Set `models.providers.<id>.remote: true` for a local relay in front of a hosted API to use the hosted idle and first-event deadlines (120 seconds by default), including the earlier 60-second idle deadline for bounded cron runs. It overrides local `baseUrl`, provider ID, `localService`, and local auth-marker hints. Absent or `false` preserves locality detection; explicit `timeoutSeconds` and run or agent budgets keep their precedence.
  Locality detection includes IPv4-mapped IPv6 addresses across the full `127/8`
  loopback range, such as `[::ffff:127.0.0.2]`; this match excludes mapped non-loopback addresses.
- Runtime policy belongs on providers or models, not on `agents.defaults`. Use `models.providers.<provider>.agentRuntime` for provider-wide rules or `agents.defaults.models["provider/model"].agentRuntime` / `agents.entries.*.models["provider/model"].agentRuntime` for model-specific rules. A provider/model prefix alone never selects a harness. With runtime unset or `auto`, OpenAI may select Codex implicitly only for an exact official HTTPS Platform Responses or ChatGPT Responses route with no authored request override. See [OpenAI implicit agent runtime](/providers/openai/runtimes#implicit-agent-runtime).
- Config writers that mutate these fields (for example `/models set`, `/models set-image`, and fallback add/remove commands) save the current object form and preserve existing fallback lists when possible.
- `maxConcurrent`: max parallel agent runs across sessions (each session still serialized). By default, OpenClaw uses `max(8, available CPU parallelism * 4)`, based on `os.availableParallelism()` with `os.cpus().length` as a fallback. This allows 32 runs on 8 available CPUs and 192 on 48. An explicit value overrides the CPU-derived default, including after upgrades.

## `agents.defaults.modelProfile`

Select the behavior profile for the model and runtime already chosen by normal
model routing. Omit this key, or set `"auto"`, to keep automatic profile selection.
A named value must be an available canonical `namespace/name` profile reference.
For example, `"openclaw/base"` selects the shared base profile explicitly.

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

`agents.entries.<id>.modelProfile` overrides the shared default. An omitted
per-agent value inherits it; explicit `"auto"` restores automatic selection for
that agent, even when the default names a profile. The example keeps automatic
selection for `research` and the base profile for other agents.

Profiles supply behavior defaults, including prompt components and supported
runtime settings. They do not select the model, provider, credentials, or runtime.
Existing per-message, session, and configured parameter overrides retain their
precedence. A missing profile or one incompatible with the selected route fails
selection with the canonical profile error; OpenClaw does not silently fall back
to a different profile. Changing this key applies when the next run is prepared.

For embedded chat, an automatic selection can choose `openclaw/small` when
the selected model reports at most 20 billion total parameters and no
stronger binding applies. A model name or the number of active experts
alone does not establish the size. Select `openclaw/small` explicitly to try
the [compact presentation](/gateway/local-models#small-model-profile)
on an embedded route without a reported total.

Run `/context detail` or `/context json` to check the profile OpenClaw selected
for the recorded run. The report shows how OpenClaw chose the profile and
which profile supplied each recorded default. The request can still override
those defaults before it reaches the provider.

You can still read a saved report after removing the configured model.
In that case the current context window appears as unknown.

The report limits ancestry, origins, and selection diagnostics to 32 entries
each. It shows recognized profile and field names and omits prompt content,
setting values, and pack paths. Estimates and older reports cannot establish a
selection. `native-deferred` means no native profile selection was recorded.

<a id="agentsdefaultsmodelselectionscope" />

## `agents.defaults.modelSelectionScope`

Scope for chat commands and Gateway session model updates without an explicit scope.
The default is `"session"`: changing a model in one chat does not change other
chats or the configured default, including when the caller is an owner/admin.

```json5
{
  agents: { defaults: { modelSelectionScope: "session" } },
}
```

| Value       | Effect                                                                                                                                                          |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"session"` | Change only the current session's model selection.                                                                                                              |
| `"agent"`   | Also update the current agent's explicit primary at `agents.entries.<agent>.model`, creating that primary when needed. Never change the shared global fallback. |
| `"global"`  | Also update the shared `agents.defaults.model` fallback. Do not replace other agents' explicit primaries or other sessions' pins.                               |
| Unset       | Change only the current session, the same as `"session"`.                                                                                                       |

Agent/global writes require an explicit scope flag or configuration choice. Explicit `/model` flags
`-s`/`--session`, `-a`/`--agent`, and `-g`/`--global` take precedence over the setting.
Without owner/admin authority, bare commands remain session-only and explicit
`-a` or `-g` requests are rejected. Telegram callback pickers and the embedded local TUI remain
session-only even when this setting is configured. There are no per-agent or
per-channel overrides of this setting.

Agent and global updates can affect new and existing unpinned sessions and cron
jobs that inherit the changed default on their next run. They do not rewrite
other sessions' explicit model selections. `/model default -s` clears only the
current session's selection so it inherits the current configured default.
Selecting the effective configured default clears the session model pin, but
agent/global scope still requests a write to the configured target.
See [Model selection in chat](/concepts/models#model-in-chat) for persistence,
permissions, and picker behavior.
