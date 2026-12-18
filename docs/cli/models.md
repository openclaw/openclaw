---
summary: "CLI reference for `openclaw models` (status/list/set/scan, aliases, fallbacks, shared auth, personal accounts)"
read_when:
  - You want to change default models or view provider auth status
  - You want to scan available models/providers and debug auth profiles
  - You want to sign in to or select a personal model account on a shared Gateway
title: "Models"
---

# `openclaw models`

Model discovery, scanning, and configuration (default model, fallbacks, auth profiles).

Related:

- Providers + models: [Models](/providers/models)
- Model selection concepts + `/models` slash command: [Models concept](/concepts/models)
- Provider auth setup: [Getting started](/start/getting-started)

## Common commands

```bash
openclaw models --json
openclaw models status
openclaw models list
openclaw models refresh
openclaw models set <model-or-alias>
openclaw models set-image <model-or-alias>
openclaw models scan
```

`status`, `list`, and `auth` subcommands accept `--agent <id>` to target a configured agent. Without it, model inspection uses `agents.defaults.systemAgent.agentId` when configured, otherwise the sole configured agent. Auth mutations require `--agent <id>` when multiple agents are configured.

For `models status`, `OPENCLAW_AGENT_DIR` overrides the inspected auth directory when `--agent` is omitted. A matching configured `agentDir` retains that agent's ownership during credential refresh. An explicit `--agent <id>` takes precedence over the environment override.

`set`, `set-image`, `scan`, `refresh`, `aliases`, and `fallbacks`/`image-fallbacks` `add`, `remove`, `clear`, and `list` operate on global defaults and reject `--agent`.

Listing aliases, text fallbacks, or image fallbacks reads the local config without resolving model provider credentials. These commands still require valid config.

`models set`, `models set-image`, `models aliases add`, `models fallbacks add`, and `models image-fallbacks add` require a known provider: an installed plugin declaration, a runtime provider alias, or a `models.providers` entry. An unknown provider exits nonzero without changing config. If the plugin inventory is unavailable or no runtime providers are loaded, the commands save with a warning.

`models set` and `models set-image` also warn when a known provider's model is absent from the local catalog; new and self-hosted models may not be cataloged yet. Alias and fallback additions do not check the catalog. [`openclaw config set`](/cli/config#values) on `agents.defaults.model` rejects a model reference it cannot resolve instead of warning; it does not validate `agents.defaults.imageModel`. `openclaw doctor --json` reports configured unknown providers; add `--severity-min info` to also see active models that the local catalog cannot confirm.

Default-model, alias, and fallback changes resolve provider-owned model aliases. Stored settings for entries that resolve to the selected model move to its full key; existing settings at that key take precedence. Adding an alias replaces the model's previous alias. If config changes while the command runs, it rejects the write; rerun it.

An explicit `provider/model` that matches a configured provider model keeps its literal identity, even when another model has a colliding alias. Bare aliases and noncolliding `provider/alias` selections still resolve normally.

### Status

Bare `openclaw models` is equivalent to `openclaw models status`.
`openclaw models --json` returns the same object as `openclaw models status --json`.

`openclaw models status` shows the resolved default/fallbacks plus an auth overview. Active profile cooldowns appear under **Unavailable auth profiles** with the stored reason and recovery action; JSON output exposes the same data in `auth.unusableProfiles`. For plugin-owned agent runtimes such as Codex, status also checks whether the owning plugin is enabled and passed startup payload verification. A route with valid credentials but an unavailable runtime reports `status: unavailable` instead of `usable`; JSON output includes separate `authStatus`, `runtimeStatus`, and bounded runtime diagnostics. The OAuth/API-key section also shows usage windows and quota snapshots for Anthropic, GitHub Copilot, MiniMax, OpenAI, SuperGrok via xAI OAuth, Xiaomi, and z.ai when snapshots are available. Usage auth comes from provider hooks, or else matching OAuth/API-key credentials from auth profiles, env, or config.

Use an explicit agent when diagnosing that agent's selection:

```bash
openclaw models list --agent <agentId>
openclaw models status --agent <agentId>
openclaw models status --agent <agentId> --json --check
```

