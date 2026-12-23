---
summary: "CLI reference for `openclaw models` (status/list/set/scan, aliases, fallbacks, shared auth, personal accounts)"
read_when:
  - You want to change default models or view provider auth status
  - You want to scan available models/providers and debug auth profiles
  - You want to sign in to or select a personal model account on a shared Gateway
title: "Models"
---

# `openclaw models`

List models, set the default and fallbacks, and manage provider credentials.

For concepts and the `/models` chat command, see [Models](/concepts/models). For provider setup, see [Model providers](/providers/models).

## Common commands

```bash
openclaw models status
openclaw models list
openclaw models refresh
openclaw models set <model-or-alias>
openclaw models set-image <model-or-alias>
openclaw models scan
```

Bare `openclaw models` runs `openclaw models status`, with or without `--json`.

`status`, `list`, and `auth` subcommands accept `--agent <id>`. Without it, status and list use `agents.defaults.systemAgent.agentId`, or the only configured agent. Commands that change credentials require `--agent <id>` when you have multiple agents.

All other subcommands (`set`, `set-image`, `scan`, `refresh`, `aliases`, `fallbacks`, `image-fallbacks`) act on global defaults and reject `--agent`.

### Status

`openclaw models status` shows the default model, fallbacks, and authentication for their routes. It also shows provider usage and quota when available.

```bash
openclaw models status --agent <agentId>
openclaw models status --agent <agentId> --json --check
```

Status does not show a chat session's model override. Use [`/model status`](/concepts/models#model-in-chat) in that session. For agents with `runtime.type: "acp"`, it checks the native default and fallbacks, not the external harness model.

| Flag                      | Effect                                                                                                   |
| ------------------------- | -------------------------------------------------------------------------------------------------------- |
| `--json`                  | JSON on stdout; diagnostics go to stderr.                                                                |
| `--plain`                 | Plain text output.                                                                                       |
| `--check`                 | Return an exit code for auth and runtime problems (see below).                                           |
| `--probe`                 | Send a real request per auth profile. May consume tokens and trigger rate limits.                        |
| `--probe-provider <name>` | Check one provider only.                                                                                 |
| `--probe-profile <id>`    | Check specific auth profile ids (repeat or comma-separated).                                             |
| `--probe-timeout <ms>`    | Timeout per check (default `8000`).                                                                      |
| `--probe-concurrency <n>` | Concurrent checks (default `2`).                                                                         |
| `--probe-max-tokens <n>`  | Output-token cap per check (default: no cap). A small cap can make reasoning models fail with `format`.  |
| `--agent <id>`            | Configured agent id. Overrides `OPENCLAW_AGENT_DIR`, which otherwise selects the auth directory to read. |

#### Read status correctly

| Output                                           | Meaning                                                                                   |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| **Auth overview** / `auth.providers`             | Credential sources found in the environment, provider config, or auth store.              |
| **OAuth/token status** / `auth.oauth`            | Stored profile health and expiry. The JSON object also includes API-key profiles.         |
| **Model route issues** / `auth.modelRouteIssues` | Incompatible routes, missing route credentials, or readiness that could not be confirmed. |
| **Runtime auth** / `auth.runtimeAuthRoutes`      | Authentication and runtime availability for routes that use a separate agent runtime.     |
| **Unavailable auth profiles**                    | Profiles in cooldown, with the reason and recovery action. JSON: `auth.unusableProfiles`. |

- A stored profile does not prove that its credential works. Use `--probe` to test it.
- `indeterminate` means readiness could not be confirmed, often because a `file` or `exec` SecretRef was not resolved. Check the secret source before you replace the credential.
- `status: unavailable` on a runtime route means the credentials are valid but the runtime plugin is not usable. JSON has separate `authStatus` and `runtimeStatus` fields.
- Renewable OAuth accounts stay healthy when their access tokens expire. If the grant itself expires, status warns 24 hours before. Sign in again by the displayed date.
- `refresh_failed` means you must sign in again.
- `marker(<value>)` labels describe where a credential comes from, not the secret.

