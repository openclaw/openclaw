---
summary: "Directive syntax for /think, /fast, /verbose, /trace, and reasoning visibility"
read_when:
  - Adjusting thinking, fast-mode, or verbose directive parsing or defaults
title: "Thinking levels"
---

## What it does

- Start a message with `/t <level>`, `/think:<level>`, or `/thinking <level>` (leading whitespace and channel-owned bot addressing are allowed). You can follow it with task text or other directives. Mid-sentence mentions such as `Please explain /think high` remain ordinary text.
- Levels: `off | minimal | low | medium | high | xhigh | adaptive | max | ultra | persistent`.
  - minimal ~ "think"
  - low ~ "think hard"
  - medium ~ "think harder"
  - high ~ "ultrathink" (max budget)
  - xhigh ~ "ultrathink+" (GPT-5.2+ and Codex models, plus Anthropic Claude Opus 4.7+ effort)
  - adaptive → provider-managed adaptive thinking (supported for Claude 4.6 on Anthropic/Bedrock, Anthropic Claude Opus 4.7+, and Google Gemini dynamic thinking)
  - max → provider max reasoning (Anthropic Claude Opus 4.7+; Ollama maps this to its highest native `think` effort)
  - ultra → harness-level planning, execution, verification, and proactive sub-agent orchestration; available for every model on the OpenClaw and Claude Code runtimes, and supported native reasoning models on Codex
  - `x-high`, `x_high`, `extra-high`, `extra high`, and `extra_high` map to `xhigh`.
  - `highest` maps to `high`; `maximum` maps to `max`.
