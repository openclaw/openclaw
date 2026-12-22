---
summary: "Step-by-step guide to building a model provider plugin for OpenClaw"
title: "Building provider plugins"
sidebarTitle: "Provider plugins"
read_when:
  - You are building a new model provider plugin
  - You want to add an OpenAI-compatible proxy or custom LLM to OpenClaw
  - You need to understand provider auth, catalogs, and runtime hooks
---

Build a provider plugin to add a model provider (LLM) to OpenClaw: a model
catalog, API-key auth, and dynamic model resolution.

Acme AI is a fictional vendor used throughout this guide and its child pages.
Helpers named `fetchAcme*` in the samples are placeholders for your own vendor
API calls, not exported OpenClaw functions.

<Info>
  New to OpenClaw plugins? Read [Getting Started](/plugins/building-plugins)
  first for package structure and manifest setup.
</Info>

<Tip>
  Provider plugins add models to OpenClaw's normal inference loop. If the
  model must run through a native agent daemon that owns threads, compaction,
  or tool events, pair the provider with an [agent
  harness](/plugins/sdk-agent-harness) instead of putting daemon protocol
  details in core.
</Tip>

Auth method facts for native harnesses and nodes:

| Field                                     | Use                                                                                                                                                                                                                                                                         |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentRuntimeId` with `defaultModel`      | Return when sign-in belongs to a native harness. Applies to the selected agent's model entry.                                                                                                                                                                               |
| `ProviderAuthContext.agentId`             | The target agent, when the caller has one.                                                                                                                                                                                                                                  |
| `ProviderAuthResult.nativeRuntimeConsent` | Accepted harness IDs, only after explicit user consent. Do not infer consent from a successful login or keep your own permission store.                                                                                                                                     |
| `ProviderAuthContext.nodes`               | Optional `list` and `invoke` for paired nodes, for example to finish a loopback redirect. Same shapes as `api.runtime.nodes`, but `invoke` takes no `scopes` or `sessionKey`. Present only when sign-in runs inside the Gateway. Calls follow `node.invoke` command policy. |

## Checklist before you open a provider PR

- **Live listing.** If the vendor has a model-list API, list the account's models live with
  [live model discovery](/plugins/sdk-provider-plugins/model-catalogs#live-model-discovery).
  Set `catalog.liveModelDiscovery` on the entry **and** declare
  `modelCatalog.discovery: { "<provider>": "refreshable" }` (equivalent to `runtime`) in the
  manifest. Without the manifest half, the Gateway never refreshes the provider.
  `src/plugins/contracts/provider-live-listing.contract.test.ts` enforces this for bundled
  hosted providers.
- **Thinking from catalog data.** Put the profile on the manifest row, not in a
  `resolveThinkingProfile` hook: `compat.defaultThinkingLevel`, `thinkingLevelMap`,
  `compat.supportedReasoningEfforts`, `compat.adaptiveThinking`, `compat.thinkingRequired`, and
  `compat.thinkingLevelLabels`. Use `compat.thinkingLevels` when the offered ladder differs from
  the map. Add the row to
  `src/plugins/contracts/catalog-thinking-profiles.contract.test.ts`.
- **Row IDs match the listing.** Use the ID the vendor returns. `modelIdNormalization` aliases
  only fold what users type.
- **Connection-only setup.** Save the endpoint and credential through
  `createProviderConnectionPresetAppliers`. Do not copy catalog rows into config, except under
  `models.mode: "replace"`.
- **Docs.** Add `docs/providers/<id>.md` and list the provider alphabetically on the provider
  index.
- **Proof.** Run a real agent turn with a real key on an isolated Gateway that looks like a real
  install: enable other common bundled plugins with credentials, and save the key through the
  Control UI or `openclaw models auth paste-api-key`. Set
  `OPENCLAW_DEBUG_MODEL_TRANSPORT=1` and check that the
  `[model-fetch] start provider=<id> … url=` line names your vendor's endpoint.
- **Stay inside your provider.** `normalizeTransport` receives other providers' transports:
  return nothing unless the context names your provider or your endpoint.
  `augmentModelCatalog` and `resolveExternalAuthProfiles` run globally: return only your own
  providers' rows and profiles.
  `src/plugins/contracts/provider-transport-scope.contract.test.ts` checks bundled hooks.
- **New model for an existing provider.** Add catalog data, not code. Search every provider for
  the predecessor model ID before adding an exact-ID rule.

## Import an existing credential during sign-in

An auth method can declare `credentialImport` with a `migrationProviderId`, an exact `itemId`,
and a `credentialKind` (`api_key`, `oauth`, or `token`). `models auth login` then tries the
import before interactive sign-in. `--force`, `--profile-id`, and `--set-default` skip it.

The migration plugin declares its ID in `contracts.migrationProviders` and can export
`buildMigrationProvider()` from a lightweight top-level `migration-provider-api.ts`. Disabled or
denied plugins are not used.

- Item details must contain the matching `provider` and `credentialKind`. A migrated result also
  supplies the saved `profileId`.
- Honor cancellation, reread the source before persisting, and reject a changed credential.
- Login passes `configPatchMode: "none"`, so the import keeps model defaults and restrictions.
- Unavailable storage or an unusable OAuth profile continues to interactive sign-in. A failed
  selected import stops the operation.

## Read a selected personal account

`isUserModelAuthProfileId` and `withPersonalAuthProfileStore` from
`openclaw/plugin-sdk/provider-auth-runtime` read an explicitly selected personal account. The
predicate recognizes an ID; it does not authorize access.

Inside the store callback, await `owner.read()`. Before using the credential or disclosing an
account-specific result, compare it with the synchronous `owner.readCurrentCredential()`.
Reconnects and ownership changes invalidate it.

For an agent or shared auth store, use `withAuthProfileStoreAtEffect`. Await `reader.read()` at
disclosure, compare the result with the prepared request, and call `reader.assertCurrent()`
immediately before the effect. The reader expires when the callback returns.

In both cases, keep the work inside the callback and keep your own authorization and cancellation
checks.

## Loopback OAuth callbacks

Bundled providers use `startProviderOAuthLoopbackCallbackServer` from
`openclaw/plugin-sdk/provider-auth-runtime` to bind the callback before opening the browser.
`waitForCallback()` returns an OAuth error or a validated code/state pair with
`parameters: URLSearchParams`. Always call `close()` in `finally`.

| Option                 | Effect                                                                                                                                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deferResponse: true`  | Finish token exchange and identity checks, then call `complete({ status, body, contentType })`. Abort, `timeoutMs`, and browser disconnection still close the response but do not cancel your exchange. |
| `bindHostname`         | Add a loopback host to those resolved for the redirect hostname.                                                                                                                                        |
| `bindOnlyHostname`     | Bind only `localhost`, `127.0.0.1`, or `::1`.                                                                                                                                                           |
| `redirectUrl` port `0` | Pick a free port. Use the returned `redirectUrl` in both the authorization URL and the token exchange.                                                                                                  |