`--check` exit codes:

| Code | Meaning                                                                                                                        |
| ---- | ------------------------------------------------------------------------------------------------------------------------------ |
| `0`  | No auth or runtime issue found, and no selected credential is expiring. A model request can still fail.                        |
| `1`  | No default model resolves, missing or expired auth, an incompatible route, an unavailable runtime, or indeterminate readiness. |
| `2`  | A selected credential is expiring.                                                                                             |

A command failure also exits nonzero, and can return an error instead of the JSON status object. Check the exit code before you parse the output.

#### Live checks

`--probe` refuses while a Gateway is running. Stop it first with `openclaw gateway stop`. To check one saved Anthropic OAuth account without stopping the Gateway:

```bash
openclaw gateway call models.probe --params '{"agentId":"main","provider":"anthropic","profileId":"anthropic:work"}'
```

This also works during a temporary rate limit. If it succeeds, the cooldown for that account and model is cleared.

Each check reports one of `ok`, `auth`, `rate_limit`, `billing`, `timeout`, `format`, `unknown`, or `no_model`. A check that never reaches the model adds a reason:

| Reason                                                               | Meaning                                                                                                    |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `excluded_by_auth_order`                                             | `auth.order.<provider>` leaves this profile out.                                                           |
| `missing_credential`, `invalid_expires`, `expired`, `unresolved_ref` | The profile exists but cannot be used.                                                                     |
| `refresh_failed`                                                     | Sign in again: Control UI **Models** → **Sign in again**, or `openclaw models auth login --provider <id>`. |
| `ineligible_profile`                                                 | The profile does not match the provider config.                                                            |
| `no_model`                                                           | Auth exists, but no testable model was found for the provider.                                             |

