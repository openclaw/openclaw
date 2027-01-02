---
summary: "Live model discovery, catalog helpers, and provider-owned pricing normalization"
read_when:
  - You are opting a provider into shared live model discovery
  - You need the liveModelDiscovery contract, cache, and failure rules
  - You are normalizing a provider-owned pricing feed
  - You want the narrower single-provider plugin entry helper
title: "Provider model catalogs"
sidebarTitle: "Model catalogs"
---

This [provider plugin guide](/plugins/sdk-provider-plugins) covers live discovery,
catalog helpers, pricing and single-provider plugins.

Give each bundled manifest model a recognisable `name`, such as `"GPT-6 Luna"`. It must differ from the ID and
must not contain "via". Pickers and errors show the provider separately.

`openclaw/plugin-sdk/model-ref-parse` normalizes model references without loading provider runtime:
`normalizeGooglePreviewModelId`, `normalizeAntigravityPreviewModelId`,
`normalizeOpenRouterModelFamilyId` (strips `openrouter/` and a leading `~` for family detection only), and
`splitTrailingAuthProfile` (separates an auth profile but keeps version and quantization suffixes).

## Live model discovery

Bundled providers with an OpenAI-compatible `/models` API must list models live, through this option or a
`buildProvider` that discovers:

```typescript
catalog: {
  buildProvider: () => ({
    api: "openai-completions",
    baseUrl: "https://api.acme-ai.com/v1",
    models: [...STATIC_MODELS],
  }),
  buildStaticProvider: () => ({
    api: "openai-completions",
    baseUrl: "https://api.acme-ai.com/v1",
    models: [...STATIC_MODELS],
  }),
  liveModelDiscovery: true,
},
```

`liveModelDiscovery: true` is a public Plugin SDK contract:

| Area           | Contract                                                                                                                                                                                                                                                                                                                                                         |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Credentials    | Uses the catalog's resolved credential, preferring `discoveryApiKey`. Secret-reference markers are never sent. Sends `Authorization: Bearer <token>`; use `buildRequestHeaders` for another scheme.                                                                                                                                                              |
| Endpoint       | `models` relative to the effective `baseUrl`, including an operator override when `allowExplicitBaseUrl` is enabled. Use `endpointPath` for another relative path. Use `endpointUrl: { url, requireBaseUrl }` only for a fixed vendor URL; discovery is skipped when the base URL differs from `requireBaseUrl`, so a proxy credential never reaches the vendor. |
| Network limits | SSRF guard, one 5-second budget across pagination, 4 MiB per page, 50 pages. Cross-origin pagination is rejected; credentials are removed after a cross-origin redirect.                                                                                                                                                                                         |
| Cache          | Non-empty catalogs are cached for 60 seconds by provider, endpoint, and credential.                                                                                                                                                                                                                                                                              |
| Filtering      | The listing decides which models exist. Exact IDs keep their static metadata. Disabled, archived, deprecated, and past-`shutdown_date` rows are excluded. See [chat evidence](#chat-evidence). Use `readRows` only to select rows from a nonstandard envelope.                                                                                                   |
| Admission      | Optional `acceptUnknownModel: ({ id, record }) => boolean`, called only for IDs your static catalog does not publish. Return `false` to drop a row you cannot build a valid request for. Prefer advertised capabilities over a hand-maintained list. Drop rows with no capability data.                                                                          |
| Prior          | Optional `unknownModelChatEvidence: "unlikely"`, for ID-only listings known to mix in non-chat models. Keeps undescribed IDs out of default pickers.                                                                                                                                                                                                             |
| Failure        | Advisory by default. Any failure or empty result returns your static seed.                                                                                                                                                                                                                                                                                       |

### Chat evidence

| Row evidence                                                                                                                                                                                              | Result                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Declares non-text output, disabled chat, or a non-chat kind (`type`, `mode`, `model_type`, `pipeline_tag`, `metadata.tags`, or a `capabilities` list such as `embedding` or `reranking`)                  | `inference.chat: false`. Hidden from chat pickers, and a turn on it is refused before any request.                                                     |
| Weak evidence on an ID your catalog does not publish: a non-text family name (`embed`, `tts`, `whisper`), a kind that differs from sibling `chat` or `text` rows, or the `unknownModelChatEvidence` prior | `inference: { chat: true, chatEvidence: "unlikely" }`. Hidden from default pickers and setup, shown in `all` views, and runs when typed or configured. |
| None                                                                                                                                                                                                      | Treated as chat.                                                                                                                                       |

Projections must preserve `inference`, including `chatEvidence`.

A listed model can still fail its first chat request. When the provider answers 400, 403, or 404 saying the
model cannot serve chat, the turn reports that and moves to the next configured fallback without a retry.

### Nonstandard endpoints

For a non-Bearer or nonstandard list endpoint, pass options instead of `true`:

```typescript
liveModelDiscovery: {
  endpointPath: "model-catalog",
  buildRequestHeaders: ({ apiKey, discoveryApiKey }) => ({
    "vendor-version": "2026-01-01",
    "x-api-key": discoveryApiKey ?? apiKey ?? "",
  }),
  readRows: (body) =>
    body && typeof body === "object" &&
    Array.isArray((body as { models?: unknown }).models)
      ? (body as { models: unknown[] }).models
      : [],
},
```

Do not use `endpointUrl` as an unconditional alternate host. Pass `projectRows` when you need custom model semantics.

### Local servers during setup

Call `discoverOpenAICompatibleLocalModels` from `openclaw/plugin-sdk/provider-setup` with the resolved API key,
`rawResult: true`, and `discoverRuntimeContext: false` to list models without updating the runtime catalog. Pass
`configuredProvider: { config, id }` to apply that provider's headers, transport SecretRefs, private-network,
proxy, and TLS policy. Use `rows` for the original listing and `catalogRows` to build catalogs. Set
`captureServingLimits: true` in catalog hooks (not setup) for servers that enforce `max_model_len`.

### Custom provider configs

Bundled plugins that build their own provider config can use `buildLiveModelProviderConfig`
from the private `provider-catalog-live-runtime` subpath. Static `models` rows only
enrich matching IDs. To restrict the list, return `undefined` from `readModelId(row)`; the returned string is
also the model ID. Pass `projectRows` when the API publishes richer metadata:

```typescript index.ts
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import {
  buildLiveModelProviderConfig,
  type LiveModelCatalogFetchGuard,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";

const STATIC_MODELS = [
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
] as const;

async function buildAcmeLiveProvider(params: {
  apiKey: string;
  discoveryApiKey?: string;
  fetchGuard?: LiveModelCatalogFetchGuard;
}) {
  return await buildLiveModelProviderConfig({
    providerId: "acme-ai",
    endpoint: "https://api.acme-ai.com/v1/models",
    providerConfig: {
      baseUrl: "https://api.acme-ai.com/v1",
      api: "openai-completions",
    },
    models: STATIC_MODELS,
    apiKey: params.apiKey,
    discoveryApiKey: params.discoveryApiKey,
    fetchGuard: params.fetchGuard,
    ttlMs: 60_000,
    auditContext: "acme-ai-model-discovery",
    projectRows: (rows, fallback) =>
      rows.flatMap((row) => {
        const model = projectAcmeModel(row, fallback);
        return model ? [model] : [];
      }),
  });
}

export default definePluginEntry({
  id: "acme-ai",
  name: "Acme AI",
  register(api) {
    api.registerProvider({
      id: "acme-ai",
      label: "Acme AI",
      catalog: {
        order: "simple",
        run: async (ctx) => {
          const auth = ctx.resolveProviderAuth("acme-ai");
          const apiKey = auth.apiKey ?? ctx.resolveProviderApiKey("acme-ai").apiKey;
          if (!apiKey) return null;
          return {
            provider: await buildAcmeLiveProvider({
              apiKey,
              discoveryApiKey: auth.discoveryApiKey,
            }),
          };
        },
      },
      staticCatalog: {
        order: "simple",
        run: async () => ({
          provider: {
            baseUrl: "https://api.acme-ai.com/v1",
            api: "openai-completions",
            models: [...STATIC_MODELS],
          },
        }),
      },
    });
  },
});
```

- Keep `run` auth-gated, and return `null` without a usable credential.
- Keep an offline `staticRun` or static fallback, so setup and pickers need no network.
- Pass `readRows` only when the response is not `{ data: [{ id, object }] }`.
- `staticCatalog.run` and `prepareSyntheticAuth` receive an optional `signal`. Stop and clean up when it aborts.
- Omit `contextWindow` when the provider does not report it, and keep a reported `contextTokens` limit
  separately. Runtime estimates are marked `contextWindowSource: "synthetic"`; never mark curated limits that
  way or persist the marker.
- When passing user-authored fallback rows to `buildOpenAICompatibleLiveModels`, use `"configured"` as the fifth
  argument, `metadataPolicy`, so only exact IDs inherit overrides. `"account"` prioritizes account metadata.
- `ctx.resolveProviderApiKey()` may include `mode`: `api_key`, `oauth`, or `token`, for that lookup's credential.
- `ctx.resolveProviderAuth()` may set `preparationFailed: true` when OAuth candidates are exhausted. Do not
  resolve the same profiles again; you may choose another credential source.
- A native-login synthetic auth result can include display-only `nativeAuth.display`:
  `kind: "subscription" | "api" | "native"` and a `plan` label.

### Strict discovery outcomes

Bundled providers also set `discoveryMode: "strict"`. Empty results then stay empty, and failures appear in
`ProviderCatalogResult.outcomes` instead of returning seed models. HTTP 401/403 produces `auth-rejected`; other
failures produce `unavailable`. Family providers report each sibling separately.

Custom live builders can use `runLiveProviderCatalog` to report outcomes. In a strict builder, do not retry a
rejected account request anonymously or substitute seed rows. Public metadata requests declare
`authentication: "none"`. Set `ttlMs: 0` to disable caching.

A `ready` outcome may include:

| Field                                               | Meaning                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `modelOrder: string[]`                              | Ranks discovered models in the picker. Adds no models.                                                                                                                                                                                                                                  |
| `listedModelIds: string[]`                          | Every ID from an account-scoped subscription listing, including hidden rows. The picker treats an absent ID as not entitled for that credential. An empty array is authoritative. Omit it when the listing fails or does not describe entitlement.                                      |
| `modelServiceTiers`                                 | `{ modelId, runtimeId, api, baseUrl, serviceTiers }` rows for the outcome's `profileId`. Include only tier IDs the account's response advertised, never static seeds.                                                                                                                   |
| `modelIdCatalog`: `{ baseUrl, modelIds, aliases? }` | Every server-listed ID before filtering. Core uses it to warn about configured models the server does not list. It never changes availability. For other alias or endpoint rules, supply the pure, synchronous `catalog.getUnlistedConfiguredModelIds(listing, configuredModels)` hook. |

`listedModelIds` and `modelServiceTiers` stay private. The derived `unlistedConfiguredModelIds` advisory is public.

### Separate metadata feeds

Bundled plugins with a separate authoritative metadata feed can use the private
`openclaw/plugin-sdk/provider-catalog-live-runtime` subpath. Its `ProviderCatalogSnapshot`
pairs each model with its lifecycle status.

| Helper                                   | Use                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `projectUpstreamProviderCatalogSnapshot` | Rebuild a snapshot from a trusted seed and accepted upstream rows.                                                                                                                                                                                                                                                                                                           |
| `projectProviderCatalogSnapshotRows`     | Intersect advertised IDs with active entries, in endpoint order.                                                                                                                                                                                                                                                                                                             |
| `listProviderCatalogSnapshotEntries`     | List entries with lifecycle facts.                                                                                                                                                                                                                                                                                                                                           |
| `createUpstreamProviderCatalog`          | Private. Owns the snapshot lifecycle from a seed, routes, endpoints, and eligibility rules, with optional `upstreamSeed` and `projectRows`. Exposes `getSnapshot`, `refreshMetadata` (`undefined` when the feed lacks the provider), `buildStaticProvider`, `buildLiveProvider`, and `resolveStarterModel` (returns the preferred reference only when the account lists it). |

For `getCachedUpstreamProviderCatalog`, set
`timeouts["plugin-sdk.provider-catalog-live-acquisition-internal"]` in milliseconds.
An explicit `timeoutMs` takes precedence. Without either, the request uses the
parent discovery budget or 15 seconds when called alone. Explicit `0` removes
only the local timer. A shorter remaining parent deadline still wins.

This setting covers the metadata feed, not the account's model list.
`createUpstreamProviderCatalog` accepts a number or a function of the request's
`config` for its model-list `timeoutMs`, including starter-model selection.

Public metadata never establishes account entitlement. Omitted reasoning controls stay unspecified, an empty
effort list means no effort control, and a native `null` effort maps to `none`.

### Provider-owned pricing

Official plugins use the private `openclaw/plugin-sdk/model-catalog-pricing` subpath.

`normalizeModelPricingCatalog(rows, normalizePricing, options?)` returns a map of complete costs. Absent prices
are omitted. Malformed prices, invalid or duplicate model IDs, and a feed with no usable prices return
`undefined`. Options:

| Option                           | Default         |
| -------------------------------- | --------------- |
| `readModelId(model)`             | `model.id`      |
| `readPricing(model)`             | `model.pricing` |
| `isSupportedPricing(rawPricing)` | `true`          |

Return `undefined` from `readPricing` for non-token domains. Release plugins that use these options with a matching
host version.

`normalizeOpenRouterModelPricing(pricing)` converts per-token rates and prompt-length overrides into a per-million
cost schedule. Overrides apply strictly above `min_prompt_tokens`, counting uncached input, cache reads, and cache
writes; later entries win per price key. Absent cache rates default to zero. Invalid token rates return
`undefined`. Entries with time-based or unknown conditions are skipped.

## Reading the vendor's row for a hosted model

A provider that serves another vendor's model under its own name (Azure Foundry deployments, gateway routes) can
read the vendor's bundled row with `openclaw/plugin-sdk/vendor-model-row-runtime`:

```ts
import { resolveVendorModelRow } from "openclaw/plugin-sdk/vendor-model-row-runtime";

const row = resolveVendorModelRow({ provider: "my-gateway", modelId: "openai/gpt-6.2-sol" });
// row?.reasoning, row?.input, row?.contextWindow, row?.maxTokens,
// row?.compat?.supportedReasoningEfforts, row?.thinkingLevelMap
```

Vendor-prefixed, dated, and tagged ids find their base model. It returns `undefined` on the vendor's own provider,
for ambiguous keys, and for models no bundled vendor publishes, so keep a conservative default. Translate the row
into your own wire contract. Raise your `openclaw.compat.pluginApi` floor to the first host version that ships this
subpath.

## Selecting catalog augmentation hooks

`augmentModelCatalogWithProviderPlugins` from `openclaw/plugin-sdk/provider-catalog-runtime` returns supplemental
rows. Its optional top-level `providerIds` selects which `augmentModelCatalog` hooks run:

- Omit it to run all hooks.
- Pass `[]` to run none.
- Pass provider IDs or registered aliases to run matching hooks.

It does **not** filter returned rows; a family hook may return rows for several providers. The selector does not
exist in v2026.9.4, so plugins that depend on it must require a newer host in `openclaw.compat.pluginApi`.

In `catalog.run`, `ctx.providerIds` lists the providers requested from this catalog. Return `null` before resolving
credentials or making requests when the hook serves none of them. Absent means the full catalog.

Once you have the model list, use `ctx.deferCleanup?.(cleanup)` for bounded process cleanup.
If it returns `true`, OpenClaw waits for cleanup outside the discovery deadline before returning the catalog.
Otherwise, await cleanup yourself.

### Text transforms

If the upstream provider uses different control tokens, add a bidirectional `textTransforms` declaration instead of
replacing the stream path:

```typescript
api.registerProvider({
  id: "my-provider",
  label: "My provider",
  auth: [],
  textTransforms: {
    input: [
      { from: /red basket/g, to: "blue basket" },
      { from: /paper ticket/g, to: "digital ticket" },
      { from: /left shelf/g, to: "right shelf" },
    ],
    output: [
      { from: /blue basket/g, to: "red basket" },
      { from: /digital ticket/g, to: "paper ticket" },
      { from: /right shelf/g, to: "left shelf" },
    ],
  },
});
```

`input` rewrites the final system prompt and text messages before transport. `output` rewrites assistant text before
OpenClaw parses control markers or delivers it. Transforms apply only to this provider.

### Single-provider plugins

For one text provider with API-key auth and one catalog, prefer `defineSingleProviderPluginEntry(...)`:

```typescript
import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";

export default defineSingleProviderPluginEntry({
  id: "acme-ai",
  name: "Acme AI",
  description: "Acme AI model provider",
  provider: {
    label: "Acme AI",
    docsPath: "/providers/acme-ai",
    auth: [
      {
        methodId: "api-key",
        label: "Acme AI API key",
        hint: "API key from your Acme AI dashboard",
        optionKey: "acmeAiApiKey",
        flagName: "--acme-ai-api-key",
        envVar: "ACME_AI_API_KEY",
        promptMessage: "Enter your Acme AI API key",
        defaultModel: "acme-ai/acme-large",
      },
    ],
    catalog: {
      buildProvider: () => ({
        api: "openai-completions",
        baseUrl: "https://api.acme-ai.com/v1",
        models: [{ id: "acme-large", name: "Acme Large" }],
      }),
      buildStaticProvider: () => ({
        api: "openai-completions",
        baseUrl: "https://api.acme-ai.com/v1",
        models: [{ id: "acme-large", name: "Acme Large" }],
      }),
    },
  },
});
```

`buildProvider` is the live path, used when auth resolves. `buildStaticProvider` supplies offline rows that are safe
to show before auth is configured; it must not need credentials or the network. `models list --all` runs static
catalogs only for bundled plugins, with empty config and env. Both builders take no arguments.

### Manifest model defaults

With the standard manifest builder, OpenClaw applies bundled profile defaults to exact model IDs. Custom catalogs
(`catalog.run(ctx)` and `catalog.staticRun(ctx)`) receive `ctx.manifestModelDefaults`, a read-only list of model IDs
and `compat.defaultThinkingLevel` values, when OpenClaw admits a bundled profile. Official plugins can pass it to
`buildManifestModelProviderConfig`. To preserve an explicit account choice in a live catalog, exclude its ID:

```ts
const accountChoices = new Set(["acme-large"]);
const defaults = ctx.manifestModelDefaults;
const eligible = defaults && {
  models: defaults.models.filter((row) => !accountChoices.has(row.id)),
};
return applyProviderManifestModelDefaults(provider, eligible);
```

Track explicit choices from the account response, not from a catalog fallback. Defaults apply only to exact IDs. Both
helpers live in the private `openclaw/plugin-sdk/provider-catalog-shared` module; set `compat.pluginApi` to a host that
provides them.

### Onboarding presets

Use `openclaw/plugin-sdk/provider-onboard` when setup must patch `models.providers.*`, aliases, and the default model:

| Helper                                                                                                                     | Use                                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createProviderConnectionPresetAppliers(...)`                                                                              | Connection-only setup with a lazy `catalogModels` supplier. Writes connection facts, aliases, and a missing primary. Only `models.mode: "replace"` writes catalog rows, behind authored rows. |
| `createDefaultModelsConnectionPresetAppliers(...)`                                                                         | Replace mode adds `defaultModels` only when the provider lacks `defaultModelId`.                                                                                                              |
| `applyProviderConnectionConfig(...)`                                                                                       | Auth flows that resolve the endpoint or primary per invocation.                                                                                                                               |
| `createDefaultModelPresetAppliers(...)`, `createDefaultModelsPresetAppliers(...)`, `createModelCatalogPresetAppliers(...)` | Public helpers that still copy catalog rows in ordinary mode.                                                                                                                                 |

All preserve authored rows, existing aliases, and fallbacks. Independently published plugins must require a host release
that contains the helpers in `openclaw.compat.pluginApi`.

### Other catalog helpers

- `supportsNativeStreamingUsageCompat(...)` and `applyProviderNativeStreamingUsageCompat(...)` from
  `openclaw/plugin-sdk/provider-catalog-shared` detect streamed usage support from the endpoint, so you need no
  provider-id checks on `openai-completions`.
- `resolveFirstProviderCatalogAuth(ctx.resolveProviderApiKey, providerIds)` (private, same subpath) returns the first whole
  result with an `apiKey` or `discoveryApiKey`, in your order, or `undefined`. It never mixes fields across accounts.
- `findNormalizedProviderKey(entries, providerId)` from the private `openclaw/plugin-sdk/provider-model-metadata` matches
  trimmed, lowercase keys. Check for an exact authored key first.
- Keep `staticRun` network-free. Only when `ctx.providerIds` is set may it await provider-owned caches that your
  synchronous hooks read.
