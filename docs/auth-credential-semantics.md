---
summary: "Credential eligibility and resolution rules for auth profiles"
title: "Auth credential semantics"
read_when:
  - Working on auth profile resolution or credential routing
  - Debugging model auth failures or profile order
---

These rules decide which credential a model request uses and whether a saved
profile is usable. Profile ordering, runtime credential resolution,
`openclaw models status --probe`, and `openclaw doctor` auth checks all apply the
same rules.

For where credentials are stored and how OAuth sign-in and refresh work, see
[OAuth and auth storage](/concepts/oauth). For SecretRef inputs, see
[Secrets management](/gateway/secrets).

## Account status in Models

In **Settings → Models**, access-token expiry is separate from sign-in health.
**Access token expires in…** and **Access token expired** describe the
short-lived token, not the saved sign-in. **Ready** requires a ready catalog
result; without it, an account that reports only access-token expiry shows
**Credentials configured**.

| Status                   | Meaning                                                                                                                                   |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| **Sign in again**        | The OAuth credential is missing.                                                                                                          |
| **Sign-in unavailable**  | A refresh is pending or its outcome is unknown. It does not mean another login is required.                                               |
| **Credentials rejected** | The provider rejected authentication. Takes precedence over expiry. It does not say which credential failed, so it prescribes no sign-in. |

Static token expiry keeps its warning. Externally managed credentials stay
labeled as externally managed. Provider quota exhaustion and rate limits are
usage or connection results, not sign-out instructions.

<a id="stable-probe-reason-codes" />

## Stable check reason codes

Check results carry a `status` bucket (`ok`, `skipped`, `auth`, `rate_limit`, `billing`, `timeout`, `format`, `unknown`, `no_model`) plus a stable `reasonCode` when the check never reached a model call:

| `reasonCode`             | Meaning                                                                               |
| ------------------------ | ------------------------------------------------------------------------------------- |
| `excluded_by_auth_order` | Profile omitted from the explicit auth order for its provider.                        |
| `missing_credential`     | No inline credential or SecretRef is configured.                                      |
| `expired`                | Token or OAuth refresh grant has expired, or an OAuth refresh is still in progress.   |
| `refresh_failed`         | An OAuth refresh failed terminally; only a fresh sign-in recovers.                    |
| `invalid_expires`        | `expires` is not a valid positive Unix ms timestamp.                                  |
| `unresolved_ref`         | Configured SecretRef could not be resolved.                                           |
| `ineligible_profile`     | Profile is incompatible with provider config (includes malformed key input).          |
| `no_model`               | Credentials exist but no model candidate that can be tested resolved.                 |
| `media_endpoint`         | Profile is bound to another server, not this check’s endpoint. No chat check is sent. |

Eligibility checks report `ok` as the reason code for usable credentials.

For script compatibility, the first line of a check error is always:

`Auth profile credentials are missing or expired.`

Detail and the reason code follow on later lines in the form `↳ Auth reason [code]: ...`.

## Token credentials

Token credentials (`type: "token"`) support inline `token`, `tokenRef`, or both.

- A token profile with neither `token` nor `tokenRef` is ineligible (`missing_credential`).
- `expires` is optional. When present it must be a finite number of Unix epoch milliseconds greater than `0` and no larger than the maximum JavaScript `Date` timestamp (8640000000000000).
- An invalid `expires` (wrong type, `NaN`, `0`, negative, non-finite, or beyond that maximum) makes the profile ineligible with `invalid_expires`.
- An `expires` in the past makes the profile ineligible with `expired`.
- `tokenRef` does not bypass `expires` validation. Runtime resolution applies the same `expires` rules.
- Eligible profiles resolve token material from the inline value or `tokenRef`. Unresolvable refs report `unresolved_ref` in `models status --probe`.

## Manual API keys

Saving a manual API key in Models waits for the Gateway to apply any changed
provider binding before refreshing model authentication. If the Gateway cannot
confirm the change, the key stays saved and the response includes a restart
warning. The configured reload policy, including disabled reloads, is kept.
Removing a key is rejected if its binding or credential changed concurrently.

