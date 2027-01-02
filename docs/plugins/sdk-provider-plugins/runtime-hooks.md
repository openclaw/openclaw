---
summary: "Per-hook provider wiring for auth exchange, headers, transport identity, usage, and the hook order table"
read_when:
  - You need a token exchange, custom headers, or native transport identity
  - You are exposing provider usage and billing data
  - You want the provider hook order table and runtime fallback notes
title: "Provider hook wiring"
sidebarTitle: "Hook wiring"
---

Wire individual provider hooks when a family builder does not cover the
behavior. Part of the [Building provider plugins](/plugins/sdk-provider-plugins)
guide; start with [Provider hook
families](/plugins/sdk-provider-plugins/hook-families) for the shared builders.

## Model route policy

The `provider-policy-api` artifact resolves model routes through `resolveModelRoutes`. Its types come from
`openclaw/plugin-sdk/provider-model-types`.

| Field                                           | Contract                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ProviderResolveModelRoutesContext.routeIntent` | Secret-free intent: optional `runtimeId`, optional `authRequirement` (`"subscription"` or `"api-key"`), and `source` (`"explicit"` or `"inherited"`). Do not reload config or credentials to rebuild it.                                                                                                          |
| `preferredAuthRequirement`                      | Optional on a `ProviderModelRouteResolution` with `kind: "routes"`. Breaks ties only when both auth classes have eligible profiles and selection is automatic. Required profile bindings, configured provider auth, and explicit auth order win first. It never creates a credential or makes a profile eligible. |
| `runtimePolicy.compatibleIds`                   | Execution compatibility, separate from credential precedence.                                                                                                                                                                                                                                                     |
| `capability: "decision"`                        | Requests the route for decision execution. Return exactly one candidate, or null to keep the existing provider preparation.                                                                                                                                                                                       |
| Candidate `inference`                           | Capability facts for that exact route. Required when the physical route changes. Replaces the previous decision claim, even when `inference.decision` is omitted. Do not copy chat costs or credentials into it.                                                                                                  |

Use `normalizeModelCatalog` from `openclaw/plugin-sdk/provider-model-metadata` once, with raw manifest data and an
`ownedProviders` set, to validate static route metadata.

## Credential lookup cancellation

Pass your request's `signal` to `resolveApiKeyForProvider` from `openclaw/plugin-sdk/provider-auth-runtime`. It ends
your wait, not a refresh already in progress. Keep authentication errors distinct from a missing API key.

`buildTimeoutAbortSignal` from `openclaw/plugin-sdk/extension-shared` combines a caller signal with a timeout. Start it
before credential preparation when auth shares the request budget, and call its `cleanup` in `finally`.

## OAuth refresh configuration

`refreshOAuth(credential, config)` receives the caller's effective config as an optional second argument. Use it instead
of reloading global config.

Implement `isOAuthRefreshConfigured(profile, config)` when refresh needs profile-specific settings. Return false if the
saved token endpoint and config rule out refresh, so status and Doctor keep the sign-in guidance. Do not refresh or probe
the provider in it.

## Hook examples

Use `prepareRuntimeAuthV2` for credential exchange. Its context includes `capability: "chat" | "decision"` and a
transport model with required `id` and `provider`; `name`, `api`, `baseUrl`, and `headers` are optional.

The host prefers V2 when both hooks exist. The older `prepareRuntimeAuth` still works for chat, but a decision request
through it returns `unsupported-input`. Provider `auth: "none"` skips both. Both contexts accept an optional `signal`:
pass it to token requests and release resources when it aborts.

<Tabs>
  <Tab title="Token exchange">
    For providers that need a token exchange before each inference call:

    ```typescript
    prepareRuntimeAuthV2: async (ctx) => {
      const exchanged = await exchangeToken(ctx.apiKey);
      return {
        apiKey: exchanged.token,
        baseUrl: exchanged.baseUrl,
        expiresAt: exchanged.expiresAt,
      };
    },
    ```

  </Tab>
  <Tab title="Custom headers">
    For providers that need custom request headers or body modifications:

    ```typescript
    // wrapStreamFn returns a StreamFn derived from ctx.streamFn
    wrapStreamFn: (ctx) => {
      if (!ctx.streamFn) return undefined;
      const inner = ctx.streamFn;
      return (model, context, options) =>
        inner(model, context, {
          ...options,
          headers: {
            ...options?.headers,
            "X-Acme-Version": "2",
          },
        });
    },
    ```

    Headers accept `string | null`. Preserve `null` when merging: it removes a default header. Saved provider config and
    catalog headers are string-only. For direct HTTP clients, use `omitNullRequestHeaders` from
    `openclaw/plugin-sdk/provider-request-headers` after the final merge.

    The `maxRetries` stream option is deprecated and ignored by built-in text transports. Omit it in new wrappers.

  </Tab>
  <Tab title="Native transport identity">
    For providers that need native request/session headers or metadata on
    generic HTTP or WebSocket transports:

    ```typescript
    resolveTransportTurnState: (ctx) => ({
      headers: {
        "x-request-id": ctx.turnId,
      },
      metadata: {
        session_id: ctx.sessionId ?? "",
        turn_id: ctx.turnId,
      },
      websocket: {
        headers: {
          "x-session-id": ctx.sessionId ?? "",
        },
        degradeCooldownMs: 60_000,
      },
    }),
    ```

    `resolveWebSocketSessionPolicy` is deprecated but supported, with no published removal date. Move its fields under
    `resolveTransportTurnState.websocket`, which takes precedence. See the
    [removal timeline](/plugins/sdk-migration/removal-timeline).

  </Tab>
  <Tab title="Usage and billing">
    For providers that expose usage/billing data:

    ```typescript
    resolveUsageAuth: async (ctx) => {
      const auth = await ctx.resolveOAuthToken();
      return auth ?? null;
    },
    fetchUsageSnapshot: async (ctx) => {
      // fetchAcmeUsage is your plugin's own vendor API call, not an SDK export.
      return await fetchAcmeUsage(ctx.token, ctx.timeoutMs, {
        fetch: ctx.fetchFn,
        signal: ctx.signal,
      });
    },
    ```

    Declare the provider id in `contracts.usageProviders`. Automatic collection needs that contract and **both** hooks.
    With only `fetchUsageSnapshot`, the provider serves explicit callers but is not auto-discovered.

    | `resolveUsageAuth` result                                 | Meaning                                                              |
    | --------------------------------------------------------- | -------------------------------------------------------------------- |
    | `{ token, accountId?, subscriptionType?, rateLimitTier? }` | A usage credential with optional non-secret plan metadata.           |
    | `{ handled: true }`                                       | Handled, but no usable token. Skip generic API-key/OAuth fallback.   |
    | `null` or `undefined`                                     | Not handled. Continue with generic fallback.                         |

    - `ctx.signal` cancels collection. `ctx.fetchFn` already includes it; custom transports must forward it. An exhausted
      budget produces a visible `Timeout` snapshot.
    - Read a CLI backend's own login only when it is listed in `ctx.configuredCliBackends`.
    - When `ctx.requiredAuthProfileId` is set, report only that saved account, or return no usage. Never substitute a
      host-wide credential. Return the full result of `ctx.resolveOAuthToken()` to keep the profile ID.
      For a saved API key, use the requested key from `ctx.resolveApiKeyCandidatesFromConfigAndStore()`.
      Declare the supported types in [`providerUsageProfileTypes`](/plugins/manifest/setup-and-auth#setup-reference).

    - For regional endpoints, use `ctx.authProfileProvider` and the saved OAuth `ctx.authProfileTokenEndpoint`
      when available. A usage alias can cover several sign-in routes.

    `fetchUsageSnapshot` returns:

    - `plan`: subscription or key label
    - `windows`: resettable quota windows as used percentages
    - `billing`: `balance`, `spend`, or `budget` entries; `unit` is an ISO currency or a provider unit such as `credits`
    - `costHistory`: daily costs for the selected account. Keep organization-wide costs in the provider summary.
    - `summary`: compact context that fits none of those fields

    If a provider-wide request falls back to a different login, set `usageSource` to `"provider"`
    and omit the original account’s identity. Only use this fallback when `ctx.requiredAuthProfileId` is absent.

    A provider credit is not USD unless the upstream contract says so.

  </Tab>
</Tabs>

Custom `StreamFn` factories may return a producer stream, or a read-only stream with an async iterator and `result()`,
directly or through a Promise.

For external plugins, yield each live fragment as it arrives. OpenClaw uses delivery time when the iterator supplies no producer timestamp. A slow reader can increase that time. Forward the original event when possible so wrappers preserve any producer timestamp.

On `text_delta`, `thinking_delta` and `toolcall_delta`, set `buffered: true` when replaying held output or reconstructing a delta from a complete message, argument snapshot or final parser flush. Omit it for live fragments. Unmarked deltas count as live. If the first output is buffered, [request timing](/gateway/opentelemetry/model-calls-and-metrics#request-timing) reports only an upper bound.

Set `buffered: true` on `toolcall_start` if the opening event already contains populated tool arguments. Leave an empty start unmarked. This records an upper bound without executing the tool or changing when the adapter validates its arguments.

Bundled providers use `createAssistantMessageEventStream()` from `openclaw/plugin-sdk/llm` to timestamp events before queueing when timing is enabled. Bundled wrappers that copy an event should call `copyAssistantEventTimes(original, copy)` from `openclaw/plugin-sdk/provider-stream-shared` before yielding the copy. The package ships these runtime modules for bundled plugins but excludes their TypeScript declarations. The built-in stream makes `buffered` non-enumerable so the keys seen by existing consumers do not change. External plugins should forward the original event. A spread or JSON copy loses the flag and the producer timestamp. If you must rebuild a marked event, restore the flag with `Object.defineProperty(copy, "buffered", { value: true, enumerable: false })`. Timing then uses delivery time.

| Registration flag                         | Set only when                                                                                                                                                                                                                                                                                      |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supportsSystemPromptCacheBoundary: true` | Your `createStreamFn` transport handles the stable/dynamic prompt marker. Split it with `splitSystemPromptCacheBoundary` from `openclaw/plugin-sdk/provider-transport-runtime`, or `stripSystemPromptCacheBoundary` when caching is off, and never send the marker. By default OpenClaw strips it. |
| `transportIgnoresBaseUrl: true`           | Your transport never dials `baseUrl` (native IPC or a local SDK). Cron preflight then skips its reachability probe. Leave it unset for HTTP-backed transports such as ollama or LM Studio.                                                                                                         |

