---
summary: "Credential eligibility and resolution rules for auth profiles"
title: "Auth credential semantics"
read_when:
  - Working on auth profile resolution or credential routing
  - Debugging model auth failures or profile order
---

These rules decide which credential a model request uses and whether a saved
profile is usable. `openclaw models status --probe` and `openclaw doctor` apply
the same rules.

For where credentials are stored and how OAuth sign-in and refresh work, see
[OAuth and auth storage](/concepts/oauth). For SecretRef inputs, see
[Secrets management](/gateway/secrets).

## Account status in Models

In **Settings → Models**, **Access token expires in…** and **Access token
expired** describe the short-lived token, not the saved sign-in. An account that
reports only access-token expiry shows **Ready** when its model catalog loaded,
otherwise **Credentials configured**.

| Status                   | Meaning                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------- |
| **Sign in again**        | The OAuth credential is missing.                                                            |
| **Sign-in unavailable**  | A refresh is pending or its outcome is unknown. It does not mean another login is required. |
| **Credentials rejected** | The provider rejected authentication. It does not say which credential failed.              |

Provider quota exhaustion and rate limits are usage or connection results. They
do not mean you are signed out.

<a id="stable-probe-reason-codes" />

## Stable check reason codes

Check results carry a `status` bucket (`ok`, `auth`, `rate_limit`, `billing`, `timeout`, `format`, `unknown`, `no_model`) plus a stable `reasonCode` when the check never reached a model call:

| `reasonCode`             | Meaning                                                                             |
| ------------------------ | ----------------------------------------------------------------------------------- |
| `excluded_by_auth_order` | Profile omitted from the explicit auth order for its provider.                      |
| `missing_credential`     | No inline credential or SecretRef is configured.                                    |
| `expired`                | Token or OAuth refresh grant has expired, or an OAuth refresh is still in progress. |
| `refresh_failed`         | An OAuth refresh failed terminally; only a fresh sign-in recovers.                  |
| `invalid_expires`        | `expires` is not a valid positive Unix ms timestamp.                                |
| `unresolved_ref`         | Configured SecretRef could not be resolved.                                         |
| `ineligible_profile`     | Profile is incompatible with provider config (includes malformed key input).        |
| `no_model`               | Credentials exist but no model candidate that can be tested resolved.               |

For script compatibility, the first line of a check error is always:

`Auth profile credentials are missing or expired.`

Detail and the reason code follow on later lines in the form `↳ Auth reason [code]: ...`.

## Token credentials

Token credentials (`type: "token"`) support inline `token`, `tokenRef`, or both.

- A token profile with neither `token` nor `tokenRef` is ineligible (`missing_credential`).
- `expires` is optional. When present it must be a positive number of Unix epoch milliseconds, at most `8640000000000000`. Any other value makes the profile ineligible with `invalid_expires`.
- An `expires` in the past makes the profile ineligible with `expired`.
- `tokenRef` does not bypass `expires` validation. Unresolvable refs report `unresolved_ref` in `models status --probe`.

## Manual API keys

If the Gateway cannot confirm a manual API key saved in Models, the key stays
saved and the response includes a restart warning.

A provider `apiKey` value that names an existing compatible API-key or token
profile is a profile binding, not a literal key. Values that do not name a
stored profile are literal keys.

## Which credential a request uses

By default, model, image, video, and other provider requests use the first
available credential in this order:

1. A profile selected for the session or request, such as `model@profile`.
2. A saved profile named by `models.providers.<id>.apiKey` (a profile binding).
3. `models.providers.<id>.apiKey` when that provider also sets `auth: "api-key"`.
4. Saved auth profiles for the provider, in its auth order: the stored
   `models auth order` override, then `auth.order.<provider>`, then the default order.
5. The provider's environment variable, such as `OPENROUTER_API_KEY`, from the
   Gateway process environment or `env.vars`.
6. `models.providers.<id>.apiKey` without `auth: "api-key"`.

