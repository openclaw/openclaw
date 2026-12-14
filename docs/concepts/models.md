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

A model ref (`provider/model`) chooses a provider and model, not the low-level
agent runtime. With runtime policy unset or `auto`, OpenAI's provider-owned
route policy may select Codex only for an exact official HTTPS Platform
Responses or ChatGPT Responses route with no authored request override. The
`openai/*` prefix alone never selects Codex. Completions adapters, custom
endpoints, and authored request behavior stay on OpenClaw. Plaintext official
HTTP endpoints are rejected. See [OpenAI implicit agent runtime](/providers/openai/runtimes#implicit-agent-runtime).

Subscription Copilot refs (`github-copilot/*`) can be opted into the external
GitHub Copilot agent runtime plugin, but that path is always explicit (never
selected by `auto`). Runtime overrides belong on provider/model policy, not on
the whole agent or session. Runtime selection does not determine billing:
OpenAI API-key and ChatGPT/Codex subscription credentials remain distinct. See
[Agent runtimes](/concepts/agent-runtimes) and
[GitHub Copilot agent runtime](/plugins/copilot).

Creating a session with a native runtime acquires that runtime's current model
and account observation when needed, including when the runtime comes from model
policy. You do not need to open the model picker first. Cached observations are
reused only while their runtime owner and account remain current. Native reads
share session creation's catalog deadline and stop waiting if the caller disconnects
or loses authority; an unfinished catalog returns a retryable error without creating
the session.

## Selection order

<Steps>
  <Step title="Primary model">
    `agents.defaults.model.primary` (or `agents.defaults.model` as a plain string).
  </Step>
  <Step title="Fallbacks">
    `agents.defaults.model.fallbacks`, tried in order.
  </Step>
  <Step title="Auth failover">
    Auth-profile rotation happens inside a provider before OpenClaw moves to the next fallback model.
  </Step>
</Steps>

### No model configured

OpenClaw does not pick a model for you. When no primary is set and no
configured provider lists a model, the agent has no model:

- Agent turns stop before any model call and reply with how to choose one:
  pick a model in **Settings → Models**, send `/model <provider/model>` in
  chat, or run `openclaw models set <provider/model>`. Attachment
  preprocessing, such as audio transcription with a configured or detected
  media provider, runs earlier in the turn and can still run.
- Chat commands that need no model, such as `/help`, `/status`, `/models`,
  `/model` and `/new`, still run. `/status` shows the model as not configured.
  Commands that change model settings, such as `/think` and `/fast`, reply with
  the setup message.
- `openclaw models status` and the Gateway startup log report the model as not
  configured.
- No utility model is derived and no provider catalog is loaded on behalf of
  an unconfigured primary.

Signing in to a provider during onboarding writes its default model as the
primary. Releases through 2026.11.6 picked a model when none was configured:
`openai/gpt-6-astra`, or the first configured provider model when OpenAI did
not list it. On update from those releases, `openclaw doctor --fix` writes the
model the install was running as `agents.defaults.model.primary`, so it keeps
working unchanged. The OpenAI model is written only when OpenAI credentials are
available.

Related model-config surfaces:

- `agents.defaults.models` stores aliases and per-model settings. After legacy-policy migration, adding an entry does not restrict model overrides.
- `agents.defaults.modelSelectionScope` chooses the scope of chat commands and Gateway session model updates without an explicit scope. The default is the current session. See [Model selection scope](/gateway/config-agents/models#agentsdefaultsmodelselectionscope).
- `agents.defaults.modelPolicy.allow` is the optional override allowlist. Use exact refs or trailing prefix wildcards such as `provider/*`, `provider/namespace/*`, and `provider/family-*`. Omit it or set `[]` to allow any model. Per-agent `agents.entries.*.modelPolicy.allow` replaces the default policy for that agent.
- `agents.defaults.utilityModel` is an optional lower-cost model for short internal tasks. It accepts a `provider/model` string, alias, or `{ primary, fallbacks }` object. Those tasks include generated dashboard session titles, supported channel thread or topic titles, progress narration, rolling [Activity recaps](/web/control-ui/settings#activity-tab), [Detailed notification](/web/notifications#choose-what-reaches-each-device) summaries, Side chat, and saved transcript summaries. Utility fallbacks use the same retry policy, alias resolution, and model-selection policy as configured model fallbacks, independently of `model.fallbacks`. Per-agent `agents.entries.*.utilityModel` inherits the default chain when unset. A fallback-only object inherits the primary; an explicit primary without `fallbacks`, or `fallbacks: []`, clears the inherited list. When unset, OpenClaw uses the primary provider's declared small-model default when one exists and the published catalog does not report it missing. If that default is absent, Auto tries the configured utility fallbacks in order, skipping models known to be absent, then the listed primary model. If the catalog offers none of them, no utility model is selected until it lists one: progress narration and Activity recaps pause, and other utility tasks use the agent's primary model. Missing, degraded, or differently account-scoped catalog data does not remap explicit selections or establish that a model is unavailable; execution still validates the selected model. When a session owner's operator role allows none of the utility candidates, that owner's Activity recaps pause instead of using the primary model, and `openclaw config validate`, `openclaw status` and Doctor name the role. A multi-vendor router such as ClawRouter declares one per vendor of the primary model, used only when the router's current model catalog lists it. Otherwise OpenClaw uses the agent's primary model. Set it to an empty string to disable utility routing. Generated titles retry once with the primary model when a distinct utility chain is exhausted. For dashboard titles and Activity recaps, Auto derives the utility model from the effective session provider and auth profile. A dashboard title’s regular fallback also follows that session route. Activity recaps pause if the session route offers no utility model and no configured utility fallback is available. An explicit utility model keeps its configured provider and auth. An empty utility model skips only the alternate small-model route, not dashboard title generation. Utility tasks are separate model calls and may send bounded task content to the selected model provider. Activity recaps use bounded transcript excerpts and the previous recap, preserve cached text when the utility chain is exhausted, and do not fall back to the primary model.
- `agents.defaults.decisionModel` selects a plugin's typed decision model as `provider/model` for choices, scores, and boolean probabilities. It is disabled when unset or empty. Per-agent `agents.entries.*.decisionModel` inherits when unset and disables decisions when empty. The Control UI has a separate **Decision** picker beside Utility; decision models never appear in chat, primary, fallback, or utility choices. Supporting plugins call the [decision runtime](/plugins/sdk-overview/capabilities#decision-models-contract-version-1); selection alone does not start background work or replace the chat model.
- `agents.defaults.imageModel` is used only when the primary model cannot accept images. When it is unset, `view_image` prefers the configured default model if the run's model catalog lists it with image input (MiniMax excluded; an OpenAI default may still be routed to the provider's media model), and otherwise uses the provider's default image model. When `view_image` asks another model to describe an image, its result names the provider and model that answered, including when a fallback succeeds.
- `agents.defaults.pdfModel` is used by the `pdf` tool. If unset, the tool falls back to `imageModel`, then the resolved session/default model.
- `agents.defaults.mediaModels.{image,music,video}` backs the shared media-generation tools. If unset, each tool infers an auth-backed provider default: current default provider first, then the remaining registered providers for that capability in provider-id order. Cross-provider fallback is the fixed default behavior.
- Per-agent `agents.entries.*.model` (plus bindings) overrides `agents.defaults.model` — see [Multi-agent routing](/concepts/multi-agent).

Full key reference, defaults, and JSON5 examples: [Configuration reference](/gateway/config-agents#agent-defaults).

If repeated utility-model failures stop session-observer assessments, the watching
Control UI chat shows one warning for that run when a utility model or fallback
is explicitly configured, naming the model and suggesting a
capable utility model or `utilityModel.fallbacks`. Missing model IDs and exhausted fallback attempts are named in the notice without including raw provider errors or auth-profile IDs. The explicit route stays selected;
the next run tries it again. Automatically selected utility models stop assessments
without a chat warning; Gateway logs retain the failure details. Model-free activity
headlines remain available. `models status` uses the Gateway’s agent-scoped utility decision when available, rather than reconstructing private account availability from public model rows.

Title generation requests thinking off where supported. Custom OpenAI-compatible
endpoints with an inferred Z.AI (`zai`) thinking format keep the provider's default
unless an explicit thinking format, supported off effort, or reasoning-effort mapping
declares the contract.
This avoids rejected requests on always-thinking GLM models. Other thinking formats
retain their existing off controls; explicit compatibility settings remain authoritative.
Failed title attempts log a warning naming the provider/model and suggesting that
you check its configuration or choose another `utilityModel`, at most once per
provider/model per minute. The warning excludes source text and raw provider errors.

Utility tasks request thinking off so their bounded output budgets go to the
title, observer digest, or summary rather than hidden reasoning. This also
overrides configured native Ollama `think`/`thinking` and OpenAI-compatible
`enable_thinking` switches for these requests, without changing ordinary chat
reasoning, other model parameters, or task timeouts. Reasoning models still get
a minimal 1,024-token allowance on top of the task budget, within the model's
output limit, because many local servers ignore the off request or cannot receive
it. Providers that require reasoning still apply their supported minimum; see
[Ollama thinking control](/providers/ollama/advanced).

For the typed decision model class, available models, rubrics, and plugin API,
see [Decision models](/concepts/decision-models).

Explicit `modelPolicy.allow` restrictions were introduced in v2026.8.1. For legacy model maps, `openclaw doctor --fix` copies the complete restriction into `modelPolicy.allow` when every ref is valid. When one supported include file owns the repair, Doctor updates that file and preserves its ancestor include directives, including during an update. Repairs spanning multiple owners still require editing the owning files. If any ref needs provider qualification, Doctor preserves the entire legacy restriction and reports how to set an explicit policy. Until then, model-map edits still change the legacy restriction. No keys are silently dropped, and no empty policy is substituted for an unresolved restriction.

Removing an explicit default model policy from an included config preserves an empty `modelPolicy: {}`. This keeps the policy unrestricted when aliases or model settings are added later.

<a id="selection-source-and-fallback-behavior" />

## Selection source and fallback strictness

The same `provider/model` behaves differently depending on where it came from:

| Source                                               | Behavior                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Configured default (`agents.defaults.model.primary`) | Normal native starting point; uses `agents.defaults.model.fallbacks`.                                                                                                                                                                                                                                                                  |
| Native agent primary                                 | Strict unless the agent supplies `model.fallbacks`; an explicit `[]` disables fallback.                                                                                                                                                                                                                                                |
| ACP agent primary                                    | Selects the external harness model. Native calls use the configured native default and inherit its fallback list unless the agent supplies `model.fallbacks`. Explicit native session and subagent selections still apply.                                                                                                             |
| Automatically pinned creation/spawn model            | A concrete model selected at creation can be stored with `modelOverrideSource: "auto"`. It keeps that model across later default changes and allows configured fallbacks. Without fallback-origin metadata, it is a creation pin, not a temporary fallback awaiting recovery.                                                          |
| Auto fallback                                        | Temporary recovery state, stored as `modelOverrideSource: "auto"`. OpenClaw periodically reprobes the original primary, clears the auto selection on recovery, and announces fallback/recovery transitions once per state change.                                                                                                      |
| User session selection                               | Selecting a model other than the effective agent default is exact and strict (`modelOverrideSource: "user"`). If that provider/model becomes unreachable, the run fails visibly instead of falling through to another configured model. Selecting the effective default clears the model pin and keeps its configured fallback policy. |
| Cron `--model` / payload `model`                     | Per-job primary. Still uses configured fallbacks unless the job supplies its own payload `fallbacks` (`fallbacks: []` forces a strict run).                                                                                                                                                                                            |

Other selection rules:

- When a wildcard model policy excludes the configured default and the agent has no fallbacks (none configured, `fallbacks: []`, or a per-agent primary given as a plain string), the run fails before any provider call and names the model and the `modelPolicy.allow` setting to fix. With configured fallbacks, automatic selection uses the first permitted catalog model and logs a warning naming the requested and selected models. Explicit overrides still fail when the policy disallows them.
- Changing the global or per-agent primary does not rewrite existing session pins, including automatic creation pins. Select the effective agent default with `/model`, the model picker, `session_status(model=...)`, or `sessions.patch`, or reset with `/model default` or `sessions.patch {model: null}`, to follow subsequent default changes. If status reports `This session is pinned to X; config primary Y will apply to new/unpinned sessions.`, run `/model default` to clear the pin.
- CLI default-model and allowlist pickers respect `models.mode: "replace"` by listing only `models.providers.*.models` instead of the full built-in catalog.
- The Control UI starts from the Gateway's prepared configured model view, so opening chat does not start provider discovery. Opening the chat model picker reads published provider rows, including rows matched by a trailing `provider/*` policy entry, and discovers native harness models for that agent on first use. Reopening the picker reuses a valid cached catalog. To request immediate provider discovery, open **Settings → Models** and select **Refresh** in the **Providers** section.
- Default and configured picker views hide `deprecated`, `disabled`, and unlikely-chat (`inference.chatEvidence: "unlikely"`) rows. Without capability metadata, non-text ID families such as `embed`, `rerank`, `whisper`, `tts`, `speech`, `guard`, `audio`, `image`, or `video` can trigger the unlikely-chat classification. The current model stays visible, as does an exact model configured as a primary, fallback, utility or tool model, or exact policy entry. An alias or settings entry under `agents.defaults.models` does not keep it visible. Hidden rows remain selectable by exact `provider/model` ref. The full built-in catalog, including hidden rows, is reserved for explicit browse views (`models.list` with `view: "all"`, or `openclaw models list --all`).
- The Control UI chat model picker and selected-model button omit redundant family aliases, such as `opus` for `Opus 5.5`. Aliases remain searchable and selectable, and distinctive custom aliases stay in the label.
- When a chat already has messages, the Control UI asks before switching models. Local models skip the confirmation. Choose **Don’t ask again** to skip future confirmations for this Gateway in this browser. A change appears in the chat history with the next message you send. Changing the selection alone does not add a notice.
- Configured models stay in the picker when their sign-in, key, or CLI login is missing: they show as unavailable instead of disappearing. This covers the primary, fallbacks, utility and tool models, and exact `modelPolicy.allow` refs. Entries under `agents.defaults.models` or per-agent `models` only hold aliases and per-model settings; they do not add a model to the picker.
- Provider inventory UIs use `models.list` with `view: "provider-config"` to show source-authored `models.providers.*.models` rows without applying picker allowlists.
- Chat and New Session keep the Default reset choice pinned in its provider group, then the selected model, then that provider's [recommended models](/concepts/recommended-models). The provider's other models wait behind **All models (N)**; providers without recommendations list every model. The terminal `/models` picker shows the current and recommended models with an **All models (N)** row for the rest. Text `/models <provider>` pages put the current model first, then the recommended models, instead of alphabetizing the catalog. Models settings puts the selected model first. Other rows keep the Gateway's catalog order. Picker search checks the full list, not just the visible rows.
- Signing in to a provider keeps existing choices visible in open Control UI and terminal model pickers while discovery refreshes in the background. Changes to model restrictions, operator roles, or catalog mode still retire the old choices until the replacement catalog is ready.
- The first catalog published after Gateway startup uses the same provider-owned model order as later refreshes. Captured rows inherit provider recommendations where available; rows without a provider rank keep the catalog's alphabetical fallback.

On shared Gateways, an administrator can also configure a [named role's model
policy](/gateway/operator-scopes#named-operator-roles). Model discovery and the
Control UI, macOS, and iOS chat pickers show only the models permitted by that policy.
This also applies to New Session in the Control UI. The Default choice uses a permitted automatic default; it does not grant additional
manual choices. Changes to model restrictions, operator roles, or catalog mode
discard old choices before refreshing the catalog. Saved conversations retain
their historical model information.
Filtering alone does not overwrite saved New Session model preferences. A saved
choice can return when the policy permits it again; explicitly choosing another
model still updates the preference.

The Gateway prepares one model catalog for the CLI, `/models`, the Control UI,
and native apps. Chat and session metadata read published rows without starting
provider discovery. Ordinary `models.list` requests return the published catalog
immediately. When a provider's live model list is older than 15 minutes and its
response cache has expired, the request also lists that provider again in the
background without marking it pending, so pickers show no loading state; newly
launched provider models appear without a restart, and open pickers update when
the new list is published. A provider that caches its list
for longer than 15 minutes keeps that longer lifetime. Startup, changed configuration or credentials, plugin and hosted metadata
updates, and explicit **Refresh** also acquire the provider catalog. Startup discovers provider inventory
in the background; a later configuration or credential change rediscovers only
the affected providers. Native harnesses such as Codex discover models and account
readiness on demand for the selected agent: opening its model picker or catalog,
creating a native session, or running a turn. Unused agents do not start native
app-servers at boot. Prepared-only metadata reads retain configured model hints
with unknown native readiness until discovery completes. A provider whose discovery fails keeps its
saved or built-in rows and retries in the background after 30 seconds, backing off
to 30 minutes while it keeps failing. A selected native model can load its own
metadata while that acquisition is still running.

In chat apps, `/models` and model picker buttons reuse the newest completed provider
list. Gateway model pickers return prepared rows immediately while an idle native
agent starts its harness and discovers models in the background. Pending providers
show `checking models…`.
Open the menu again to see newly discovered models; completing discovery does not
edit a list that was already sent. If optional native discovery fails, ordinary
catalog requests keep the published rows and report `refreshFailed`; selecting a
native model or explicitly refreshing still reports the discovery error. A failed
harness does not prevent healthy runtimes from refreshing after their clients retire.

Refreshing a selected account also keeps its last completed catalog available to
other readers until discovery succeeds. Failed refreshes retain that catalog;
replacing the account credentials invalidates it immediately. Ordinary reads use
the published inventory even for a newly selected personal account. Use **Refresh**
in **Settings → Models → Providers** to acquire that account's provider-specific catalog details.

If preparing a large fleet takes longer than the two-minute startup budget, the
Gateway starts with the agent model runtimes that have finished preparing. A
warning names the remaining agents and acquisition stage, including workspace
plugins when known. `openclaw health --json` and the Gateway `status` RPC report
`modelRuntime.degraded` and `modelRuntime.pendingAgents`. Preparation continues
in the background; each completed agent becomes available, and the degraded
status clears when the full publication finishes. An unfinished agent cannot
serve model requests until its runtime and authentication facts are ready.

After sign-in, starter models are available immediately. While the Gateway
discovers account models, a small spinner in the picker’s search field indicates
a background refresh. Hover, focus, or tap it to see which providers are refreshing;
existing models stay usable, and the open picker updates when discovery completes.
An empty picker shows “Loading models…” until its first models arrive.
Gateway startup and credential changes
also refresh the affected catalog, and opening a picker relists any provider list
older than 15 minutes whose response cache has expired. Use **Refresh** in Models or
`openclaw models list --refresh` to request a refresh right away. **Retry**
requests discovery again after a failure.

If a credential refresh loses its plugin generation, OpenClaw retries publication
once against current plugins. If a newer publication supersedes that refresh,
waiting requests adopt its result instead of failing on the obsolete publication.
A failed fresh-generation retry still records the failure and emits a Gateway warning.

For models configured to use a CLI runtime, channel picker availability follows that
runtime's prepared authentication. A provider API key does not substitute for its
native login. When Claude Code is logged out, its models stay listed as unavailable
and the Control UI picker and `/models` suggest `claude auth login`.

If discovery fails, **Settings > Models** and `openclaw models list` report the
failure and keep the last compatible model list. Without one, OpenClaw shows
prepared starter models. Chat and native Quick Chat model pickers keep usable
choices without a catalog-wide warning; selected-model availability still applies.
Other providers can still update. A successful empty response clears that
provider's discovered models; it does not restore old choices. Explicitly
configured models and independent native runtime catalogs remain.
Removing a `models.providers.<id>` entry while the Gateway is running clears saved plugin catalog rows only when their normalized base URL matches that entry's authored `baseUrl`; other discovery endpoints and entries without an authored URL stay, and removals made before this behavior was available are not cleaned retroactively.

Changes to aliases or model restrictions reuse compatible inventory. Changes to
the provider, plugin, credentials, environment, or workspace can invalidate it.
The Gateway excludes temporary skill overrides from its shared catalog worker environment.

Automations and command-palette model search show a warning when a provider refresh
fails, while keeping the models returned by the Gateway. Open Models to retry the
refresh. A successful empty result clears the discovered choices and warning.

A successful provider result takes precedence over retained rows, even when
another credential reports failure.

Full mechanics: [Model failover](/concepts/model-failover).

## Quick model policy

- Set your primary to the strongest latest-generation model available to you.
- Use fallbacks for cost/latency-sensitive tasks and lower-stakes chat.
- For tool-enabled agents or untrusted inputs, avoid older/weaker model tiers.

## Onboarding

```bash
openclaw onboard
```

Sets up model and auth for common providers without hand-editing config, including OpenAI Codex subscription OAuth and Anthropic (API key or Claude CLI reuse).

With no primary model configured, fresh OpenAI API-key and ChatGPT/Codex OAuth
setup select the exact `openai/gpt-6-astra` catalog ref. The bare direct-API
`openai/gpt-5.6` alias remains supported and resolves to the Sol tier.
Reauthentication preserves an existing explicit primary model, including
`openai/gpt-5.5`. If GPT-5.6 is unavailable to the account, select
`openai/gpt-5.5` explicitly. OpenClaw does not silently downgrade it.

## "Model is not allowed" (and why replies stop)

When `modelPolicy.allow` is omitted or empty, you can select an explicit
`provider/model` even when it is absent from the finite `/model` picker catalog.
The catalog supplies browse choices and model metadata. It is not an implicit
allowlist. Provider availability, runtime compatibility, and authentication are
checked independently. An unrestricted policy does not make an unknown
provider or an unsupported runtime usable. If the policy is omitted, unmigrated
legacy model-map restrictions described above still apply.

Aliases and policy entries do not prove that a model works on a provider endpoint.
Native endpoints need a supported model definition or provider-owned resolution.
Explicit custom and local endpoints can use unlisted model names. Subagent spawns
check the same support before creating child state. An automatic selection keeps
its original primary and fallback order when at least one candidate is supported.

The same policy applies to explicit `provider/model` and configured-alias hints
after `/new` or `/reset`. Unrecognized leading text stays in the prompt.

If `agents.defaults.modelPolicy.allow` is non-empty, it becomes the allowlist for `/model`, session overrides, and `--model`. Selecting a model outside that allowlist returns before any normal reply is generated. A per-agent `agents.entries.*.modelPolicy.allow` replaces the default policy for that agent.

An exact entry permits only that model. Configured defaults and automatic
fallbacks do not grant extra manual choices. Updated pickers use the same
policy as explicit model commands while retaining current-model controls.
Older clients can still show a forbidden choice; the server rejects its selection.
Resetting to Default clears the session pin
and keeps the existing automatic selection behavior.

```text
Model override "provider/model" is not allowed by agents.defaults.modelPolicy.allow.
Add "provider/model", "provider/*", or a narrower "provider/namespace/*" prefix to agents.defaults.modelPolicy.allow, or remove/empty the list to allow any model.
```

Fix it by adding the model or a provider wildcard to the named `modelPolicy.allow` key, removing/emptying that list, or picking a model from `/model list`. If the rejected command included a runtime override such as `/model openai/gpt-5.5 --runtime codex`, fix the allowlist first, then retry the same command.

For local/GGUF models, the allowlist needs the full provider-prefixed ref, for example `ollama/gemma4:26b` or `lmstudio/Gemma4-26b-a4-it-gguf` — check `openclaw models list --provider <provider>` for the exact string. Bare filenames or display names are not enough once the allowlist is active.

To limit providers without listing every model, use trailing prefix wildcard entries. A provider-wide `provider/*` matches every model under that provider. A narrower prefix such as `clawrouter/anthropic/*` matches only that namespace, and a model-name prefix such as `openai/gpt-*` matches only models whose IDs start with `gpt-`. Agent and role policies use the same wildcard grammar:

```json5
{
  agents: {
    defaults: {
      modelPolicy: {
        allow: ["openai/*", "vllm/*"],
      },
    },
  },
}
```

`/model`, `/models`, and model pickers then show the discovered catalog for those providers only, and new models can appear without editing the allowlist. Mix exact `provider/model` entries with `provider/*` entries to pull in one specific model from another provider.

Example allowlist with aliases and per-model settings:

```json5
{
  agents: {
    defaults: {
      model: { primary: "anthropic/claude-sonnet-4-6" },
      modelPolicy: {
        allow: ["anthropic/claude-sonnet-4-6", "anthropic/claude-opus-4-6"],
      },
      models: {
        "anthropic/claude-sonnet-4-6": { alias: "Sonnet" },
        "anthropic/claude-opus-4-6": { alias: "Opus" },
      },
    },
  },
}
```

<Accordion title="Edit the allowlist explicitly">
Set the complete list directly:

```bash
openclaw config set agents.defaults.modelPolicy.allow '["openai/gpt-5.4","anthropic/*"]' --strict-json
```

`openclaw models set`, provider setup, and `openclaw models aliases add` can add entries under `agents.defaults.models`, but they never change `modelPolicy.allow`. This keeps model metadata and aliases independent from override policy.

On a fresh installation, provider-added aliases and runtime settings remain metadata;
they do not create a one-model allowlist. Existing explicit model policies remain enforced.

### Choose the same model with different runtimes

Set `pickerRuntimes` on an exact model entry to offer additional runtime choices
in the Control UI. Each entry shows its harness label. When both OpenClaw and
Codex are configured for the same model, the Codex choice appends `codex` to its
name. A model with only one configured harness keeps its plain name. The
configured `agentRuntime` remains the default:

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

In **Settings → Models**, the **Model** and **Fallback model** menus show the
available harness choices. Choosing one saves it as the global default for that
specific model. Other models keep their own settings, and agent-specific
overrides still take precedence. Choosing a harness in chat changes only that session.

The Gateway keeps one underlying model and checks each additional runtime against
the current account, route, and enabled harness. A choice does not grant access,
change credentials, or rename the upstream model. Each runtime supplies its own
availability, reasoning controls, context window, and placement capabilities.
Additional choices must also support explicit session runtime selection; a
registered harness that cannot be selected explicitly remains disabled here.
ACP sessions keep their existing model controls; they cannot select a different
harness here.
Opening the picker acquires missing native inventories once per runtime while
preserving the configured default, then reuses current observations. Explicit
Refresh reacquires the requested inventories.
Session-scoped pickers evaluate model and runtime choices together after checking
session access, and recheck access before returning the catalog.

An agent can replace the inherited list through
`agents.entries.<id>.models["provider/model"].pickerRuntimes`; an empty array removes
the additional choices for that agent. Lists accept up to eight explicit runtime
IDs. Duplicate runtimes and the default runtime appear only once. Wildcard model
keys and `auto` or `default` runtime IDs are not supported here.
</Accordion>

## Choose a model for a session

In the Control UI chat model menu, search by model or provider name. Use the
arrow keys to move through results and Enter to select one. Escape clears the
search. Typing alone does not change the selected model.

Gateway `sessions.create` and `sessions.patch` resolve model aliases and
`modelPolicy.allow` in the target session's agent scope. An explicit per-agent
allowlist replaces the shared default, including `[]` to allow any model.
Policy permission does not supply provider credentials or guarantee that the
selected model is available to its runtime.

Before saving a model selection, these Gateway methods check that any required
embedded harness has an installed, activatable plugin. A missing or disabled
plugin rejects the change and preserves the previous session selection and
configured default. Install and enable the named harness plugin, restart the
Gateway, then select the model again. This check does not start the runtime or
verify provider credentials.

If an existing session's harness becomes unavailable, the failed turn reports
the owner plugin when known and its activation or loading blocker. Follow the error's
`openclaw doctor --fix` or `openclaw plugins inspect <id> --runtime --json`
guidance, fix the plugin, and restart the Gateway before retrying. Gateway
health checks remain independent of model execution. Use [Models status](/cli/models)
and [Doctor](/gateway/doctor) to diagnose the configured route.

Choose the model when you create a session whenever possible. The Control UI's
**New Chat** composer includes the model picker for this reason: a fresh session
gives the selected model a clean conversation boundary.

Changing the model for an established session is an advanced operation. The
session transcript remains available, but the next model may have a different
context window, prompt and tool behavior, or prompt-cache implementation. A
mid-session switch can therefore reduce continuity, require earlier compaction,
or lose prompt-cache reuse and increase latency or cost. For a planned model
change, prefer a new session. Use `/model` or the active-session model picker
when you intentionally want the existing transcript to continue with another
model.

Keep the thinking or reasoning level stable for the session when cache reuse
matters. On OpenAI, changing the reasoning effort changes the reusable request
state and can force the next turn to process the full conversation again. Other
providers may also include thinking configuration in their cache identity, so
changing only the thinking level can increase latency and input-token cost even
when the model itself stays the same.

Retained reasoning is model-bound on current Claude models. Moving a session
off Claude Fable 5.1 continues without Fable's earlier thinking, moving onto it
keeps the thinking of Opus 5, Sonnet 5, Opus 4.8, and Fable 5, and switching
away and back or changing `/think` invalidates the pre-switch Fable reasoning.
See [Anthropic](/providers/anthropic#tool-calls-and-retained-thinking).

<a id="model-in-chat" />

## `/model` in chat

`/model <model>` changes the current session. Use `-s` for only this session, `-a` to also update the agent's default, or `-g` to also update the shared global default. The long forms are `--session`, `--agent`, and `--global`. Configured-default writes require owner or admin authority.

Without a scope flag, selections change only the current session. `agents.defaults.modelSelectionScope` can explicitly opt into `"agent"` or `"global"` scope. Owner/admin authority alone never broadens an unscoped selection. Without owner/admin authority, bare commands remain session-only and explicit `-a` or `-g` requests are rejected.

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

- In text chat, `/model` shows the current selection. `/model list` (or `/models`) browses providers. `/models <provider>` lists model refs.
- Select with `/model <provider/model>` or `/model <alias>` (for example, `/model Opus` with the alias configured above). Numeric selections such as `/model 3` are not supported.
- On Discord, native `/model` and `/models` without arguments open an interactive picker. Choose a provider and model, then press **Submit**. Discord pickers follow the direct command behavior, including `modelSelectionScope`.
- On Telegram, `/model` offers a **Browse providers** button. `/model list` and `/models` open the provider menu directly. Tap a provider, then a model. Telegram callback selections always stay session-only.
- `/models add` is deprecated and returns a message instead of registering models from chat.
- **Current session:** `/model <model> -s` (or `--session`) changes only this session, regardless of `modelSelectionScope`. Neither configured default changes.
- **Agent default:** Owner/admin `/model <model> -a` (or `--agent`) selects the model for this session and requests an update for `agents.entries.<agent>.model`. It creates an explicit primary for that configured agent when needed and never falls through to the shared global default.
- **Global default:** Owner/admin `/model <model> -g` (or `--global`) changes this session and requests an update for the shared `agents.defaults.model` fallback. It does not overwrite other agents' explicit primaries or other sessions' model pins. New and existing unpinned sessions, and cron jobs that inherit this default, can use the changed model on their next run.
- Immutable configuration stays unchanged. Asynchronous write errors are logged without reverting the session selection. Explicit model and auth-profile pins survive `/new`, `/reset`, session rollover, compaction, and cooldown windows while valid.
- **Use the configured default:** `/model default -s` clears the current session model selection without writing configured defaults. A compatible auth-profile pin remains. An incompatible pin is cleared. Selecting the effective configured default by name also clears the session model pin, but agent/global scope still requests a write to that configured target. This does not restore an older configured default changed by a previous selection.
- **Runtime when switching models:** A model-only switch to another provider clears the previous session runtime pin and uses the new model's configured runtime. Within the same provider, a compatible pin stays in place; an incompatible pin is cleared. An explicitly requested incompatible runtime is still rejected without changing either selection. Use `/model <provider/model> --runtime <runtime> -s` to switch runtimes, or `--runtime default` to follow configured routing. Explicit runtime rows and **Default** in the Control UI still select or reset the runtime.
- If the agent is idle, a model change applies to the next run immediately. If a run is already active, the switch is queued for the next clean retry point. It can be queued for a later point, if tool activity or reply output already started.
- A user-selected `/model` ref is strict for that session: if it becomes unreachable, the reply fails visibly instead of silently falling back through `agents.defaults.model.fallbacks`. Configured defaults and cron job primaries still use fallback chains.
- If you select another model while a live switch is queued, the newer selection stays pending for the next safe retry opportunity.
- `/model status` is the detailed view: auth candidates per provider, and (when configured) the provider endpoint `baseUrl` plus `api` mode.
- `/status` and `session_status` report the selected credential source, including `models.json` for configured keys and `environment` for environment credentials. Custom providers sharing an endpoint keep their own credential selection; a different saved profile does not replace the selected source in status output.
- Model refs are parsed by splitting on the first `/`. Type `provider/model`. If the model ID itself contains `/` (OpenRouter-style), include the provider prefix, for example `/model openrouter/moonshotai/kimi-k2`. If you omit the provider, OpenClaw tries an alias match first. It then tries a unique configured-provider match for that exact unprefixed model id. It then tries the configured default provider, which is a deprecated fallback. If that provider no longer exposes the configured default model, OpenClaw uses the first configured provider and model instead. This avoids surfacing a stale removed-provider default.
- An alias cannot redirect an explicit registered or configured provider ref to another provider, including when the ref has an auth-profile suffix. A colliding alias remains usable with its own provider prefix. Slash-form aliases whose leading segment is a model namespace still work.
- When inferring a provider, exact model ID case takes precedence over case-insensitive matches within the same configuration scope. A case-insensitive match is used only when it identifies one provider. Per-agent model entries take precedence over global entries and configured provider catalogs.
- Provider IDs are normalized to lowercase. Model IDs follow the provider's normalization rules. Use the spelling advertised by the plugin.
- Configured primary models also accept `provider/alias`. The alias resolves within that provider before inference, while an exact model ID configured for that provider keeps its literal identity. An optional auth-profile suffix such as `@work` stays separate from the model identity.
- If a proxy model ID starts with the provider name, use the full `provider/model` ref to disambiguate it. For example, use `openai/openai/gpt-5.5` for the model ID `openai/gpt-5.5` under the `openai` provider. A shortened key from `openclaw models list` also works unless it selects a different exact configured ID.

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

`openclaw models` with no subcommand is a shortcut for `models status`. Automatically renewable OAuth accounts stay healthy despite access-token expiry. A finite refresh grant warns within 24 hours of its end and requires you to sign in again by the displayed date. OAuth accounts without automatic refresh and static tokens still use their access-token expiry. Permanent refresh failures report `refresh_failed` and require you to sign in again. Full flags, JSON shapes, and auth-profile subcommands: [Models CLI reference](/cli/models).

<AccordionGroup>
  <Accordion title="Scanning (OpenRouter free models)">
    `openclaw models scan` inspects OpenRouter's public free-model catalog and can check candidates for tool and image support live. The catalog itself is public, so metadata-only scans (`--no-probe`) need no key. Live checking and `--set-default`/`--set-image` require an OpenRouter API key (auth profile or `OPENROUTER_API_KEY`). Without one they are limited to metadata-only output.

    Results rank by: image support, then tool latency, then context size, then parameter count. In a TTY, checked results prompt an interactive fallback selection. Non-interactive mode needs `--yes` to accept defaults.

    A probed scan replaces `agents.defaults.model.fallbacks` even without `--set-default`; the flag additionally sets the primary. Use `--no-probe` to inspect candidates without writing config.

  </Accordion>
</AccordionGroup>

## Models registry (`models.json`)

When a saved catalog has a malformed model `cost` block, OpenClaw skips that model
and records a warning naming it. Other valid models in the same catalog remain
available. Normal loading leaves the saved catalog unchanged. For generated
provider catalogs in agent SQLite, `openclaw doctor --fix` completes missing
numeric cost rates with zero while preserving supplied rates and pricing metadata.
Null or non-numeric costs still require correction at the provider source and a
catalog refresh; correct authored `models.json` pricing directly. Other schema
errors and invalid model API or token limits still reject the affected catalog,
even on a model with malformed pricing.

Usage reports capture local pricing before rendering and keep those prices for
the operation. Gateway catalog publication updates the retained local source,
including an absent file. After editing `models.json` externally, restart the
Gateway to publish the new prices.

### Hosted catalog updates

OpenClaw can refresh the model metadata shipped by installed provider plugins
without waiting for a new OpenClaw release. The Gateway makes one background
JSON `GET` at startup and then checks at most every six hours. Changing
`models.catalogRefresh.url` or `models.catalogRefresh.enabled` on a running
Gateway checks the new source at once. The request sends no prompts,
credentials, model usage, or configuration payload beyond the normal HTTP user
agent and conditional cache headers.

On memory-constrained hosts, automatic checks wait while available memory is at
or below 20% of the process limit and retry after one minute. The current catalog
stays available; manual `openclaw models refresh` remains immediate.

The downloaded bundle is stored in the shared SQLite state database. The Gateway
prepares a new catalog generation in the background, including each agent's
provider model discovery, then publishes its model rows and prices together
without restarting. Picker reads keep using the current generation during
preparation; a failed or superseded preparation leaves it in place. A provider
whose discovery fails publishes with the new generation's built-in rows.
Admitted turns retain their captured model generation. If a newer catalog
supersedes an agent RPC's runtime preparation before acceptance, the request
returns a retryable `UNAVAILABLE` response without starting the turn. Retry the
request to prepare against the current runtime. Native model lookups can finish
for an admitted turn without replacing the newer shared catalog. Nested model
calls keep the admitted config, and each usage-estimation operation uses one
pricing context.

Catalog reads and refresh writes run through the shared-state worker. If a
background refresh fails, the Gateway records the error and keeps serving its
accepted catalog. The next scheduled check runs six hours later. To retry the
download immediately, stop the Gateway through its service owner, run
`openclaw models refresh`, then start it again.

Remote data can update or add models only for providers declared by installed
plugin manifests. It cannot supply API base URLs or request headers, and a
catalog published before the installed release's bundled catalog last changed
(its newest plugin manifest commit) is ignored. Hosted
metadata does not override a provider's account-discovery or model-admission
rules.

The Gateway owns catalog writes while it is running. `openclaw models refresh`
requires exclusive offline ownership and reports the saved download; the next
Gateway start loads compatible metadata. Without a running Gateway, local
catalog reads such as `openclaw models list` describe listed models with the
saved hosted metadata too. An explicit Gateway model-list refresh
triggers adoption after returning the current rows; it does not wait for adoption
or another agent's discovery. A corrupt saved bundle leaves the accepted
generation serving.

The hosted file is published from the public
[`openclaw/catalog`](https://github.com/openclaw/catalog) GitHub repository.
At publish time, it also hydrates model ids and metadata from models.dev for
providers whose owning plugin explicitly opts in with
[`modelCatalog.modelsDev`](/plugins/manifest/models#modelcatalog-reference). Each mapping
names the upstream provider once, rather than mapping individual models. There
is no central provider fallback. Manifest values remain authoritative, so
hydration only fills undefined metadata and never supplies transport settings
or prices. Costs still come from each provider's pricing policy. Only rows with
tool calling and text output are imported, and rows models.dev marks deprecated
or retired are skipped. If models.dev itself is unreachable or malformed,
publication fails and the last published artifact stays in place. A single
missing or renamed upstream provider only skips that provider's hydration; its
manifest rows still publish, so one provider cannot block catalog updates for
the rest. Hydration runs at publication time, not in the Gateway. Downloaded
metadata follows the shared catalog generation publication described above.
Its scheduled workflow checks OpenClaw's default-branch plugin manifests and
public pricing sources every four hours. Every catalog content change is
preserved as a public commit. Catalog v2 also lists each provider's matches from
the [curated recommended models list](/concepts/recommended-models). Provider-owned
policies select complete price schedules, including context tiers, without
mixing rates from different sources.
Declared native sources read the public Cerebras, Chutes, DeepInfra, OpenCode, and Venice
catalogs, so connected installations can receive advertised price changes without
a new OpenClaw release. When a valid native feed no longer supplies a model's
price, publication preserves the model metadata without an estimate. A missing
price alone does not retire the model or substitute another source's rate.
Explicit user costs still win. DeepInfra uses its agent projection for model
metadata and its native
`/models/list` feed for prices, including numeric discounts. Qualified schedules
that cannot be represented as unconditional token costs stay unknown. Models
remain available. See [DeepInfra price estimates](/providers/deepinfra#price-estimates).

For providers with a public model list that needs no API key (Chutes, DeepInfra,
Hugging Face, Kilo Gateway, Novita, NVIDIA, OpenCode Zen, OpenCode Go, and
Venice), publication also fetches that list. A published row the provider no
longer lists is marked `deprecated`, so pickers and recommended models drop it
while an exact configured reference still resolves. Ids are matched exactly,
except for Novita, whose list mixes letter case, so only a case-insensitive miss
counts. If a list is unreachable, malformed, or empty, that provider's rows
publish as authored.

With the Gateway stopped, run `openclaw models refresh` for an immediate metadata
and pricing check, or
disable every hosted catalog request with `models.catalogRefresh.enabled:
false`. When disabled, pricing stays at bundled and explicitly configured
values. A self-hosted mirror can be selected with an HTTPS
`models.catalogRefresh.url` (or localhost HTTP for testing). See
[configuration reference](/gateway/config-runtime#models).

Custom providers configured under `models.providers` are written into `models.json` under the agent directory (default `~/.openclaw/agents/<agentId>/agent/models.json`). Provider-plugin catalogs are stored separately as generated plugin-owned catalog shards and load automatically. This file is merged with config by default. Set `models.mode: "replace"` to use only your configured providers.

When OpenClaw writes `models.json` and the provider-plugin catalogs, it omits a
configured or discovered provider that the models registry cannot load. For
example, it omits a provider whose models have no `api` at provider or model
level when no provider plugin supplies one. The other providers still load.
OpenClaw logs one warning that names the provider and the missing field each
time these catalogs change. Set `models.providers.<id>.api` to load the
provider again. A provider that you added only to `models.json` stays in the
file. If the registry cannot load it, the registry reports the error for the
whole file until you fix that entry.

In the default `merge` mode, configured model rows are combined with eligible
provider discovery. They supply metadata and request overrides for matching
models; they do not limit discovery to the saved IDs. Older provider model
arrays can remain in your configuration without hiding newly advertised models.
Use `agents.defaults.modelPolicy.allow` or a per-agent policy to restrict model
selection, and `models.mode: "replace"` to keep a fully static configured catalog.

Generated plugin catalogs supply model inventory, not request credentials. Their
cached API keys, authentication modes, and request headers do not authorize model
requests. Use a current auth profile or authored request configuration instead.
Without a current configuration snapshot, the session SDK preserves authored
`models.json` keys and headers while merging generated metadata below authored rows.
With a current snapshot, the provider's current declaration owns request settings;
keys and headers left only in an older file do not regain authority.

Prepared catalogs compose static, generated, authored-file, and current configured
rows before resolving models. Explicit model routes win over captured routes, which
win over provider defaults. In replace mode, only current declarations enter the
catalog; manifest inventory and runtime fallback rows cannot add other models.

Provider aliases in `models.providers.*.models` resolve once before discovery.
If an alias and its exact destination are both configured, the destination row
owns the model fields; omitted fields are not copied from the alias row.
Catalog IDs from `models.json` and plugin discovery stay literal during refresh,
apart from built-in corrections for retired Google and Together model names.

<AccordionGroup>
  <Accordion title="models.json publication merge precedence">
    The file publication step uses these rules for matching provider IDs. They do
    not override current-configuration request authority in a prepared runtime:

    - A non-empty `baseUrl` already present in the agent `models.json` wins.
    - A non-empty `apiKey` in `models.json` wins only when that provider is not SecretRef-managed in the current config/auth-profile context.
    - SecretRef-managed `apiKey` values refresh from source markers instead of persisting resolved secrets: the env variable name for env refs, `secretref-managed` for file/exec/store refs.
    - SecretRef-managed header values refresh the same way, using `secretref-env:ENV_VAR_NAME` for env refs.
    - Empty or missing `apiKey`/`baseUrl` in `models.json` fall back to config `models.providers`.
    - Configured and discovered model lists are combined in merge mode. For matching rows, an explicit `input` wins. When the source row omits `input`, plugin discovery can fill that capability metadata.
    - Other provider fields refresh from config and normalized catalog data.

  </Accordion>
</AccordionGroup>

Marker persistence is source-authoritative. OpenClaw writes markers from the active source config snapshot (pre-resolution), not from resolved runtime secret values. It does this whenever it regenerates `models.json`, including command-driven paths like `openclaw agent`.

## Related

- [Agent runtimes](/concepts/agent-runtimes) — OpenClaw, Codex, and other agent loop runtimes
- [Configuration reference](/gateway/config-agents#agent-defaults) — model config keys
- [Image generation](/tools/image-generation) — image model configuration
- [Model failover](/concepts/model-failover) — fallback chains
- [Model providers](/concepts/model-providers) — provider routing and auth
- [Models CLI reference](/cli/models) — full command and flag reference
- [Music generation](/tools/music-generation) — music model configuration
- [Recommended models](/concepts/recommended-models) — curated list rules and publication
- [Video generation](/tools/video-generation) — video model configuration
- [`openclaw infer`](/cli/infer) — infer-first CLI for provider-backed model, media, and embedding workflows