## Report sign-in failures

Throw a `ProviderAuthFailure` from `openclaw/plugin-sdk/provider-auth` instead of a free-form
`Error`. Core maps each reason to one recovery (`retry`, `restart`, `fix-paste`,
`open-settings`, `wait`, or `admin`), which surfaces read from `failure.recovery`.

```ts
throw new ProviderAuthFailure("device_code_denied");
throw new ProviderAuthFailure("refresh_rejected", {
  providerDetail: binding.error,
  retryAfterMs: 30_000,
});
```

Valid reasons: `consent_denied`, `admin_blocked`, `device_code_expired`,
`device_code_denied`, `paste_wrong_attempt`, `paste_sign_in_page`,
`paste_no_code`, `callback_port_busy`, `secure_origin_unavailable`,
`relay_denied`, `grant_rejected`, `client_misconfigured`, `scope_missing`,
`network`, `provider_unavailable`, `rate_limited`, `timed_out`,
`host_network_blocked`, `refresh_rejected`, `account_unavailable`.

`providerDetail` is one provider-worded sentence with no commands; it defaults to core's sentence.
`retryAfterMs` carries the provider's wait hint. For an RFC 6749 `error=` value, use
`providerAuthFailureFromOAuthError`. With an older SDK, throw a plain `Error` named
`ProviderAuthFailure` with the same fields.

