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

The lightweight `provider-policy-api` artifact resolves model routes through
`resolveModelRoutes`. Its context and result types are exported by
`openclaw/plugin-sdk/provider-model-types`.

`ProviderResolveModelRoutesContext.routeIntent` carries prepared, secret-free
consumer intent: an optional `runtimeId`, an optional `authRequirement`
(`"subscription"` or `"api-key"`), and `source` (`"explicit"` or `"inherited"`).
The host projects existing model/provider policy and inherited agent defaults;
plugins must not reload config or credentials to reconstruct it. This fact does
not grant credential access or change which runtimes can execute a route.

A `ProviderModelRouteResolution` with `kind: "routes"` can set
`preferredAuthRequirement`. Core applies that preference only when both
authentication classes have eligible profiles and selection is automatic.
Preparation and availability apply the same precedence: required consumer or
provider profile bindings select the account; configured provider authentication
constrains automatic selection to that billing route; explicit auth order ranks
the remaining eligible profiles. Inherited `routeIntent` and
`preferredAuthRequirement` only break ties after those choices. An environment
credential supplies fallback material without clearing configured authentication;
its mode is inferred only when no mode is configured. A preference does not create
a credential or make an unavailable or cooldown-blocked profile eligible.
Single-class selection keeps its existing behavior.

Providers can export pure, synchronous `normalizeMediaRequestBaseUrl({ provider, capability, baseUrl })` for `capability: "audio"`. Return the exact execution base URL, or `undefined` to preserve it. Perform no I/O or auth lookup, and preserve distinctions between custom endpoints.

`capability: "catalog"` resolves the API-key catalog endpoint using its configured, environment and default URL precedence.

Candidate order remains separate from credential precedence, and
`runtimePolicy.compatibleIds` continues to describe execution compatibility.
For example, OpenAI keeps both routes available for supported models using a
legacy official Completions adapter, prefers subscription authentication when
both kinds are eligible, and honors explicit API route intent. These are
additive fields on the existing contract; they add no hook or user setting.

For prepared Decision execution, `capability: "decision"` requests the physical
route before auth. Return one candidate; incompatible, indeterminate, or multiple
candidates are unsupported for this consumer. This does not change ordinary
chat multi-route selection. A missing hook or null result retains the existing
provider preparation path, including providers with no chat API.

A candidate can supply `inference` using the canonical model capability shape.
These facts describe that exact route. The Decision host consumes only
`inference.decision`; a supplied inference object replaces the previous Decision
claim, including an omitted decision capability. Without inference, the host
retains catalog Decision facts only when the physical route is unchanged.
A changed route needs a fresh capability claim. The host validates input against
the selected route before selecting credentials and does not normalize that
route a second time. Do not copy chat costs or credentials into route facts.

`normalizeModelCatalog` from `openclaw/plugin-sdk/provider-model-metadata` accepts
raw manifest data and an `ownedProviders` set. Use it once when loading static
route metadata to validate the canonical capability shape, rather than asserting
JSON types or maintaining a separate capability definition.

## Credential lookup cancellation

`resolveApiKeyForProvider` and `getRuntimeAuthForModel` load the host's authentication
runtime lazily. The host build selects that module, so SDK consumers do not need
to locate JavaScript files on disk, including in standalone executables.

Credential consumers using `resolveApiKeyForProvider` from
`openclaw/plugin-sdk/provider-auth-runtime` should pass their request's optional
`signal`. It ends the caller's wait for queued admission, a profile lock, or
OAuth settlement, not an already-claimed refresh's credential write. Started lock
acquisition remains owned through cleanup. Preserve non-missing authentication
errors rather than converting every failure into an absent API key.

`buildTimeoutAbortSignal` from `openclaw/plugin-sdk/extension-shared` combines a
caller signal with an operation timeout. Start it before credential preparation
when authentication shares the request budget, and call its `cleanup` in
`finally` to release the timer.

## OAuth refresh configuration