- Provider notes:
  - Thinking menus and pickers are provider-profile driven. Provider plugins declare the exact level set for the selected model, including labels such as binary `on`.
  - `adaptive`, `xhigh`, and `max` are advertised only when the provider/model supports them. Ultra is a separate harness mode, not an additional provider API effort. Typed directives for unsupported native levels are rejected with that model's valid options.
  - Agent turns use the published capability facts retained for their selected model and runtime, without fetching a model list during the turn. Explicit configured thinking-level maps and effort lists still take precedence. A `reasoning: true` declaration alone does not freeze the provider's supported levels. Sign in to xAI again to remove effort lists copied by an older sign-in; future levels then come from the live catalog.
  - Model and runtime switches preserve your saved thinking preference. Each run clamps an unsupported inherited level by provider profile rank without replacing the saved request. Automatic clamp notices appear in channel replies only with verbose mode or authorized tracing enabled; the agent CLI still prints them. Switching back to a supporting model restores the requested level. `/status` shows both levels when they differ. When `adaptive` is not selectable, execution uses the provider's declared non-off default; otherwise its ranked fallback preserves enabled thinking, usually `medium`. `xhigh` and `max` fall back to the largest supported non-off level for the selected model.
  - Anthropic Claude 4.6 models default to `adaptive` when no explicit thinking level is set.
  - Anthropic Claude Opus 4.8 and Opus 4.7 keep thinking off unless you explicitly set a thinking level. Opus 4.8's provider-owned effort default is `high` after adaptive thinking is enabled.
  - Anthropic Claude Opus 4.7+ maps `/think xhigh` to adaptive thinking plus `output_config.effort: "xhigh"`, because `/think` is a thinking directive and `xhigh` is the Opus effort setting.
  - Anthropic Claude Opus 4.7+ also exposes `/think max`; it maps to the same provider-owned max effort path.
  - Direct DeepSeek V4 models expose `/think xhigh|max`; both map to DeepSeek `reasoning_effort: "max"` while lower non-off levels map to `high`.
  - OpenRouter-routed DeepSeek V4 models expose `/think xhigh` and send OpenRouter-supported `reasoning.effort` values instead of DeepSeek-native top-level `reasoning_effort`. Lower non-off levels map to `high`, and stored `max` overrides fall back to `xhigh`.
  - Ollama thinking-capable models expose `/think low|medium|high|max`. Verified full-effort Ollama Cloud families such as GLM 5.2, GLM 5.3, GLM 5.3 Flash, Kimi K3, DeepSeek V4, and DeepSeek V4.1 Flash send native `think: "max"` for `/think max`; other models and local Ollama keep the compatible `high` mapping.
  - OpenAI GPT models map `/think` through the selected model and auth route's effort support. On supported OpenAI Platform/API-key routes, `/think off` sends explicit `reasoning.effort: "none"`, including when using the Codex runtime. Subscription routes that do not support `none` retain the provider or native runtime's default reasoning behavior; `off` does not guarantee zero reasoning there. Supervised native Codex threads keep their own thinking settings.
  - On Codex, `/think ultra` delegates work and uses a model-specific effort (GPT-6 Astra uses `xhigh`). `/btw` stays at `off`.
  - GPT-6.3 Astra supports `/think persistent` on direct OpenAI Responses and when Codex lists it. Codex owns its budget. On OpenClaw, a [24-hour deadline](https://developers.openai.com/api/docs/guides/persistent-reasoning) spans one turn and its tool calls. This can cost more. Stop and normal timeouts still apply. Choose another level to switch back. After a reply at that level, you can return to Persistent in the same chat. The new turn does not use the earlier turn’s deadline.
  - The OpenClaw and Claude Code runtimes expose logical `/think ultra` for all models. They select the highest supported native effort and add run-scoped planning and verification guidance. Delegation guidance appears only when `sessions_spawn` is available; Ultra does not grant tools or bypass their policy. On managed Claude Code turns, Claude's native subagents and workflows are available only when an operator keeps them with `managedNativeTools` (see [CLI backends](/gateway/cli-backends#keeping-claude-code-orchestration-tools-on-managed-turns)); Ultra guidance then names the kept orchestration tools as delegation options beside `sessions_spawn` (a kept `WebSearch` is not a delegation option). Without that opt-in, Ultra on Claude Code means maximum effort plus planning and verification guidance, with `sessions_spawn` as the only delegation path. Nonreasoning models remain nonreasoning, and models without an effort control retain the provider default.
  - Changing effort in a cached OpenAI conversation can append a `configuration_update` while keeping the original request-level effort for prompt reuse. The latest update determines effective effort; an unchanged top-level field is not a downgrade.
  - Custom OpenAI-compatible catalog entries can opt into `/think xhigh` by setting `models.providers.<provider>.models[].compat.supportedReasoningEfforts` to include `"xhigh"`. This uses the same compat metadata that maps outbound OpenAI reasoning effort payloads, so menus, session validation, agent CLI, and `llm-task` agree with transport behavior.
  - Since 2026.4.26, stale configured OpenRouter Hunter Alpha refs skip proxy reasoning injection because that retired route could return final answer text through reasoning fields.
  - Google Gemini maps `/think adaptive` to Gemini's provider-owned dynamic thinking. Gemini 3 requests omit a fixed `thinkingLevel`, while Gemini 2.5 requests send `thinkingBudget: -1`; fixed levels still map to the closest Gemini `thinkingLevel` or budget for that model family.
  - MiniMax M2.x on the Anthropic-compatible streaming path (`minimax` or `minimax-portal`) defaults to `thinking: { type: "disabled" }` when the payload has no `thinking` field. This is an OpenClaw request-level setting: [MiniMax documents that M2.x accepts but ignores `disabled` and keeps thinking enabled](https://platform.minimax.io/docs/api-reference/text-anthropic-api#thinking-control), so `off` does not guarantee suppression of upstream reasoning, reasoning tokens, or `reasoning_content` output. MiniMax-M3 (and M3.x) is exempt: M3 emits proper Anthropic thinking blocks and returns empty content when thinking is disabled, so OpenClaw keeps M3 on the provider's omitted/adaptive thinking path.
  - Z.AI (`zai/*`) is binary (`on`/`off`) for most GLM models. GLM-5.2, GLM-5.3, and GLM-5.4 are the exceptions. GLM-5.2 exposes `/think off|low|high|max` with an `off` default, maps `low` and `high` to Z.AI `reasoning_effort: "high"`, and maps `max` to `reasoning_effort: "max"`. GLM-5.3 exposes `/think low|high|max` with a `max` default, maps `off`, `minimal`, and `low` to `reasoning_effort: "low"`, `medium` and `high` to `"high"`, and `xhigh`, `adaptive`, and `max` to `"max"`. GLM-5.4 exposes `/think off|low|high|max` with a `max` default, sends `thinking: { type: "disabled" }` for `off`, maps `low` to `reasoning_effort: "medium"` (GLM-5.4's own `low` behaves like thinking off), and sends `"high"` and `"max"` for `high` and `max`.
  - Moonshot API Kimi K3 (`moonshot/kimi-k3`) always thinks at `max`, sends `reasoning_effort: "max"`, omits the K2 `thinking` field and fixed sampling overrides, and preserves K3-supported tool choices. Kimi Code K3 (`kimi/k3` and `kimi/k3-256k`) exposes the full `/think` ladder with a `high` default: `off` sends `thinking.type: "disabled"`, `minimal`/`low` map to low effort, `medium`/`high`/`adaptive` to high effort, and `xhigh`/`max` to max effort. Kimi Code refs also include `kimi/kimi-for-coding` and `kimi/kimi-for-coding-highspeed`. Kimi K2.7 Code (`moonshot/kimi-k2.7-code` and `moonshot/kimi-k2.7-code-highspeed`) always thinks, exposes only `on`, and omits both outbound `thinking` and `reasoning_effort`. Other `moonshot/*` models map `/think off` to `thinking: { type: "disabled" }` and any non-`off` level to `thinking: { type: "enabled" }`. When K2 thinking is enabled, Moonshot only accepts `tool_choice` `auto|none`; OpenClaw normalizes incompatible values to `auto`.

## Custom OpenAI-compatible endpoints

For custom providers using `api: "openai-completions"`, a model marked
`reasoning: true` sends `reasoning_effort` when thinking is enabled without needing
`compat.supportsReasoningEffort: true`. An explicit
`compat.supportsReasoningEffort: false` on the model disables this control. This
default also applies to existing custom configurations after upgrading. If an
endpoint rejects `reasoning_effort`, the request error points to that opt-out.

Advanced levels such as `xhigh` and `max` require a model declaration or mapping
before the CLI accepts them. Use `compat.supportedReasoningEfforts` to declare the
endpoint's accepted values, and `compat.reasoningEffortMap` or `thinkingLevelMap`
to map thinking levels to those values. These explicit reasoning declarations
take precedence over live catalog guesses, including a catalog that reports no
scalar effort support. Requested enabled efforts are clamped to a declared
ladder. Sending a level does not guarantee that the server or model
distinguishes it from other levels: some models offer only binary thinking, and
some servers ignore the field.

`/think off` omits scalar effort by default on unknown Completions and Responses
routes, because many servers accept only enabled effort values. This also applies
to one-shot utility and title requests. Omission leaves the server's own
default in effect and does not guarantee zero reasoning. If the endpoint accepts
`none` to disable thinking, declare it explicitly on the model:

```json5 validate=false
{
  reasoning: true,
  compat: {
    supportedReasoningEfforts: ["none", "low", "medium", "high"],
    reasoningEffortMap: { off: "none" },
  },
}
```

These defaults apply to custom routes. Bundled provider plugins retain their
provider-specific thinking contracts, including native Ollama's `think` control.
For Ollama's OpenAI-compatible `/v1` endpoint, `none` disables thinking on models
that support it, such as Qwen3 8B and Qwen3.5 4B; omitting effort keeps the model's
default. Always verify the server and model together: a mandatory-thinking model
cannot be made non-thinking by changing an effort label.

## Resolution order

1. Inline directive on the message (applies only to that message).
2. Session override (set by sending a directive-only message).
3. Per-agent default (`agents.entries.*.thinkingDefault` in config).
4. Per-agent model default (`agents.entries.*.models["<provider>/<model>"].params.thinking` in config).
5. Shared model default (`agents.defaults.models["<provider>/<model>"].params.thinking` in config).
6. Global default (`agents.defaults.thinkingDefault` in config).
7. Fallback: provider-declared default when available; otherwise reasoning-capable models resolve to `medium` or the nearest supported non-`off` level for that model, and non-reasoning models stay `off`. For declared Qwen chat-template models, this fallback does not send a nested effort: the server keeps its template default until a turn, session, or configuration selects a level.

When a chat turn falls back to a different model, an inline or session thinking
choice carries over. With thinking set to default, OpenClaw resolves the default
for the fallback model.

## Setting a model default

Use `params.thinking` to set the default for one configured model without changing
the default for your other models. The key must match the provider and model you
actually select, including any model path exposed by a custom provider.

Replace `<provider>/<model>` with a configured model's full ID, then merge this
entry into your existing model configuration:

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

The provider must already be configured, and the model must support the selected
thinking level.

To change that model's default for one agent, put the same entry under
`agents.entries.<agent>.models`. This overrides the shared model setting.
Model `params.thinking` accepts the same aliases as `/think`; `false` and
`"disabled"` also select `off`.

An inline directive, a saved session override, or a per-agent `thinkingDefault`
still takes precedence. Send `/think default` to clear a saved session override;
check the per-agent setting if the model default still does not take effect.

## Setting a session default

- Send a message that is **only** the directive (whitespace allowed), e.g. `/think:medium` or `/t high`.
- That sticks for the current session (per-sender by default). Use `/think default` to clear the session override and inherit the configured/provider default; aliases include `inherit`, `clear`, `reset`, and `unpin`.
- `/think off` stores an explicit off override until you change or clear it. Whether the upstream model can disable thinking depends on the selected provider and auth route.
- Confirmation reply is sent (`Thinking level set to high.` / `Thinking disabled.`). If the level is invalid (e.g. `/thinking big`), the command is rejected with a hint and the session state is left unchanged.
- Send `/think` (or `/think:`) with no argument to see the current thinking level.

## Application by agent

- **Embedded OpenClaw**: the resolved level is passed to the in-process OpenClaw agent runtime.
- **Claude CLI backend**: concrete levels are mapped to Claude Code `--effort`; Claude Code also receives a matching `MAX_THINKING_TOKENS` launch value and applies it only to models that allow fixed budgets. `adaptive` removes both configured effort flags and fixed-budget overrides, delegating effective thinking to Claude Code's environment, settings, and model defaults. See [CLI backends](/gateway/cli-backends).

## Fast mode (/fast)

- Levels: `auto|on|off|ultrafast|default`. `ultra` is accepted as shorthand for `ultrafast` and stores the same `ultrafast` value.
- Directive-only message toggles a session fast-mode override and replies `Fast mode set to auto.`, `Fast mode enabled.`, or `Fast mode disabled.`. Use `/fast default` to clear the session override and inherit the configured default; aliases include `inherit`, `clear`, `reset`, and `unpin`.
- Send `/fast` (or `/fast status`) with no mode to see the current effective fast-mode state.
- OpenClaw resolves fast mode in this order:
  1. An explicit speed for the current turn (`chat.send.fastMode` or inline `/fast auto|on|off|ultrafast`)
  2. Stored session override for the same provider and model (`/fast default` clears this layer)
  3. Per-agent default (`agents.entries.*.fastModeDefault`)
  4. Global default (`agents.defaults.fastModeDefault`)
  5. Configured `fastMode` or `fast_mode` parameters, in descending priority: agent parameters, agent-specific model parameters, global model parameters, global parameters
  6. An applicable configured OpenAI `serviceTier` or `service_tier` when no speed was chosen
  7. Standard (`off`)
- Faster service can cost more. A different provider or model starts at Standard unless you request a speed for the turn or a configured default applies to the destination. Catalog availability alone never selects a faster tier. Automatic fallback leaves the original model's preference intact: it applies again when that model returns. Choosing a different model in the picker or with `/model` uses the destination default; choosing the same model again keeps the saved speed.
- Valid model-scoped `params.fastMode` / `params.fast_mode` values and valid cutoff keys are typed agent-runtime controls. They do not count as authored provider request params and do not select OpenClaw or Codex by themselves. Pin `agentRuntime.id: "openclaw"` or `agentRuntime.id: "codex"` when a recipe depends on one runtime.
- `auto` keeps the session/config mode as auto but resolves each new model call independently. Calls that start before the auto cutoff have fast mode enabled; later retry, fallback, tool-result, or continuation calls start with fast mode disabled. The cutoff defaults to 60 seconds; set `agents.defaults.models["<provider>/<model>"].params.fastAutoOnSeconds` on the active model to change it.
- For `openai/*`, fast mode maps to OpenAI API Fast mode (formerly Priority processing). OpenClaw sends `service_tier=priority` for ordinary Fast and `service_tier=ultrafast` for explicit Ultrafast on supported Responses requests, including the OpenClaw runtime. The provider decides whether the selected account and model can use that tier; sending it does not guarantee faster service.
- New Session clears a draft Ultrafast override on an explicit model or runtime switch when the destination catalog rules it out. Restoring or submitting a saved preference does not rewrite it.
- Configured OpenAI `serviceTier` / `service_tier` values are inherited defaults, not speed locks. An explicit Standard, Fast, or Ultrafast choice overrides them; without a speed choice, `flex` and `auto` stay unchanged. You can edit speed during a response; changes affect later requests, not a request already in flight. Provider, route, account, and session-write restrictions still apply.
- A shared speed preference falls back down **Ultrafast → Fast → Standard**, never up. Known provider, model and route restrictions skip unavailable speeds before sending a request. This covers OpenAI and ClawRouter service tiers, Anthropic and Google Fast processing, xAI's existing Fast model mapping, and Codex's native catalog. Bedrock's existing tier behavior is unchanged. Unknown support is not treated as a denial.
- If a provider explicitly rejects a speed before producing text, thinking, tool calls or billable usage, OpenClaw tries the next supported speed once. Authentication, quota, rate limits, capacity, timeouts and unrelated parameter errors do not trigger speed retries. The model, account, runtime and saved speed preference stay unchanged. A failure at Standard keeps its original error for the normal failure-reporting path.
- A downgrade adds a short chat/channel notice, such as “Ultrafast and Fast aren't available for this model; using Standard.” These are normal reply notices, visible with verbose off and alongside cron results, not tool summaries. Intentional cron silence stays silent; a notice neither replaces an owed child result nor cancels collection of it. Actual notices are kept in session history but excluded from the model's context; turns without a fallback do no notice transcript I/O. The same downgrade is not repeated every turn; a different fallback model, requested speed or further downgrade can report an updated destination. The log records the reason. A notice-recording failure is logged without failing the reply. Explicit provider tier parameters keep their documented precedence when no shared speed controls that route.
- The Control UI stores Standard as `fastMode: false`, Fast as `true`, and Ultrafast as `"ultrafast"` in the same session preference. On the embedded OpenClaw runtime, Ultrafast availability comes from the selected available API-key OpenAI Responses route, whether the key comes from an auth profile, environment, or provider config (including SecretRefs), without requiring catalog metadata. A response that echoes a different tier suppresses Ultrafast for that selected credential, model, and route while the recorded observation remains current. Changing a direct credential's configured binding clears its observation. ChatGPT accounts still require authenticated catalog support. For an explicit Ultrafast selection with `appServer.enableUltrafast` unset or `true`, Codex rechecks its native catalog and falls back to Fast or Standard when support is unavailable; a saved preference never grants access.
- On Codex harness turns, the shared runtime control supersedes a configured native app-server tier: Fast on starts from `priority`, Fast off sends `null` to clear the OpenClaw-owned tier, and auto decides for each model call. A configured Codex tier is used only when no shared Fast-mode run control is supplied. The native catalog resolves active Fast and Ultrafast choices; a catalog that excludes both uses Standard. Fast, active Auto, and unspecified controls never upgrade to Ultrafast. A native `serviceTier: "ultrafast"` starts from `priority` until the shared selection requests it. An unset `appServer.enableUltrafast` or `true` permits explicit selection; `false` hides Ultrafast in the picker and limits resolution to Fast or Standard. Explicit speed rejections from `turn/start` can retry a lower tier within the original request budget. Accepted native turns, indeterminate requests and provider-review continuations are not replayed. Standard and inactive Auto still clear the tier. See [Codex harness](/plugins/codex-harness/commands#shared-fast-mode-and-codex-fast-mode).
- For direct API-key `anthropic/*` requests, Opus 5 and Opus 4.8 use native `speed=fast`. Other supported models use Priority Tier: on sets `service_tier=auto`, off sets `service_tier=standard_only`. Sonnet 5 supports neither mapping; OAuth requests receive neither field.
- For `minimax/*` on the Anthropic-compatible path, `/fast on` (or `params.fastMode: true`) rewrites `MiniMax-M2.7` to `MiniMax-M2.7-highspeed`.
- For `google/*` on the Google AI Studio Interactions path (`google-interactions`), `/fast on` (or `params.fastMode: true`) sends `service_tier=priority` (and `/fast off` omits `service_tier`). Explicit `serviceTier` / `service_tier` model params (`standard`, `flex`, or `priority`) override `/fast` when set.
- Explicit Anthropic `serviceTier` / `service_tier` model params override the fast-mode default when both are set. OpenClaw still skips Anthropic service-tier injection for non-Anthropic proxy base URLs.
- `/status` reports the resolved OpenClaw policy (`on`, `off`, or `auto`) and the selected runtime. It does not report the upstream service tier actually honored or returned for a completed request. See [OpenAI Fast mode](/providers/openai/advanced#advanced-configuration) for provider details.
- The Control UI disables Fast choices confirmed to have no effect on the selected request. Existing saved preferences remain visible and clearable. When applicability is unknown, controls retain their existing behavior; availability does not promise vendor entitlement or faster responses.

## Verbose directives (/verbose or /v)

- Levels: `on` (minimal) | `full` | `off` (default).
- Directive-only message toggles session verbose and replies `Verbose logging enabled.` / `Verbose logging disabled.`; invalid levels return a hint without changing state.
- `/verbose off` stores an explicit session override; clear it via the Sessions UI by choosing `inherit`.
- Authorized external channel senders may persist the session verbose override. Internal gateway/webchat clients need `operator.admin` to persist it.
- Inline directive affects only that message; session, per-agent, and global defaults apply otherwise.
- Send `/verbose` (or `/verbose:`) with no argument to see the current verbose level.
- Resolution order: inline directive, then session override, then per-agent default (`agents.entries.*.verboseDefault`), then global default (`agents.defaults.verboseDefault`), then fallback (`off`).
- When verbose is on, agents that emit structured tool results send each tool call back as its own safe metadata-only message. Shell tools show their label without command text. These tool summaries are sent as soon as each tool starts (separate bubbles), not as streaming deltas.
- Tool failure summaries remain visible in normal mode, but raw error detail suffixes are hidden unless verbose is `full`.
- When verbose is `full`, tool outputs are also forwarded after completion (separate bubble, truncated to a safe length). If you toggle `/verbose on|full|off` while a run is in-flight, subsequent tool bubbles honor the new setting.
- `agents.defaults.toolProgressDetail` controls the shape of `/verbose` tool summaries and progress-draft tool lines. Use `"explain"` (default) for compact human labels and `"raw"` for unabridged non-shell detail. Standalone shell summaries require `/verbose full` for command text; progress drafts require the channel's explicit `streaming.*.commandText: "raw"` opt-in. Per-agent `agents.entries.*.toolProgressDetail` overrides the default.
  - `/verbose on`: `Exec`
  - `/verbose full` + `explain`: `check JS syntax for /tmp/app.js`
  - `/verbose full` + `raw`: `check JS syntax for /tmp/app.js, node --check /tmp/app.js`

## Plugin trace directives (/trace)

- Levels: `on` | `off` (default).
- Directive-only message toggles session plugin trace output and replies `Plugin trace enabled.` / `Plugin trace disabled.`.
- Inline directive affects only that message; session/global defaults apply otherwise.
- Send `/trace` (or `/trace:`) with no argument to see the current trace level.
- `/trace` is narrower than `/verbose`: it only exposes plugin-owned trace/debug lines such as Active Memory debug summaries.
- Trace lines can appear in `/status` and as a follow-up diagnostic message after the normal assistant reply.

## Reasoning visibility (/reasoning)

- Levels: `on|off|stream`.
- Directive-only message toggles whether thinking blocks are shown in replies.
- When enabled, reasoning is sent as a **separate message** prefixed with `Thinking`.
- `stream`: streams reasoning while the reply is generating when the active channel supports reasoning previews, then sends the final answer without reasoning. Channel previews remove recognized internal runtime context before delivery; the original reasoning remains unchanged for model replay.
- Control UI shows native-provider reasoning during generation for `on` and `stream`, with **View → Reasoning** enabled. Each tool step keeps the reasoning that preceded it while later steps run. In `on`, each preview hands off to its saved reasoning without duplication; in `stream`, all previews disappear when the run ends.
- Control UI history shows saved reasoning only for `on`, with **View → Reasoning** enabled. `off` and `stream` keep it hidden, including after reload.
- Visible Control UI reasoning preserves Markdown paragraphs and fenced code blocks, including blank lines inside code.
- Alias: `/reason`.
- Send `/reasoning` (or `/reasoning:`) with no argument to see the current reasoning level.
- Resolution order: inline directive, then session override, then per-agent default (`agents.entries.*.reasoningDefault`), then global default (`agents.defaults.reasoningDefault`), then fallback (`off`).

Malformed local-model reasoning tags are handled conservatively. Closed `<think>...</think>` blocks stay hidden on normal replies, and unclosed reasoning after already visible text is also hidden. If a reply ends normally and is fully wrapped in a single unclosed opening tag and would otherwise deliver as empty text, OpenClaw removes the malformed opening tag and delivers the remaining text. A Chat Completions stream that reaches its output token limit or reports an error does not recover unfinished reasoning as answer text. If the token limit leaves no visible answer, OpenClaw reports that the model reached its output token limit before generating an answer.

## Related

- Elevated mode docs live in [Elevated mode](/tools/elevated).
- [Slash commands](/tools/slash-commands) — changing the thinking level mid-session
- [Configuration reference](/gateway/configuration-reference) — where the thinking defaults are configured

## Heartbeats

- Heartbeat check body is the configured heartbeat prompt (default: `Follow the heartbeat monitor scratch context when provided. Recurring tasks are automations; create or change their schedules with the automations tool, not heartbeat scratch. Do not infer or repeat old tasks from prior chats. If nothing needs attention, reply NO_REPLY.`). Inline directives in a heartbeat message apply as usual (but avoid changing session defaults from heartbeats).
- Heartbeat delivery uses the last outbound-capable non-reasoning payload. Separate reasoning or `Thinking` payloads remain internal, and a reasoning-only heartbeat result produces no alert.

## Web chat UI

- Model, thinking-level, and fast-mode overrides can be changed in an existing session with `operator.write`; administrator access is not required for these three controls. Read-only clients cannot change them.
- Model, thinking, and speed controls remain available while a message is sending, preparing, or streaming. They display the chosen session preference; saving a change does not interrupt or change an already-executing turn. Ordinary queued messages that have not started use the latest saved preference, while explicit per-message overrides keep their existing precedence.
- While a model change is being applied, model and effort controls remain disabled until the new model's supported settings arrive. Speed controls remain available during an active reply; a saved speed change applies to later requests, not the in-flight request.
- The web chat thinking selector shows the explicit session override, or the inherited configured/provider default when no override is stored.
- Refreshing, reloading, or compacting a conversation keeps an inherited choice inherited; it does not store the resolved level as an override. While model metadata is loading, refreshes retain the known thinking profile for the same model and runtime.
- Selecting a level on the effort slider writes an explicit session override immediately via `sessions.patch`; it does not wait for the next send and it is not a one-shot `thinkingOnce` override.
- Sending while model, reasoning, or speed picker changes are still being applied waits for every pending picker patch; if a change fails, the message stays unsent for review.
- The effort control displays the resolved level, such as `Medium` or `Off`. To clear an override and return to inheritance, send `/think default`.
- Explicit picker choices use their direct level labels while preserving provider labels when present (for example `Maximum` for a provider-labeled `max` option).
- The picker uses `thinkingLevels` returned by the gateway session row/defaults, with `thinkingOptions` kept as a legacy label list. The browser UI does not keep its own provider regex list; plugins own model-specific level sets.
- `/think:<level>` still works and updates the same stored session level, so chat directives and the picker stay in sync.

## Provider profiles

- Provider plugins can expose `resolveThinkingProfile(ctx)` to define the model's supported levels and default.
- Provider plugins that proxy Claude models should reuse `resolveClaudeThinkingProfile(modelId)` from `openclaw/plugin-sdk/provider-model-shared` so direct Anthropic and proxy catalogs stay aligned.
- Each profile level has a stored `id` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `adaptive`, `max`, or `ultra`) and may include a display `label`. Binary providers use `{ id: "low", label: "on" }`.
- Profile hooks receive merged catalog facts when available, including `reasoning`, `thinkingLevelMap`, `compat.thinkingFormat`, `compat.supportsReasoningEffort`, and `compat.supportedReasoningEfforts`. Use those facts to expose binary or custom profiles only when the configured request contract supports the matching payload. A `null` entry in `thinkingLevelMap` removes that level before choosing a default.
- Tool plugins that need to validate an explicit thinking override should use `api.runtime.agent.resolveThinkingPolicy({ provider, model, agentRuntime })` plus `api.runtime.agent.normalizeThinkingLevel(...)`; they should not keep their own provider/model level lists. Pass `agentRuntime` when the tool owns the execution path, such as an always-embedded run.
- Tool plugins with access to configured custom model metadata can pass `catalog` into `resolveThinkingPolicy` so `compat.supportedReasoningEfforts` opt-ins are reflected in plugin-side validation.
- Published legacy hooks (`supportsXHighThinking`, `isBinaryThinking`, and `resolveDefaultThinkingLevel`) remain as compatibility adapters, but new custom level sets should use `resolveThinkingProfile`.
- Gateway rows/defaults expose `thinkingLevels`, `thinkingOptions`, and `thinkingDefault` so ACP/chat clients render the same profile ids and labels that runtime validation uses.
