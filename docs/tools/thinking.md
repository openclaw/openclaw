---
summary: "Directive syntax for /think, /fast, /verbose, /trace, and reasoning visibility"
read_when:
  - Adjusting thinking, fast-mode, or verbose directive parsing or defaults
title: "Thinking levels"
---

## What it does

Start a message with `/t <level>`, `/think:<level>`, or `/thinking <level>`. You can follow it with task text or other directives. Mid-sentence mentions stay ordinary text.

| Level        | Meaning                                                                                                                                                                                                  |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `off`        | No thinking, where the model and route allow it                                                                                                                                                          |
| `minimal`    | "think"                                                                                                                                                                                                  |
| `low`        | "think hard"                                                                                                                                                                                             |
| `medium`     | "think harder"                                                                                                                                                                                           |
| `high`       | "ultrathink" (max budget). Alias: `highest`                                                                                                                                                              |
| `xhigh`      | "ultrathink+" (GPT-5.2+ and Codex models, Claude Opus 4.7+). Aliases: `x-high`, `x_high`, `extra-high`, `extra high`, `extra_high`                                                                       |
| `adaptive`   | Provider-managed adaptive thinking (Claude 4.6 on Anthropic/Bedrock, Claude Opus 4.7+, Google Gemini 2.5)                                                                                                |
| `max`        | Provider max reasoning (Claude Opus 4.7+; Ollama's highest native `think` effort). Alias: `maximum`                                                                                                      |
| `ultra`      | OpenClaw planning, execution, verification, and sub-agent orchestration at the highest supported effort. All models on the OpenClaw and Claude Code runtimes; supported native reasoning models on Codex |
| `persistent` | Extended reasoning on GPT-6.3 Astra. Alias: `persist`                                                                                                                                                    |

Menus and pickers show only the levels the selected model, route, and runtime support. When no native levels are confirmed, the Control UI Effort picker shows **Default**. If available, **Ultra** is the last stop on the slider. Typed `/think` levels still work. A typed directive for an unsupported native level is rejected with that model's valid options.

Switching models keeps your saved preference. Each run uses a supported level in place of an unsupported inherited one, and switching back restores your choice. `/status` shows both levels when they differ. Clamp notices appear in channel replies only with verbose mode or authorized tracing.

### Provider notes

| Provider or model                                                               | Levels and mapping                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anthropic Claude 4.6                                                            | Defaults to `adaptive`.                                                                                                                                                                                                                                                                                                                        |
| Anthropic Claude Opus 4.7 and later                                             | Opus 4.7 and 4.8 stay off unless you set a level. `xhigh` sends adaptive thinking plus `output_config.effort: "xhigh"`; `max` uses the same path. Opus 4.8's effort defaults to `high` once thinking is enabled.                                                                                                                               |
| DeepSeek V4 (direct)                                                            | `xhigh` and `max` send `reasoning_effort: "max"`; lower levels send `high`.                                                                                                                                                                                                                                                                    |
| DeepSeek V4 via OpenRouter                                                      | `xhigh` sends `reasoning.effort`; lower levels map to `high`; stored `max` falls back to `xhigh`.                                                                                                                                                                                                                                              |
| Ollama                                                                          | `low`, `medium`, `high`, `max`. GLM 5.2, GLM 5.3, GLM 5.3 Flash, Kimi K3, DeepSeek V4, and DeepSeek V4.1 Flash on Ollama Cloud send native `think: "max"`; other models and local Ollama map `max` to `high`.                                                                                                                                  |
| OpenAI GPT                                                                      | `off` sends `reasoning.effort: "none"` on supported Platform/API-key routes. Subscription routes without `none` keep the provider default, so `off` does not guarantee zero reasoning. Supervised native Codex threads keep their own settings.                                                                                                |
| Codex runtime                                                                   | `ultra` delegates work at a model-specific effort (GPT-6 Astra uses `xhigh`). `/btw` stays at `off`.                                                                                                                                                                                                                                           |
| Google Gemini                                                                   | Gemini 2.5 supports `adaptive` (`thinkingBudget: -1`). Gemini 3, Gemini 4, Gemini Helium, and Gemma 4 use discrete `thinkingLevel` values and do not expose `adaptive`; saved `adaptive` falls back to `medium`. Rows with `thinkingLevelMap: { xhigh: "xhigh" }` (such as Gemini 4 Hydrogen) send `thinkingLevel: XHIGH`; others send `HIGH`. |
| MiniMax M2.x (`minimax`, `minimax-portal`)                                      | OpenClaw sends `thinking: { type: "disabled" }` by default, but [M2.x ignores it](https://platform.minimax.io/docs/api-reference/text-anthropic-api#thinking-control), so `off` does not suppress reasoning tokens or `reasoning_content`. M3.x uses the provider's adaptive thinking.                                                         |
| Z.AI (`zai/*`)                                                                  | Binary `on`/`off` for most GLM models.                                                                                                                                                                                                                                                                                                         |
| Z.AI GLM-5.2                                                                    | `off`, `low`, `high`, `max`; default `off`. `low` and `high` send `reasoning_effort: "high"`; `max` sends `reasoning_effort: "max"`.                                                                                                                                                                                                           |
| Z.AI GLM-5.3                                                                    | `low`, `high`, `max`; default `max`. `off`, `minimal`, and `low` send `reasoning_effort: "low"`; `medium` and `high` send `"high"`; `xhigh`, `adaptive`, and `max` send `"max"`.                                                                                                                                                               |
| Z.AI GLM-5.4                                                                    | `off`, `low`, `high`, `max`; default `max`. `off` sends `thinking: { type: "disabled" }`; `low` sends `reasoning_effort: "medium"`; `high` and `max` send `"high"` and `"max"`.                                                                                                                                                                |
| Moonshot Kimi K3 (`moonshot/kimi-k3`)                                           | Always `max`; sends `reasoning_effort: "max"`.                                                                                                                                                                                                                                                                                                 |
| Kimi Code K3 (`kimi/k3`, `kimi/k3-256k`)                                        | Full ladder; default `high`. `off` sends `thinking.type: "disabled"`; `minimal`/`low` map to low, `medium`/`high`/`adaptive` to high, `xhigh`/`max` to max.                                                                                                                                                                                    |
| Kimi Code K3.1 Pro, K3.2 Flash, and K2.8 Preview (`kimi/kimi-for-coding`)       | `minimal` through `max`, default `high`, with the same mapping as Kimi Code K3. Always thinks, so `off` is not offered.                                                                                                                                                                                                                        |
| Kimi Code K2.7 HighSpeed (`kimi/kimi-for-coding-highspeed`)                     | Always thinks; exposes only `on`.                                                                                                                                                                                                                                                                                                              |
| Kimi K2.7 Code (`moonshot/kimi-k2.7-code`, `moonshot/kimi-k2.7-code-highspeed`) | Always thinks; exposes only `on`.                                                                                                                                                                                                                                                                                                              |
| Other `moonshot/*`                                                              | `off` sends `thinking: { type: "disabled" }`; any other level sends `thinking: { type: "enabled" }`. With K2 thinking enabled, OpenClaw normalizes `tool_choice` to `auto` unless it is `auto` or `none`.                                                                                                                                      |

**Persistent.** GPT-6.3 Astra supports `/think persistent` on direct OpenAI Responses, through ClawRouter when its catalog advertises a 24-hour reasoning deadline, and when Codex lists it. Codex owns its budget. On OpenClaw, a [24-hour deadline](https://developers.openai.com/api/docs/guides/persistent-reasoning) spans one turn and its tool calls. This can cost more. Stop and normal timeouts still apply. Choose another level to switch back.

**Ultra.** Ultra selects the highest supported native effort and adds planning and verification guidance. Delegation guidance appears only when `sessions_spawn` is available; Ultra grants no tools. On managed Claude Code turns, Claude's own subagents and workflows are available only when an operator keeps them with `managedNativeTools` (see [CLI backends](/gateway/cli-backends#keeping-claude-code-orchestration-tools-on-managed-turns)). Nonreasoning models stay nonreasoning.

If xAI models show an outdated effort list, sign in to xAI again.

## Custom OpenAI-compatible endpoints

For custom providers using `api: "openai-completions"`, a model marked `reasoning: true` sends `reasoning_effort` when thinking is enabled. If the endpoint rejects the field, set `compat.supportsReasoningEffort: false` on the model.

Levels such as `xhigh` and `max` need a declaration before the CLI accepts them. Set these under `models.providers.<provider>.models[]` (`compat.thinkingLevels` also declares levels for the Effort picker):

- `compat.supportedReasoningEfforts`: the endpoint's accepted values. Requested efforts are clamped to this list.
- `compat.reasoningEffortMap` or `thinkingLevelMap`: maps thinking levels to those values.

These declarations take precedence over live catalog data.

`/think off` omits the effort on unknown Completions and Responses routes, which leaves the server's own default in effect. If the endpoint accepts `none` to disable thinking, declare it:

```json5 validate=false
{
  reasoning: true,
  compat: {
    supportedReasoningEfforts: ["none", "low", "medium", "high"],
    reasoningEffortMap: { off: "none" },
  },
}
```

For Ollama's OpenAI-compatible `/v1` endpoint, `none` disables thinking on models that support it, such as Qwen3 8B and Qwen3.5 4B. Verify the server and model together: some models have only binary or mandatory thinking, and some servers ignore the field.

## Resolution order

1. Inline directive on the message (applies only to that message).
2. Session override (set by sending a directive-only message).
3. Per-agent default (`agents.entries.*.thinkingDefault`).
4. Per-agent model default (`agents.entries.*.models["<provider>/<model>"].params.thinking`).
5. Shared model default (`agents.defaults.models["<provider>/<model>"].params.thinking`).
6. Global default (`agents.defaults.thinkingDefault`).
7. Fallback: the provider-declared default; otherwise `medium` or the nearest supported level for reasoning models, and `off` for the rest. Declared Qwen chat-template models keep the server's template default.

When a turn falls back to a different model, an inline or session choice carries over; otherwise the fallback model's default applies.

## Setting a model default

Use `params.thinking` to set the default for one configured model. The key must match the provider and model you select:

```json5
{
  agents: {
    defaults: {
      models: {
        "<provider>/<model>": {
          params: { thinking: "high" },
        },
      },
    },
  },
}
```

For one agent, put the same entry under `agents.entries.<agent>.models`. `params.thinking` accepts the same aliases as `/think`; `false` and `"disabled"` also select `off`.

If the model default does not take effect, send `/think default` to clear a saved session override, then check the agent's `thinkingDefault`.

## Setting a session default

- Send **only** the directive, for example `/think:medium` or `/t high`. It sticks for the current session (per-sender by default). OpenClaw confirms (`Thinking level set to high.` / `Thinking disabled.`), or rejects an invalid level and changes nothing.
- `/think default` clears the override. Aliases: `inherit`, `clear`, `reset`, `unpin`.
- `/think off` stores an explicit off override.
- `/think` with no argument shows the current level.

## Application by agent

- **Embedded OpenClaw**: the resolved level goes to the in-process agent runtime.
- **Claude CLI backend**: levels map to Claude Code `--effort` and a matching `MAX_THINKING_TOKENS`, used only by models that allow fixed budgets. `adaptive` removes both and leaves thinking to Claude Code's own settings. See [CLI backends](/gateway/cli-backends).

## Fast mode (/fast)

Levels: `auto|on|off|ultrafast|default`. `ultra` is shorthand for `ultrafast`. Faster service can cost more.

- Send only the directive to set a session override (`Fast mode set to auto.`, `Fast mode enabled.`, or `Fast mode disabled.`).
- `/fast default` clears it. Aliases: `inherit`, `clear`, `reset`, `unpin`.
- `/fast` or `/fast status` shows the effective state.

Resolution order:

1. Speed for the current turn (`chat.send.fastMode` or inline `/fast auto|on|off|ultrafast`)
2. Session override for the same provider and model
3. Per-agent default (`agents.entries.*.fastModeDefault`)
4. Global default (`agents.defaults.fastModeDefault`)
5. Configured `params.fastMode` or `params.fast_mode`: agent, agent-specific model, global model, then global parameters
6. A configured OpenAI `serviceTier` or `service_tier`
7. Standard (`off`)

A different provider or model starts at Standard unless you request a speed for the turn or a configured default applies to it. Automatic fallback keeps the original model's preference. Changes affect later requests, not one already in flight.

`auto` starts each model call in fast mode until a cutoff, then sends later calls without it. The cutoff defaults to 60 seconds; change it with `agents.defaults.models["<provider>/<model>"].params.fastAutoOnSeconds`.

`params.fastMode` does not select a runtime. Pin `agentRuntime.id: "openclaw"` or `agentRuntime.id: "codex"` when a recipe depends on one.

| Provider                           | Fast mode mapping                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openai/*`                         | Fast sends `service_tier=priority`; Ultrafast sends `service_tier=ultrafast` on supported Responses requests. Configured `serviceTier` / `service_tier` values are defaults that an explicit speed overrides; without one, `flex` and `auto` stay unchanged.                                                                                                                                                                                                  |
| Codex runtime                      | Fast on starts from `priority`; Fast off clears the tier. Ultrafast needs an explicit `"ultrafast"` selection (including `fastModeDefault: "ultrafast"`) and catalog support for the model, else it falls back to Fast. `appServer.enableUltrafast: false` hides Ultrafast and sends `priority`. A native `serviceTier: "ultrafast"` alone starts from `priority`. See [Codex harness](/plugins/codex-harness/commands#shared-fast-mode-and-codex-fast-mode). |
| `anthropic/*` (direct API key)     | Opus 5 and Opus 4.8 use `speed=fast`. Other supported models use Priority Tier: on sends `service_tier=auto`, off sends `service_tier=standard_only`. Sonnet 5 supports neither; OAuth and non-Anthropic proxy base URLs receive neither. Explicit `serviceTier` params win.                                                                                                                                                                                  |
| `minimax/*` (Anthropic-compatible) | On rewrites `MiniMax-M2.7` to `MiniMax-M2.7-highspeed`.                                                                                                                                                                                                                                                                                                                                                                                                       |
| `google/*` (`google-interactions`) | On sends `service_tier=priority`; off omits it. Explicit `serviceTier` / `service_tier` params (`standard`, `flex`, `priority`) win.                                                                                                                                                                                                                                                                                                                          |

Requesting a tier does not guarantee that your account gets it or that responses are faster. ChatGPT accounts need authenticated catalog support for Ultrafast. `/status` reports the OpenClaw policy (`on`, `off`, or `auto`), not the tier the provider used. See [OpenAI Fast mode](/providers/openai/advanced#advanced-configuration).

The Control UI disables Fast choices that have no effect on the selected request. Saved preferences stay visible and clearable.

## Verbose directives (/verbose or /v)

Levels: `on` (minimal) | `full` | `off` (default).

- Send only the directive to set the session override (`Verbose logging enabled.` / `Verbose logging disabled.`). `/verbose off` stores an explicit override; clear it in the Sessions UI by choosing `inherit`. An inline directive affects only that message. `/verbose` with no argument shows the current level.
- Authorized external channel senders may persist the override. Internal gateway/webchat clients need `operator.admin`.
- Resolution order: inline directive, session override, `agents.entries.*.verboseDefault`, `agents.defaults.verboseDefault`, then `off`.

| Level  | Shows                                                                                                         |
| ------ | ------------------------------------------------------------------------------------------------------------- |
| `off`  | Tool failure summaries without raw error detail                                                               |
| `on`   | Also a separate metadata-only message as each tool starts. Shell tools show their label without command text. |
| `full` | Also tool outputs after completion (truncated to a safe length) and raw error detail                          |

`agents.defaults.toolProgressDetail` shapes tool summaries and progress-draft lines: `"explain"` (default) for compact labels, `"raw"` for unabridged non-shell detail. `agents.entries.*.toolProgressDetail` overrides it. Shell command text needs `/verbose full`, or `streaming.*.commandText: "raw"` in a channel's progress drafts.

- `/verbose on`: `Exec`
- `/verbose full` + `explain`: `check JS syntax for /tmp/app.js`
- `/verbose full` + `raw`: `check JS syntax for /tmp/app.js, node --check /tmp/app.js`

## Plugin trace directives (/trace)

Levels: `on` | `off` (default). `/trace` shows only plugin-owned trace lines such as Active Memory debug summaries, in `/status` and as a follow-up message after the reply.

Send only the directive to set the session (`Plugin trace enabled.` / `Plugin trace disabled.`). An inline directive affects only that message. `/trace` with no argument shows the current level.

## Reasoning visibility (/reasoning)

Levels: `on|off|stream`. Alias: `/reason`. `/reasoning` with no argument shows the current level. Resolution order: inline directive, session override, `agents.entries.*.reasoningDefault`, `agents.defaults.reasoningDefault`, then `off`.

| Level    | Channels                                                                                              | Control UI (needs **View → Reasoning**)           |
| -------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `on`     | Reasoning arrives as a **separate message** prefixed with `Thinking`                                  | Shown during generation and kept in history       |
| `stream` | Reasoning streams while the reply generates, where the channel supports it; the final answer omits it | Shown during generation, hidden when the run ends |
| `off`    | Hidden                                                                                                | Hidden                                            |

Malformed `<think>` tags from local models stay hidden, unless the whole reply is wrapped in one unclosed tag and would otherwise be empty; then OpenClaw delivers the text without the tag. If a reply hits its output token limit before any visible answer, OpenClaw reports that instead of showing unfinished reasoning.

## Related

- [Elevated mode](/tools/elevated)
- [Slash commands](/tools/slash-commands) — changing the thinking level mid-session
- [Configuration reference](/gateway/configuration-reference) — where the thinking defaults are configured

## Heartbeats

- The heartbeat check body is the configured heartbeat prompt (default: `Follow the heartbeat monitor scratch context when provided. Recurring tasks are automations; create or change their schedules with the automations tool, not heartbeat scratch. Do not infer or repeat old tasks from prior chats. If nothing needs attention, reply NO_REPLY.`). Inline directives apply as usual, but avoid changing session defaults from heartbeats.
- Reasoning payloads stay internal. A reasoning-only heartbeat result produces no alert.

## Web chat UI

- Changing the model, thinking level, or fast mode of an existing session needs `operator.write`, not administrator access.
- You can change these controls during a reply. Changes apply to later turns, including queued messages that have not started. Explicit per-message overrides keep their precedence.
- The thinking selector shows the session override, or the inherited default when none is stored. Selecting a level saves an override immediately. Send `/think default` to return to inheritance.
- A message sent while picker changes are saving waits for them. If a change fails, the message stays unsent.
- `/think:<level>` updates the same stored level.

## Provider profiles

For plugin authors:

- Provider plugins expose `resolveThinkingProfile(ctx)` to define a model's supported levels and default. Plugins that proxy Claude models should reuse `resolveClaudeThinkingProfile(modelId)` from `openclaw/plugin-sdk/provider-model-shared`.
- Each level has a stored `id` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `adaptive`, `max`, or `ultra`) and an optional display `label`. Binary providers use `{ id: "low", label: "on" }`.
- Profile hooks receive merged catalog facts when available: `reasoning`, `thinkingLevelMap`, `compat.thinkingFormat`, `compat.supportsReasoningEffort`, and `compat.supportedReasoningEfforts`. Expose custom levels only when the request contract supports them. A `null` entry in `thinkingLevelMap` removes that level.
- Tool plugins validate an explicit override with `api.runtime.agent.resolveThinkingPolicy({ provider, model, agentRuntime })` plus `api.runtime.agent.normalizeThinkingLevel(...)`. Pass `agentRuntime` when the tool owns the execution path, and `catalog` so custom `compat.supportedReasoningEfforts` count.
- The legacy hooks `supportsXHighThinking`, `isBinaryThinking`, and `resolveDefaultThinkingLevel` remain as compatibility adapters. Use `resolveThinkingProfile` for new level sets.
- Gateway rows and defaults expose `thinkingLevels`, `thinkingDefault`, and `thinkingOptions` (a legacy label list) for ACP and chat clients.
