---
summary: "Choose, switch, restrict, and refresh models with config, `/model`, and the `openclaw models` CLI"
read_when:
  - You want to choose or switch a model
  - A model is "not allowed", missing from the picker, or not configured
  - You want to add custom models or refresh the model list
title: "Models CLI"
sidebarTitle: "Models CLI"
---

<CardGroup cols={2}>
  <Card title="Model failover" href="/concepts/model-failover">
    Auth profile rotation, cooldowns, and how that interacts with fallbacks.
  </Card>
  <Card title="Model providers" href="/concepts/model-providers">
    Quick provider overview and examples.
  </Card>
  <Card title="Models CLI reference" href="/cli/models">
    Full `openclaw models` command and flag reference.
  </Card>
  <Card title="Configuration reference" href="/gateway/config-agents#agent-defaults">
    Model config keys, defaults, and examples.
  </Card>
</CardGroup>

A model ref (`provider/model`) chooses a provider and model, not the agent runtime. To choose the runtime, see [Agent runtimes](/concepts/agent-runtimes), [OpenAI implicit agent runtime](/providers/openai/runtimes#implicit-agent-runtime), and [GitHub Copilot agent runtime](/plugins/copilot). Changing the runtime does not change how you are billed.

## Selection order

1. **Primary model**: `agents.defaults.model.primary` (or `agents.defaults.model` as a plain string).
2. **Fallbacks**: `agents.defaults.model.fallbacks`, tried in order.
3. **Auth failover**: auth profiles rotate inside a provider before OpenClaw moves to the next fallback model.

Per-agent `agents.entries.*.model` (plus bindings) overrides `agents.defaults.model`. See [Multi-agent routing](/concepts/multi-agent).

### No model configured

Without a primary model or any configured provider model, agent turns stop and reply with how to choose one: **Settings → Models**, `/model <provider/model>` in chat, or `openclaw models set <provider/model>`. `/help`, `/status`, `/models`, `/model`, and `/new` still work.

Signing in to a provider during onboarding sets its default model as the primary.

Releases through 2026.11.6 picked a model by themselves. When you update from one of those, `openclaw doctor --fix` saves the model you were using as `agents.defaults.model.primary`. It saves the OpenAI model only when you have OpenAI credentials.

### Related model settings

| Key                                               | Purpose                                                                                                                                                                     |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agents.defaults.models`                          | Aliases and per-model settings. Adding an entry does not restrict choices.                                                                                                  |
| `agents.defaults.modelPolicy.allow`               | Optional allowlist. Unset or `[]` allows any model. See [allowlist](#model-is-not-allowed-and-why-replies-stop).                                                            |
| `agents.defaults.modelSelectionScope`             | What `/model` changes without a flag. Default: the current session. See [Model selection scope](/gateway/config-agents/models#agentsdefaultsmodelselectionscope).           |
| `agents.defaults.utilityModel`                    | Lower-cost model for short internal tasks. See [Utility model](#utility-model).                                                                                             |
| `agents.defaults.decisionModel`                   | A plugin's decision model as `provider/model`. Off when unset or empty. See [Decision models](/concepts/decision-models).                                                   |
| `agents.defaults.imageModel`                      | Reads images when the primary model cannot. When unset, `view_image` uses the default model if it accepts images (except MiniMax), then the provider's default image model. |
| `agents.defaults.pdfModel`                        | Used by the `pdf` tool. Falls back to `imageModel`, then the session or default model.                                                                                      |
| `agents.defaults.mediaModels.{image,music,video}` | Media generation. When unset, each tool uses a provider that you are signed in to, starting with the default provider.                                                      |

`agents.entries.*.modelPolicy.allow` replaces the default policy for one agent. `agents.entries.*.utilityModel` and `agents.entries.*.decisionModel` use the default when unset, and turn the feature off when empty.

Full key reference, defaults, and JSON5 examples: [Configuration reference](/gateway/config-agents#agent-defaults).

### Utility model

The utility model writes session and thread titles, progress narration, [Activity recaps](/web/control-ui/settings#activity-tab), [Detailed notification](/web/notifications#choose-what-reaches-each-device) summaries, and transcript summaries. These are extra model calls, and they can send parts of your conversation to that provider.

`utilityModel` accepts a `provider/model` string, an alias, or `{ primary, fallbacks }`:

| Setting                                                  | Result                                                                                                                                                                                                           |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unset                                                    | Uses the chat provider's small model, then uses the utility fallbacks in the order you configured them. If the account is offered none of these but the provider declares a small model, the chat model is used. |
| Only `fallbacks`                                         | Keeps the inherited primary.                                                                                                                                                                                     |
| Explicit primary without `fallbacks`, or `fallbacks: []` | Uses no fallbacks.                                                                                                                                                                                               |
| Empty string                                             | Turns the small model off. Dashboard titles are still written.                                                                                                                                                   |

- If the provider declares no small model and you have not configured a utility fallback, titles use the chat model. Other utility tasks are skipped.
- If every utility model fails, titles use the session model once. Activity recaps pause and keep their last text.
- If an operator's role allows none of the utility models, that person's recaps pause. `openclaw status`, `openclaw config validate`, and Doctor name the role.
- If titles fail, the log names the provider and model. Fix its setup or choose another `utilityModel`.

<a id="selection-source-and-fallback-behavior" />

## Selection source and fallback strictness

For which fallbacks apply to each kind of selection, see [Selection source policy](/concepts/model-failover#selection-source-policy).

A model you choose in a session stays until you clear it, even when the default changes. Status then reports `This session is pinned to X; config primary Y will apply to new/unpinned sessions.` To follow the default again, run `/model default`, or choose the default model in the picker.

If the allowlist excludes the default model and the agent has no fallbacks, the run fails and names the setting to fix. With fallbacks, OpenClaw uses the first allowed model and logs a warning.

### What model pickers show

- Your primary, fallback, utility, and tool models always appear. They show as unavailable when their sign-in or key is missing. Entries under `agents.defaults.models` do not add a model.
- Deprecated, disabled, and unlikely-chat models are hidden. You can still select them by exact ref. To see them, run `openclaw models list --all`, or call `models.list` with `view: "all"`.
- `models.list` with `view: "provider-config"` returns the `models.providers.*.models` rows without the allowlist.
- With `models.mode: "replace"`, only `models.providers.*.models` appear.
- The default, current, and [recommended models](/concepts/recommended-models) come first. **All models (N)** shows the rest.
- If a chat has messages, the Control UI asks before it switches to a hosted model. **Don't ask again** applies to this Gateway in this browser.
- On shared Gateways, you see only the models that your [role](/gateway/operator-scopes#named-operator-roles) allows.

### Catalog refresh

Model lists refresh in the background: at startup, after a configuration, credential, or plugin change, and when you open a picker with a list older than 15 minutes.

- To refresh now, use **Settings → Models → Providers → Refresh** or `openclaw models list --refresh`.
- In chat apps, `/models` shows `checking models…` while a provider loads. Open the menu again to see new models.
- If a refresh fails, OpenClaw keeps the last list, shows the error in **Settings > Models** and `openclaw models list` (`refreshFailed` in `models.list`), and tries again.
- Models that run through a local CLI need that CLI's own login. For Claude Code, run `claude auth login`.
- With many agents, the Gateway can start before all of them are ready. `openclaw health --json` reports `modelRuntime.degraded` and `modelRuntime.pendingAgents`. A pending agent cannot answer yet.

## Quick model policy

- Set your primary to the strongest latest-generation model available to you.
- Use fallbacks for cost/latency-sensitive tasks and lower-stakes chat.
- For tool-enabled agents or untrusted inputs, avoid older/weaker model tiers.

## Onboarding

```bash
openclaw onboard
```

Sets up model and auth for common providers, including OpenAI Codex subscription OAuth and Anthropic (API key or Claude CLI reuse).

Without a primary model, OpenAI setup selects `openai/gpt-6-astra`. Signing in again keeps your current primary. If your account does not have the model, choose `openai/gpt-5.5` yourself. OpenClaw does not switch to an older model without telling you.

## "Model is not allowed" (and why replies stop)

When `modelPolicy.allow` is omitted or empty, you can select any `provider/model`, even one that is not in the picker.

A non-empty `agents.defaults.modelPolicy.allow` limits `/model`, session choices, `--model`, and model hints after `/new` or `/reset`. Your default and fallback models are not added to it. If you select a model outside the list, you see this instead of a reply:

```text
Model override "provider/model" is not allowed by agents.defaults.modelPolicy.allow.
Add "provider/model", "provider/*", or a narrower "provider/namespace/*" prefix to agents.defaults.modelPolicy.allow, or remove/empty the list to allow any model.
```

Add the model to that key, empty the list, or pick a model from `/model list`. For local models, use the full ref, for example `ollama/gemma4:26b` or `lmstudio/Gemma4-26b-a4-it-gguf`. `openclaw models list --provider <provider>` shows the exact name.

Entries are exact refs or prefixes that end in `*`. `provider/*` allows every model of a provider, `clawrouter/anthropic/*` one namespace, and `openai/gpt-*` model IDs that start with `gpt-`. New models that match are allowed automatically.

```json5
{
  agents: {
    defaults: {
      model: { primary: "anthropic/claude-sonnet-4-6" },
      modelPolicy: {
        allow: ["anthropic/claude-sonnet-4-6", "anthropic/claude-opus-4-6", "vllm/*"],
      },
      models: {
        "anthropic/claude-sonnet-4-6": { alias: "Sonnet" },
        "anthropic/claude-opus-4-6": { alias: "Opus" },
      },
    },
  },
}
```

To set the complete list from the CLI:

```bash
openclaw config set agents.defaults.modelPolicy.allow '["openai/gpt-5.4","anthropic/*"]' --strict-json
```

`openclaw models set`, provider setup, and `openclaw models aliases add` never change `modelPolicy.allow`.

**Configs from before v2026.8.1** can hold an older restriction in `agents.defaults.models`. `openclaw doctor --fix` copies it into `modelPolicy.allow`. If Doctor cannot do this safely, it keeps the restriction and reports what to set.

### Choose the same model with different runtimes

Set `pickerRuntimes` on a model to offer more runtimes in the Control UI. `agentRuntime` stays the default:

```json5
{
  agents: {
    defaults: {
      models: {
        "openai/gpt-5.6-sol": {
          agentRuntime: { id: "openclaw" },
          pickerRuntimes: ["codex"],
        },
      },
    },
  },
}
```

- A runtime chosen in **Settings → Models** becomes the default for that model. Agent settings still win. One chosen in chat applies only to that session.
- The choice does not change your credentials. ACP sessions cannot use it.
- `agents.entries.<id>.models["provider/model"].pickerRuntimes` replaces the list for one agent. An empty array removes the extra choices.
- You can list up to eight runtime IDs. Wildcard model keys and the IDs `auto` and `default` do not work.

## Choose a model for a session

Choose the model when you create a session if you can. Switching later keeps the conversation, but the reply can be slower and cost more, because the provider's prompt cache is lost. Changing the thinking level can do this too, notably on OpenAI.

On Claude models, switching can also lose earlier reasoning. See [Anthropic](/providers/anthropic#tool-calls-and-retained-thinking).

If a model needs a plugin that is missing or disabled, OpenClaw rejects the choice and keeps the previous model. Install and enable the plugin, restart the Gateway, and select the model again. If this happens in an existing session, the failed turn names the problem. Follow its `openclaw doctor --fix` or `openclaw plugins inspect <id> --runtime --json` instructions, then restart the Gateway.

<a id="model-in-chat" />

## `/model` in chat

```text
/model
/model list
/model Opus
/model openai/gpt-5.4
/model openai/gpt-5.4 -s
/model openai/gpt-5.4 -a
/model openai/gpt-5.4 -g
/model default -s
/model default
/model status
```

| Flag              | Effect                                                                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-s`, `--session` | Changes only this session.                                                                                                                              |
| `-a`, `--agent`   | Also updates `agents.entries.<agent>.model`. Requires owner or admin authority.                                                                         |
| `-g`, `--global`  | Also updates `agents.defaults.model`. Requires owner or admin authority. Agents with their own primary and sessions with their own model do not change. |

Without a flag, only the current session changes, unless `agents.defaults.modelSelectionScope` is `"agent"` or `"global"`. Without owner or admin authority, `-a` and `-g` are rejected.

**Browsing**

- `/model` shows the current model. `/model list` (or `/models`) lists providers, and `/models <provider>` lists model refs. Numbers such as `/model 3` do not work.
- On Discord, choose a model and press **Submit**. Model buttons on Telegram change only the session.
- `/model status` shows the accounts for each provider. `/status` shows the active model and account.

**Switching**

- A new model applies to the next run. During an active run, it applies at the next safe point.
- `/model default -s` clears the session's model. A compatible account choice stays.
- Your model and account choices survive `/new`, `/reset`, compaction, and cooldowns.
- If the model fails, OpenClaw can use a [fallback model](/concepts/model-failover), even from another provider.
- To switch runtimes, use `/model <provider/model> --runtime <runtime> -s`, or `--runtime default` to follow your config. Switching to another provider clears the session's runtime.

**How refs are parsed**

- The provider is the text before the first `/`. If the model ID contains `/`, include the provider, for example `/model openrouter/moonshotai/kimi-k2`.
- Without a provider, OpenClaw tries an alias, then a configured provider that has that model ID, then the default provider (deprecated).
- A configured primary can also be `provider/alias`, with an optional account such as `@work`.
- Provider IDs are not case-sensitive. If two model IDs differ only by case, the exact match wins.

Full command behavior and config: [Slash commands](/tools/slash-commands).

## CLI

```bash
openclaw models status
openclaw models list
openclaw models set <provider/model>
openclaw models set-image <provider/model>
openclaw models scan
openclaw models aliases list|add|remove
openclaw models fallbacks list|add|remove|clear
openclaw models image-fallbacks list|add|remove|clear
openclaw models auth list|add|login|paste-api-key|paste-token|setup-token|order
```

`openclaw models` without a subcommand runs `models status`. It warns within 24 hours before a sign-in ends. Sign in again by that date, or when you see `refresh_failed`. For all flags, see the [Models CLI reference](/cli/models).

### Scanning (OpenRouter free models)

`openclaw models scan` lists OpenRouter's free models and can test them for tool and image support. `--no-probe` needs no key. Tests and `--set-default` or `--set-image` need an OpenRouter API key (auth profile or `OPENROUTER_API_KEY`). In non-interactive mode, add `--yes`.

<Warning>
A scan with tests replaces `agents.defaults.model.fallbacks` even without `--set-default`, which also sets the primary. Use `--no-probe` to look without changing config.
</Warning>

## Models registry (`models.json`)

OpenClaw writes the custom providers from `models.providers` to `models.json` in the agent directory (default `~/.openclaw/agents/<agentId>/agent/models.json`).

| `models.mode`       | Result                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------ |
| `"merge"` (default) | Your models plus those found from providers. To restrict choices, use `modelPolicy.allow`. |
| `"replace"`         | Only the providers you configured.                                                         |

In merge mode, a `baseUrl` already in `models.json` wins over config. So does an `apiKey`, unless a SecretRef manages it. Secrets from a SecretRef are never written to the file. It holds a marker instead: the variable name, `secretref-managed`, or `secretref-env:ENV_VAR_NAME` for headers.

If something is wrong:

- **A provider is missing:** check the log for the missing field, usually `models.providers.<id>.api`. A broken provider that you added only to `models.json` blocks the whole file until you fix it.
- **A model is skipped for a bad `cost`:** `openclaw doctor --fix` fills in missing rates in generated lists. Correct other values yourself.
- **New prices do not appear:** restart the Gateway after you edit `models.json`.

### Hosted catalog updates

The Gateway downloads new models and prices for your installed provider plugins from the public [`openclaw/catalog`](https://github.com/openclaw/catalog) repository. It checks at startup and at most every six hours. The request sends no prompts, credentials, usage, or configuration.

| Key                             | Effect                                                                 |
| ------------------------------- | ---------------------------------------------------------------------- |
| `models.catalogRefresh.enabled` | `false` turns this off. Prices stay at built-in and configured values. |
| `models.catalogRefresh.url`     | Your own HTTPS mirror (or localhost HTTP for testing).                 |

- To refresh now, stop the Gateway, run `openclaw models refresh`, then start it again.
- If a refresh fails, the Gateway keeps its current list and tries again later. Checks also wait while memory is low.
- If a request returns `UNAVAILABLE` during an update, send it again.
- Downloaded data cannot change API base URLs or request headers. Costs that you set always win.
- A model without a published price still works, without a cost estimate. See [DeepInfra price estimates](/providers/deepinfra#price-estimates).
- When some providers drop a model, it disappears from pickers, but an exact ref in your config still works.

See the [configuration reference](/gateway/config-runtime#models).

## Related

- [Image generation](/tools/image-generation) — image model configuration
- [Music generation](/tools/music-generation) — music model configuration
- [Recommended models](/concepts/recommended-models) — curated list rules and publication
- [Video generation](/tools/video-generation) — video model configuration
- [`openclaw infer`](/cli/infer) — CLI for provider-backed model, media, and embedding workflows
