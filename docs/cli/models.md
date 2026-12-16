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

`models set`, `models set-image`, `models aliases add`, `models fallbacks add`, and `models image-fallbacks add` require a known provider: an installed plugin declaration, a prepared runtime provider alias, or a `models.providers` entry. An unknown provider exits nonzero without changing config. If the plugin inventory is unavailable or the retained runtime generation has no providers loaded, the commands save with a warning because provider ownership cannot be verified.

`models set` and `models set-image` also warn when a known provider's model is absent from the local catalog; newly released and self-hosted models may not be cataloged yet. Alias and fallback additions do not check catalog membership. Writing `agents.defaults.model` with [`openclaw config set`](/cli/config#values) is stricter than `models set`: it rejects a model reference it cannot resolve instead of warning. That check is text-model only; `config set` does not validate `agents.defaults.imageModel` at all, so it is not the stricter path for the `set-image` setting. `openclaw doctor --json` reports configured unknown providers; add `--severity-min info` to also see active models that the local catalog cannot confirm.

Default-model, alias, and fallback changes resolve provider-owned model aliases using the current plugin configuration. When stored entries resolve to the selected model, their settings move to its full key; existing settings at that key take precedence. Adding an alias replaces the model's previous alias. If config changes during that preparation, the command rejects the write; rerun it against the updated config.

An explicit `provider/model` that matches a configured provider model keeps its literal identity, even when another model has a colliding alias. Bare aliases and noncolliding `provider/alias` selections still resolve normally.

### Status

Bare `openclaw models` is equivalent to `openclaw models status`.
`openclaw models --json` returns the same object as `openclaw models status --json`.

`openclaw models status` shows the resolved default/fallbacks plus an auth overview. Active profile cooldowns appear under **Unavailable auth profiles** with the stored reason and recovery action; JSON output exposes the same data in `auth.unusableProfiles`. For plugin-owned agent runtimes such as Codex, status also checks whether the owning plugin is enabled and passed startup payload verification. A route with valid credentials but an unavailable runtime reports `status: unavailable` instead of `usable`; JSON output includes separate `authStatus`, `runtimeStatus`, and bounded runtime diagnostics. When provider usage snapshots are available, the OAuth/API-key status section includes provider usage windows and quota snapshots. Current usage-window providers: Anthropic, GitHub Copilot, OpenAI, MiniMax, SuperGrok via xAI OAuth, Xiaomi, and z.ai. Usage auth comes from provider-specific hooks when available; otherwise OpenClaw falls back to matching OAuth/API-key credentials from auth profiles, env, or config.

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

A stored profile or `static` health entry does not prove that its credential can
be used now. For example, a stored `file` or `exec` SecretRef (a reference to a
secret) can appear in the overview while its route remains `indeterminate`.
That means readiness could not be confirmed in this command path; it does not
mean the provider rejected the credential. Inspect the route diagnostic and the
configured secret source before replacing credentials.

Status without `--probe` is not a model-call test. It can still resolve targeted
config secrets and inspect provider-owned auth state. Use `--probe` only when you
intend to make the live requests described below.

With `--check`, exit codes are:

- `0`: no configured-route auth or runtime issue was found, and no selected credential is expiring. This does not prove that a model request will succeed.
- `1`: a route has missing or expired auth, an incompatible route, an unavailable runtime, or indeterminate readiness.
- `2`: a selected credential is expiring, with no condition that requires exit code `1`.

Command failures, such as failure to resolve a required config secret, also exit
nonzero. In JSON mode, these can return a command error instead of the status
object; check the process exit code as well as the output.

Non-secret placeholders can appear as `marker(<value>)`, such as `secretref-managed`
or an environment variable name. These labels describe the credential source; they
are not the resolved secret.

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

`--probe` needs exclusive ownership of the state directory. It refuses while a Gateway owns it. To check one saved Anthropic OAuth account without stopping the Gateway, name its profile:

```bash
openclaw gateway call models.probe --params '{"agentId":"main","provider":"anthropic","profileId":"anthropic:work"}'
```

This checks the configured model once, even before a temporary rate limit expires. A successful reply restores only that account and model. A failed check leaves the cooldown in place. Known shared limits, billing blocks, and disabled accounts are not retried early. A provider-wide check does not request early recovery.

`--probe-timeout` requires a positive number; `--probe-concurrency` and `--probe-max-tokens` require positive integers. Omit `--probe-timeout` and `--probe-concurrency` to use their defaults (`8000` and `2`). Omit `--probe-max-tokens` to send no cap: reasoning models can spend a small cap on thinking and return no visible reply, which the check reports as `format`. Explicitly empty values are rejected. An empty `--probe-provider` or `--probe-profile` is rejected too, before any check runs; omit the flag to check every provider or profile.

Check rows can come from auth profiles, env credentials, or `models.json`. Check status buckets: `ok`, `auth`, `rate_limit`, `billing`, `timeout`, `format`, `unknown`, `no_model`.

Checks make a fresh, prompt-only request through OpenClaw's provider transport without creating a normal agent session. OAuth profiles retain the normal persistent credential-refresh owner. Reported per-credential latency measures the request round-trip, excluding model and credential preparation; checks that fail before sending a request have no latency. The overall check can take longer when several credentials are tested.

Direct `models status --probe` runs require exclusive ownership of the configured state directory. Stop a running Gateway with `openclaw gateway stop` before checking. Temporary auth directories and the state lock remain held until accepted work and cleanup settle, including after interruption. Cleanup failures are reported; a timeout does not certify that resources have closed.

Check detail/reason codes to expect when a check never reaches a model call:

- `excluded_by_auth_order`: a stored profile exists, but explicit `auth.order.<provider>` omitted it, so the check reports the exclusion instead of trying it.
- `missing_credential`, `invalid_expires`, `expired`, `unresolved_ref`: profile is present but not eligible or resolvable.
- `refresh_failed`: an OAuth refresh failed in a way OpenClaw cannot safely retry. Sign in again (Control UI **Models** → **Sign in again** on the account, or `openclaw models auth login --provider <id>`).
- `ineligible_profile`: profile is incompatible with provider config for another reason.
- `no_model`: provider auth exists, but OpenClaw could not resolve a model candidate that can be tested for that provider.

