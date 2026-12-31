---
summary: "Manifest setup descriptors, auth choices, conversation discovery, and config UI hints"
read_when:
  - You are wiring a plugin into onboarding or provider setup
  - You need auth choices, CLI flags, or env vars read before runtime loads
  - You are labelling config fields for the setup and Control UI surfaces
title: "Manifest setup and auth fields"
sidebarTitle: "Setup and auth fields"
---

Manifest fields for setup, onboarding, and config forms. Part of the [Plugin manifest](/plugins/manifest) reference; the [top-level field reference](/plugins/manifest#top-level-field-reference) lists every field.

## Native conversation discovery

Plugins that expose conversations created outside OpenClaw declare `setup.nativeSessionCatalog` with a `label`, optional `description`, and optional `nodeCommands` naming their catalog read/list/resume commands.

- Users turn discovery on or off with the plugin's `config.sessionCatalog.enabled`. Core checks it before catalog reads, lists, activity checks, and the declared node commands.
- New declarations are off until the user opts in. Default `enabled` to `false` in your schema too; a schema default does not count as consent.
- Declare only commands that expose the native catalog, not separately authorized execution. Disabling discovery must not stop turns in a conversation that is already bound.
- Onboarding offers an unchecked enablement choice when all declared catalogs are off. Explicit values are always kept.
- Third-party manifests cannot use `legacyDefaultEnabled`.

After changing these declarations in the OpenClaw repository, run `pnpm native-catalogs:gen`.

## providerAuthChoices reference

Each `providerAuthChoices` entry describes one onboarding or auth choice. Setup resolves the entry's `provider` and `method` in your plugin; runtime wizard metadata does not need to repeat `choiceId`.

| Field                                | Type                                                                  | What it means                                                                                                                                                                                                     |
| ------------------------------------ | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`                           | `string`                                                              | Required. Provider id this choice belongs to.                                                                                                                                                                     |
| `method`                             | `string`                                                              | Required. Auth method id to dispatch to.                                                                                                                                                                          |
| `choiceId`                           | `string`                                                              | Required. Stable id used by onboarding and CLI flows.                                                                                                                                                             |
| `choiceLabel`                        | `string`                                                              | Method label and default action text. Falls back to `choiceId`.                                                                                                                                                   |
| `choiceHint`                         | `string`                                                              | Short helper text for the picker.                                                                                                                                                                                 |
| `icon`, `website`, `docsUrl`         | HTTPS URL                                                             | Artwork; product, sign-in, or installation page; guide comparing connection methods.                                                                                                                              |
| `platforms`                          | `string[]`                                                            | Gateway host platforms (Node.js names), such as `["darwin"]`. Omit for every platform; an empty or invalid value offers the choice on none.                                                                       |
| `assistantPriority`                  | `number`                                                              | Lower values sort earlier in interactive pickers.                                                                                                                                                                 |
| `assistantVisibility`                | `"visible"` \| `"manual-only"` \| `"detected-only"`                   | `manual-only` permits manual selection. `detected-only` offers the choice only after [local discovery](#local-discovery) succeeds.                                                                                |
| `deprecatedChoiceIds`                | `string[]`                                                            | Retired choice IDs. Setup rejects them and names this `choiceId`.                                                                                                                                                 |
| `groupId`, `groupLabel`, `groupHint` | `string`                                                              | Grouping of related choices. `groupLabel` is the picker heading.                                                                                                                                                  |
| `onboardingFeatured`                 | `boolean`                                                             | Show the group before the "More..." entry.                                                                                                                                                                        |
| `onboardingFree`                     | `boolean`                                                             | Offer this choice as the free start in first-run setup. Its sign-in must return a `defaultModel` that costs nothing; setup never substitutes another model.                                                       |
| `onboardingScopes`                   | `Array<"text-inference" \| "image-generation" \| "music-generation">` | Onboarding surfaces for this choice. Default `["text-inference"]`.                                                                                                                                                |
| `optionKey`                          | `string`                                                              | Internal option key for one-flag auth flows.                                                                                                                                                                      |
| `cliFlag`                            | `string`                                                              | CLI flag name, such as `--openrouter-api-key`.                                                                                                                                                                    |
| `cliOption`                          | `string`                                                              | Full option shape, such as `--openrouter-api-key <key>`.                                                                                                                                                          |
| `cliDescription`                     | `string`                                                              | Description used in CLI help.                                                                                                                                                                                     |
| `appGuidedSecret`                    | `boolean`                                                             | One pasted secret plus provider defaults is sufficient for app-guided setup.                                                                                                                                      |
| `appGuidedActionLabel`               | `string`                                                              | Text for the native sign-in or local model setup button, if different from `choiceLabel`.                                                                                                                         |
| `appGuidedDiscovery`                 | `boolean`                                                             | The runtime auth method supports read-only [local discovery](#local-discovery) through `appGuidedSetup`.                                                                                                          |
| `appGuidedAuth`                      | `"oauth"` \| `"device-code"`                                          | Interactive login that native setup clients can render.                                                                                                                                                           |
| `credentialOnly`                     | `boolean`                                                             | The method can save credentials without choosing or activating a starter model. Omitted means setup only, unless `channelLogin` opts the method into private chat.                                                |
| `channelLogin`                       | `{ aliases?: string[] }`                                              | Sign-in from private chat. Usually paired with `credentialOnly`; a harness-owned sign-in that saves no credential profile (returning `agentRuntimeId`) may declare it alone. See [Login choices](#login-choices). |
| `personalAccount`                    | `boolean`                                                             | Offer this method in Connected accounts; see [Personal accounts](#personal-accounts).                                                                                                                             |
| `modelTarget`                        | `"utility"`                                                           | Set up the `utilityModel` instead of the primary model; see [Utility model choices](#utility-model-choices).                                                                                                      |

Setup offers one free start. Set `onboardingFree` only on a choice that signs in through `appGuidedAuth` and returns an `api_key` credential. Its auth method must declare the free model as `starterModel`. If several installed plugins declare one, setup offers the first.

For `openclaw onboard --auth-choice`, `oauth` maps to `setup-token`. `claude-cli` switches to `anthropic-cli` with a warning in interactive onboarding; with `--non-interactive`, onboarding stops and asks for `--auth-choice anthropic-cli`.

### Local discovery

With `appGuidedDiscovery`, the auth method must expose:

| Hook                                | Contract                                                                                                         |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `appGuidedSetup.detect`             | Returns the detected candidate, if any. Read-only: no login, model pull, download, or config write.              |
| `appGuidedSetup.prepare`            | Rechecks the selected model and returns a config proposal.                                                       |
| `appGuidedSetup.detectAvailability` | Optional and read-only. Marks the choice as detected when the local service is reachable but no model qualifies. |

OpenClaw saves any returned credential and runs one confirmation turn without tools. It activates the proposal only if that turn succeeds. After a failure the credential is kept for retry.

A `detected-only` choice stays out of every picker until a check succeeds; `detect` and `detectAvailability` must both apply the provider's real model eligibility rules. Users can still select it explicitly with the CLI. If all of a provider's setup methods are `detected-only`, its configured models are not offered until a check succeeds.

### Utility model choices

`modelTarget: "utility"` writes the per-agent or default `utilityModel` without replacing a working primary. Omit it for the primary role.

Clients must send `modelTarget: "utility"` when activating such a choice, or the request is rejected. In detection results, `configuredModel` and `setupComplete` describe only the primary; `utilityModel` is separate. `setupModel` appears only when setup uses the utility model because no primary is configured.

### Login choices

**Connect** in Models requires `credentialOnly: true` plus `appGuidedAuth` or `appGuidedSecret`. Choices marked `appGuidedDiscovery` or `manual-only`, or outside text-inference onboarding, are excluded, as are descriptor-only `setup.providers[].authMethods` entries.

Bare `/login` lists providers with browser and device-code choices. Channels without command buttons show commands to copy.

`channelLogin` opts a browser or device-code method into private chat. Use `{}` when no alias is needed; aliases enable commands such as `/login codex`. The method must finish without asking chat for a secret, endpoint, or other free text. Methods that need such input hand off to the Control UI.

Most chat logins are also `credentialOnly`. A harness-owned sign-in — where the credential lives in the runtime's own store and the auth result saves no credential profile — may declare `channelLogin` without `credentialOnly`. Chat runs such a login through the credential-only persistence path: only the declared runtime policy for the result's default model, the provider's own `models.providers` entries, and the login's plugin/runtime enablement entries are applied; everything else in its configuration patch is dropped.

Browser-based `channelLogin` methods use `ctx.oauth.authorize` when the host supplies it. Pass your `state`, a `timeoutMs` deadline, and `buildAuthorizationUrl(redirectUrl)`; the host runs the HTTPS callback and returns `{ code, state }`. Keep your PKCE verifier and exchange the code yourself. Forward `ctx.signal` and recheck `ctx.assertCurrent` before external effects. Keep local and remote CLI completion for hosts without this capability.

### Personal accounts

Use `personalAccount` only when the provider permits it. The method runs with a credential-free environment and config, no agent directory, and plaintext input. It must:

- Return exactly one inline credential for its provider and honor cancellation.
- Not import a native CLI login, resolve a SecretRef, write credentials or config, or require model activation. `configPatch`, `defaultModel`, and the returned profile id are ignored.
- Mark credential prompts sensitive.
- Call `ctx.assertCurrent` immediately before every external effect (discovery, polling, token exchange) after a wait. With `fetchWithSsrFGuard`, pass it as `beforeRequest`. Also forward `ctx.signal` to cancel in-flight work. Standalone CLI/onboarding calls may omit `assertCurrent`.

### Account matching and sign-out

These are fields on the runtime auth method, not the manifest:

| Field                                               | Use                                                                                                                                                                                                                                                                            |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `matchesPersonalAccount(credential, existing)`      | Proves that an OAuth reconnect is the same provider account. Match the complete identity, not only an email or workspace. Without proof, a new account slot is created. API keys and static tokens match by literal value.                                                     |
| `revoke({ profileId, credential, config, signal })` | Adds a disconnect action beside **Sign out on this device**. Resolve when the grant is revoked or already invalid; OpenClaw then deletes the saved profile. Throw an `Error` with a user-facing message if the grant may still be active. The Gateway aborts after 30 seconds. |
| `disconnectLabel`                                   | Names the action. Default **Disconnect account**.                                                                                                                                                                                                                              |
| `accountManagementUrl`, `accountManagementLabel`    | HTTPS link to the provider's connected-apps page. Default label **Manage connected apps**.                                                                                                                                                                                     |

## setup reference

Use `setup` for metadata that setup and onboarding need before runtime loads.

```json
{
  "setup": {
    "providers": [
      {
        "id": "openai",
        "authMethods": ["api-key"],
        "envVars": ["OPENAI_API_KEY"],
        "authEvidence": [
          {
            "type": "local-file-with-env",
            "fileEnvVar": "OPENAI_CREDENTIALS_FILE",
            "requiresAllEnv": ["OPENAI_PROJECT"],
            "credentialMarker": "openai-local-credentials",
            "source": "openai local credentials"
          }
        ]
      }
    ],
    "cliBackends": ["openai-cli"],
    "configMigrations": ["legacy-openai-auth"],
    "requiresRuntime": false
  }
}
```

### setup fields

| Field              | Type       | What it means                                                                                                                                                                                        |
| ------------------ | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `providers`        | `object[]` | Provider setup descriptors.                                                                                                                                                                          |
| `cliBackends`      | `string[]` | Setup-time backend ids. Top-level `cliBackends` still describes CLI inference backends.                                                                                                              |
| `configMigrations` | `string[]` | Config migration ids owned by this plugin's setup surface.                                                                                                                                           |
| `requiresRuntime`  | `boolean`  | `true`: setup also runs `setup-api`. `false`: descriptors are sufficient, and OpenClaw never runs `setup-api` or `openclaw.setupEntry` (shipping one causes a diagnostic). Omitted: legacy fallback. |

Keep normalized `setup.providers[].id` and `setup.cliBackends[]` values unique across plugins. Ambiguous ownership blocks setup lookup.

Without an explicit `openclaw.setupEntry`, OpenClaw looks for `setup-api` at the package root or in package-local `dist/`. Diagnostics report providers or CLI backends that `setup-api` registers without a matching manifest declaration.

`setup.providers[].authMethods` can produce simple setup choices when there is no setup entry or `requiresRuntime` is `false`. Use `providerAuthChoices` for custom labels, CLI flags, onboarding scope, and assistant metadata.

Use top-level `providerUsageAuthEnvVars` for a billing or organization credential that should activate `resolveUsageAuth` but never be used for inference. These names are also blocked from workspace dotenv files and stripped from ACP child processes and sandboxes.

For a provider in `contracts.usageProviders`, use `providerUsageProfileTypes` to
list the saved credential types that can report usage for one account. Omit
this field to keep provider-wide reporting only. This example enables account
usage for sign-ins and saved API keys.

```json
{
  "contracts": { "usageProviders": ["acme"] },
  "providerUsageProfileTypes": { "acme": ["oauth", "api_key"] }
}
```

Use `token` for saved tokens. Only list types whose [usage hooks](/plugins/sdk-provider-plugins/runtime-hooks)
can honor `requiredAuthProfileId`. A host login or organization report cannot
stand in for the requested account.

If usage calls reuse the model request credentials, set
`providerRequest.providers.<id>.appliesToUsage` to `true`. When an operator
overrides the authorization header or sets a custom `request.auth`, Models
then shows only the provider summary. The hook must also decline an account
request if the transport replaces the selected credential.

### setup.providers reference

| Field          | Type       | What it means                                                                          |
| -------------- | ---------- | -------------------------------------------------------------------------------------- |
| `id`           | `string`   | Required. Provider id shown during setup.                                              |
| `authMethods`  | `string[]` | Setup/auth method ids supported without loading full runtime.                          |
| `envVars`      | `string[]` | Env vars that setup, status, and provider auth lookups can check before runtime loads. |
| `authEvidence` | `object[]` | Local checks for providers that can authenticate through non-secret markers.           |

`authEvidence` checks must stay cheap and local: no network calls, keychain or secret-manager reads, shell commands, or provider API checks.

| Field              | Type       | What it means                                                                                 |
| ------------------ | ---------- | --------------------------------------------------------------------------------------------- |
| `type`             | `string`   | Required. Always `local-file-with-env`.                                                       |
| `credentialMarker` | `string`   | Required. Non-secret marker returned when the evidence is present.                            |
| `fileEnvVar`       | `string`   | Env var containing an explicit credential file path.                                          |
| `fallbackPaths`    | `string[]` | File paths checked when `fileEnvVar` is absent or empty. Supports `${HOME}` and `${APPDATA}`. |
| `requiresAnyEnv`   | `string[]` | At least one listed env var must be non-empty.                                                |
| `requiresAllEnv`   | `string[]` | Every listed env var must be non-empty.                                                       |
| `source`           | `string`   | User-facing source label for auth/status output.                                              |

## configGroups reference

`configGroups` organizes the plugin's Settings page into titled sections. It does not add configuration keys or change validation, defaults, or runtime behavior.

```json
{
  "configGroups": [
    {
      "id": "connection",
      "title": "Connection",
      "order": 10,
      "properties": ["apiKey", "endpoint"]
    },
    { "id": "history", "title": "History", "order": 20, "properties": ["storage"] }
  ]
}
```

- Each entry requires a nonempty `id`, `title`, and `properties` array. Properties name immediate keys in `configSchema.properties`, not nested paths.
- Group ids and property assignments must be unique.
- Optional integer `order` sorts sections from lowest to highest (default `0`); ties keep manifest order.
- Unassigned properties appear under **Other**. Invalid grouping metadata falls back to the flat form.

## uiHints reference

`uiHints` maps config field names to rendering hints. Keys can use dots for nested fields, but no path segment may be `__proto__`, `constructor`, or `prototype`.

```json
{
  "uiHints": {
    "apiKey": {
      "label": "API key",
      "help": "Used for OpenRouter requests",
      "placeholder": "sk-or-v1-...",
      "sensitive": true
    }
  }
}
```

| Field          | Type             | What it means                                                                               |
| -------------- | ---------------- | ------------------------------------------------------------------------------------------- |
| `label`        | `string`         | User-facing field label.                                                                    |
| `help`         | `string`         | Short helper text.                                                                          |
| `tags`         | `string[]`       | UI tags. `url-secret` protects credentials embedded in URLs and leaves public URLs visible. |
| `advanced`     | `boolean`        | Marks the field as advanced.                                                                |
| `sensitive`    | `boolean`        | Marks the field as secret. `false` disables name-based secret detection.                    |
| `placeholder`  | `string`         | Placeholder text for form inputs.                                                           |
| `multiline`    | `boolean`        | Renders a non-sensitive string as a resizable textarea.                                     |
| `presentation` | `"phone-number"` | Display-only formatting for international (`+...`) numbers; raw values are unchanged.       |

Channel config sections inherit `help` for shared fields (`enabled`, `allowFrom`, `dmPolicy`, `groupPolicy`, `streaming`, and similar) at the channel root and under `accounts.<id>`. Declare your own `help` when the shared wording is wrong. Provider-specific keys such as credentials, hosts, and webhooks need their own hints.

When several plugins declare the same channel, the selected plugin owns its schema and hints. A field that any of them marks `sensitive: true` or `tags: ["url-secret"]` stays redacted.