For model requests, a saved or environment sign-in keeps unlisted API keys out
of automatic retries. Pasting a shared key leaves a working sign-in active. To allow a paid backup,
[set the account order](/concepts/model-failover#rotation-order).

Some provider paths check the environment variable first. For non-Azure endpoints,
OpenAI image generation with an explicit `models.providers.openai.apiKey` uses
`OPENAI_API_KEY` before profile bindings and the configured key when that variable
is set, so update or unset it when rotating that key. For
[Azure image endpoints](/providers/openai/azure), the configured
`models.providers.openai.apiKey` takes precedence over `OPENAI_API_KEY`.

A saved API key therefore wins over an environment API key for the same
provider. Putting a new key in an environment variable or `env.vars` does not
replace an old saved key: requests still try the saved key first, so a stale
saved key keeps failing. To rotate a key, update the saved profile as described
in [Replace an API key](/cli/models#replace-an-api-key). To use the environment
key instead, remove the saved profile with `openclaw models auth logout <profileId>`.

With the Gateway running, `openclaw models auth list --provider <id>` notes when a
saved profile hides an environment key. Media generation failures with HTTP 401
or 403 name the credential source they used, such as
`auth source: profile openrouter:default`.
Plugin tools with their own key settings, such as web search, document their own
key lookup.

## Confirming an older account order

Some older versions added a paid key to your account order automatically. Chats, automations, reviews and recaps use only sign-ins until you confirm an older per-agent order that mixes keys and sign-ins. The list stays saved. Lists containing only keys need no confirmation.

An order in your config counts as your choice unless the recorded changes show that OpenClaw added the key automatically. If you restored an older config without its history, check `auth.order` before running jobs.

If all sign-ins fail or reach their limits, sign in again or wait for the limit to reset. To allow a paid key, save the order once using `openclaw models auth order set`. Use the account IDs shown by `openclaw models auth list`. Put the key last to use it only as a backup.

## Explicit auth order filtering

- When `auth.order.<provider>` or the stored auth-order override is set, `models status --probe` checks only profile ids in the resolved order. The stored override wins over `auth.order` config.
- A stored profile omitted from the explicit order is never tried. Checks report it with `reasonCode: excluded_by_auth_order` and the detail `Excluded by auth.order for this provider.`
- A compatible saved profile bound by `models.providers.<provider>.apiKey` takes precedence over the order. Named and provider-wide checks include that binding; a named check tests only the requested profile.
- A valid session pin is tried first even when it is omitted from the order. The ordered same-provider profiles are then retry candidates. A cooldown or disabled window applies only to the affected profile.
- Saving an API key can activate a profile listed ahead of a subscription profile. If that moves a configured model to metered API-key access, `models.authSetApiKey` returns the change in `billingRouteWarnings`. This is separate from `warning`, which says provider settings may not be applied yet.
- Setting or clearing an agent's stored auth order reports affected billing routes for any agent in the `models.authOrderSet` response's `billingRouteWarnings`.

## Setup replacements

When setup replaces a credential, it saves the new one as an inactive profile and
keeps the current connection. After one successful test turn, setup asks whether
to activate it. If you decline or the test fails, nothing changes, and you can
test the same saved sign-in again from Models. If activation needs a Gateway
restart, the replacement stays inactive until you retry setup. Ordinary login
takes effect immediately.

Noninteractive setup saves the replacement and prints
`openclaw models auth activate <profileId> --agent <id>` to test and activate it.
Interactive setup activates by default after a successful test.

Before downgrading to a version that ignores the inactive state, remove saved
inactive replacements or restore the state from before setup.

## Agent copy portability

Agents read credentials through the shared auth store. An agent without its own
profile uses the shared profile. The shared store is `state/openclaw.sqlite`
after `openclaw doctor --fix` relocates it. Until then, Doctor reports the legacy
`agents/main/agent/openclaw-agent.sqlite` owner and that agent cannot be deleted.

When `agents.defaults.authInheritance.agentId` names another agent, Doctor
relocates that agent's credentials if `main` has none. If both stores contain
credentials, Doctor changes neither and warns: keep shared credentials in one
store, then rerun `openclaw doctor --fix`. Agent-private credentials stay local.

When `main` is no longer in the agent roster and
`agents.defaults.authInheritance.agentId` still names `main`,
`openclaw models auth login --agent main --provider <id>` signs in to the shared
store. Every agent without its own profile for that provider uses the new
sign-in. This changes no agent's model, rejects `--set-default`, and keeps
agent-private credentials. Other unknown agent IDs are rejected.

Explicit copy flows, such as `openclaw agents add`, follow this policy:

| Profile type | Copied by default | Notes                                                                                                                                              |
| ------------ | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api_key`    | Yes               | Not copied with `copyToAgents: false`.                                                                                                             |
| `token`      | Yes               | Not copied with `copyToAgents: false`.                                                                                                             |
| `oauth`      | No                | Refresh tokens can be single-use. A provider may set `copyToAgents: true` when copying is safe; it applies only to inline access/refresh material. |

OAuth accounts that store `dpop` (an RFC 9449 device key bound to the refresh
token) are never copied, even with `copyToAgents: true`. The optional
`refreshExpiresAt` is the refresh grant's end time in epoch milliseconds; after
it, the account is ineligible and you must sign in again.

Profiles that are not copied stay available from the shared store unless the
target agent signs in and creates its own local profile.

`openclaw agent exec` keeps reading portable `api_key` and `token` profiles from
the shared store while it runs with temporary state, without saving copies. The
configured agent's local profiles still win. Shared OAuth profiles are excluded,
even with `copyToAgents: true`. `--auth-env-only` disables stored credentials.

<a id="provider-boundary-oauth-outcomes" />

## OAuth refresh failures

A refresh failure keeps or ends the stored sign-in depending on whether the
provider documents that its refresh grant can be reused:

| Provider                                                                         | Lost response, timeout, or HTTP 429/5xx                                                                                                       |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Google (managed Meet, Vertex `authorized_user` ADC), Microsoft (Teams delegated) | Sign-in kept; a later refresh retries.                                                                                                        |
| xAI                                                                              | 429/5xx and transient OAuth `error` codes such as `temporarily_unavailable` keep the sign-in. A lost or unreadable response requires sign-in. |
| OpenAI, Anthropic, GitHub, X, MCP, Chutes, MiniMax, Radius, Twitch               | Sign-in required.                                                                                                                             |

Final OAuth errors such as `invalid_grant` and `invalid_client` always require
sign-in. xAI also treats `invalid_request` and `access_denied` as final. For
other providers, a 4xx carrying them requires sign-in, and a Google or Microsoft
429/5xx carrying them keeps the sign-in. Invalid returned credentials (such as a
missing `access_token`) and explicit token rejection require sign-in, except for
Vertex ADC, which reports an invalid returned token as retryable. A
transient failure puts the profile in a cooldown that starts at 30 seconds and
grows to at most five minutes.

<a id="recovering-an-interrupted-rotating-refresh" />

Restarting does not clear an interrupted refresh. When a refresh error asks for
sign-in, sign in through the credential's owner:

- System or agent model profiles: select **Sign in again** on the account in
  **Models** (shown for `refresh_failed`), or run
  `openclaw models auth login --provider <id>` for the affected agent or profile.
  Personal model accounts reconnect from **Settings → Profile → Connected accounts**.
- Shared MCP OAuth: ask the agent to connect `<name>` in a direct chat, or run
  `openclaw mcp login <name>`. Saved tokens stay until the new sign-in completes.
  Per-requester MCP users use their own sign-in flow.
- GitHub accounts: reconnect the affected shared or personal connection through
  its account setup.
- Twitch: reauthorize the bot account and replace its access and refresh grant
  together, including after a 429/5xx or lost response. Do not clear plugin state
  to replay the old refresh token.

Never copy another person's grant or edit SQLite rows by hand.

OAuth re-authentication keeps the existing profile id only when the provider can
prove the new credential belongs to the same account. Otherwise the account gets
a new profile id. A session pinned to an unavailable profile stays pinned and
shows a warning. To recover, select a configured account with `model@profile`, or
reconnect the intended account with
`openclaw models auth login --provider <provider> --profile-id <selected-profile-id>`.

## Personal model accounts

Accounts connected from **Settings → Profile → Connected accounts** belong to one
person, and a run uses only the personal account selected by its session. If you
unlink an account, sessions already pinned to it can still use it, but new
sessions do not select it.

A pinned personal account can fail over to ordered shared accounts for the same
provider, never to another person's personal account. Reconnecting replaces only
your own credential. See [Per-person model accounts](/concepts/multi-user#per-person-model-accounts).

## Config-only auth routes

`auth.profiles` entries with `mode: "aws-sdk"` are routing metadata, not stored credentials. They are valid when the target provider uses `models.providers.<id>.auth: "aws-sdk"`, the route the plugin-owned Amazon Bedrock setup writes. These profile ids may appear in `auth.order` and session overrides even when no matching entry exists in the credential store.

Do not write `type: "aws-sdk"` into the credential store; stored credentials are only `api_key`, `token`, or `oauth`. If a legacy `auth-profiles.json` has such a marker, `openclaw doctor --fix` moves it to `auth.profiles` and removes the marker from the store.

## Model catalog discovery

Model discovery uses the same auth order and eligibility rules.

- `selected_auth_profile_unavailable`: the selected stored profile was removed. Restore the credential or select another profile. Registering the model does not fix missing authentication.
- `unavailable`: every eligible OAuth profile failed, or an environment-backed profile's value is missing. For a missing value on a Gateway, restore the secret and run `openclaw secrets reload` before retrying.

See the
[model inventory contract](/concepts/models#selection-source-and-fallback-strictness)
for catalog failure and recovery.

<a id="probe-target-resolution" />

## Check target resolution

- Check targets can come from auth profiles, environment credentials, or `models.json` (result `source`: `profile`, `env`, `models.json`).
- If a provider has credentials but OpenClaw cannot resolve a model candidate that can be tested for it, `models status --probe` reports `status: no_model` with `reasonCode: no_model`.

## External CLI credential discovery

- External CLI credentials are discovered only when the provider, runtime, or auth profile is in scope for the current operation, or when a stored profile for that source already exists.
- Read-only and status commands never read macOS Keychain. They use file-backed external CLI credentials only.

Codex owns its native login, and OpenClaw does not import it automatically. To use
it for a configured `openai:default` OAuth profile, import it with
`openclaw models auth login --provider openai --method oauth` (add
`--agent <id>` for a specific agent). The import keeps the `openai:default` ID
when that profile is declared in `auth.profiles`, the source is the current
native Codex home, and no other managed OpenAI OAuth profile exists. Otherwise
it reports a new profile ID to use.

When upgrading from a version before 2026.9.5, run that import if `openai:default`
is declared but missing from an agent's store. `openclaw doctor --fix`, Doctor
lint, and Gateway startup warn with the command.

<a id="oauth-secretref-policy-guard" />

## OAuth and SecretRefs

SecretRefs are for static credentials only. A `type: "oauth"` credential rejects
SecretRefs in any credential field, and an `auth.profiles.<id>.mode: "oauth"`
profile rejects SecretRef `keyRef`/`tokenRef` input. Violations are hard errors
at startup, reload, and profile resolution. See the
[SecretRef credential surface](/reference/secretref-credential-surface).

<a id="legacy-compatible-messaging" />

## Legacy auth files

When an agent's SQLite auth store is empty and a retired `auth-profiles.json` is
beside it, providers named in that file fail with
`AUTH_PROFILE_MIGRATION_REQUIRED`; unrelated providers keep working. Unreadable
or unrecognized legacy data blocks the whole agent. The refusal stays until
`openclaw doctor --fix` imports and archives the file; editing or removing the
file does not clear it. See [Storage](/concepts/oauth#storage-where-tokens-live).

## Client identities and paired tokens

Client private identities and paired device tokens live in the local
`client/credentials.sqlite`, also when the Gateway uses PostgreSQL. They are
separate from model auth profiles.

If the shared SQLite main file is missing but its WAL, shared-memory file, or
rollback journal remains, credential startup requires recovery: restore the
matching main database and sidecars. Automatic rollback restores the pre-upgrade
credentials; clients paired between upgrade and rollback must pair again. See
[credential migration and recovery](/reference/database-schemas/versioning#local-client-credentials).

<a id="plugin-sdk-oauth-validation" />
<a id="long-running-custom-transport-requests" />

## Plugin SDK

- `resolveApiKeyForProfile` accepts a `validateOAuthCredential` callback: see [agent runtime helpers](/plugins/sdk-runtime/agent).
- Custom transports can renew credentials per request with `requestAuth`: see [per-request credentials in custom transports](/plugins/sdk-provider-plugins#per-request-credentials-in-custom-transports).

## Related

- [Secrets management](/gateway/secrets)
- [Auth storage](/concepts/oauth)
- [SecretRef credential surface](/reference/secretref-credential-surface) - which credential fields accept a SecretRef instead of a raw secret value