Google-family transports can use `buildGoogleSimpleThinking` and `buildGoogleGenerationConfig` from
`openclaw/plugin-sdk/provider-transport-runtime`. Pass the caller's original `maxTokens` once, before serializing.

Bundled transports that accumulate JSON tool arguments should call `createToolArgumentPreviewSchedule()` from
`openclaw/plugin-sdk/llm` once per tool call, and pass the accumulated length to it before `parseStreamingJson`. Keep
emitting every raw delta and validate the complete arguments at the end.

<Accordion title="Common provider hooks">
  OpenClaw calls hooks in roughly this order. Most providers use 2-3. See [Internals: Provider Runtime
  Hooks](/plugins/architecture-internals#provider-runtime-hooks) for the complete list.

| Hook                              | When to use                                                                                 |
| --------------------------------- | ------------------------------------------------------------------------------------------- |
| `catalog`                         | Model catalog or base URL defaults                                                          |
| `applyConfigDefaults`             | Provider-owned global defaults during config materialization                                |
| `normalizeModelId`                | Legacy/preview model-id alias cleanup before lookup                                         |
| `normalizeTransport`              | Same-origin `api` / `baseUrl` cleanup for its transport family before model assembly        |
| `normalizeConfig`                 | Normalize `models.providers.<id>` config                                                    |
| `applyNativeStreamingUsageCompat` | Native streaming-usage compat rewrites for config providers                                 |
| `resolveConfigApiKey`             | Provider-owned env-marker auth resolution                                                   |
| `resolveSyntheticAuth`            | Local/self-hosted or config-backed synthetic auth                                           |
| `prepareSyntheticAuth`            | Asynchronously verify external auth before synchronous availability reads                   |
| `resolveExternalAuthProfiles`     | Overlay provider-owned external auth profiles for CLI/app-managed credentials               |
| `shouldDeferSyntheticProfileAuth` | Lower synthetic stored-profile placeholders behind env/config auth                          |
| `resolveDynamicModel`             | Accept arbitrary upstream model IDs                                                         |
| `prepareDynamicModel`             | Return an asynchronously discovered model, or warm reusable metadata before sync resolution |
| `normalizeResolvedModel`          | Transport rewrites before the runner                                                        |
| `normalizeToolSchemas`            | Provider-owned tool-schema cleanup before registration                                      |
| `inspectToolSchemas`              | Provider-owned tool-schema diagnostics                                                      |
| `resolveReasoningOutputMode`      | Tagged vs native reasoning-output contract                                                  |
| `prepareExtraParams`              | Default request params                                                                      |
| `createStreamFn`                  | Fully custom StreamFn transport                                                             |
| `wrapStreamFn`                    | Custom headers/body wrappers on the normal stream path                                      |
| `reconcileLocalService`           | Cheap managed-service repair safe to repeat after health and before every request           |
| `resolveTransportTurnState`       | Native per-turn headers/metadata and WebSocket headers/cool-down                            |
| `resolveWebSocketSessionPolicy`   | Deprecated WebSocket compatibility hook; use `resolveTransportTurnState`                    |
| `formatApiKey`                    | Custom runtime token shape                                                                  |
| `loginOAuth`                      | Callback-based OAuth login for the session SDK `AuthStorage` API                            |
| `refreshOAuth`                    | Custom OAuth refresh                                                                        |
| `buildAuthDoctorHint`             | Auth repair guidance                                                                        |
| `matchesContextOverflowError`     | Provider-owned overflow detection                                                           |
| `classifyFailoverReason`          | Provider-owned failure classification and bounded retry schedules                           |
| `formatUserFacingError`           | Safe display text for a recognized provider error                                           |
| `isCacheTtlEligible`              | Prompt cache TTL gating                                                                     |
| `resolvePromptCacheLifetimeMs`    | Implicit prompt-cache lifetime                                                              |
| `buildMissingAuthMessage`         | Custom missing-auth hint                                                                    |
| `augmentModelCatalog`             | Synthetic forward-compat rows (deprecated - prefer `registerModelCatalogProvider`)          |
| `resolveThinkingProfile`          | Model-specific `/think` option set                                                          |
| `isBinaryThinking`                | Binary thinking on/off compatibility (deprecated - prefer `resolveThinkingProfile`)         |
| `supportsXHighThinking`           | `xhigh` reasoning support compatibility (deprecated - prefer `resolveThinkingProfile`)      |
| `resolveDefaultThinkingLevel`     | Default `/think` policy compatibility (deprecated - prefer `resolveThinkingProfile`)        |
| `isModernModelRef`                | Live/smoke model matching                                                                   |
| `prepareRuntimeAuthV2`            | Capability-aware token exchange before chat or decision inference                           |
| `prepareRuntimeAuth`              | Legacy chat exchange with a full runtime model; migrate to V2 for decision support          |
| `resolveUsageAuth`                | Custom usage credential parsing                                                             |
| `fetchUsageSnapshot`              | Custom usage endpoint                                                                       |
| `createEmbeddingProvider`         | Provider-owned embedding adapter for memory/search                                          |
| `buildReplayPolicy`               | Custom transcript replay/compaction policy                                                  |
| `sanitizeReplayHistoryAsync`      | Provider-specific replay rewrites with awaited transcript metadata after generic cleanup    |
| `sanitizeReplayHistory`           | Deprecated third-party replay compatibility hook; migrate to `sanitizeReplayHistoryAsync`   |
| `validateReplayTurns`             | Strict replay-turn validation before the embedded runner                                    |
| `onModelSelected`                 | Post-selection callback (e.g. telemetry)                                                    |

Hook contracts:

- `resolveSyntheticAuth` must be synchronous and bounded. Put external login checks in `prepareSyntheticAuth`, which
  receives config, environment, and a cancellation signal. A cancelled preparation must reject, not report a missing login.
- `classifyFailoverReason` returns a reason, or `{ reason, retryDelaysMs? }`. Each array entry is the exact wait in
  milliseconds before the next same-model retry; its length caps the retries. Do not add your own retry loop.
- `prepareRuntimeAuthV2` and `prepareRuntimeAuth` can return `fallbackPricing` when prices depend on the credential:
  `{ provider, modelId, baseUrl, rates }`. `rates` takes `input`, `output`, `cacheRead`, and `cacheWrite` in USD per million
  tokens. The host fills only prices the model lists in `cost.unpriced`, so a set price, including `0`, wins. The provider,
  model ID, and final base URL must match exactly. The host ignores the quote when the model has `tieredPricing`, or when
  request or model headers replace the provider's own auth. Leave out rates you do not know. If you only quote prices,
  return `ctx.apiKey` with `exchanged: false`. Otherwise the host treats the key as exchanged and skips the configured
  `authHeader`. See
  [Model prices](/gateway/config-tools/custom-providers#model-prices).
- `matchesRequestScopedPaymentError({ code, errorType })` is called only for a typed HTTP `402` on the owning provider.
  Return `true` only for codes or types that unambiguously reject this request rather than the shared credential. Account
  billing, temporary quota windows, and all HTTP `429` responses keep their existing handling when the matcher does not apply.
- `matchesContextOverflowError` and `classifyFailoverReason` never trigger plugin discovery during an error.
- `formatUserFacingError(ctx)` returns only safe user text, or `undefined` for the default copy. It does not affect retries.
- Replay hooks receive writable copies. In-place edits apply even when a hook returns `null` or `undefined`; return an array
  to replace history. The stored transcript does not change.
- `reconcileLocalService` runs only for a configured local service. Honor its abort signal, and reject on failure to block
  the request.
- `isCacheTtlEligible(ctx)` receives `provider`, `modelId`, optional `modelApi`, `baseUrl`, and `supportsPromptCacheKey`. It
  controls client-side idle pruning. On OpenAI,
  `supportsPromptCacheKey: false` disables it and custom proxy routes need explicit opt-in.
- `resolvePromptCacheLifetimeMs(ctx)` receives `provider`, `modelId`, optional `modelApi` and `baseUrl`, and
  `cacheRetention` (`"short"`, `"long"`, or absent). Return how long an idle entry survives when reads restart its clock.
  Return `undefined` for routes you did not measure, when reads do not restart the clock, or when the cache outlives an idle
  hour. It drives [keep-warm](/reference/prompt-caching#idle-keep-warm) (5 minutes to an hour) and the Control UI countdown.
- `normalizeConfig` and `resolveConfigApiKey` run without loading provider runtime. Amazon Bedrock uses the AWS SDK default
  chain with `auth: "aws-sdk"`.
- `resolveThinkingProfile(ctx)` receives `provider`, `modelId`, and optional `api`, `baseUrl`, `reasoning`, and `compat`.
  Without it, the ladder is the base levels plus `xhigh` or `max` declared in `compat.supportedReasoningEfforts` or
  `thinkingLevelMap`; only a `thinkingLevelMap` entry of `null` removes a base level. `catalogReasoningEfforts: true` means
  the effort metadata came from the live catalog, not operator config.
- `normalizeResolvedModel(ctx)` receives `ctx.phase === "configured"` after model overrides are merged; use that phase for
  decisions on effective capabilities. Discovery omits `phase` and may cache the result, so leave out request-specific
  choices. It can set `compactionThinkingDefault` for the preferred summary effort (default `low`).
- For a routed alias, the provider may set `ProviderRuntimeModel.wireModelId` to the exact upstream model ID it will send.
  Keep `id` as the selected identity. Omit `wireModelId` when they match. The runner uses the upstream ID to scope
  saved prompt and tool reuse; changing it rebuilds the prefix. It does not grant tools or select a model by itself.
- `resolveSystemPromptContribution` injects cache-aware system-prompt guidance for a model family. Prefer it over
  `before_prompt_build` for provider-specific behavior.

### Request output limits

`resolveRequestOutputTokens(model, options, transportLimit)` reports the reply limit your stream will send. Reuse the
stream's own calculation with the current model, `maxTokens`, `reasoning`, `thinkingBudgets`, `hasTools`, and, for Chat
Completions, `extraBody`. Do not make a provider call.

| Return                         | Meaning                                                                                                                                                                                                              |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Positive finite number         | The final limit after clamping.                                                                                                                                                                                      |
| `{ maxTokens, contextWindow }` | The request has its own serving window. `maxTokens` may be `null`. Add `additionalInput` for provider-added fields such as hosted tools, and `omitsResponseFormat: true` only when the configured format is dropped. |
| `null`                         | Unbounded output.                                                                                                                                                                                                    |
| `undefined`                    | Unknown limit or unsupported route.                                                                                                                                                                                  |

Only a known positive limit qualifies for the fixed-cost compaction exception. An external cache handle or an active
`before_model_request` hook also prevents it. If `wrapStreamFn` replaces the stream, you own the final limit: give the
returned function its own `resolveRequestOutputTokens`, which takes precedence, or return `transportLimit` unchanged if it
preserves the limit and window.

### HTTP helpers

The private `openclaw/plugin-sdk/provider-http` entrypoint gives bundled adapters `createProviderHttpError` and
`ProviderHttpError(message, { status })`. Keep the error instance when you change its message, so status and retry metadata
survive. `runHttpTlsPreflight(url, options)` probes reachability without redirects and separates certificate failures. Any
HTTP status means reachable; it does not check credentials.

### Thinking helpers

`resolveEffortThinkingProfile(compat?.supportedReasoningEfforts)` from `openclaw/plugin-sdk/provider-thinking-runtime`
(private, for bundled and official plugins) exposes exactly the advertised efforts. It accepts `off`, `minimal`, `low`,
`medium`, `high`, `xhigh`, and `max`, maps `none` to `off`, and prepends `off`. The default preference is `medium`, `high`,
`low`, then `off`. Missing metadata returns `undefined`; a list with no supported values returns an off-only profile.

`resolveOpenAIRequestReasoning(model, level)` from `openclaw/plugin-sdk/llm` returns `effort` and `thinkingEnabled` for stream
adapters. Read the level from each call's options before the wrapper context.

### Policy artifact hooks

Bundled and official plugins can export these from `provider-policy-api`. Context types come from
`openclaw/plugin-sdk/provider-model-types`. Share each policy with your request builder. None of them grants access or tool permissions.

| Hook                          | Return                                                                                                                                                                                                                                                      |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolveToolSearchMode(ctx)`  | `"tools"` to prefer structured Tool Search, `false` to veto the managed-local-service default, `undefined` to let the host decide. Explicit `tools.toolSearch` settings win.                                                                                |
| `resolveNativeWebSearch(ctx)` | `true` only when the route injects hosted search. Keep it synchronous, with no credential checks. The host then removes managed `web_search`. An explicit managed-provider selection stays authoritative. Context: `ProviderNativeWebSearchPolicyContext`.  |
| `resolveFastModeSupport(ctx)` | `false` only for a confirmed no-op Fast choice, `true` for an applicable mapping, `undefined` when facts are missing. Published as `supportsFastMode`. Does not reject `/fast`. Also register it on the provider. Context: `ProviderFastModePolicyContext`. |
| `resolveServiceTiers(ctx)`    | Known model or route tier limits, or `undefined`. `"default"` means Standard. `["default"]` with `false` Fast support shows disabled Standard controls. Also register it on the provider. Context: `ProviderFastModePolicyContext`.                         |

</Accordion>
