---
summary: "How OpenClaw resolves provider/model refs, config keys, and the `/model` chat command"
read_when:
  - Changing model fallback behavior or selection UX
  - Debugging "model is not allowed" or a stale default provider fallback
  - Working on models.json merge/secret behavior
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

A model ref (`provider/model`) chooses a provider and model, not the agent
runtime. The `openai/*` prefix alone never selects Codex: see
[OpenAI implicit agent runtime](/providers/openai/runtimes#implicit-agent-runtime).
Subscription Copilot refs (`github-copilot/*`) use the external Copilot runtime
only when you select it explicitly: see
[GitHub Copilot agent runtime](/plugins/copilot). Set runtime overrides on
provider/model policy, not on the whole agent or session. Runtime selection does
not change billing: OpenAI API-key and ChatGPT/Codex subscription credentials stay
separate. See [Agent runtimes](/concepts/agent-runtimes).

## Selection order

1. **Primary model**: `agents.defaults.model.primary` (or `agents.defaults.model` as a plain string).
2. **Fallbacks**: `agents.defaults.model.fallbacks`, tried in order.
3. **Auth failover**: auth profiles rotate inside a provider before OpenClaw moves to the next fallback model.

Per-agent `agents.entries.*.model` (plus bindings) overrides `agents.defaults.model`. See [Multi-agent routing](/concepts/multi-agent).

### No model configured

When no primary is set and no configured provider lists a model, the agent has no model:

- Agent turns stop before any model call and reply with how to choose one: **Settings → Models**, `/model <provider/model>` in chat, or `openclaw models set <provider/model>`. Attachment preprocessing, such as audio transcription, can still run.
- `/help`, `/status`, `/models`, `/model` and `/new` still work. Commands that change model settings, such as `/think` and `/fast`, reply with the setup message.
- `/status`, `openclaw models status`, and the Gateway startup log report the model as not configured.

Signing in to a provider during onboarding writes its default model as the primary.
Releases through 2026.11.6 picked a model when none was configured. On update from
those releases, `openclaw doctor --fix` writes the model the install was running as
`agents.defaults.model.primary`. It writes the OpenAI model only when OpenAI
credentials are available.

### Related model settings

| Key                                               | Purpose                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agents.defaults.models`                          | Aliases and per-model settings. Adding an entry does not restrict model overrides.                                                                                                                                                                                                                   |
| `agents.defaults.modelPolicy.allow`               | Optional override allowlist. Omit it or set `[]` to allow any model. See [allowlist](#model-is-not-allowed-and-why-replies-stop).                                                                                                                                                                    |
| `agents.defaults.modelSelectionScope`             | Scope of chat commands and Gateway session model updates without an explicit scope. Default: the current session. See [Model selection scope](/gateway/config-agents/models#agentsdefaultsmodelselectionscope).                                                                                      |
| `agents.defaults.utilityModel`                    | Lower-cost model for short internal tasks. See [Utility model](#utility-model).                                                                                                                                                                                                                      |
| `agents.defaults.decisionModel`                   | A plugin's typed decision model as `provider/model`. Disabled when unset or empty. Never appears in chat, primary, fallback, or utility choices. See [Decision models](/concepts/decision-models) and the [decision runtime](/plugins/sdk-overview/capabilities#decision-models-contract-version-1). |
| `agents.defaults.imageModel`                      | Used only when the primary model cannot accept images. When unset, `view_image` prefers the configured default model if it accepts images (MiniMax excluded), then the provider's default image model. `view_image` names the provider and model that answered.                                      |
| `agents.defaults.pdfModel`                        | Used by the `pdf` tool. Falls back to `imageModel`, then the session/default model.                                                                                                                                                                                                                  |
| `agents.defaults.mediaModels.{image,music,video}` | Media-generation tools. When unset, each tool uses a provider with working auth: the current default provider first, then the others in provider-id order.                                                                                                                                           |

`agents.entries.*.modelPolicy.allow` replaces the default policy for that agent.
`agents.entries.*.utilityModel` and `agents.entries.*.decisionModel` inherit when
unset; an empty value disables them.

Full key reference, defaults, and JSON5 examples: [Configuration reference](/gateway/config-agents#agent-defaults).

### Utility model

`utilityModel` accepts a `provider/model` string, alias, or `{ primary, fallbacks }`
object. It serves dashboard session titles, supported channel thread or topic
titles, progress narration, [Activity recaps](/web/control-ui/settings#activity-tab),
[Detailed notification](/web/notifications#choose-what-reaches-each-device)
summaries, and saved transcript summaries. These are separate model calls and may
send bounded task content to the selected provider.
[Side chat](/web/control-ui/chat#side-chat) uses the session's own model.

| Setting                                                  | Result                                                                                                                                                                                                                |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unset                                                    | Uses the primary provider's small-model default, then the configured utility fallbacks, then the primary model, skipping models known to be absent. Titles and recaps follow the session's provider and auth profile. |
| Fallback-only object                                     | Inherits the primary.                                                                                                                                                                                                 |
| Explicit primary without `fallbacks`, or `fallbacks: []` | Clears the inherited fallback list.                                                                                                                                                                                   |
| Empty string                                             | Disables the small-model route. Dashboard titles are still generated.                                                                                                                                                 |

- When the utility chain is exhausted, titles retry once with the primary model. Activity recaps pause, keep their cached text, and are not retried with the primary model.
- If a session owner's operator role allows none of the utility candidates, that owner's Activity recaps pause. `openclaw config validate`, `openclaw status` and Doctor name the role.
- Utility tasks request thinking off, overriding native Ollama `think`/`thinking` and OpenAI-compatible `enable_thinking` switches for these requests. Reasoning models get an extra 1,024-token allowance. Providers that require reasoning apply their minimum; see [Ollama thinking control](/providers/ollama/advanced).
- A failed title logs a warning that names the provider/model, at most once per minute. Check its configuration or choose another `utilityModel`.

<a id="selection-source-and-fallback-behavior" />

## Selection source and fallback strictness

The same `provider/model` behaves differently depending on where it came from:

| Source                                               | Behavior                                                                                                                                                                   |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Configured default (`agents.defaults.model.primary`) | Uses `agents.defaults.model.fallbacks`.                                                                                                                                    |
| Native agent primary                                 | Strict unless the agent supplies `model.fallbacks`; an explicit `[]` disables fallback.                                                                                    |
| ACP agent primary                                    | Selects the external harness model. Native calls use the configured native default and its fallbacks unless the agent supplies `model.fallbacks`.                          |
| Automatically pinned creation/spawn model            | Stored with `modelOverrideSource: "auto"`. Keeps that model across later default changes and allows configured fallbacks.                                                  |
| Auto fallback                                        | Temporary recovery state, also stored as `modelOverrideSource: "auto"`. OpenClaw periodically retries the original primary and announces each fallback and recovery once.  |
| User session selection                               | An API model picked in chat can use the agent's configured fallbacks. An explicit CLI selection stays on that CLI. Selecting the effective primary clears the session pin. |
| Cron `--model` / payload `model`                     | Per-job primary. Uses configured fallbacks unless the job supplies its own `fallbacks` (`fallbacks: []` forces a strict run).                                              |

Changing the global or per-agent primary does not rewrite existing session pins. If
status reports `This session is pinned to X; config primary Y will apply to new/unpinned sessions.`,
run `/model default` to clear the pin. Selecting the effective default with the
picker, `session_status(model=...)`, or `sessions.patch`, or sending
`sessions.patch {model: null}`, does the same.

When a wildcard model policy excludes the configured default and the agent has no
fallbacks, the run fails before any provider call and names the model and the
`modelPolicy.allow` setting to fix. With fallbacks, OpenClaw uses the first permitted
catalog model and logs a warning.

### What model pickers show

- Configured models stay in the picker when their sign-in, key, or CLI login is missing, and show as unavailable. This covers the primary, fallbacks, utility and tool models, and exact `modelPolicy.allow` refs. Entries under `agents.defaults.models` only hold aliases and settings; they do not add a model.
- `deprecated`, `disabled`, and unlikely-chat (`inference.chatEvidence: "unlikely"`) rows are hidden, except the current model and configured exact refs. They stay selectable by exact `provider/model` ref. See them with `openclaw models list --all` or `models.list` with `view: "all"`.
- `models.list` with `view: "provider-config"` returns `models.providers.*.models` rows without picker allowlists.
- With `models.mode: "replace"`, CLI pickers list only `models.providers.*.models`.
- Pickers show the default, the selected model, and [recommended models](/concepts/recommended-models) first. **All models (N)** shows the rest. Search covers the full list.
- When a chat already has messages, the Control UI asks before switching to a non-local model. **Don't ask again** skips this for this Gateway in this browser.
- On shared Gateways, pickers show only the models a [named role's model policy](/gateway/operator-scopes#named-operator-roles) permits.

### Catalog refresh

The Gateway prepares one model catalog for the CLI, `/models`, the Control UI, and
native apps.

- Provider lists refresh in the background at startup, after configuration, credential, or plugin changes, and when a picker opens with a list older than 15 minutes. Providers that cache their list longer keep that lifetime.
- To refresh now, use **Settings → Models → Providers → Refresh** or `openclaw models list --refresh`.
- Native harnesses such as Codex discover models per agent when you open its picker, create a native session, or run a turn. An unfinished catalog at session creation returns a retryable error.
- In chat apps, `/models` shows `checking models…` for pending providers. Open the menu again to see new models.
- When discovery fails, OpenClaw keeps the last compatible or built-in rows, reports the failure in **Settings > Models** and `openclaw models list` (`refreshFailed` in `models.list`), and retries after 30 seconds, backing off to 30 minutes. A successful empty response clears that provider's discovered models.
- Models on a CLI runtime need that runtime's own login. When Claude Code is logged out, pickers suggest `claude auth login`.
- If preparing a large fleet takes longer than two minutes, the Gateway starts with the agents that are ready. `openclaw health --json` and the Gateway `status` RPC report `modelRuntime.degraded` and `modelRuntime.pendingAgents`. A pending agent cannot serve model requests yet.
- Removing a `models.providers.<id>` entry while the Gateway runs clears saved plugin catalog rows only when their base URL matches that entry's `baseUrl`.

## Quick model policy

- Set your primary to the strongest latest-generation model available to you.
- Use fallbacks for cost/latency-sensitive tasks and lower-stakes chat.
- For tool-enabled agents or untrusted inputs, avoid older/weaker model tiers.

## Onboarding

```bash
openclaw onboard
```

Sets up model and auth for common providers, including OpenAI Codex subscription OAuth and Anthropic (API key or Claude CLI reuse).

With no primary configured, OpenAI API-key and ChatGPT/Codex OAuth setup select
`openai/gpt-6-astra`. The bare direct-API `openai/gpt-5.6` alias resolves to the Sol
tier. Reauthentication keeps an existing explicit primary. If GPT-5.6 is unavailable
to the account, select `openai/gpt-5.5` explicitly; OpenClaw does not silently
downgrade.

## "Model is not allowed" (and why replies stop)

When `modelPolicy.allow` is omitted or empty, you can select any explicit
`provider/model`, even one absent from the picker. The provider, runtime, and
authentication must still support it. Native endpoints need a known model; custom
and local endpoints can use unlisted names.

A non-empty `agents.defaults.modelPolicy.allow` is the allowlist for `/model`, session
overrides, `--model`, and model hints after `/new` or `/reset`. Configured defaults and
automatic fallbacks do not grant extra manual choices. Selecting a model outside it
returns this before any reply is generated:

```text
Model override "provider/model" is not allowed by agents.defaults.modelPolicy.allow.
Add "provider/model", "provider/*", or a narrower "provider/namespace/*" prefix to agents.defaults.modelPolicy.allow, or remove/empty the list to allow any model.
```

Add the model or a wildcard to the named key, empty the list, or pick a model from
`/model list`. If the rejected command included a runtime override such as
`/model openai/gpt-5.5 --runtime codex`, fix the allowlist first, then retry it.

For local/GGUF models, use the full provider-prefixed ref, for example `ollama/gemma4:26b` or `lmstudio/Gemma4-26b-a4-it-gguf`. Check `openclaw models list --provider <provider>` for the exact string.

Entries are exact refs or trailing prefix wildcards: `provider/*` matches every model
of that provider, `clawrouter/anthropic/*` one namespace, and `openai/gpt-*` model IDs
that start with `gpt-`. With wildcards, new models appear without editing the
allowlist. Agent and role policies use the same grammar.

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

**Configs from before v2026.8.1** can hold a legacy restriction in the model map.
`openclaw doctor --fix` copies it into `modelPolicy.allow` when every ref is valid. If
any ref needs a provider, or the repair spans several included files, Doctor keeps the
restriction and reports what to set. Until then, model-map edits still change it.

### Choose the same model with different runtimes

Set `pickerRuntimes` on an exact model entry to offer more runtime choices in the
Control UI. The configured `agentRuntime` remains the default:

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

- Choosing a harness in **Settings → Models** saves it as the global default for that model. Agent-specific overrides still win. Choosing one in chat changes only that session.
- A choice does not grant access, change credentials, or rename the model. The runtime must support explicit session selection. ACP sessions cannot select a different harness here.
- `agents.entries.<id>.models["provider/model"].pickerRuntimes` replaces the list for one agent; an empty array removes the extra choices.
- Lists accept up to eight explicit runtime IDs. Wildcard model keys and `auto` or `default` runtime IDs are not supported.

## Choose a model for a session

Choose the model when you create a session if you can. Switching models in an
established session keeps the transcript, but can reduce continuity, require earlier
compaction, or lose prompt-cache reuse and increase latency or cost. Changing the
thinking level can also invalidate the cache, notably on OpenAI.

Retained reasoning is model-bound on current Claude models. Moving a session
off Claude Fable 5.1 continues without Fable's earlier thinking, moving onto it
keeps the thinking of Opus 5, Sonnet 5, Opus 4.8, and Fable 5, and switching
away and back or changing `/think` invalidates the pre-switch Fable reasoning.
See [Anthropic](/providers/anthropic#tool-calls-and-retained-thinking).

Gateway `sessions.create` and `sessions.patch` resolve aliases and
`modelPolicy.allow` for the target session's agent. They reject a model whose harness
plugin is missing or disabled and keep the previous selection. Install and enable the
named plugin, restart the Gateway, then select the model again.

If an existing session's harness becomes unavailable, the failed turn names the
blocker. Follow its `openclaw doctor --fix` or
`openclaw plugins inspect <id> --runtime --json` guidance, fix the plugin, and restart
the Gateway. [Models status](/cli/models) and [Doctor](/gateway/doctor) diagnose the
configured route.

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

| Flag              | Effect                                                                                                                                                                                                                                 |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-s`, `--session` | Changes only this session.                                                                                                                                                                                                             |
| `-a`, `--agent`   | Also updates `agents.entries.<agent>.model`. Requires owner or admin authority.                                                                                                                                                        |
| `-g`, `--global`  | Also updates the shared `agents.defaults.model`. Requires owner or admin authority. Other agents' explicit primaries and other sessions' pins stay. Unpinned sessions and cron jobs that inherit the default use it on their next run. |

Without a flag, only the current session changes, unless
`agents.defaults.modelSelectionScope` is set to `"agent"` or `"global"`. Without
owner/admin authority, bare commands stay session-only and `-a` or `-g` is rejected.

**Browsing**

- `/model` shows the current selection. `/model list` (or `/models`) browses providers, and `/models <provider>` lists model refs. Numeric selections such as `/model 3` are not supported.
- Discord opens an interactive picker that follows `modelSelectionScope`; press **Submit** to apply. Telegram selections from buttons are always session-only.
- `/models add` is deprecated and returns a message instead of registering models.
- `/model status` shows auth candidates per provider and, when configured, the endpoint `baseUrl` and `api` mode. `/status` and `session_status` report the active model and credential source.

**Switching**

- An idle agent uses the new model on the next run. During an active run, the switch waits for the next safe retry point.
- `/model default -s` clears the session model selection without writing defaults. A compatible auth-profile pin remains.
- Model and auth-profile pins survive `/new`, `/reset`, session rollover, compaction, and cooldown windows while valid.
- If default configuration cannot be written, the error is logged and the session selection stays.
- If the chosen API model fails, OpenClaw can use a configured [fallback model](/concepts/model-failover), even on another provider.
- Switching to another provider clears the session runtime pin. Within a provider, a compatible pin stays and an incompatible one is cleared; if a kept runtime is unavailable or refuses the model, the switch is rejected. Use `/model <provider/model> --runtime <runtime> -s` to switch runtimes, or `--runtime default` to follow configured routing.

**How refs are parsed**

- Refs split on the first `/`. If the model ID contains `/`, include the provider prefix, for example `/model openrouter/moonshotai/kimi-k2` or `openai/openai/gpt-5.5`.
- Without a provider, OpenClaw tries an alias, then a unique configured-provider match for that model ID, then the configured default provider (a deprecated fallback). If that provider no longer offers the default model, it uses the first configured provider and model.
- An alias cannot redirect an explicit provider ref to another provider. Configured primary models also accept `provider/alias`, with an optional auth-profile suffix such as `@work`.
- Provider IDs are lowercased. Exact model ID case wins over a case-insensitive match, and per-agent entries win over global ones.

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

`openclaw models` with no subcommand runs `models status`. Renewable OAuth accounts stay healthy when an access token expires. A finite refresh grant warns within 24 hours of its end; sign in again by the displayed date. `refresh_failed` also means you must sign in again. Full flags, JSON shapes, and auth-profile subcommands: [Models CLI reference](/cli/models).

### Scanning (OpenRouter free models)

`openclaw models scan` inspects OpenRouter's public free-model catalog and can test candidates for tool and image support. `--no-probe` needs no key. Live checks and `--set-default`/`--set-image` require an OpenRouter API key (auth profile or `OPENROUTER_API_KEY`).

Results rank by image support, tool latency, context size, then parameter count. A TTY prompts for fallbacks; non-interactive mode needs `--yes`.

<Warning>
A probed scan replaces `agents.defaults.model.fallbacks` even without `--set-default`, which additionally sets the primary. Use `--no-probe` to inspect candidates without writing config.
</Warning>

## Models registry (`models.json`)

Custom providers configured under `models.providers` are written to `models.json` under the agent directory (default `~/.openclaw/agents/<agentId>/agent/models.json`). Provider-plugin catalogs are stored separately and load automatically.

- `models.mode: "merge"` (default) combines configured rows with provider discovery. Configured rows add metadata and request overrides; they do not hide newly advertised models. Use `modelPolicy.allow` to restrict selection.
- `models.mode: "replace"` uses only your configured providers.
- Generated catalogs supply models, not credentials. Requests need a current auth profile or your own request configuration.

In merge mode, the written `models.json` resolves matching provider IDs like this:

| Field                      | Rule                                                                                                                   |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `baseUrl`                  | A non-empty value already in `models.json` wins. Otherwise config applies.                                             |
| `apiKey`                   | A non-empty value in `models.json` wins only when the provider is not SecretRef-managed. Otherwise config applies.     |
| SecretRef-managed `apiKey` | A marker, never the resolved secret: the env variable name for env refs, `secretref-managed` for file/exec/store refs. |
| SecretRef-managed headers  | The same, using `secretref-env:ENV_VAR_NAME` for env refs.                                                             |
| Model `input`              | An explicit value wins. Otherwise plugin discovery can fill it.                                                        |
| Other fields               | Refreshed from config and catalog data.                                                                                |

Troubleshooting:

- **A provider is missing:** OpenClaw omits a provider that the registry cannot load, such as one whose models have no `api`, and logs a warning that names the missing field. Set `models.providers.<id>.api`. A broken provider that you added only to `models.json` stays, and the registry reports the error for the whole file until you fix it.
- **A model has malformed `cost`:** OpenClaw skips that model and warns. For generated catalogs, `openclaw doctor --fix` fills missing numeric rates with zero. Correct null or non-numeric costs at the provider source, or in your own `models.json`. Other schema errors reject the whole catalog.
- **New prices do not appear:** after editing `models.json` externally, restart the Gateway.

### Hosted catalog updates

The Gateway refreshes the model metadata and prices of installed provider plugins
without a new OpenClaw release. It makes one background JSON `GET` at startup, then
checks at most every six hours. The request sends no prompts, credentials, model
usage, or configuration beyond the normal HTTP user agent and conditional cache
headers.

| Key                             | Effect                                                                                         |
| ------------------------------- | ---------------------------------------------------------------------------------------------- |
| `models.catalogRefresh.enabled` | `false` disables every hosted catalog request. Pricing stays at bundled and configured values. |
| `models.catalogRefresh.url`     | A self-hosted HTTPS mirror (or localhost HTTP for testing).                                    |

Changing either key on a running Gateway checks the new source at once. See the
[configuration reference](/gateway/config-runtime#models).

- To refresh immediately, stop the Gateway, run `openclaw models refresh`, then start it again. The command requires the Gateway to be stopped.
- If a refresh fails, the Gateway records the error, keeps its current catalog, and tries again at the next check.
- Automatic checks wait while available memory is at or below 20% of the process limit.
- A request during a catalog change can return a retryable `UNAVAILABLE` response without starting the turn. Retry it.
- Remote data can update or add models only for providers declared by installed plugins. It cannot supply API base URLs or request headers, or override account discovery. A catalog older than the installed release's bundled catalog is ignored.

The hosted file comes from the public
[`openclaw/catalog`](https://github.com/openclaw/catalog) repository, which checks
OpenClaw plugin manifests and public pricing sources every four hours. It can add
metadata from models.dev for plugins that opt in with
[`modelCatalog.modelsDev`](/plugins/manifest/models#modelcatalog-reference), and it
carries the [recommended models list](/concepts/recommended-models). Your explicit
costs always win. A model without a published price stays available without an
estimate; see [DeepInfra price estimates](/providers/deepinfra#price-estimates).

For Chutes, DeepInfra, Hugging Face, Kilo Gateway, Novita, NVIDIA, OpenCode Zen,
OpenCode Go, and Venice, a model that leaves the provider's public list is marked
`deprecated`. Pickers drop it, but an exact configured reference still resolves.

## Related

- [Image generation](/tools/image-generation) — image model configuration
- [Music generation](/tools/music-generation) — music model configuration
- [Recommended models](/concepts/recommended-models) — curated list rules and publication
- [Video generation](/tools/video-generation) — video model configuration
- [`openclaw infer`](/cli/infer) — CLI for provider-backed model, media, and embedding workflows