The list shows model inventory. Status explains the configured default, fallbacks,
and authentication for their routes. It does not inspect a chat session's model
override; use [`/model status`](/concepts/models#model-in-chat) in that session.

For agents with `runtime.type: "acp"`, status and auth checks inspect the native
default and native fallback policy. The agent's `model.primary` selects its ACP
harness and is not a model candidate for the native check. Use ACP session controls to inspect
or change the external harness model.

#### Read status correctly

These sections answer different questions:

| Output                                           | Meaning                                                                                   |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| **Auth overview** / `auth.providers`             | Credential sources found in the environment, provider config, or auth store.              |
| **OAuth/token status** / `auth.oauth`            | Stored profile health and expiry. The JSON object also includes API-key profiles.         |
| **Model route issues** / `auth.modelRouteIssues` | Incompatible routes, missing route credentials, or readiness that could not be confirmed. |
| **Runtime auth** / `auth.runtimeAuthRoutes`      | Authentication and runtime availability for routes that use a separate agent runtime.     |

Automatically renewable OAuth accounts stay healthy even when their access tokens expire. If the provider supplies a refresh-grant expiry, status warns within 24 hours of that date and reports `expired` when the grant ends. Sign in again by the displayed date. OAuth accounts without automatic refresh and static tokens still use their access-token expiry.

If refresh fails and requires a new sign-in, **OAuth/token status** tells you to sign in again. The JSON profile reports `refresh_failed` and omits the expiry time.

A stored profile or `static` health entry does not prove that its credential works now. A `file` or `exec` SecretRef can appear in the overview while its route is `indeterminate`: readiness could not be confirmed, not that the provider rejected it. Check the route diagnostic and secret source before replacing credentials.

Status without `--probe` makes no model calls, though it can resolve targeted config secrets and inspect provider-owned auth state. Use `--probe` only when you intend to make live requests.

With `--check`, exit codes are:

- `0`: no configured-route auth or runtime issue was found, and no selected credential is expiring. This does not prove that a model request will succeed.
- `1`: a route has missing or expired auth, an incompatible route, an unavailable runtime, or indeterminate readiness.
- `2`: a selected credential is expiring, with no condition that requires exit code `1`.

Command failures, such as an unresolvable config secret, also exit nonzero; in JSON mode they can return an error instead of the status object, so check the exit code.

`marker(<value>)` labels, such as `secretref-managed` or an environment variable name, describe the credential source, not the secret.

Options:

| Flag                      | Effect                                                                                                        |
| ------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `--json`                  | JSON output; auth-profile, provider, and startup diagnostics go to stderr so stdout stays pipeable into `jq`. |
| `--plain`                 | Plain text output.                                                                                            |
| `--check`                 | Return the auth/runtime check exit code described above, including `1` for indeterminate readiness.           |
| `--probe`                 | Live check of configured auth profiles. Real requests; may consume tokens and trigger rate limits.            |
| `--probe-provider <name>` | Check one provider only.                                                                                      |
| `--probe-profile <id>`    | Check specific auth profile ids (repeat or comma-separated).                                                  |
| `--probe-timeout <ms>`    | Per-check timeout.                                                                                            |
| `--probe-concurrency <n>` | Concurrent checks.                                                                                            |
| `--probe-max-tokens <n>`  | Optional output-token cap per check (best effort). Unset sends no cap, like chat.                             |
| `--agent <id>`            | Configured agent id; overrides `OPENCLAW_AGENT_DIR`.                                                          |

`--probe` refuses while a Gateway is running; stop it with `openclaw gateway stop` first. To check one saved Anthropic OAuth account without stopping the Gateway, name its profile:

```bash
openclaw gateway call models.probe --params '{"agentId":"main","provider":"anthropic","profileId":"anthropic:work"}'
```

This checks the configured model once, even during a temporary rate limit. Success clears the cooldown for that account and model only; failure leaves it. Shared limits, billing blocks, and disabled accounts are not retried early. A provider-wide check does not request early recovery.

`--probe-timeout` requires a positive number; `--probe-concurrency` and `--probe-max-tokens` require positive integers. Omit `--probe-timeout` and `--probe-concurrency` to use their defaults (`8000` and `2`). Omit `--probe-max-tokens` to send no cap: reasoning models can spend a small cap on thinking and return no visible reply, which the check reports as `format`. Explicitly empty values are rejected.

Check rows can come from auth profiles, env credentials, or `models.json`. Check status buckets: `ok`, `skipped`, `auth`, `rate_limit`, `billing`, `timeout`, `format`, `unknown`, `no_model`.

Profiles explicitly bound to another media server are **Not checked** (`skipped`), not failed or verified. This applies to both CLI checks and **Test access** in Models. Provider bindings, the selected agent’s chat profile pins to the checked endpoint, and shared chat/media endpoints keep their normal checks. See [Check target resolution](/auth-credential-semantics#probe-target-resolution).

Each check sends one prompt-only request without creating an agent session. Reported latency is the request round-trip; checks that fail before sending have no latency.

Check detail/reason codes to expect when a check never reaches a model call:

- `excluded_by_auth_order`: a stored profile exists, but explicit `auth.order.<provider>` omitted it, so the check reports the exclusion instead of trying it.
- `missing_credential`, `invalid_expires`, `expired`, `unresolved_ref`: profile is present but not eligible or resolvable.
- `refresh_failed`: an OAuth refresh failed in a way OpenClaw cannot safely retry. Sign in again (Control UI **Models** → **Sign in again** on the account, or `openclaw models auth login --provider <id>`).
- `ineligible_profile`: profile is incompatible with provider config for another reason.
- `no_model`: provider auth exists, but OpenClaw could not resolve a model candidate that can be tested for that provider.
- `media_endpoint`: the profile is bound to another server, not this check’s endpoint, so no chat check is sent.

To confirm an agent has a usable `openai` OAuth profile for `openai/*` through the native Codex runtime, run `openclaw models status`, `openclaw models auth list --provider openai`, and `openclaw config get agents.defaults.model --json`. See [OpenAI provider setup](/providers/openai/setup#check-and-recover-codex-oauth-routing).

### List

`openclaw models list` returns published model inventory without waiting for provider discovery or rewriting `models.json`, including with `--all` and `--provider <id>`.

```bash
openclaw models list --agent <agentId>
openclaw models list --agent <agentId> --provider <providerId> --json
openclaw models list --agent <agentId> --refresh
```

Options: `--all` (full published catalog), `--refresh` (provider discovery), `--local` (local endpoints), `--provider <id>`, `--agent <id>`, `--json`, and `--plain`. A provider filter reads the full published inventory for that provider, so it does not require `--all`.

When a local Gateway is running, or a remote Gateway is selected by configuration or environment, the command reads that Gateway's catalog using the Gateway's config and auth; `--agent` selects an agent on that Gateway. The Gateway must advertise `published-model-catalog`; if it does not, update or restart it. Connection, authorization, and capability errors are reported directly and do not fall back to a local list.

Without a reachable Gateway, the command says it is showing the local cached catalog and starts model discovery only with `--refresh`. Local refresh uses the configured managed proxy.

When a provider's saved inventory expires, the Gateway returns saved rows and refreshes that provider in the background; a later request shows new models. Failed refreshes keep saved rows; use `--refresh` to retry. A failed `--refresh` warns and shows available rows; a successful empty result stays empty. If the catalog is not ready, retry after Gateway startup or the current refresh finishes.

Shared model-list HTTP requests honor `models.providers.<id>.timeoutSeconds`, within the overall catalog deadline.

For a newly listed model in local agent runs, run `openclaw models list --refresh --provider <id>` before `openclaw agent --local --model <id>/<model> --message "Hello"`. An unknown model error tells you to refresh the provider's model list.

#### Discovery diagnostics

Diagnostics go to stderr in every output mode, so JSON and plain stdout stay machine-readable. Plain stdout is one model key per line.

- **Refresh warning**: timeouts and other discovery failures. Chat model menus, the Control UI, and `models list` show it.
- **Missing configured model**: Ollama, LM Studio, and OpenAI-compatible discovery can flag a configured model ID the server did not list. Pull or download the model on that server, or fix its configured name, then run `openclaw models list --refresh`. `models status` and Doctor's `core/doctor/model-references` check show the same warning from the running Gateway. Editing configured model references recomputes these warnings on hot reload, without a restart or refresh. These warnings do not change availability, config validity, or selection. Offline or undiscovered servers produce no warning; with the Gateway stopped, use `models list --refresh`.
- **Catalog auth rejected**: names the provider and, when available, profile ID. Open **Models** in the Control UI to check sign-in, then run `openclaw models list --refresh`. This alone does not prove model requests will fail. `models status` reports rejected or unavailable discovery on stderr; Doctor reports rejected discovery as a warning and unavailable discovery as info.
- **Unavailable**: does not prove the server is stopped. Check the selected Gateway's provider credentials and base URL. Local-catalog diagnostics can name the configured endpoint, with URL credentials, query strings, and fragments removed.

JSON output includes `providerOutcomes` when published: `provider`, optional `profileId`, and `status` (`ready`, `auth-rejected`, or `unavailable`). Successful outcomes may include advisory `unlistedConfiguredModelIds`. These cover the whole catalog, independent of `--provider` and `--local`, and never include provider error bodies or credentials.

Notes:

- The `Auth` column uses prepared credential and runtime evidence. A separate API key does not prove a native CLI login. Unknown readiness stays unknown, and catalog metadata does not prove that a model request will succeed. See [Read status correctly](/cli/models#read-status-correctly).
- A provider-level `models.providers.<id>.baseUrl` outside the plugin’s declared native endpoints excludes its implicit catalog rows, including cached discovery. Add the models supported by your proxy to `models.providers.<id>.models`; explicitly authored rows, names, defaults, and aliases remain intact. A model-level URL override alone does not exclude the provider catalog.
- Static catalog rows can remain visible without authentication. Listing them does not grant permission to select a restricted model or change `modelPolicy.allow`.
- In merge mode, refreshing generated catalogs preserves manual root models.
- For plugins with `activation.onStartup: false`, a provider contributes implicit catalog rows only with current profile, environment, or provider-config auth. Credentials kept only inside a generated catalog do not count. Explicit model declarations remain visible.
- `Ctx` shows `contextTokens/contextWindow` when a runtime cap differs from the native context window. JSON retains `contextTokens` when provided.
- `Input` and `Ctx` use the selected physical route plus explicit configured logical overrides. Unresolved route metadata stays unknown instead of borrowing another route's capabilities.
- Configured model IDs keep case: `Reader` and `reader` are distinct. Provider-owned aliases still apply, and configured aliases stay in table tags and JSON output.
- `--provider` takes a provider ID, such as `moonshot`, rather than a picker label such as `Moonshot AI`.
- Unknown provider IDs fail with a non-zero exit and name the rejected provider. Run `openclaw models list --all` to list models and their provider IDs.
- Model refs split on the first `/`. Include the provider prefix when the model ID contains `/`, for example `openrouter/moonshotai/kimi-k2`.

Provider discovery through `models list --refresh` is separate from the hosted
metadata download performed by `models refresh`, described below. See the
[Gateway catalog request](/gateway/protocol/operator-methods#models-list-views)
for the wire controls.

### Refresh the hosted catalog

`openclaw models refresh [--json]` downloads the hosted metadata catalog. It does
not sign in to providers or test credentials, and rejects `--agent` because the
catalog is global.

Stop the local Gateway first; the command refuses while it runs. The next Gateway
start and local `models list` load the new metadata. A running Gateway does its own
scheduled refreshes. If `models.catalogRefresh.enabled` is `false`, the command
reports that refresh is disabled.

See [Hosted catalog updates](/concepts/models#hosted-catalog-updates) for the
update lifecycle. The public change history is in
[`openclaw/catalog`](https://github.com/openclaw/catalog).

### Set default / image model

```bash
openclaw models set <model-or-alias>
openclaw models set-image <model-or-alias>
```

`set` writes `agents.defaults.model.primary`; `set-image` writes `agents.defaults.imageModel.primary`. Both accept `provider/model` or a configured alias. `set` also repairs Codex/Copilot runtime plugin installs when the newly selected model needs one; `set-image` does not. Neither command accepts `--agent`; they always write agent defaults.

If you omit the provider when selecting a model, OpenClaw tries a configured alias,
then a unique configured-provider match for that exact model ID, and finally the
configured default provider with a deprecation warning. If that provider no longer
exposes the configured default, the first configured provider/model is used.

### Scan

`models scan` reads OpenRouter's public `:free` catalog and ranks candidates for fallback use. The catalog itself is public, so metadata-only scans do not need an OpenRouter key.

By default OpenClaw tries to check tool and image support with live model calls. If no OpenRouter key is configured, the command falls back to metadata-only output and explains that `:free` models still require `OPENROUTER_API_KEY` for checks and inference.

Options:

- `--no-probe` (metadata only; no config/secrets lookup)
- `--min-params <b>`
- `--max-age-days <days>`
- `--provider <name>`
- `--max-candidates <n>`
- `--timeout <ms>` (catalog request and per-check timeout)
- `--concurrency <n>`
- `--yes`
- `--no-input`
- `--set-default`
- `--set-image`
- `--json`

Numeric scan options reject empty and whitespace-only values. Omit a flag to retain its default behavior.

A probed scan writes config, even without `--set-default`. It replaces `agents.defaults.model.fallbacks` with the selected models, replaces `agents.defaults.imageModel.fallbacks` when image-capable models are selected, and adds the selected models to `agents.defaults.models`. `--set-default` and `--set-image` additionally set the matching primary. `--json` still writes. Use `--no-probe` to inspect candidates without changing config.

`--set-default` and `--set-image` require live checks; metadata-only scan results are informational and are not applied to config.

## Aliases

```bash
openclaw models aliases list [--json] [--plain]
openclaw models aliases add <alias> <model-or-alias>
openclaw models aliases remove <alias>
```

Aliases are stored per model entry as `agents.defaults.models.<key>.alias`. `add` resolves `<model-or-alias>` to a full provider/model key first, so aliasing an alias repoints it rather than chaining.
Adding an alias does not change `agents.defaults.modelPolicy.allow` or restrict model overrides.

## Fallbacks

```bash
openclaw models fallbacks list [--json] [--plain]
openclaw models fallbacks add <model-or-alias>
openclaw models fallbacks remove <model-or-alias>
openclaw models fallbacks clear
```

Manages `agents.defaults.model.fallbacks`. `openclaw models image-fallbacks list|add|remove|clear` manages the parallel `agents.defaults.imageModel.fallbacks` list with the same subcommand shape.

## Personal model accounts

Use `models accounts` for accounts owned by your signed-in person on the selected Gateway. The CLI and **Settings → Profile → Connected accounts** use the same Gateway account store, including when the server is shared.

| Scope          | Command                                            | Where the credential belongs                                        |
| -------------- | -------------------------------------------------- | ------------------------------------------------------------------- |
| Personal       | `models accounts login [provider]`                 | Your verified profile on the selected Gateway, which may be remote. |
| System / agent | `models auth login --provider <id> [--agent <id>]` | The OpenClaw installation on the machine running the command.       |

To configure system/agent credentials for a remote server, run `models auth` on that server with its OpenClaw state/config. Configuring a remote Gateway URL on your laptop does not make `models auth` write to the server.

```bash
openclaw models accounts list
openclaw models accounts login
openclaw models accounts login anthropic --method api-key
openclaw models accounts login openai --method oauth
openclaw models accounts login xai --method api-key
openclaw models accounts use <account-id>
openclaw models accounts clear-default <provider>
```

Every account command shows **Gateway**, **Person**, and **Scope: Personal** before accessing accounts or asking for provider credentials. This context goes to stderr so `--json` output stays pipeable. The person is the Gateway's saved, verified profile, not your operating-system username or an unsaved display-name edit.

Gateway access and provider sign-in are separate. Accounts belong to the profile the Gateway assigns to this connection. CLI connections are not assigned the Control UI's **Owner** profile automatically, so the personal-account CLI needs an identity-bearing endpoint even when the local Control UI shows **Owner**.

On a shared server, use an identity-bearing WebSocket endpoint such as [Tailscale Serve](/gateway/tailscale#tailscale-identity-headers-serve-only) or a [trusted proxy](/gateway/trusted-proxy-auth). Device pairing grants device access, not a person's identity. Shared Gateway token/password credentials take precedence over Tailscale identity. A browser sign-in does not transfer to the CLI. For an identity-aware edge, follow [remote edge authentication](/gateway/remote#gateway-behind-an-identity-aware-proxy).

If no person is identified, the command stops before provider sign-in and explains how to use an identity-bearing endpoint. These commands do not accept `--agent` or an owner id, and do not modify local shared auth stores or model config. `openclaw connect` enrolls a node; it is not a personal-account login.

`list` needs `operator.read` and returns one page of at most 50 saved accounts: id, provider, friendly label, auth type, and whether each is the new-session default. It never returns credentials. Use `--json` for structured output and `list --cursor <nextCursor>` for the next page.

`login`, `use`, and `clear-default` need `operator.write`. `login` requires an interactive terminal and offers the same provider and sign-in methods as **Add account** in the Control UI. Omit the provider to choose from the Gateway's catalog; use `--method <id>` to select a method directly. The catalog includes only methods enabled for personal accounts by their provider plugin, not every system/agent setup method.

Anthropic uses an API key for personal setup, not a Claude subscription token. OpenAI offers API key, Codex login (device code), and Sign in with ChatGPT methods; Grok (`xai`) offers API key and device sign-in. Credentials and authorization codes go into protected inputs, never command arguments or chat. Keep the command running until it reports a result; Ctrl-C cancels the sign-in attempt, and a closed connection needs a fresh attempt. Saving an account does not prove that a model request will succeed.

`use` selects an already-saved account for new sessions without signing in again. `clear-default` removes only the personal default for that provider: it keeps saved credentials and existing session selections. Neither operation revokes provider access. See [Per-person model accounts](/concepts/multi-user#per-person-model-accounts) for collaborator, fork, and failover behavior.

All account subcommands accept `--url <url>`, `--port <port>`, `--token-file <path>`, `--password-file <path>`, `--timeout <ms>` (default `30000`), and `--json`. The token/password files authenticate the **Gateway**, not the provider, and do not establish a personal identity. An explicit `--url` does not receive configured shared credentials, so it can target an identity-bearing endpoint without a shared token. Flags may precede or follow the leaf command:

```bash
openclaw models accounts --timeout 45000 list --json
openclaw models accounts list --timeout 45000 --json
```

## Auth profiles

`models auth list` escapes control characters in terminal output. Its `--json` output preserves the original field values.

These commands manage **System / agent** credentials, not personal Gateway accounts. On a shared Gateway, `models auth login` shows the selected agent and that it is operating on the machine running OpenClaw before provider sign-in. A Gateway counts as shared when it has two or more people's profiles, uses `gateway.auth.mode: "trusted-proxy"`, sets `gateway.roles` or `gateway.auth.identityScopes`, or runs with `gateway.mode: "remote"`. Otherwise the note is omitted, including for several agents or provider credentials that belong to one person, and on a Tailscale Serve Gateway until a second person connects.

```bash
openclaw models auth add
openclaw models auth list [--provider <id>] [--json]
openclaw models auth login --provider <id> [--agent <agentId>]
openclaw models auth login --provider openai --profile-id openai:work
openclaw models auth login-github-copilot
openclaw models auth activate <profileId> [--agent <id>]
openclaw models auth logout <profileId> [--yes]
openclaw models auth paste-api-key --provider <id>
openclaw models auth setup-token --provider <id>
openclaw models auth paste-token --provider <id>
openclaw models auth order get --provider <id>
openclaw models auth order set --provider <id> <profileIds...>
openclaw models auth order clear --provider <id>
```

`models auth add` is the interactive auth helper. It can launch a provider auth flow (OAuth/API key) or guide you into manual token paste, depending on the provider you choose.

`models auth list` lists saved auth profiles for the selected agent without printing token, API-key, or OAuth secret material. Active cooldowns, disables, and subscription blocks show their reason and recovery action; subscription blocks also show source, expiry, and whether they cover the whole profile or one model. Legacy Gemini CLI OAuth cooldowns point to Gemini API key setup. Use `--provider <id>` to filter to one provider, such as `openai`, and `--json` for scripting.

`models auth login` runs a provider plugin's auth flow (OAuth/API key). Use `openclaw plugins list` to see which providers are installed. `login` accepts `--profile-id <id>` for providers that support named profiles during login (use this to keep multiple logins for the same provider separate), `--method <id>` to pick a specific auth method, `--device-code` to pick the provider's device-code sign-in (method `device-code`, or the declared device-code sign-in such as OpenAI Codex login or xAI OAuth), `--set-default` to apply the provider's recommended default model, and `--force` to remove existing profiles for that provider first (use when a cached OAuth profile is stuck or you want to switch accounts).

Saving credentials for a provider makes its models visible. When a model restriction (`modelPolicy.allow`) hides every model of that provider, OpenClaw adds `<provider>/*` to the restriction that governs the agent and reports "Added `<provider>/*` to allowed models." A restriction that already names some of the provider's models stays unchanged, as does a config with no restriction. `login`, `paste-api-key`, `paste-token`, private-chat login, and the Control UI follow the same rule; provider plugin setup defaults cannot change restrictions. Offline changes apply when the Gateway next starts.

Without `--set-default`, login keeps the current default. For the main agent, `--force` clears the provider's shared credentials and main-agent overrides; for another agent it clears only that agent's profiles. If the auth store is busy, close other OpenClaw commands using the same state directory and retry; SQLite lock diagnostics can name the shared state database or an agent database.

`models auth activate <profileId>` tests a saved sign-in and selects its verified model and account for the chosen agent. Use the exact command printed after unattended replacement setup, or find the saved id with `models auth list --json`. This command confirms activation without another prompt; a failed test leaves the current connection unchanged.

`models auth logout <profileId>` removes one saved auth profile from the selected agent auth store. Use the profile id shown by `models auth list`. It also removes the profile from `auth.profiles`, every `auth.order` list (deleting an `auth.order.<provider>` entry that would become empty), and generated model catalog caches. It prompts on a TTY; pass `--yes` for scripts and agents. Model defaults and connection settings stay unchanged. Logout refuses when the profile is not in the store. Catalog cleanup cannot find cached credentials of profiles an older version already removed. If cleanup fails, logout restores the credential and its config references so you can rerun the same command; the error says whether restoration completed.

`models auth login-github-copilot` is a shortcut for `models auth login --provider github-copilot --method device` (GitHub device flow); it accepts `--yes` to overwrite an existing profile without prompting.

Use either `openclaw models auth --agent <id> <subcommand>` or `openclaw models auth <subcommand> --agent <id>` to target a specific configured agent store. Both forms are supported by `add`, `list`, `login`, `activate`, `logout`, `paste-api-key`, `setup-token`, `paste-token`, `login-github-copilot`, and `order get`/`set`/`clear`.

For OpenAI models, `--provider openai` defaults to ChatGPT/Codex account login. Use `--method api-key` to add an OpenAI API-key profile, usually as a backup for Codex subscription limits. Run `openclaw doctor --fix` to migrate legacy OpenAI Codex profile state to `openai`.

See [OpenAI authentication](/providers/openai/authentication) to compare Codex
OAuth, device code, API keys, and Sign in with ChatGPT (`--method siwc`),
including model access, hosted plugins, and shared versus personal setup.

Examples:

```bash
openclaw models auth login --provider openai --set-default
openclaw models auth login --provider openai --method api-key
openclaw models auth paste-api-key --provider openai
openclaw models auth list --provider openai
openclaw models auth logout openai:manual --yes
```

### Running Gateway

`models auth paste-api-key`, `models auth login`, and `models auth login-github-copilot` work while the local Gateway runs: the CLI sends the request to that Gateway, which saves the credential and refreshes its model catalog without a restart. `login` renders the Gateway's wizard in your terminal, including browser URLs, device codes, and protected inputs. `--provider`, `--method`, `--device-code`, `--agent`, and (for `paste-api-key`) `--profile-id` work as offline. Omit the provider or method to choose from a menu that reads the local configuration, including `plugins.load.paths`, and honors plugin disablement and allowlists. Type to filter; if `--provider` and `--method` identify one flow, the menu is skipped. An unavailable or ambiguous method is not replaced with a different login.

Online `login` refuses `--profile-id`, `--force`, `--set-default`, and Copilot `--yes`; stop the Gateway to use them. The current default model stays unchanged. Plugin methods that need local CLI imports or are not credential-only sign-in stay offline. Ctrl-C cancels the wizard. An OAuth loopback callback runs on the Gateway host. A Gateway too old to support these writes receives no request: update and restart it, or stop it and retry offline.

Replacing a saved API key here or in **Settings → Models → Set API key** clears that profile's cooldown and failure counters. Other profiles and usage history are kept.

`models auth list` and `models auth order get` read from the running Gateway; without one they read the local store. Other `models auth` commands, including `paste-token`, need the Gateway stopped.

The CLI never writes around a running Gateway or retries a failed Gateway write locally. If Gateway authentication fails, set `OPENCLAW_GATEWAY_TOKEN` or `OPENCLAW_GATEWAY_PASSWORD` in the CLI environment and retry; device pairing does not substitute. A loopback Gateway with `gateway.auth.mode: "none"` needs neither. If a write outcome is unknown, check the Models page before retrying. The Control UI **Models** page offers the same online sign-in flows.

### Replace an API key

A saved profile wins over an environment variable for the same provider (see
[which credential a request uses](/auth-credential-semantics#which-credential-a-request-uses)).
To rotate a key, update the saved profile in place. The Gateway can keep running.

```bash
# 1. Find the profile that holds the key. With the Gateway running, the output
#    also notes an environment key that the profile hides.
openclaw models auth list --provider openrouter

# 2. Replace that profile's key. The command prompts for the key.
openclaw models auth paste-api-key --provider openrouter --profile-id openrouter:default

# 3. Prove it with one real request through that provider.
openclaw agent --agent <agentId> --model openrouter/<model> -m "Reply with exactly: KEY-OK"
```

In automation, pipe the key on stdin to step 2 instead of passing it as an argument.
Do not put the new key in `env.vars` or an environment variable while a saved
profile exists, because the saved profile keeps winning. Do not edit config or state
files by hand. To use the environment key instead, stop the Gateway and remove the
saved profile with `openclaw models auth logout <profileId> --yes`.

Notes:

- `paste-api-key` accepts API keys generated elsewhere, prompts for the key value, and uses the same credential writer as the Models page. It updates the configured profile or the active saved key, or creates `<provider>:manual` when neither exists. Use `--profile-id` to update a named profile or add a backup without changing the active connection. In automation, pipe the key on stdin, for example `printf "%s\n" "$OPENAI_API_KEY" | openclaw models auth paste-api-key --provider openai`.
- `setup-token` and `paste-token` remain generic token commands for providers that expose token auth methods.
- `setup-token` requires an interactive TTY and runs the provider's token-auth method (defaulting to that provider's `setup-token` method when it exposes one).
- `paste-token` requires `--provider`, prompts for the token value by default, and writes it to the default profile id `<provider>:manual` unless you pass `--profile-id`. In automation, pipe the token on stdin instead of passing it as an argument so provider credentials do not appear in shell history or process lists.
- Piped tokens and API keys must be valid UTF-8. Malformed input fails before changing the saved credential or configuration.
- `paste-token --expires-in <duration>` stores an absolute token expiry from a relative duration such as `365d` or `12h`.
- For `openai`, OpenAI API keys and ChatGPT/OAuth token material are different auth shapes. Use `paste-api-key` for `sk-...` OpenAI API keys and `paste-token` only for token auth material.
- Anthropic: `setup-token`/`paste-token` are supported OpenClaw auth paths for `anthropic`, but OpenClaw prefers reusing the Claude CLI (`claude -p`) on the host when it is available.
- `auth order get/set/clear` manages a per-agent auth profile order override for one provider in the SQLite auth store, separate from the `auth.order.<provider>` config key. `set` takes one or more profile ids in priority order. The stored order takes precedence over config for profile selection and CLI runtime routing. `clear` removes only the selected agent's override and reports the effective order, including any inherited shared order. Without an inherited order, selection falls back to config/round-robin ordering.

## Related

- [CLI reference](/cli)
- [Model selection](/concepts/model-providers)
- [Model failover](/concepts/model-failover)
- [`openclaw promos`](/cli/promos) — list and claim promotional model offers