For Codex OAuth problems, see [OpenAI provider setup](/providers/openai/setup#check-and-recover-codex-oauth-routing).

### List

```bash
openclaw models list --agent <agentId>
openclaw models list --agent <agentId> --provider <providerId> --json
openclaw models list --agent <agentId> --refresh
```

| Flag              | Effect                                                                                    |
| ----------------- | ----------------------------------------------------------------------------------------- |
| `--all`           | Show the full catalog.                                                                    |
| `--provider <id>` | Show all models of one provider. Use the provider ID (`moonshot`), not its display label. |
| `--local`         | Show local endpoints only.                                                                |
| `--refresh`       | Ask providers for their current models first.                                             |
| `--agent <id>`    | Select an agent.                                                                          |
| `--json`          | JSON output.                                                                              |
| `--plain`         | One model key per line.                                                                   |

The command reads the catalog of the running local Gateway or the selected remote Gateway. If no local Gateway is running, it says so and shows the local cached catalog. If the selected Gateway rejects the connection or cannot be reached, the command fails with that error and shows no cached models. If the Gateway does not support `published-model-catalog`, update or restart it.

Without `--refresh` you see saved results, which the Gateway refreshes in the background when they expire. If a refresh fails, the saved models stay listed and the command warns you.

Before you use a new model with `openclaw agent --local`, run `openclaw models list --refresh --provider <id>`.

- The `Auth` column shows credential state. It does not prove that a request will succeed. See [Read status correctly](/cli/models#read-status-correctly).
- `Ctx` shows `contextTokens/contextWindow` when a runtime cap differs from the model's context window.
- A listed model can still be blocked by `modelPolicy.allow`.
- If you set `models.providers.<id>.baseUrl` to your own proxy, the provider's built-in models are hidden. Add the models your proxy supports to `models.providers.<id>.models`.
- `models.providers.<id>.timeoutSeconds` also applies to model-list requests.
- Model refs split on the first `/`. Include the provider when the model ID contains `/`, for example `openrouter/moonshotai/kimi-k2`. Model IDs are case-sensitive.
- An unknown provider ID exits nonzero. Run `openclaw models list --all` to see valid IDs.

#### Discovery diagnostics

Diagnostics go to stderr, so JSON and plain stdout stay machine-readable.

| Message                      | What to do                                                                                                                                                              |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Refresh warning**          | Discovery timed out or failed. Retry with `--refresh`.                                                                                                                  |
| **Missing configured model** | Your Ollama, LM Studio, or OpenAI-compatible server did not list a configured model. Pull it on that server or fix its name, then run `openclaw models list --refresh`. |
| **Catalog auth rejected**    | Check the provider's sign-in under **Models** in the Control UI, then refresh.                                                                                          |
| **Unavailable**              | Check the provider credentials and base URL on the selected Gateway.                                                                                                    |

JSON output includes `providerOutcomes` with `provider`, optional `profileId`, `status` (`ready`, `auth-rejected`, or `unavailable`), and optional `unlistedConfiguredModelIds`.

For the RPC, see the [Gateway catalog request](/gateway/protocol/operator-methods#models-list-views).

### Refresh the hosted catalog

`openclaw models refresh [--json]` downloads OpenClaw's hosted model metadata. It does not contact your providers or test credentials.

Stop the local Gateway first. A running Gateway refreshes this metadata on its own schedule. If `models.catalogRefresh.enabled` is `false`, the command reports that refresh is disabled. See [Hosted catalog updates](/concepts/models#hosted-catalog-updates).

### Set default / image model

```bash
openclaw models set <model-or-alias>
openclaw models set-image <model-or-alias>
```

`set` writes `agents.defaults.model.primary`. `set-image` writes `agents.defaults.imageModel.primary`. `set` also repairs the Codex or Copilot runtime plugin when the model needs it.

Use `provider/model` or a configured alias. If you omit the provider, OpenClaw tries an alias, then a unique match among configured providers, then the default provider with a deprecation warning.

An unknown provider exits nonzero without changing config. This also applies when you add aliases and fallbacks. If the provider is known but the model is not in the catalog, `set` and `set-image` save it and warn. `openclaw doctor --json` reports configured unknown providers; add `--severity-min info` to include unconfirmed models.

If the config changes while the command runs, the write is rejected. Rerun it.

### Scan

`models scan` ranks OpenRouter's `:free` models for use as fallbacks. By default it tests tool and image support with live requests, which need `OPENROUTER_API_KEY`. Without a key it shows metadata only.

<Warning>
A scan with live checks writes config, even without `--set-default` and even with `--json`. It replaces `agents.defaults.model.fallbacks`, replaces `agents.defaults.imageModel.fallbacks` when image models are selected, and adds the models to `agents.defaults.models`. Use `--no-probe` to look without changing config.
</Warning>

| Flag                    | Effect                                                  |
| ----------------------- | ------------------------------------------------------- |
| `--no-probe`            | Metadata only. Needs no key and changes nothing.        |
| `--min-params <b>`      | Minimum parameter size, in billions.                    |
| `--max-age-days <days>` | Skip models older than this.                            |
| `--provider <name>`     | Filter by provider prefix.                              |
| `--max-candidates <n>`  | Maximum fallback candidates (default `6`).              |
| `--timeout <ms>`        | Timeout for the catalog request and each check.         |
| `--concurrency <n>`     | Concurrent checks.                                      |
| `--yes`                 | Accept the defaults without prompting.                  |
| `--no-input`            | Disable prompts.                                        |
| `--set-default`         | Also set the default model. Requires live checks.       |
| `--set-image`           | Also set the default image model. Requires live checks. |
| `--json`                | JSON output.                                            |

## Aliases

```bash
openclaw models aliases list [--json] [--plain]
openclaw models aliases add <alias> <model-or-alias>
openclaw models aliases remove <alias>
```

Aliases are stored as `agents.defaults.models.<key>.alias`. Each model has one alias; adding another replaces it. Aliases do not restrict or allow models.

## Fallbacks

```bash
openclaw models fallbacks list [--json] [--plain]
openclaw models fallbacks add <model-or-alias>
openclaw models fallbacks remove <model-or-alias>
openclaw models fallbacks clear
```

These commands manage `agents.defaults.model.fallbacks`. `openclaw models image-fallbacks` has the same subcommands for `agents.defaults.imageModel.fallbacks`.

## Personal model accounts

`models accounts` manages accounts that belong to you as a signed-in person on the selected Gateway. **Settings → Profile → Connected accounts** shows the same accounts.

| Scope          | Command                                            | Where the credential belongs                                  |
| -------------- | -------------------------------------------------- | ------------------------------------------------------------- |
| Personal       | `models accounts login [provider]`                 | Your verified profile on the selected Gateway.                |
| System / agent | `models auth login --provider <id> [--agent <id>]` | The OpenClaw installation on the machine running the command. |

```bash
openclaw models accounts list
openclaw models accounts login
openclaw models accounts login anthropic --method api-key
openclaw models accounts login openai --method oauth
openclaw models accounts login xai --method api-key
openclaw models accounts use <account-id>
openclaw models accounts clear-default <provider>
```

The Gateway must know who you are. Connect through an endpoint that carries your identity, such as [Tailscale Serve](/gateway/tailscale#tailscale-identity-headers-serve-only), a [trusted proxy](/gateway/trusted-proxy-auth), or an [identity-aware edge](/gateway/remote#gateway-behind-an-identity-aware-proxy). A shared Gateway token, device pairing, or a browser sign-in does not identify you to the CLI. If no person is identified, the command stops before provider sign-in.

| Command         | Scope            | Effect                                                                                                                           |
| --------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `list`          | `operator.read`  | Lists up to 50 accounts per page, without credentials. Use `--cursor <nextCursor>` for the next page.                            |
| `login`         | `operator.write` | Adds an account. Needs an interactive terminal. Omit the provider to choose from a list; use `--method <id>` to select a method. |
| `use`           | `operator.write` | Makes a saved account your default for new sessions.                                                                             |
| `clear-default` | `operator.write` | Removes your default for that provider. Saved credentials and existing sessions stay as they are.                                |

Personal sign-in methods: Anthropic accepts an API key only. OpenAI offers API key, Codex device code, and Sign in with ChatGPT. Grok (`xai`) offers API key and device sign-in.

Keep `login` running until it reports a result. Ctrl-C cancels it.

All account commands accept these options, before or after the subcommand. They do not accept `--agent`.

| Flag                              | Effect                                                                                 |
| --------------------------------- | -------------------------------------------------------------------------------------- |
| `--url <url>`, `--port <port>`    | Select the Gateway. Configured shared credentials are not sent to an explicit `--url`. |
| `--token-file`, `--password-file` | Files with the **Gateway** credential, not the provider's.                             |
| `--timeout <ms>`                  | Request timeout (default `30000`).                                                     |
| `--json`                          | JSON output.                                                                           |

See [Per-person model accounts](/concepts/multi-user#per-person-model-accounts) for collaborator, fork, and failover behavior.

## Auth profiles

`models auth` manages **System / agent** credentials on the machine that runs the command. For a remote server, run it on that server.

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

| Command                | Effect                                                                                                                                               |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `add`                  | Interactive helper that starts the right sign-in or token flow.                                                                                      |
| `list`                 | Lists saved profiles, with cooldowns and recovery actions. Never prints secrets.                                                                     |
| `login`                | Runs a provider's sign-in flow. Options below.                                                                                                       |
| `login-github-copilot` | Same as `login --provider github-copilot --method device`. `--yes` overwrites an existing profile.                                                   |
| `activate`             | Tests a saved sign-in, then selects its model and account. A failed test changes nothing.                                                            |
| `logout`               | Removes one profile and its entries in `auth.profiles` and `auth.order`. Prompts unless you pass `--yes`. Your default model stays the same.         |
| `paste-api-key`        | Saves an API key for the selected agent. Use `--profile-id` to replace a named saved profile where it is stored.                                     |
| `setup-token`          | Runs the provider's token sign-in. Needs an interactive terminal.                                                                                    |
| `paste-token`          | Saves a token to `<provider>:manual` or `--profile-id`. `--expires-in <duration>` sets an expiry such as `365d` or `12h`.                            |
| `order`                | Sets the profile priority for one agent and provider. It takes precedence over the `auth.order.<provider>` config key. `clear` removes the override. |

Without `--profile-id`, agents save private keys; the shared owner (normally
`main`) updates the key inherited by agents without overrides. To rotate a named
shared profile, use `--agent main --profile-id <id>`.

When a provider forces a config key (literal or SecretRef), agent-only paste
without `--profile-id` refuses **before prompting or reading stdin**, offline or
live. Its create-and-select commands work without accounts and keep the
shared provider pin and main's key unchanged.

For `work` using `openai/gpt-4o-mini`:

```bash
openclaw models auth list --agent work --json
openclaw models auth paste-api-key --agent work --provider openai --profile-id openai:work-private
openclaw config set agents.entries.work.model.primary 'openai/gpt-4o-mini@openai:work-private'
```

Use an unused ID, not a shared/inherited profile whose key `--profile-id` rotates.
`model.primary` preserves scalar/object settings; when
`work` inherits fallbacks, use the refusal's `--batch-json` command to preserve
them. If a model choice is needed, copy a full key from the printed
`models list` output. See [credential priority](/auth-credential-semantics#which-credential-a-request-uses).

`login` options:

| Flag                | Effect                                                                                                                                                             |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--profile-id <id>` | Save under a named profile, to keep several logins for one provider.                                                                                               |
| `--method <id>`     | Select an auth method.                                                                                                                                             |
| `--device-code`     | Use the provider's device-code sign-in.                                                                                                                            |
| `--set-default`     | Also set the provider's recommended default model.                                                                                                                 |
| `--force`           | Delete the provider's existing profiles first. For the main agent this also clears the shared credentials. Use it to switch accounts or fix a stuck OAuth profile. |

If `modelPolicy.allow` hides every model of a provider you sign in to, OpenClaw adds `<provider>/*` to it and tells you. It does not change a restriction that already names some of that provider's models.

- **OpenAI:** `--provider openai` defaults to ChatGPT/Codex sign-in. Use `--method api-key` or `paste-api-key` for `sk-...` keys. Run `openclaw doctor --fix` to migrate legacy OpenAI Codex profiles. See [OpenAI authentication](/providers/openai/authentication).
- **Anthropic:** `setup-token` and `paste-token` are supported. OpenClaw prefers the Claude CLI (`claude -p`) on the host when it is available.

In automation, pipe keys and tokens on stdin so they stay out of shell history:

```bash
printf "%s\n" "$OPENAI_API_KEY" | openclaw models auth paste-api-key --provider openai
```

### Running Gateway

`login`, `login-github-copilot`, `paste-api-key`, `list`, and `order get` work with the local Gateway running, without restarting. Other `models auth` commands require stopping it.

Online `login` refuses `--profile-id`, `--force`, `--set-default`, and Copilot `--yes`. Some plugin methods also require stopping the Gateway. OAuth callbacks target its host.

For Gateway authentication failures, set `OPENCLAW_GATEWAY_TOKEN` or `OPENCLAW_GATEWAY_PASSWORD`. For uncertain writes, check **Models** before retrying.

### Replace an API key

Saved profiles outrank environment keys. Rotate the saved profile while the
Gateway keeps running:

```bash
# Find the profile.
openclaw models auth list --provider openrouter

# Paste its replacement key.
openclaw models auth paste-api-key --provider openrouter --profile-id openrouter:default

# Verify with a real request.
openclaw agent --agent <agentId> --model openrouter/<model> -m "Reply with exactly: KEY-OK"
```

For environment auth, stop the Gateway, then run
`openclaw models auth logout <profileId> --yes`.

## Related

- [CLI reference](/cli)
- [Model selection](/concepts/model-providers)
- [Model failover](/concepts/model-failover)
- [`openclaw promos`](/cli/promos) — list and claim promotional model offers