## Declare physical credential ownership

Providers use agent-scoped profiles by default. If the credential is a protected plugin-global
setting, declare `authScope: "plugin"` on both the `modelCatalog.providers` entry and the runtime
provider definition.

Plugin scope uses the provider's synchronous `resolveSyntheticAuth` hook. Read the host-prepared
plugin secret there; do not resolve cold SecretRefs or copy them into agent auth stores. Profile
pins are rejected, and there is no environment or `models.providers` fallback.

A no-auth marker establishes credential eligibility only, not service health or successful
inference.

## Handle model access after sign-in

`runModelsAuthLoginFlow` from `openclaw/plugin-sdk/provider-auth-login-flow-runtime` shows no
model-access prompt. If restrictions hide every model of the provider, it adds `<provider>/*` to
the restriction that governs the agent and returns `modelAccess: { message, applied }`. Show
`message` with the completion text. `applied: false` means the policy was saved but the running
Gateway has not confirmed it.

If the policy write fails, credentials stay saved and the flow throws
`ProviderAuthConfigApplyError`, which extends `ProviderCredentialsSavedError`. Report that
credentials were saved. Reserve the exchange with `createProviderLoginFlowRegistry` and
`reserveProviderLoginFlow`, and release it in `finally` with
`releaseProviderLoginFlow({ flows, flowKey, record })`.

### Keep hosted writes authorized

Hosted callers supply `signal` and `assertCurrent` to check the login, sender authority, and
selected provider/method before effects and after awaited work, including the model-access write.
An abort signal or matching login identifier alone is not authorization. `beforePersistentEffect`
prepares credential persistence.

## Submit JSON requests

These helpers come from `openclaw/plugin-sdk/provider-http`:

| Helper                                   | Use                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolveProviderApiKeyHttpRequestConfig` | Resolve credentials and HTTP policy for bundled Bearer-key providers. Pass `req`, `provider`, `missingApiKeyMessage`, and HTTP options. Set `jsonContentType: false` for multipart.                                                                                                                                    |
| `postJsonResponse`                       | JSON POST that returns a complete JSON response. Checks status, reads bounded JSON, and releases the transport. Takes `postJsonRequest` options plus `errorLabel`, optional `responseLabel`, `errorOptions`, `readOptions`, and `objectResponse: true` to require an object. No retries unless you pass retry options. |
| `postJsonRequest`                        | Streaming or binary responses and custom parsers. Release in `finally`.                                                                                                                                                                                                                                                |
| `fetchWithProviderHttpGuard`             | Guarded fetch when you own admission, parsing, and release. Always release in `finally`. DNS and SSRF are validated on every request.                                                                                                                                                                                  |

`errorOptions` and `readOptions` accept the options of `assertOkOrThrowHttpError` and
`readProviderJsonResponse`, including deadlines, byte limits, and credential-redaction headers.

## Walkthrough

<Steps>
  <Step title="Package and manifest">
    ### Step 1: Package and manifest

    <CodeGroup>
    ```json package.json
    {
      "name": "@myorg/openclaw-acme-ai",
      "version": "1.0.0",
      "type": "module",
      "openclaw": {
        "extensions": ["./index.ts"],
        "providers": ["acme-ai"],
        "compat": {
          "pluginApi": ">=2026.3.24-beta.2",
          "minGatewayVersion": "2026.3.24-beta.2"
        },
        "build": {
          "openclawVersion": "2026.3.24-beta.2",
          "pluginSdkVersion": "2026.3.24-beta.2"
        }
      }
    }
    ```

    ```json openclaw.plugin.json
    {
      "id": "acme-ai",
      "name": "Acme AI",
      "description": "Acme AI model provider",
      "providers": ["acme-ai"],
      "providerNames": {
        "acme-ai": "Acme AI"
      },
      "modelSupport": {
        "modelPrefixes": ["acme-"]
      },
      "setup": {
        "providers": [
          {
            "id": "acme-ai",
            "envVars": ["ACME_AI_API_KEY"]
          }
        ]
      },
      "providerAuthAliases": {
        "acme-ai-coding": "acme-ai"
      },
      "providerAuthChoices": [
        {
          "provider": "acme-ai",
          "method": "api-key",
          "choiceId": "acme-ai-api-key",
          "choiceLabel": "Acme AI API key",
          "groupId": "acme-ai",
          "groupLabel": "Acme AI",
          "cliFlag": "--acme-ai-api-key",
          "cliOption": "--acme-ai-api-key <key>",
          "cliDescription": "Acme AI API key"
        }
      ],
      "configSchema": {
        "type": "object",
        "additionalProperties": false
      }
    }
    ```
    </CodeGroup>

    - `providerNames` is the name people see in errors and model pickers.
    - `setup.providers[].envVars` lets OpenClaw detect credentials without loading your runtime.
    - `providerAuthAliases` lets a provider variant reuse another provider id's auth.
    - `modelSupport` is optional. It auto-loads your plugin from shorthand model ids such as
      `acme-large`.
    - ClawHub publishing requires `openclaw.compat.pluginApi` and `openclaw.build.openclawVersion`.
      `minGatewayVersion` falls back to `openclaw.install.minHostVersion`.

    The version strings are placeholders. Pin them to the OpenClaw release you build and test
    against.

  </Step>

  <Step title="Register the provider">
    A minimal text provider needs an `id`, `label`, `auth`, and `catalog`.
    `catalog` can call live vendor APIs and returns `models.providers` entries.

    ```typescript index.ts
    import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
    import { createProviderApiKeyAuthMethod } from "openclaw/plugin-sdk/provider-auth";

    export default definePluginEntry({
      id: "acme-ai",
      name: "Acme AI",
      description: "Acme AI model provider",
      register(api) {
        api.registerProvider({
          id: "acme-ai",
          label: "Acme AI",
          docsPath: "/providers/acme-ai",
          envVars: ["ACME_AI_API_KEY"],

          auth: [
            createProviderApiKeyAuthMethod({
              providerId: "acme-ai",
              methodId: "api-key",
              label: "Acme AI API key",
              hint: "API key from your Acme AI dashboard",
              optionKey: "acmeAiApiKey",
              flagName: "--acme-ai-api-key",
              envVar: "ACME_AI_API_KEY",
              promptMessage: "Enter your Acme AI API key",
              defaultModel: "acme-ai/acme-large",
            }),
          ],

          catalog: {
            order: "simple",
            run: async (ctx) => {
              const apiKey =
                ctx.resolveProviderApiKey("acme-ai").apiKey;
              if (!apiKey) return null;
              return {
                provider: {
                  baseUrl: "https://api.acme-ai.com/v1",
                  apiKey,
                  api: "openai-completions",
                  models: [
                    {
                      id: "acme-large",
                      name: "Acme Large",
                      reasoning: true,
                      input: ["text", "image"],
                      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
                      contextWindow: 200000,
                      maxTokens: 32768,
                    },
                    {
                      id: "acme-small",
                      name: "Acme Small",
                      reasoning: false,
                      input: ["text"],
                      cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
                      contextWindow: 128000,
                      maxTokens: 8192,
                    },
                  ],
                },
              };
            },
          },
        });

        api.registerModelCatalogProvider({
          provider: "acme-ai",
          kinds: ["text"],
          liveCatalog: async (ctx) => {
            const apiKey = ctx.resolveProviderApiKey("acme-ai").apiKey;
            if (!apiKey) return null;
            return [
              {
                kind: "text",
                provider: "acme-ai",
                model: "acme-large",
                label: "Acme Large",
                source: "live",
              },
            ];
          },
        });
      },
    });
    ```

    Users can now run `openclaw onboard --acme-ai-api-key <key>` and select
    `acme-ai/acme-large`. `registerModelCatalogProvider` supplies rows for list, help, and picker
    UI, covering `text`, `voice`, `image_generation`, `video_generation`, and `music_generation`.

    Auth helpers, from `openclaw/plugin-sdk/provider-auth` unless noted:

    | Helper                                                           | Use                                                                                                                                                                                                                                     |
    | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
    | `applyProviderAuthConfigPatch(config, result.configPatch, result)` | Apply an auth result yourself with the host's merge rules, including header deletions and `replaceDefaultModels`. Do not shallow-spread the patch.                                                                                    |
    | `findNormalizedProviderValue`, `resolveAuthProfileOrder`         | Look up and order credentials from a loaded store. The `agent-runtime` exports are deprecated; see the [removal timeline](/plugins/sdk-migration/removal-timeline).                                                                       |
    | `loadAuthProfileStoreForRuntimeAsync`                            | Read runtime auth profiles; optional third `env` argument. The synchronous `loadAuthProfileStoreForRuntime` is deprecated through 2026-12-31 and removed in the first January 2027 stable release.                                         |
    | `validateApiKey` option on `createProviderApiKeyAuthMethod`      | Return an error message to reject a resolved key before anything is saved. Runs for interactive, SecretRef, flag, environment, and saved-profile keys.                                                                                   |
    | `captureProviderApiKey(ctx, options)`                            | Bundled methods, from `openclaw/plugin-sdk/provider-auth-api-key`. Returns the resolved `apiKey` plus the original `input` and `mode` without saving. Build profiles from `input` and `mode` so SecretRefs stay references.               |
    | `persistProviderApiKey(ctx, profileId, { provider, resolved, metadata })` | Same subpath. Saves a resolved non-interactive key; returns `false` if conversion fails. Run vendor checks first.                                                                                                              |
    | `ctx.existingProfiles`                                           | Host-authorized `{ profileId, credential }` candidates for reconnecting. Offer reuse or a new account. If it is empty, do not load shared credentials.                                                                                  |

    An interactive method that mints a static token or API key can request protected storage on its
    returned profile:

    ```typescript
    return {
      profiles: [
        {
          profileId: "acme-ai:device",
          credential: { type: "token", provider: "acme-ai", token },
          secretStorage: {
            kind: "store",
            namePrefix: "ACME_AI_TOKEN",
          },
        },
      ],
    };
    ```

    OpenClaw stores the value in the protected local store and saves a `tokenRef` or `keyRef` in the
    profile. `namePrefix` must be an uppercase environment-style name; OpenClaw adds a stable
    suffix. Do not use this for rotating OAuth credentials or values that are already SecretRefs.

    For live `/models` discovery, catalog helpers, pricing normalization, and
    the narrower single-provider entry point, see [Provider model
    catalogs](/plugins/sdk-provider-plugins/model-catalogs).

  </Step>

  <Step title="Add dynamic model resolution">
    If your provider accepts arbitrary model IDs (like a proxy or router),
    add `resolveDynamicModel`:

    ```typescript
    api.registerProvider({
      // ... id, label, auth, catalog from above

      resolveDynamicModel: (ctx) => ({
        id: ctx.modelId,
        name: ctx.modelId,
        provider: "acme-ai",
        api: "openai-completions",
        baseUrl: "https://api.acme-ai.com/v1",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 8192,
      }),
    });
    ```

    If resolving needs a network call, return the model from `prepareDynamicModel`. Hooks that return
    nothing retry `resolveDynamicModel` after preparation.

  </Step>

  <Step title="Add runtime hooks (as needed)">
    Most providers only need `catalog` + `resolveDynamicModel`. Add hooks
    incrementally as your provider requires them.

    Start with the shared family builders in [Provider hook
    families](/plugins/sdk-provider-plugins/hook-families), then wire individual
    hooks with [Provider hook wiring](/plugins/sdk-provider-plugins/runtime-hooks).

  </Step>

  <Step title="Add extra capabilities (optional)">
    ### Step 5: Add extra capabilities

    A provider plugin can also register embeddings, speech, realtime transcription, realtime voice,
    media understanding, image generation, video generation, web fetch, and web search. One such
    **hybrid-capability** plugin per vendor is the recommended pattern; see
    [Internals: Capability Ownership](/plugins/architecture#capability-ownership-model).

    See [Provider voice capabilities](/plugins/sdk-provider-plugins/voice-and-audio) and
    [Provider media and search](/plugins/sdk-provider-plugins/media-and-search).

  </Step>

  <Step title="Test">
    ### Step 6: Test

    ```typescript src/provider.test.ts
    import { describe, it, expect } from "vitest";
    // Export your provider config object from index.ts or a dedicated file
    import { acmeProvider } from "./provider.js";

    describe("acme-ai provider", () => {
      it("resolves dynamic models", () => {
        const model = acmeProvider.resolveDynamicModel!({
          modelId: "acme-beta-v3",
        } as any);
        expect(model.id).toBe("acme-beta-v3");
        expect(model.provider).toBe("acme-ai");
      });

      it("returns catalog when key is available", async () => {
        const result = await acmeProvider.catalog!.run({
          resolveProviderApiKey: () => ({ apiKey: "test-key" }),
        } as any);
        expect(result?.provider?.models).toHaveLength(2);
      });

      it("returns null catalog when no key", async () => {
        const result = await acmeProvider.catalog!.run({
          resolveProviderApiKey: () => ({ apiKey: undefined }),
        } as any);
        expect(result).toBeNull();
      });
    });
    ```

  </Step>
</Steps>

## Publish to ClawHub

```bash
clawhub package publish your-org/your-plugin --dry-run
clawhub package publish your-org/your-plugin
```

`clawhub skill publish <path>` publishes a skill folder, not a plugin. Do not use it here.

## File structure

```
<bundled-plugin-root>/acme-ai/
├── package.json              # openclaw.providers metadata
├── openclaw.plugin.json      # Manifest with provider auth metadata
├── index.ts                  # definePluginEntry + registerProvider
└── src/
    ├── provider.test.ts      # Tests
    └── usage.ts              # Usage endpoint (optional)