A provider `apiKey` value that names an existing compatible API-key or token
profile is a profile binding, not a literal key. Chat requests and model
discovery resolve the binding the same way, including provider and base-URL
compatibility checks. Values that do not name a stored profile are literal keys.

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

Some provider paths check the environment variable first. For non-Azure endpoints,
OpenAI image generation with an explicit `models.providers.openai.apiKey` uses
`OPENAI_API_KEY` before profile bindings and the configured key when that variable
is set, so update or unset it when rotating that key. For
[Azure image endpoints](/providers/openai/azure), the configured
`models.providers.openai.apiKey` takes precedence over `OPENAI_API_KEY`.

A saved profile therefore wins over an environment variable for the same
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

## Explicit auth order filtering

- When `auth.order.<provider>` or the stored auth-order override is set, `models status --probe` checks only profile ids in the resolved order. The stored override wins over `auth.order` config.
- A stored profile omitted from the explicit order is never tried. Checks report it with `reasonCode: excluded_by_auth_order` and the detail `Excluded by auth.order for this provider.`
- A compatible saved profile bound by `models.providers.<provider>.apiKey` takes precedence over the order. Named and provider-wide checks include that binding; a named check tests only the requested profile.
- A valid session pin is tried first even when it is omitted from the order. The ordered same-provider profiles are then retry candidates. A cooldown or disabled window applies only to the affected profile.
- Saving an API key can activate a profile listed ahead of a subscription profile (a new key, or a replacement for a disabled or cooling-down key). If that moves a configured model to metered API-key access, `models.authSetApiKey` returns the change in `billingRouteWarnings`, separate from `warning` (provider settings may not be applied yet). A move caused by the save's config change, such as binding a provider connection to the key, is logged with other config-write billing lines but not returned.
- Setting or clearing an agent's stored auth order reports affected billing routes for any agent in the `models.authOrderSet` response's `billingRouteWarnings`.

## Setup replacements

When setup replaces a credential, it saves the new one under a separate, inactive
profile ID. An inactive replacement never enters normal rotation, cannot be
pinned, and is never copied to another agent. After one successful tool-free
test turn, setup asks whether to activate it. Declining, or a failed test, keeps
the current connection. Models can test the same saved sign-in again without
another login. If activation needs a Gateway restart, the replacement stays
inactive until setup is retried. Ordinary login is still immediate.

Noninteractive setup saves the replacement and prints
`openclaw models auth activate <profileId> --agent <id>` to test and activate it.
Interactive setup activates by default after a successful test.

Older runtimes do not enforce the inactive state. Before downgrading, remove
saved inactive replacements or restore the state from before setup.

## Agent copy portability

Agents read credentials through the shared auth store. An agent without its own
profile uses the shared profile at runtime; secrets are not copied into its
store (`agents/<agentId>/agent/openclaw-agent.sqlite`). The shared store is
`state/openclaw.sqlite` after `openclaw doctor --fix` relocates it. Until then,
Doctor reports the legacy `agents/main/agent/openclaw-agent.sqlite` owner and
that agent cannot be deleted.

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

An interrupted refresh is not released by a restart or timeout, because the
provider may already have used the old grant. When a refresh error asks for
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
  to replay the old refresh token. A saved completed rotation retries only
  identity validation, not the token exchange.

Vertex ADC stays under its external owner. Never copy another person's grant or
edit SQLite rows by hand.

OAuth re-authentication keeps the existing profile id only when the provider can
prove the new credential belongs to the same account. A different or ambiguous
account gets a new profile id, so session pins never cross accounts. Pins to an
unavailable profile stay strict and emit a session warning. To recover, select a
configured account with `model@profile`, or reconnect the intended account with
`openclaw models auth login --provider <provider> --profile-id <selected-profile-id>`.

## Personal model accounts

Accounts connected from **Settings → Profile → Connected accounts** belong to one
person. Their credentials never enter shared or agent-local auth stores, and a
run loads only the personal account selected by its session. Unlinked personal
accounts stay usable by existing session pins but are not selected for new
sessions.

