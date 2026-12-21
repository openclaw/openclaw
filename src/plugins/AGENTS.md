# Plugins Boundary

## Public Contracts

See `docs/plugins/` for architecture, manifests and SDK contracts. `src/plugins/` owns discovery, validation, loading and registration.

## Boundary Rules

- Follow the [source-comment rule](../../AGENTS.md#design) in loader and registry code. Use clear names for resolution order and test which entry point wins.
- Plan activation, discovery, inventory, validation, setup, onboarding and Doctor from manifests and light typed exports. Load narrow runtimes only for execution. Avoid broad registries, eager barrels and bundled-only privileges.
- Admit [plugin values](../../docs/plugins/sdk-runtime.md#plugin-value-boundary) once through manifest, provenance and load policy. Pass by reference without further plugin mutation. Scope managed calls. Bind scope, abort and lease once per stream. Prefer immutable request handles to compatibility globals.
- Use generic hooks, metadata and explicit auto-enable rules, not scattered `plugins.entries.<id>.config` reads. Tool/provider fallbacks honor disablement and SecretRef. Compose [provider and transport policies](../../extensions/AGENTS.md#boundary-rules) without copying them.
- Use the dedicated bundled registry for contracts, not unrelated provider activation. Test `api.js` and `runtime-api.js` fallback resolution with tiny generated plugins.

## Availability And Selection

- Keep metadata stable until restart or owner reload/install/Doctor. Scope clearable caches to lifecycle, not persistent stores.
- Select from prepared facts. Discover and probe at initialization or owner refresh, never per render/request. Credentials and eligibility don't prove health. Preserve network behavior for explicit probes, refresh and execution.

## Model Listing

- `models.list`, pickers and replies never wait on discovery or refresh. Keep `models.list` p99 < 300 ms even after config, catalog, credential or plugin changes and restarts. Publish rows and prices together. Serve previous rows during rebuilds but remove retired models, providers and keys immediately.
- List with the turn credential. Authenticated listings decide availability without upgrades. The published catalog supplies metadata and prices, never fetch models.dev at runtime. Normalize aliases on every path to one provider-labeled row per listed vendor ID. Manifest `modelIdNormalization` applies only to typed input.
- Report failed providers and retain last good rows minus removals. Successful empty lists replace rows unless defined as failure. Never substitute bundled rows.
- ChatGPT subscriptions treat empty as failure. Send the local Responses release (`YYYY.M.P`, year ≥ 2026, fallback `99.0.0`) without network lookup. For outdated Codex binaries keep the row, fail the turn with update instructions and offer Start a new session. Never install or update Codex for users.
- Resolve thinking, toggles and request shape together from listed capabilities. Show only honored controls. Exact IDs need a fact the catalog can't express and a cited probe or vendor source in the PR. Add known-family models as manifest rows with thinking data and `input`, not ID lists.
- `compat.defaultThinkingLevel` or explicit `compat.thinkingLevels` makes the row own its profile. The latter sets the offered ladder directly. Otherwise derive it from `thinkingLevelMap` and `compat.supportedReasoningEfforts`. Honor `compat.adaptiveThinking` and `thinkingLevelLabels`. Keep `thinkingRequired` on even with `reasoning: false`. Reserve `resolveThinkingProfile` for unowned profiles. Test each owning row in `src/plugins/contracts/catalog-thinking-profiles.contract.test.ts`.
- Keep profiles and maps together. Older hosted rows retain bundled maps when bundled rows gain ownership. Config maps without `compat.defaultThinkingLevel` only exclude levels (`null`). Without a catalog call `buildThinkingCatalog`, never use configuration alone.
- Live refresh requires entry `catalog.liveModelDiscovery` and manifest `modelCatalog.discovery: { <provider>: "refreshable" }`.
- `buildLiveModelProviderConfig` admits listed chat models once. Translate capability and kind fields only in `readLiveModelChatCapability`. Hide and refuse declared non-chat (`inference.chat: false` from kind, output modality or catalog) before requests. Unknown defaults to chat.
- Weak signals (non-text ID family, unfamiliar chat value, plugin prior) set only `inference.chatEvidence: "unlikely"`. Skip in defaults and setup, show in `all`, run typed/configured references. Plugins narrow only through `readModelId`, `acceptUnknownModel`, `unknownModelChatEvidence` or capability projections unable to build the request.
- `openclaw/catalog` ships rows every 4 hours without releases. Before changing shipped `thinkingLevelMap`, `compat` or `input`, compare levels and requests on latest stable, extended-stable and beta with `pnpm catalog:compare-released --candidate <bundle.json>`. Require a dated route [probe](../../contributing/help/testing-live/model-smoke.md#thinking-probe-what-a-route-accepts-per-level) (`pnpm test:live:thinking-probe`). Report comparison, command and one line per result in the PR. Keep records outside the repo.
- Add facts inside `compat` or `thinkingLevelMap`. Other fields need a schema decision first. Unknown fields invalidate the whole refresh through 2026.10.8 and only that row on main.

## Verification

- Loader/registry/activation/public-artifact changes that can change bundled plugin import fanout: `pnpm build`.
- Changes that can alter bundled plugin startup cost: re-profile affected plugin entrypoint:
  `pnpm test:extensions:memory -- --extension <id> --skip-combined --concurrency 1`