For OpenAI ChatGPT/Codex OAuth troubleshooting, `openclaw models status`, `openclaw models auth list --provider openai`, and `openclaw config get agents.defaults.model --json` are the quickest way to confirm whether an agent has a usable `openai` OAuth profile for `openai/*` through the native Codex runtime. See [OpenAI provider setup](/providers/openai/setup#check-and-recover-codex-oauth-routing).

### List

`openclaw models list` returns published model inventory without waiting for
provider discovery or rewriting `models.json`. This also applies to `--all` and
`--provider <id>`. A Gateway-backed request can renew expired inventory in the
background as described below.

```bash
openclaw models list --agent <agentId>
openclaw models list --agent <agentId> --provider <providerId> --json
openclaw models list --agent <agentId> --refresh
```

When a local Gateway is running, or a remote Gateway is selected by configuration
or environment, the command reads that Gateway's catalog. `--agent` selects an
agent on that Gateway. Provider filtering, model visibility and availability use
the Gateway's captured config and auth facts. The command does not resolve local
model-provider secrets for that request.

When a provider's saved inventory expires, inventory requests return saved rows while
the Gateway refreshes that provider in the background. Internal chat and session
metadata reads do not schedule discovery. A later inventory request shows newly
published models. Failed refreshes preserve saved rows; use `--refresh` to retry.
Chat model menus, the Control UI, and `models list` display the catalog's refresh
warning. The CLI writes the warning to stderr, keeping JSON and plain stdout
machine-readable.

Shared model-list HTTP requests honor `models.providers.<id>.timeoutSeconds`,
including plugin providers using shared model discovery. The admitted catalog acquisition
deadline remains the upper bound: a provider timeout cannot extend it. Unset
timeouts keep the existing discovery defaults and refresh budgets.

Successful Ollama, LM Studio, and shared OpenAI-compatible discovery can flag a
configured model ID that the server did not list. `models list` warns to pull or
download the model on that server,
or fix its configured name, then run `openclaw models list --refresh`.
`models status` and Doctor's `core/doctor/model-references` check read the same
prepared Gateway facts without starting provider discovery. Editing configured model
references recomputes these warnings against the retained listing on hot reload;
no restart or catalog refresh is needed unless the server inventory changed. Their warnings do
not change model availability, configuration validity, or selection. Offline
servers and catalogs that have not been discovered produce no missing-ID warning.
When the Gateway is stopped, Doctor and status have no live inventory to compare;
use `models list --refresh` to inspect a local refresh instead.

A provider that rejects catalog authentication produces a separate CLI diagnostic
with its provider and, when available, profile ID. Open **Models** in the Control
UI to check sign-in and catalog access, then run `openclaw models list --refresh`. Catalog
rejection alone does not cause the generic refresh warning or prove that model
requests will fail. Timeouts and other discovery failures still produce the
refresh warning, even when another provider needs sign-in.
`models status` reports the same rejected or unavailable discovery from the prepared
Gateway catalog on stderr; Doctor's `core/doctor/model-references` check reports
rejected discovery as a warning and unavailable discovery as info.

An unavailable discovery outcome does not prove that the server is stopped.
Gateway-backed diagnostics direct you to the selected Gateway's provider credentials
and base URL; they do not infer an endpoint from the CLI machine's local configuration.
Standalone local-catalog diagnostics can name the configured HTTP(S) endpoint, with
URL credentials, query strings, and fragments removed.

Discovery diagnostics go to stderr in every output mode. JSON output also includes
`providerOutcomes` when the Gateway or local catalog publishes them: each entry
contains `provider`, optional `profileId`, and `status` (`ready`, `auth-rejected`,
or `unavailable`). Successful outcomes may also include advisory
`unlistedConfiguredModelIds`, including references that have no inventory row.
These are catalog-wide outcomes, independent of model-row
filters such as `--provider` and `--local`. Provider error bodies and credentials
are not included. Plain stdout remains one model key per line.

A selected Gateway must advertise `published-model-catalog`. If it does not,
update or restart it and retry. Connection, authorization and capability errors
are reported directly; they do not switch the command to a different local list.

Without a running local Gateway or an explicit Gateway target, the command
identifies that it is showing the local cached catalog. This fallback can prepare
configured and static facts and resolve its configured authentication, but starts
model discovery only when `--refresh` is supplied. Local refresh uses the configured
managed proxy for provider discovery and releases it when discovery finishes.
Cached lists and Gateway requests do not start the CLI's managed proxy.

Local agent runs reuse saved provider inventory, including models discovered for
an authenticated provider that has no configured default model. For a newly
listed model, run `openclaw models list --refresh --provider <id>` before
`openclaw agent --local --model <id>/<model> --message "Hello"`. Without saved
inventory, existing provider discovery and static models still apply; an unknown
model error tells you to refresh the provider's model list.

Use `--refresh` to acquire provider inventory before listing. A failed refresh
warns while showing available published rows. Successful empty acquisition stays
empty; it does not restore the old discovered rows. If the published owner is not
ready, retry after Gateway startup or the current refresh finishes.

Options: `--all` (full published catalog), `--refresh` (provider discovery),
`--local` (local endpoints), `--provider <id>`, `--agent <id>`, `--json`, and
`--plain`. A provider filter reads the full published inventory for that provider,
so it does not require `--all`.

Notes:

- The `Auth` column uses prepared credential and runtime evidence. A separate API key does not prove a native CLI login. Unknown readiness stays unknown, and catalog metadata does not prove that a model request will succeed. See [Read status correctly](/cli/models#read-status-correctly).
- A provider-level `models.providers.<id>.baseUrl` outside the plugin’s declared native endpoints excludes its implicit catalog rows, including cached discovery. Add the models supported by your proxy to `models.providers.<id>.models`; explicitly authored rows, names, defaults, and aliases remain intact. A model-level URL override alone does not exclude the provider catalog.
- Static catalog rows can remain visible without authentication. Listing them does not grant permission to select a restricted model or change `modelPolicy.allow`.
- In merge mode, refreshing generated catalogs preserves manual root models, including models whose provider also has a generated catalog. Explicit replace mode keeps its existing replacement behavior.
- For plugins that load only when needed (`activation.onStartup: false`), an eligible provider in the cached catalog needs current profile, environment, or provider-config authentication before the catalog contributes implicit rows. Credentials retained only inside a generated catalog do not qualify. Explicit model declarations remain visible.
- `Ctx` shows `contextTokens/contextWindow` when a runtime cap differs from the native context window. JSON retains `contextTokens` when provided.
- `Input` and `Ctx` use the selected physical route plus explicit configured logical overrides. Unresolved route metadata stays unknown instead of borrowing another route's capabilities.
- Configured model IDs retain case. For example, `Reader` and `reader` remain distinct. Provider-owned aliases still apply, and configured aliases remain in the table tags and JSON output.
- `--provider` takes a provider ID, such as `moonshot`, rather than a picker label such as `Moonshot AI`.
- Unknown provider IDs fail with a non-zero exit and name the rejected provider. Run `openclaw models list --all` to list models and their provider IDs.
- Model refs split on the first `/`. Include the provider prefix when the model ID contains `/`, for example `openrouter/moonshotai/kimi-k2`.

Provider discovery through `models list --refresh` is separate from the hosted
metadata download performed by `models refresh`, described below. See the
[Gateway catalog request](/gateway/protocol/operator-methods#models-list-views)
for the wire controls.

### Refresh the hosted catalog

`openclaw models refresh [--json]` checks the hosted metadata catalog. It does
not sign in to providers, test credentials, or activate downloaded rows in a
running Gateway. It rejects `--agent` because the hosted catalog is global.

The command requires the local Gateway to be stopped. Stop it through its
service owner, run the refresh, then start it again. It takes exclusive offline
ownership through download and write settlement, and refuses while a Gateway
owns the state directory. A successful result describes the saved download;
the next Gateway start and local `models list` load compatible metadata. The running Gateway continues
to perform its own scheduled catalog refreshes.
If `models.catalogRefresh.enabled` is `false`, the command reports that refresh
is disabled.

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

Gateway access and provider sign-in are separate. Account ownership follows the profile assigned by the Gateway on this connection. Single-user Control UI connections can use the durable **Owner** profile, but short-lived CLI connections are not assigned that profile automatically. The personal-account CLI therefore needs an identity-bearing endpoint, even when the local Control UI already shows **Owner**.

For separate people on a shared server, use its identity-bearing WebSocket endpoint, such as [Tailscale Serve](/gateway/tailscale#tailscale-identity-headers-serve-only) or a [trusted proxy](/gateway/trusted-proxy-auth). Approve device pairing separately if requested: pairing grants device access, not a distinct person's identity. Supplying shared Gateway token/password credentials takes precedence over Tailscale identity authentication. A browser sign-in does not transfer its identity to the CLI. For an identity-aware edge, follow [remote edge authentication](/gateway/remote#gateway-behind-an-identity-aware-proxy).

If no person is identified, the command stops before provider sign-in and explains how to use an identity-bearing endpoint. It does not infer ownership or change Gateway authentication. These commands do not accept `--agent` or an owner id, and they do not modify local shared auth stores or model config. The top-level `openclaw connect` command enrolls a node; it is not a personal-account login.

`list` needs `operator.read` and returns one page of at most 50 saved accounts: id, provider, friendly label, auth type, and whether each is the new-session default. It never returns credentials. Use `--json` for structured output and `list --cursor <nextCursor>` for the next page.

`login`, `use`, and `clear-default` need `operator.write`. `login` requires an interactive terminal and offers the same provider and sign-in methods as **Add account** in the Control UI. Omit the provider to choose from the Gateway's catalog; use `--method <id>` to select a method directly. The catalog includes only methods enabled for personal accounts by their provider plugin, not every system/agent setup method.

Anthropic uses an API key for personal setup, not a Claude subscription token. OpenAI offers API key, Codex login (device code), and Sign in with ChatGPT methods; Grok (`xai`) offers API key and device sign-in. Follow the steps shown by the selected Gateway. Credentials and authorization codes go into protected inputs, never command arguments or chat. During browser sign-in, the CLI keeps checking for completion even while a redirect prompt is open.

Keep the command running until it reports a terminal result. Ctrl-C cancels that exact sign-in attempt and waits for the Gateway's acknowledgment; a closed connection must start a fresh attempt. Saving an account does not by itself prove that a model request will succeed.

`use` selects an already-saved account for new sessions without signing in again. `clear-default` removes only the personal default for that provider: it keeps saved credentials and existing session selections. Neither operation revokes provider access. See [Per-person model accounts](/concepts/multi-user#per-person-model-accounts) for collaborator, fork, and failover behavior.

All account subcommands accept `--url <url>`, `--port <port>`, `--token-file <path>`, `--password-file <path>`, `--timeout <ms>` (default `30000`), and `--json`. The token/password files authenticate the **Gateway**, not the provider, and do not establish a personal identity for this CLI. An explicit `--url` can use an identity-bearing endpoint without supplying a shared token. It does not send ambient or configured shared credentials to the override; configured edge credentials remain bound to their own endpoint. Flags may precede or follow the leaf command:

```bash
openclaw models accounts --timeout 45000 list --json
openclaw models accounts list --timeout 45000 --json
```

When the Gateway is unreachable, account commands use the same connection
guidance as other Gateway commands instead of exposing a raw socket error.
Account actions still require a connected Gateway and an identified person.

## Auth profiles

`models auth list` escapes control characters in terminal output. Its `--json` output preserves the original field values.

These commands manage **System / agent** credentials, not personal Gateway accounts. On a shared Gateway, `models auth login` shows the selected agent and that it is operating on the machine running OpenClaw before provider sign-in. A Gateway counts as shared when it has two or more people's profiles, uses `gateway.auth.mode: "trusted-proxy"`, sets `gateway.roles` or `gateway.auth.identityScopes`, or runs with `gateway.mode: "remote"`. Otherwise the note is omitted, including for several agents or provider credentials that belong to one person, and on a Tailscale Serve Gateway until a second person connects.

`models auth paste-api-key --provider <id>` can save a key while the local Gateway
is running. The CLI sends the key to that state owner's authenticated Gateway;
the Gateway saves the credential and refreshes its model catalog without a
restart. Input still comes from a protected terminal prompt or standard input.
`--agent` selects the same agent as in offline use. `--profile-id` updates that
named profile through the running Gateway. A Gateway too old to support
`--profile-id` refuses the command instead of writing a different profile: update
and restart it, or stop it and run the command offline.

Replacing a saved API key here or in **Settings → Models → Set API key** clears
that profile's previous cooldown and failure counters, so the next request can
try the replacement immediately. Other profiles and usage history are preserved.

If the running Gateway does not advertise owner-bound API-key writes, update and
restart it, or stop it and retry offline. The CLI does not send the key to an older
Gateway that lacks this support.

`models auth login` and `models auth login-github-copilot` also delegate to the
local Gateway that owns the selected state directory. The CLI renders the
Gateway's wizard in your terminal, including browser URLs, device codes,
protected inputs, and status notes. `--provider`, `--method`,
`--device-code`, and `--agent` select the declared credential-only plugin flow.
Omit the provider or method to choose from the available flows. An unavailable
or ambiguous plugin method is not silently replaced with a different login.
The menu reads the selected local configuration, including `plugins.load.paths`,
and honors plugin disablement and allowlists.

Provider menus keep onboarding's preferred providers first, then list other
providers alphabetically. The Gateway groups sign-in methods by provider and
shows their descriptions in priority order. Type to filter by label, hint,
or ID. Use the arrow keys and Enter to select a match. If `--provider` and
`--method` identify one available flow, the menu is skipped. Keep both flags on
the same shell command. Use a trailing backslash to split it across lines.

For these online logins, `--profile-id`, `--force`, `--set-default`, and Copilot
`--yes` are refused before starting sign-in because the Gateway login API does
not represent those options. Stop the Gateway to use those options offline.
The current default model stays unchanged. Plugin methods that require local
CLI imports or are not declared as credential-only sign-in remain offline.

The wizard stays on one authenticated connection. Ctrl-C cancels that session;
disconnecting closes it rather than replaying the login on another connection.
An OAuth loopback callback runs on the Gateway host, which is the same machine
as this local CLI. Keep the command running while completing browser sign-in.
An older Gateway without owner-bound login support receives no login request:
update and restart it, or stop it and retry offline.

`models auth list` and `models auth order get` read from the running Gateway when
it owns the selected state, so you can inspect profiles and their order without
stopping it. Without a running Gateway, they read the local store.

Other `models auth` commands require exclusive offline ownership of the selected
local state. Stop the Gateway through its service owner, wait for it to release
ownership, then run the command. This includes `paste-token`, whose credential
type and expiry cannot be represented by the API-key RPC. Ownership stays held
until the command's database work and cleanup finish.

The CLI never writes around a live owner or retries a failed Gateway write
locally. If Gateway authentication fails, provide its shared token through
`OPENCLAW_GATEWAY_TOKEN` or its password through `OPENCLAW_GATEWAY_PASSWORD` in the
CLI environment and retry. This also applies when the Gateway received its secret
only at startup. Device pairing is not a substitute for shared Gateway
authentication on this path. If the write outcome is unknown, inspect the Models
page before retrying.

An explicitly configured loopback Gateway with `gateway.auth.mode: "none"` also
supports these delegated auth commands without a token or device identity. The
CLI still uses the discovered local state owner; this does not enable remote
or arbitrary-URL authentication bypasses.

The Gateway's **Models** page offers the same supported online sign-in flows.
CLI-only setup options, local provider CLI imports, and partial profile-order
overrides remain offline operations. Personal `models accounts` commands
continue to use the selected Gateway.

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

`models auth list` lists saved auth profiles for the selected agent without printing token, API-key, or OAuth secret material. Active cooldown and disable entries include their reason and recovery action. Active subscription blocks include their reason, source, expiry, and whether they apply to the whole profile or one model; expired blocks are omitted. Legacy Gemini CLI OAuth cooldowns direct you to the supported Gemini API key setup instead of offering an unavailable Gemini CLI login flow. Use `--provider <id>` to filter to one provider, such as `openai`, and `--json` for scripting.

`models auth login` runs a provider plugin's auth flow (OAuth/API key). Use `openclaw plugins list` to see which providers are installed. `login` accepts `--profile-id <id>` for providers that support named profiles during login (use this to keep multiple logins for the same provider separate), `--method <id>` to pick a specific auth method, `--device-code` to pick the provider's device-code sign-in (method `device-code`, or the declared device-code sign-in such as OpenAI Codex login or xAI OAuth), `--set-default` to apply the provider's recommended default model, and `--force` to remove existing profiles for that provider first (use when a cached OAuth profile is stuck or you want to switch accounts).

Saving credentials for a provider makes its models visible. When a model restriction (`modelPolicy.allow`) hides every model of that provider, OpenClaw adds `<provider>/*` to the restriction that governs the agent and reports "Added `<provider>/*` to allowed models." A restriction that already names some of the provider's models, by exact ref or a narrower wildcard, stays unchanged, and so does a configuration with no restriction. The CLI (`login`, `paste-api-key`, `paste-token`), private-chat login, and Control UI follow the same rule. Provider plugin setup defaults cannot change restrictions.

The CLI reports the allowlist change separately from confirmed Gateway application.
Offline changes become active when the Gateway next starts.

Without `--set-default`, login preserves the current default, including an unset default, and keeps unrelated configuration edits made while login is running. If credentials are saved but provider settings cannot be applied, the error reports the saved credentials separately. A Gateway refresh warning does not undo a saved change; start the Gateway after the offline operation finishes.

For the shared-main agent, `--force` clears the provider's shared credentials and main-agent local overrides, including their order and health state. For another agent it clears only that agent's local profiles, leaving shared credentials unchanged. A busy auth store stops the command before login starts; close other OpenClaw commands using the same state directory and retry. SQLite lock diagnostics can name either the shared state database or an agent database, so checking only the legacy auth file for open handles does not rule out contention.

`models auth activate <profileId>` tests a saved sign-in and selects its verified model and account for the chosen agent. Use the exact command printed after unattended replacement setup, or find the saved id with `models auth list --json`. This command confirms activation without another prompt; a failed test leaves the current connection unchanged.

`models auth logout <profileId>` removes one saved auth profile from the selected agent auth store. Use the profile id shown by `models auth list`. It also drops that profile from `auth.profiles` and from every `auth.order` list in your config, so no stale reference is left behind, and it deletes an `auth.order.<provider>` entry that would otherwise be emptied (an authored empty order means "select no profiles" and would disable the provider). It prompts for confirmation on a TTY; pass `--yes` for scripts and agents. Provider key references are cleared before the credential is removed. Model defaults and connection settings stay unchanged. Logout refuses when the profile is not in the store.

Logout also removes copies of the selected credential from generated plugin model catalog caches, including retained migration copies, while preserving model inventory and other accounts. Unusable generated-cache rows are discarded rather than retaining unknown secrets. Cleanup checks candidate stores together and only writes catalogs that need credentials removed or unusable rows discarded. A catalog refresh already in progress rechecks saved credentials before publishing. Doctor's catalog credential recovery is unchanged. This cleanup applies while the selected profile is still saved; it cannot identify cached credentials from profiles already removed by an older version.

If final catalog cleanup fails, logout restores the saved credential and its config references so you can rerun the same command with the same profile ID. The error reports whether restoration completed; concurrent auth changes can prevent full restoration and require inspecting the current profiles before retrying.

`models auth login-github-copilot` is a shortcut for `models auth login --provider github-copilot --method device` (GitHub device flow); it accepts `--yes` to overwrite an existing profile without prompting.

Use either `openclaw models auth --agent <id> <subcommand>` or `openclaw models auth <subcommand> --agent <id>` to target a specific configured agent store. Both forms are supported by `add`, `list`, `login`, `activate`, `logout`, `paste-api-key`, `setup-token`, `paste-token`, `login-github-copilot`, and `order get`/`set`/`clear`.

For OpenAI models, `--provider openai` defaults to ChatGPT/Codex account login. Use `--method api-key` only when you want to add an OpenAI API-key profile, usually as a backup for Codex subscription limits. Run `openclaw doctor --fix` to migrate older legacy OpenAI Codex prefix auth/profile state to `openai`.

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

- `paste-api-key` accepts API keys generated elsewhere, prompts for the key value, and uses the same credential writer as the Models page. It updates the configured profile or the active saved key, or creates `<provider>:manual` when neither exists. Use `--profile-id` to update a named profile or add a backup without changing the active provider connection. A configured provider stores the profile reference, while key material stays in the auth store. Saved changes report any Gateway refresh failure with a recovery step. In automation, pipe the key on stdin, for example `printf "%s\n" "$OPENAI_API_KEY" | openclaw models auth paste-api-key --provider openai`.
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