`refreshOAuth(credential, config)` receives the caller's effective OpenClaw config
as an optional second argument. Use that captured config for checks such as
regional endpoint compatibility instead of reloading global runtime config.
Existing one-argument hooks remain compatible, and direct callers can omit config.

Providers with profile-specific refresh requirements can implement `isOAuthRefreshConfigured(profile, config)` alongside `refreshOAuth`. Return false if the saved token endpoint and effective config rule out refresh. Status and Doctor then keep the sign-in guidance. This check must not refresh or probe the provider; omitting it preserves the existing provider capability check.

## Hook examples

Use `prepareRuntimeAuthV2` for credential exchange. Its context includes
`capability: "chat" | "decision"` and a transport model with required `id` and
`provider`; `name`, `api`, `baseUrl`, and `headers` are optional. Do not require
chat costs, context windows, or token limits to exchange credentials.

The host prefers V2 when both hooks exist. The shipped `prepareRuntimeAuth`
hook remains available for chat with its full `ProviderRuntimeModel` context.
A decision request cannot use a legacy-only exchange and returns
`unsupported-input`; migrate the hook to V2 before advertising decision support.
Explicit provider `auth: "none"` skips both hooks. Existing credential ownership
and caller cancellation checks apply before and after either exchange.

Both exchange contexts accept an optional `signal`. Pass it to token-exchange
requests and release their resources when it aborts. Embedded runs share their
existing deadline across credential lookup and exchange, including request-time
OAuth renewal. A timeout names the provider and auth step and fails the caller;
it does not install late credentials or continue without authentication. Durable
OAuth refresh settlement remains owned by the OAuth manager.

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

    Runtime model and stream-option headers accept `string | null`. Preserve
    `null` when merging headers: it removes a default header in the OpenAI SDK
    and is omitted when materializing headers for raw HTTP transports. Saved
    provider configuration and catalog headers remain string-only. For direct HTTP
    clients, use `omitNullRequestHeaders` from
    `openclaw/plugin-sdk/provider-request-headers` after the final header merge.

    Existing wrappers may still pass the deprecated `maxRetries` stream option,
    including `0`. Built-in text transports ignore it: the embedded runner owns
    retry budgeting, and SDK-internal retries stay disabled. New wrappers should
    omit the option. This shipped source contract is retained until a separately
    announced ordinary stable release and a published-plugin reader sweep confirm removal
    is safe; it does not change image-generation or native-runtime retry policy.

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

    The older `resolveWebSocketSessionPolicy` hook remains supported but is
    deprecated. Move its fields under `resolveTransportTurnState.websocket`;
    fields from the new hook take precedence during migration. The hook carries
    a TypeScript `@deprecated` annotation only: it has no compatibility-registry
    record and therefore no published removal date. See the [removal
    timeline](/plugins/sdk-migration/removal-timeline) for the surfaces that do.

  </Tab>
  <Tab title="Usage and billing">
    For providers that expose usage/billing data:

    ```typescript
    resolveUsageAuth: async (ctx) => {
      const auth = await ctx.resolveOAuthToken();
      return auth ? { token: auth.token } : null;
    },
    fetchUsageSnapshot: async (ctx) => {
      // fetchAcmeUsage is your plugin's own vendor API call, not an SDK export.
      return await fetchAcmeUsage(ctx.token, ctx.timeoutMs, {
        fetch: ctx.fetchFn,
        signal: ctx.signal,
      });
    },
    ```

    Both usage hooks receive an optional `ctx.signal` for collection cancellation.
    `ctx.fetchFn` already combines it with request cancellation; custom transports
    must forward `ctx.signal` to their I/O. Check cancellation before starting
    additional auth work after an await. An exhausted budget invokes neither hook
    and produces a visible `Timeout` snapshot. Core retains completed siblings and
    tracks unfinished work through cleanup, including auth-owned credential refresh.

    `resolveUsageAuth` has three outcomes. Return
    `{ token, accountId?, subscriptionType?, rateLimitTier? }` when the
    provider has a usage/billing credential (the optional fields carry
    non-secret plan metadata from the resolved profile into
    `fetchUsageSnapshot`). Return
    `{ handled: true }` only when the provider has definitively handled usage
    auth but has no usable usage token, and OpenClaw must skip generic
    API-key/OAuth fallback. Return `null` or `undefined` when the provider did
    not handle the request and OpenClaw should continue with generic fallback.
    `ctx.configuredCliBackends` lists the plugin's CLI backends that config routes
    agent turns through; a configured backend also admits the hook without an
    OpenClaw credential, so read a backend's own login only when it is listed.
    When `ctx.requiredAuthProfileId` is set, the caller wants quota for that saved
    account. `resolveOAuthToken` considers only that profile. Neither hook should
    substitute a host-wide credential; return no usage if the account cannot report it.

    Declare the provider id in `contracts.usageProviders`. When that manifest
    contract and **both** hooks are present, OpenClaw automatically includes
    the provider in usage collection without loading unrelated provider
    plugins. No core allowlist update is required.
    `fetchUsageSnapshot` returns the shared provider-neutral shape:

    - `plan`: provider-reported subscription or key label
    - `windows`: resettable quota windows as used percentages
    - `billing`: typed `balance`, `spend`, or `budget` entries; `unit` can be
      an ISO currency or a provider unit such as `credits`
    - `summary`: compact provider-specific context that does not fit those
      structured fields

    Keep currency semantics exact. A provider credit is not USD unless the
    upstream contract says so. A plugin that implements only
    `fetchUsageSnapshot` remains available for explicit/synthetic callers but
    is not auto-discovered, because OpenClaw cannot resolve its usage credential.

  </Tab>