```

## Catalog order reference

`catalog.order` controls when your catalog merges relative to built-in providers:

| Order     | When          | Use case                                        |
| --------- | ------------- | ----------------------------------------------- |
| `simple`  | First pass    | Plain API-key providers                         |
| `profile` | After simple  | Providers gated on auth profiles                |
| `paired`  | After profile | Synthesize multiple related entries             |
| `late`    | Last pass     | Override existing providers (wins on collision) |

Within each phase, up to four catalog hooks run concurrently. Completion order does not change
precedence.

## Per-request credentials in custom transports

`createStreamFn` receives an optional `requestAuth` capability with `version: 1` and
`resolve({ signal }): Promise<{ apiKey: string; assertCurrent(): void }>`, supplied for a selected
stored OAuth profile.

Before **every physical request**, including continuation and stream-recovery requests:

1. Await `resolve()`.
2. Call the result's `assertCurrent()` and check cancellation.
3. Dispatch. Do not cache the bearer, and do not fall back to `StreamOptions.apiKey` on rejection.

It rejects after the run closes, the auth selection changes, or cancellation. It does not retry HTTP
401 or replay conversations. When it is absent, use the static `apiKey`. It is omitted on older hosts
and other completion entrypoints, and for static keys, env-only scopes, `openclaw agent exec` with
state-database shared auth, setup verification of a replacement sign-in, and runtime-only external
OAuth profiles.

## Provider stream decorators

Two optional synchronous hooks, also available from the `provider-policy-api` artifact, adjust model
profiles. Neither may perform I/O:

| Hook                             | Contract                                                                                                                                                                                                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `resolveModelProfileClasses`     | Receives the provider, original model ID, runtime, task, and classes. Return replacement classes, keeping unrelated ones, or `undefined`.                                                                                                                    |
| `prepareModelProfileExtraParams` | Receives chat defaults and configured params. Return the full params object. Lower a default only when neither accepted spelling is an own property; explicit `undefined`, `null`, and `false` keep their meaning. Per-call overrides are applied afterward. |

`wrapStreamFn` receives optional request context:

- `modelParams`: per-model params only, with the agent's taking precedence. `extraParams` has the merged
  request params.
- `fallbackActive`: true when the attempt uses a fallback model.
- `modelCallUrgency`: `foreground`, `normal`, or `background`. Translate it only when the endpoint
  supports it and the operator enabled the behavior.

A wrapper that only decorates requests should return
`Object.assign(decoratedStream, { preservesGenericCompatibility: true })`. Without the flag, a
replacement stream owns request shaping and output normalization, including MiMo reasoning replay.

Providers that route OpenAI Responses through a proxy can use
`buildProviderStreamFamilyHooks("openai-responses-service-tier")` from
`openclaw/plugin-sdk/provider-stream-family`, only when the upstream is OpenAI and the API is
`openai-responses`. It shares Fast/Standard and service-tier precedence and preserves explicit payload
tiers.

ClawRouter takes permitted speeds from the key's `permittedServiceTiers`, or the model's pricing tiers
when absent. A fallback run steps an Ultrafast preference down to Fast or Standard if permitted. A
direct Fast or Ultrafast request is never silently downgraded or retried.

| Helper or callback                                  | Source                                           | Use                                                                                                                                                                                             |
| --------------------------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `applyProviderPayloadHook(options, payload, model)` | `openclaw/plugin-sdk/provider-stream-shared`     | For native transports that run `onPayload` themselves. Returns the replacement or original payload and stops when the signal aborts.                                                            |
| `StreamOptions.onProviderWait`                      | Stream options                                   | Report a wait with `"response"`, or `"slot"` only with evidence for this request. `null` clears it.                                                                                             |
| `createProviderWaitObserver`                        | `openclaw/plugin-sdk/provider-transport-runtime` | Delayed wait status after one second. Call `start()` at dispatch, `stop()` at the first response event and in cleanup, and `report("slot")` with evidence. Bound backend probes to the request. |

Bundled adapters also share these private helpers, which are not third-party contracts. All but the last
come from `provider-stream-shared`:

- `wrapProviderPayloadHook`: the optional fourth argument `inputObserver` defaults to `false`. Set it to
  `true` only when both policy callbacks leave input items unchanged.
- `mapAssistantMessageStream`: maps streams while keeping synchronous returns.
- `stripReasoningReplayPayload`: removes unsupported reasoning from an outbound payload. Never apply it to
  stored history.
- `applyOpenAICompletionsToolReasoning`: the native tools/reasoning wire policy. Qualify the endpoint and
  normalize model IDs first.
- `recordSuppressedReasoning`: for a `reasoning: false` model that returns thought fields.
- `provider-transport-runtime`: Anthropic thinking and output-cap handling for plugin-built clients.
- Anthropic Messages providers that need another SDK class or auth (Vertex, Bedrock Mantle) pass
  `createClient({ fetch, baseURL, maxRetries })` to `stream`. Pass the given `fetch` to the SDK client so
  requests keep OpenClaw's proxy, SSRF and redirect policy. The older `client` option is deprecated: a
  prebuilt client bypasses that policy, and support for it will be removed once published providers ship with `createClient`.

## Next steps

- [Channel Plugins](/plugins/sdk-channel-plugins) - if your plugin also provides a channel
- [SDK Runtime](/plugins/sdk-runtime) - `api.runtime` helpers (TTS, search, subagent)
- [SDK Overview](/plugins/sdk-overview) - full subpath import reference
- [Plugin Internals](/plugins/architecture-internals#provider-runtime-hooks) - hook details and bundled examples

## Where each section moved

Anchors from the single-page version still resolve here.

### Provider model catalogs

[Provider model catalogs](/plugins/sdk-provider-plugins/model-catalogs)

- <a id="live-model-discovery"></a>[Live model discovery](/plugins/sdk-provider-plugins/model-catalogs#live-model-discovery)

### Provider hook families

[Provider hook families](/plugins/sdk-provider-plugins/hook-families)

- <a id="sdk-seams-powering-the-family-builders"></a>[SDK interfaces behind the family builders](/plugins/sdk-provider-plugins/hook-families#sdk-seams-powering-the-family-builders)

### Provider hook wiring

[Provider hook wiring](/plugins/sdk-provider-plugins/runtime-hooks)

- <a id="token-exchange"></a>[Token exchange](/plugins/sdk-provider-plugins/runtime-hooks#token-exchange)
- <a id="custom-headers"></a>[Custom headers](/plugins/sdk-provider-plugins/runtime-hooks#custom-headers)
- <a id="native-transport-identity"></a>[Native transport identity](/plugins/sdk-provider-plugins/runtime-hooks#native-transport-identity)
- <a id="usage-and-billing"></a>[Usage and billing](/plugins/sdk-provider-plugins/runtime-hooks#usage-and-billing)
- <a id="common-provider-hooks"></a>[Common provider hooks](/plugins/sdk-provider-plugins/runtime-hooks#common-provider-hooks)

### Provider voice capabilities

[Provider voice capabilities](/plugins/sdk-provider-plugins/voice-and-audio)

- <a id="speech-tts"></a>[Speech (TTS)](/plugins/sdk-provider-plugins/voice-and-audio#speech-tts)
- <a id="realtime-transcription"></a>[Realtime transcription](/plugins/sdk-provider-plugins/voice-and-audio#realtime-transcription)
- <a id="realtime-voice"></a>[Realtime voice](/plugins/sdk-provider-plugins/voice-and-audio#realtime-voice)
- <a id="media-understanding"></a>[Media understanding](/plugins/sdk-provider-plugins/voice-and-audio#media-understanding)

### Provider media and search

[Provider media and search](/plugins/sdk-provider-plugins/media-and-search)

- <a id="embeddings"></a>[Embeddings](/plugins/sdk-provider-plugins/media-and-search#embeddings)
- <a id="image-and-video-generation"></a>[Image and video generation](/plugins/sdk-provider-plugins/media-and-search#image-and-video-generation)
- <a id="web-fetch-and-search"></a>[Web fetch and search](/plugins/sdk-provider-plugins/media-and-search#web-fetch-and-search)

## Worker resource receipts

A worker provider may advertise `supportsResourceReceipts: true` on its `WorkerProvider` registration.
This promises exact-resource handling in provision replay, inspection, and destruction, not disk
retention.

`WorkerResourceReceipt` has version `1`, the exact `leaseId`, and an `identity` map of immutable provider
fields: 1–16 ASCII identifier keys (up to 64 characters) with nonempty trimmed string values up to 2,048
characters and no control characters. Never include credentials or bearer URLs.

- During provisioning, await `options.recordResourceReceipt(receipt)` as soon as the resource can be
  identified, before setup, enrollment, or cleanup affects it. Return the same receipt with the lease.
- Later calls carry `resourceReceipt`. Verify it against provider facts; never replace it or allocate a
  successor.
- Inspection returns the same receipt with the status, including `destroyed`. Throw when the observation is
  unavailable or mismatched.
- Destruction checks `assertCurrent` before each effect and resolves only after deletion of that exact
  resource is confirmed. The host can retry it after a restart.
- Leases with a receipt refuse providers that no longer advertise this capability.

### Native web search codecs

`openclaw/plugin-sdk/provider-web-search` exports `nativeWebSearchCodecs` for Brave web search, Exa search,
Parallel REST search, and SearXNG JSON search. Each declares its HTTP method, builds the query or body, and
projects results with untrusted-content marking.

It also exports `buildResponsesSearchRequest`, `buildResponsesSearchPayload`,
`requireResponsesSearchTextAndCitations`, `requireResponsesSearchTextCitationsAndInline`, and
`ResponsesSearchResponse` for Responses-style search. The request builder sets `store:false`. Inline offsets
are opt-in.

Callers own credentials, endpoint admission, SSRF policy, cancellation, response limits, caching, and
billing.

## Related

- [Plugin SDK setup](/plugins/sdk-setup)
- [Building plugins](/plugins/building-plugins)
- [Building channel plugins](/plugins/sdk-channel-plugins)
- [Model providers](/concepts/model-providers)