A pinned personal account can fail over to ordered shared accounts for the same
provider, never to another person's personal account. Reconnecting replaces only
your own credential. See [Per-person model accounts](/concepts/multi-user#per-person-model-accounts).

## Config-only auth routes

`auth.profiles` entries with `mode: "aws-sdk"` are routing metadata, not stored credentials. They are valid when the target provider uses `models.providers.<id>.auth: "aws-sdk"`, the route the plugin-owned Amazon Bedrock setup writes. These profile ids may appear in `auth.order` and session overrides even when no matching entry exists in the credential store.

Do not write `type: "aws-sdk"` into the credential store; stored credentials are only `api_key`, `token`, or `oauth`. If a legacy `auth-profiles.json` has such a marker, `openclaw doctor --fix` moves it to `auth.profiles` and removes the marker from the store.

## Model catalog discovery

Model discovery selects stored profiles with the same auth order and eligibility
rules. A cooldown on one model does not stop account-wide discovery.

- When a selected stored profile is removed, discovery reports `selected_auth_profile_unavailable`. Restore the credential or select another profile; registering the model does not fix missing authentication. Chat and agent commands keep an explicit same-provider selection so the error can show recovery steps.
- A configured SecretRef with a matching credential in the active runtime snapshot keeps discovered models available. Unresolved references do not.
- An environment-backed profile whose value is missing reports `unavailable` before any catalog request. On a Gateway, restore the secret and run `openclaw secrets reload` before retrying.
- When every eligible OAuth candidate fails, discovery reports `unavailable` with the attempted profiles instead of treating the provider as unconfigured. A usable fallback credential still supplies its own result.

Catalog failure and recovery follow the
[model inventory contract](/concepts/models#selection-source-and-fallback-strictness);
they do not change profile rotation or session pins.

<a id="probe-target-resolution" />

## Check target resolution

- Check targets can come from auth profiles, environment credentials, or `models.json` (result `source`: `profile`, `env`, `models.json`).
- If a provider has credentials but OpenClaw cannot resolve a model candidate that can be tested for it, `models status --probe` reports `status: no_model` with `reasonCode: no_model`.
- A profile explicitly bound to media on a different server is not sent to this check's endpoint unless it is also configured to use that endpoint. CLI and Gateway checks report `status: skipped`. CLI output also includes `reasonCode: media_endpoint`. Models shows **Not checked** and "Used on another server." This does not verify the media endpoint or its credential.
- An explicit `models.providers.<provider>.apiKey` profile binding or a configured chat profile pin for the selected agent to the checked endpoint keeps the profile eligible for chat checks. A media route sharing the checked endpoint also keeps its normal checks. Discovery and model checks use their own endpoints, including environment and per-model URL overrides; matching profile names on other agents do not establish sharing. A `preferredProfile` hint is not an exclusive binding: use `profile` to bind a key to a private media endpoint.

## External CLI credential discovery

- External CLI credentials are discovered only when the provider, runtime, or auth profile is in scope for the current operation, or when a stored local profile for that source already exists.
- Auth-store callers choose an external-CLI discovery mode: `none` (persisted and plugin auth only), `existing` (refresh stored external CLI profiles), or `scoped` (a concrete provider or profile set).
- Read-only and status paths pass `allowKeychainPrompt: false`: they use file-backed external CLI credentials only and never read macOS Keychain.
- `/models` reuses external login evidence prepared with its catalog, so those providers stay visible without a second OpenClaw login.

Codex owns its native login. Status and model reads do not import its
credentials. A configured `openai:default` OAuth profile needs an explicit import:
`openclaw models auth login --provider openai --method oauth` (add
`--agent <id>` for a specific agent). When that profile is declared in
`auth.profiles`, the source is the current native Codex home, and no other
managed OpenAI OAuth profile exists, import keeps the profile ID and its model
and session pins. Otherwise import creates an account-scoped profile ID; use the
reported profile explicitly.

Since 2026.9.5, native Codex login no longer supplies a runtime-only
`openai:default` profile. If the declared `openai:default` profile is missing from an agent's store,
`openclaw doctor --fix`, Doctor lint, and Gateway startup warn with the import
command. The warning does not copy credentials or block the update. The
missing-profile error is a local lookup failure, not a provider HTTP 401.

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
separate from model auth profiles. The Gateway stays the authority for pairing
and revocation; a local cache does not grant access.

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