</Tabs>

Custom `StreamFn` factories may return a producer stream or a read-only stream
with an async iterator and `result()`, either immediately or through a Promise.
Read-only streams are bridged into the runtime while preserving their final
`result()` independently of terminal-event completion. Existing synchronous
producer streams retain their completion identity and lazy result behavior.

Set `supportsSystemPromptCacheBoundary: true` on a provider registration
only when its `createStreamFn` transport understands the stable/dynamic
system-prompt boundary. Use `splitSystemPromptCacheBoundary` from
`openclaw/plugin-sdk/provider-transport-runtime` to checkpoint the stable
prefix separately, and consume the marker before sending any payload.
Use `stripSystemPromptCacheBoundary` when caching is disabled. By default,
OpenClaw strips the marker before invoking a custom transport.

Set `transportIgnoresBaseUrl: true` on a provider registration only when its
`createStreamFn` transport never dials the configured `baseUrl` (native IPC,
a local SDK, or another non-HTTP transport). The configured address may then
be a placeholder, so cron endpoint preflight skips its reachability probe and
any cached probe failure for that provider and leaves reachability to
inference. HTTP-backed custom transports (for example ollama or LM Studio)
must leave this unset so local endpoint checks keep running.

Google-family transports can use `buildGoogleSimpleThinking` and
`buildGoogleGenerationConfig` from the same runtime entrypoint. They share the
Gemini/Vertex thinking policy, including the output-token reservation; pass the
caller's original `maxTokens` once, before serializing the request.

For custom `createStreamFn` transports that accumulate JSON tool arguments,
use `createToolArgumentPreviewSchedule()` from `openclaw/plugin-sdk/llm`.
Create one schedule per tool call and pass the accumulated raw string's
length to it before calling `parseStreamingJson`. The returned function
admits preview refreshes at geometric growth checkpoints, so intermediate
`arguments` snapshots can remain unchanged while raw fragments arrive.
Keep emitting every raw delta and validate the complete arguments at the
transport's terminal boundary, even when the last preview was not refreshed.

<Accordion title="Common provider hooks">
  OpenClaw calls hooks in roughly this order for model/provider plugins.
  Most providers only use 2-3. This is not the full `ProviderPlugin`
  contract - see [Internals: Provider Runtime
  Hooks](/plugins/architecture-internals#provider-runtime-hooks) for the
  complete, currently-accurate hook list and fallback notes.
  Compatibility-only provider fields that OpenClaw no longer calls, such as
  `ProviderPlugin.capabilities` and `suppressBuiltInModel`, are not listed
  here.

Keep `resolveSyntheticAuth` synchronous and bounded. External process/network login
checks belong in `prepareSyntheticAuth`, which receives the captured config,
environment, and cancellation signal and returns a synthetic auth result or
no result. OpenClaw retains completed availability within that preparation
generation. Read-only workers receive the final provider-ref outcome (including
unavailable), preserving alias precedence without rerunning external checks.
Cancelled preparation must reject after cleanup, not report a missing login.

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

`classifyFailoverReason` can return a reason string or an object with `reason` and
an optional `retryDelaysMs` array. Each array entry is the exact wait before the
next same-model retry, in milliseconds. Its length caps the retries. Core owns
the count and waits; providers must not add a second retry loop. The count is
shared across transient failures until a model response succeeds. User retry
limits, cancellation, and request deadlines can stop retries sooner.

Replay sanitation and validation hooks receive writable message copies. In-place
edits remain part of replay when a hook returns `null` or `undefined`; validation
then continues through the built-in validators. Return a replacement message
array to replace history. These edits do not mutate the stored transcript.

`reconcileLocalService` is called only for a configured local service,
including a healthy process reused by a restarted Gateway. Honor its
abort signal and reject when reconciliation fails; OpenClaw blocks the
provider request and releases the request lease.

Runtime fallback notes:

- `isCacheTtlEligible(ctx)` receives `provider`, `modelId`, optional `modelApi`, and the resolved route facts `baseUrl` and `supportsPromptCacheKey`. The same bounded context is used when installing cache-TTL pruning and recording cache touches; it does not include the full model, headers, or extra request parameters. OpenAI defaults to eligible on official Platform and Codex endpoints, honors an explicit `supportsPromptCacheKey: false`, and requires explicit opt-in for custom proxy routes. This controls client-side idle pruning, not a guarantee of a provider cache hit.
- `resolvePromptCacheLifetimeMs(ctx)` receives `provider`, `modelId`, optional `modelApi` and `baseUrl`, and the session's `cacheRetention` (`"short"` or `"long"`; absent means the transport default). Return how long an idle cache entry survives on that route, in milliseconds, when a read restarts its clock. Idle [keep-warm](/reference/prompt-caching#idle-keep-warm) and the Control UI cache countdown use it when the route reports no cache-write tier of its own. Return `undefined` for routes you did not measure (proxies, other regions, other hosts serving the same weights), when reads do not restart the clock, or when the cache outlives an idle hour. Keep-warm only warms lifetimes from 5 minutes to an hour; a shorter one still drives the countdown. A wrong lifetime costs at most one missed prewarm per idle stretch, which ends that session's series.
- Error classification uses the prepared provider owner or already loaded provider hooks. `matchesContextOverflowError` and `classifyFailoverReason` never trigger plugin discovery while handling an error; provider preparation owns loading those hooks.
- `formatUserFacingError(ctx)` runs on the prepared provider for embedded assistant errors, regardless of failover reason. Return only safe text intended for users, or return `undefined` to keep the default copy. The hook affects display copy and leaves retry and failover decisions to the classifiers.
- Config assembly calls `normalizeConfig` only through the owning bundled provider's lightweight policy surface, without loading provider runtime or scanning other providers. Google's own hook normalizes `google` / `google-vertex` / `google-antigravity` config entries through that surface.
- Config assembly likewise uses the lightweight policy surface for `resolveConfigApiKey`. Amazon Bedrock keeps AWS env-marker resolution in its provider plugin; runtime auth itself still uses the AWS SDK default chain when configured with `auth: "aws-sdk"`.
- `resolveThinkingProfile(ctx)` receives the selected `provider`, `modelId`, optional catalog route facts `api` and `baseUrl`, optional merged `reasoning` catalog hint, and optional merged model `compat` facts. Use `compat` only to select the provider's thinking UI/profile. Without this hook, the ladder is the base levels plus any `xhigh` or `max` declared in catalog `compat.supportedReasoningEfforts` or `thinkingLevelMap`; `supportedReasoningEfforts` alone never removes base levels, while a `thinkingLevelMap` entry set to `null` does. To expose exactly the advertised efforts, return `resolveEffortThinkingProfile(ctx.compat?.supportedReasoningEfforts)` from `openclaw/plugin-sdk/provider-thinking-runtime` instead of a hard-coded level list. When `catalogReasoningEfforts` is `true`, the row's effort metadata (`compat.supportedReasoningEfforts`, `compat.supportsReasoningEffort`, and `thinkingLevelMap`) was copied from the provider's live model catalog rather than authored in operator config; a provider that owns a runtime capability cache may replace those fields with currently loaded capabilities, and explicit declarations never carry the flag.
- `normalizeResolvedModel(ctx)` receives `ctx.phase === "configured"` after the embedded runner merges model overrides. Use this phase for decisions that depend on the selected model’s effective capabilities. Discovery omits `phase` and can cache the result. Leave request-specific choices out of cached models.
- `normalizeResolvedModel(ctx)` can set `compactionThinkingDefault` on the returned `ProviderRuntimeModel` when the provider has a preferred embedded-summary effort. This is prepared runtime metadata, not an operator setting or catalog field. The host uses this preference, otherwise `low`. The chosen effort is still clamped to the actual compaction candidate.
- `resolveRequestOutputTokens(model, options, transportLimit)` optionally reports the reply limit the selected provider stream will send for this request. Reuse the stream’s calculation with the current model, `maxTokens`, `reasoning`, `thinkingBudgets` and `hasTools`. For Chat Completions, `extraBody` carries normalized payload overrides that can affect the request budget. Account for any replacement of `options` before reporting a serving window. Return a positive finite count after clamping or expanding the limit, `{ maxTokens, contextWindow }` when the request has its own serving window, `null` for unbounded output, or `undefined` for an omitted or unknown limit or an unsupported route. Include `additionalInput` in that object for provider-added request fields such as hosted tools. OpenClaw estimates their input cost when it has no matching usage measurement. Set `omitsResponseFormat: true` in the returned object only when the request builder suppresses the configured format. Keep the serving window even for unbounded output by setting `maxTokens` to `null` inside the object. A default alone cannot establish how the stream handles an explicit override. Recalculate on route changes without making a provider call. Only a known positive limit can qualify for the fixed-cost compaction exception.
- If `wrapStreamFn` replaces the stream, the provider owns the final limit, including any payload changes. Without a sizing hook, the wrapped reply limit is unknown. A smaller serving window still applies. If the window depends on runtime configuration, the function returned by `wrapStreamFn` can supply its own `resolveRequestOutputTokens` using the same resolved settings. That calculation takes precedence over the provider hook. A wrapper that preserves the underlying limit and serving window can return `transportLimit` unchanged. Without that guarantee, the fixed-cost exception is unavailable. An explicit external cache handle or an active `before_model_request` hook also prevents this exception because the final request can differ from the local estimate. The reported output limit does not change the compaction trigger, the one-time continuation after tools or the budget for the summary itself. A wrapper that changes it must report a safe final bound or leave it unknown. When the same provider creates and wraps its stream, its hook runs once and covers both steps.
- `resolveSystemPromptContribution` lets a provider inject cache-aware system-prompt guidance for a model family. Prefer it over the legacy plugin-wide `before_prompt_build` hook when the behavior belongs to one provider/model family and should preserve the stable/dynamic cache split.

Bundled HTTP adapters can preserve numeric response status with
`createProviderHttpError` from the private-local `openclaw/plugin-sdk/provider-http`
entrypoint. Adapters that already bound and redact their diagnostics can construct
`ProviderHttpError(message, { status })`. Keep that error instance when adjusting
its message so status and retry metadata survive; search tools use those fields
for safe authentication and quota guidance without exposing response bodies.

The same entrypoint exposes `runHttpTlsPreflight(url, options)` for a
non-redirecting reachability probe. It distinguishes certificate failures from
other network failures, accepts cancellation and a current-authority callback,
and requests best-effort cancellation of unread response bodies. Any HTTP status
means the endpoint is reachable; this is not a credential or account check.

Bundled and trusted official provider policies can use
`resolveEffortThinkingProfile(compat?.supportedReasoningEfforts)` from the
private `openclaw/plugin-sdk/provider-thinking-runtime` helper. It accepts
exact `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max` values,
maps `none` to `off`, and prepends `off` while preserving the first occurrence
of each remaining level. The default preference is `medium`, `high`, `low`,
then `off`. Missing, null, or empty metadata returns `undefined`; a nonempty
list without supported values returns an off-only profile. Keep model-specific
overrides and API fallbacks in the provider policy.

Provider stream adapters can call `resolveOpenAIRequestReasoning(model, level)`
from `openclaw/plugin-sdk/llm` to resolve declared efforts, native-label maps,
logical Off, and scalar-effort disablement through the shared transport owner.
Translate its `effort` and `thinkingEnabled` results into the provider's wire
dialect instead of defining another effort ladder. Read the level from each
stream call's options before falling back to the wrapper context.

Bundled and trusted official plugins can also export
`resolveToolSearchMode(ctx)` from their lightweight `provider-policy-api`
artifact. The context contains the final `provider`, `modelId`, `api`, and
optional `baseUrl`; its type is exported from
`openclaw/plugin-sdk/provider-model-types`. Return `"tools"` to prefer
structured Tool Search, `false` to veto the managed-local-service default,
or `undefined` to leave that decision to the host. The host records the
result on the resolved runtime model rather than writing configuration.
Explicit `tools.toolSearch` settings take precedence. This hook changes
schema exposure, not tool permissions or availability.

`resolveNativeWebSearch(ctx)` can be exported from the same policy artifact
when a provider supplies hosted search. Its `ProviderNativeWebSearchPolicyContext`
(from `openclaw/plugin-sdk/provider-model-types`) contains `config`, `provider`,
optional `modelId`, `api`, and `baseUrl`. Return `true` only when that route
will inject hosted search; share this policy with payload construction. Keep
the hook synchronous and free of runtime activation or credential checks.
The host applies tool permissions independently and removes managed
`web_search` before building Tool Search and Code Mode catalogs. Explicit
managed-provider selection must remain authoritative.

`resolveFastModeSupport(ctx)` can be exported from the same policy artifact
and registered on the provider. Return `false` only for a confirmed no-op
Fast choice, `true` for an applicable local request mapping, or `undefined`
when facts are missing. `ProviderFastModePolicyContext` carries the selected
model, route, auth mode, runtime, request parameters and transport policy;
credentials are not included. Share the policy with request construction.
The host publishes only `supportsFastMode`, preserving unknown behavior
and clearing saved preferences. This describes local applicability, not
upstream entitlement or fulfillment, and does not reject `/fast` commands.

`resolveServiceTiers(ctx)` can publish known model/route tier restrictions through
the same lightweight artifact and provider registration. It receives
`ProviderFastModePolicyContext`; return `undefined` when the provider has no
restriction to add. The API-key OpenAI Responses catalog intersects a returned
list with account observations or its route defaults, preserving `"default"`
as Standard processing. A `false` Fast capability together with `["default"]`
keeps the Control UI on disabled Standard controls without confusing an explicit
configured tier with a model limitation. Share this capability decision with the
provider request builder; it does not itself alter configuration or grant access.

</Accordion>
