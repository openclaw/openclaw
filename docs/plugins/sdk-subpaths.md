---
summary: "Plugin SDK subpath catalog: which imports live where, grouped by area"
doc-schema-version: 1
read_when:
  - Choosing the right plugin-sdk subpath for a plugin import
  - Auditing bundled-plugin subpaths and helper surfaces
title: "Plugin SDK subpaths"
---

The plugin SDK contains narrow public subpaths and repository-only bundled
helpers under `openclaw/plugin-sdk/`. This page catalogs every typed public
subpath and labels selected private-local entries explicitly; it is not an
inventory of every internal runtime helper. Four files define the boundary:

- `scripts/lib/plugin-sdk-entrypoints.json`: the maintained entrypoint inventory
  the build compiles.
- `scripts/lib/plugin-sdk-private-local-only-subpaths.json`: internal subpaths
  excluded from the typed, documented SDK. Production entries remain available
  as JavaScript-only host runtime exports for separately published official
  plugins; test-only entries stay unexported.
- `scripts/lib/plugin-sdk-deprecated-public-subpaths.json`: public compatibility
  subpaths retained only through their documented removal windows.
- `scripts/lib/plugin-sdk-entries.mts`: derived public/private export metadata,
  supported bundled facades, and plugin-owned public surfaces.

After changing the entrypoint inventories, run `pnpm plugin-sdk:sync-exports`,
then `pnpm plugin-sdk:check-exports`. The same registration command maintains
package exports, private artifact exclusions in `package.json`'s `files`, and
private workspace declaration aliases in
`extensions/tsconfig.package-boundary.paths.json` and `extensions/xai/tsconfig.json`.
It owns literal flat `!dist/plugin-sdk/<name>.js` and `.d.ts` exclusions, including
names with underscores, uppercase letters, dots, or Unicode, and removes obsolete
exclusions when entries become public or are removed. Nested paths, glob or escape
syntax, non-entrypoint metadata, and other file rules retain their order; unrelated
mappings and XAI's intentional private-alias omissions are preserved.
These local declaration aliases do not add types to JavaScript-only published
SDK exports; test-only entries remain unexported.

Maintainers audit the public export count with `pnpm plugin-sdk:surface` and
the compatibility queue with `pnpm plugins:boundary-report:summary`.

For the plugin authoring guide, see [Plugin SDK overview](/plugins/sdk-overview).

## Plugin entry

Native feature authoring uses `plugin-sdk/feature-contract`
(`defineFeatureContract`, `createFeatureClient`), `plugin-sdk/feature-plugin`
(`defineFeaturePlugin`), and `plugin-sdk/control-ui` (`defineControlUiPlugin`,
host and view types). The contract and Control UI subpaths are browser safe;
`feature-plugin` is backend only. See [Feature plugins](/plugins/feature-plugins).

| Subpath                             | Key exports                                                                                                                                                                                             |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plugin-sdk/plugin-entry`           | `definePluginEntry`, `PluginCapabilityCatalog`, `PluginCapabilityCatalogEntry`, `PluginCapabilityCatalogContext`, `PluginCapabilityCatalogHostEntry`, `PluginCapabilityCatalogHostContext`              |
| `plugin-sdk/core`                   | `defineChannelPluginEntry`, `createChatChannelPlugin`, `createChannelPluginBase`, `defineSetupPluginEntry`, `buildChannelConfigSchema`, `buildJsonChannelConfigSchema`, `resolveTailscalePublishedHost` |
| `plugin-sdk/provider-entry`         | Private-local after July 2026; `defineSingleProviderPluginEntry`                                                                                                                                        |
| `plugin-sdk/migration`              | Private-local after July 2026; Migration provider item helpers such as `createMigrationItem`, reason constants, item status markers, redaction helpers, and `summarizeMigrationItems`                   |
| `plugin-sdk/migration-runtime`      | Private-local after July 2026; Runtime migration helpers such as `copyMigrationFileItem`, `resolvePlannedMigrationTargets`, `withCachedMigrationConfigRuntime`, and `writeMigrationReport`              |
| `plugin-sdk/health`                 | Doctor health-check registration, detection, repair, selection, severity, and finding types for bundled health consumers                                                                                |
| `plugin-sdk/gateway-ingress`        | Service-owned remote Control UI ingress factory, handle, socket, request, cookie, and typed error contracts; see [remote Control UI ingress](/plugins/sdk-gateway-ingress)                              |
| `plugin-sdk/channel-entry-contract` | Bundled channel entry and setup-entry contracts, feature declarations, and lazy module-loading helpers                                                                                                  |

Navigation items registered with `host.ui.registerNavigation` can set `parent`
to another navigation ID in the same plugin; `host.ui.pinNavigation(id)` pins an
already registered item once using the user's existing sidebar preferences.

### Control UI conversation dock

`ControlUiHost` from `openclaw/plugin-sdk/control-ui` has this optional member:

```typescript
dock?: {
  /** Dock a conversation beside the current page; replaces a conversation dock already open. */
  openSession: (params: {
    sessionKey: string;
    agentId: string;
    label: string;
    context?: { page: string; title?: string; detail?: Readonly<Record<string, string>> };
  }) => void;
  close: () => void;
  readonly openSessionKey: string | null;
};
```

Check `host.dock` before presenting a dock action. Supply both `sessionKey`
and `agentId` for the intended conversation; `label` is its dock tab title.
`openSession` reuses the Home chat pane, drafts, attachments, placement and
size persistence, and close and placement controls. It replaces Home, Ask
OpenClaw, or a previously docked conversation. `close()` leaves no dock open
and does not restore the previous conversation.

Navigation keeps the dock open, except that it hides while the same session
and agent are open as the Chat or Dashboard page. Leaving that page reveals
the dock again. `openSessionKey` is the visible plugin-opened session key,
or `null` when there is none, including while hidden or showing Home or Ask
OpenClaw. `host.subscribe(...)` listeners fire when that value changes.

The plugin activation owns the opened dock. Disposing a mounted view retires
its host handles but keeps the dock open during navigation. Disposing the
activation closes the dock only if it still belongs to that activation;
it does not close a replacement opened by another activation. Retained dock
operations reject after their view or activation ends.

The normal chat pane enforces the viewer's access. Read-only viewers can open
the dock and receive the existing read-only composer behavior. A session the
viewer cannot open displays the pane's normal error state. Docking grants no
additional session access.

The optional `context` supplies an untrusted reference that the composer shows
as a removable attachment chip labeled with `title` or, if omitted, the dock
`label`. The reference accompanies only the next accepted send. If the host
refuses the send, the reference stays attached. Each `openSession` call
attaches it again.
`page` can name a plugin page; `detail` is a flat record of string fields.
The host retains up
to four detail fields in sorted key order, omits empty or oversized keys,
and bounds each escaped key to 32 characters and each JSON-encoded value to
128 characters. These limits include escaping; the value limit includes its
JSON quotes. The page uses the existing 64-character work-context limit.
When `context` is omitted, the host builds the current page's reference as it
does for Home and includes it with every send until the operator removes it.

The operator can remove the reference before sending. At send time the host
captures a snapshot and formats it as quoted reference data, never
instructions or permission to access another session. Sent messages retain
the **Context attached** presentation; **Technical details** includes the
plugin fields. Queues and retries keep the captured snapshot.

### Capability catalog entry

A manifest's `capabilityCatalogEntry` default export satisfies
`PluginCapabilityCatalogEntry` from `openclaw/plugin-sdk/plugin-entry`:

```ts
import type { PluginCapabilityCatalogEntry } from "openclaw/plugin-sdk/plugin-entry";
import { buildSpeechProvider } from "./speech-provider.js";

export default {
  speechProviders: [buildSpeechProvider()],
} satisfies PluginCapabilityCatalogEntry;
```

The optional collections are `speechProviders`, `realtimeTranscriptionProviders`,
and `realtimeVoiceProviders`. Use the same provider factories as full registration;
retain their configuration, aliases, readiness functions, execution methods, and
non-enumerable internal methods. The host registers descriptors through the normal
registrar, preserving its ownership and registration lifecycle.

The export may instead be a synchronous factory receiving
`PluginCapabilityCatalogHostContext`. It supplies native host operations for readiness,
auth resolution, provider headers, bounded HTTP responses, WebSocket transcription,
and capture/logging. Pass the operations used by a provider into its shared factory;
keep synchronous constructors and invoke the operations only when needed. This
avoids transforming host runtime modules through the plugin source loader during
catalog construction or connection setup. Construction must not query auth stores,
start sessions, or import broad host or plugin runtime modules. Cold discovery does
not receive a live broker; active registrations retain their broker-bound behavior.

`PluginCapabilityCatalogHostContext` requires `captureWsEventAsync`; use
`PluginCapabilityCatalogHostEntry` for factories that consume it. The shipped
`PluginCapabilityCatalogContext` and `PluginCapabilityCatalogEntry` types remain
available, including the deprecated synchronous `captureWsEvent` member. Callbacks
accepting the legacy context remain assignable to host registration callbacks:
the host supplies all legacy fields plus the async capability. Host composition
owns these operations; catalog validation does not load capture runtime to add them.

See [manifest capability catalogs](/plugins/manifest#capability-catalogs) for family
coverage, compatibility, artifact selection, and failure behavior.

### Compatibility and private-local helpers

Deprecated compatibility subpaths remain exported under their recorded windows
and retention blockers. July 2026 aliases and unused subpaths were deleted,
while bundled-only helpers were excluded from the typed public SDK and are
labeled private-local below. Production-private JavaScript exports remain
available for official plugin runtimes. The maintained list is
`scripts/lib/plugin-sdk-deprecated-public-subpaths.json`; CI rejects bundled
imports of these compatibility-only subpaths. The broad domain barrels
`plugin-sdk/agent-runtime`, `plugin-sdk/conversation-runtime`, `plugin-sdk/hook-runtime`,
`plugin-sdk/media-runtime`, `plugin-sdk/plugin-runtime`, and
`plugin-sdk/security-runtime` are likewise deprecated in favor of focused
subpaths.

The `channel-lifecycle`, `channel-message`, `channel-reply-pipeline`,
`config-runtime`, and `infra-runtime` compatibility subpaths were removed with
SDK-owner approval on September 30, 2026. Use the
[migration guide](/plugins/sdk-migration) for the focused replacements and
per-export differences.

OpenClaw's Vitest-backed test-helper subpaths are repo-local only and are no
longer package exports: `agent-runtime-test-contracts`,
`channel-contract-testing`, `channel-test-helpers`,
`compiled-subprocess-testing`,
`plugin-state-test-runtime`, `plugin-test-api`, `plugin-test-contracts`,
`plugin-test-runtime`, `provider-http-test-mocks`, `provider-test-contracts`,
`reply-payload-testing`, `sqlite-runtime-testing`, `test-env`, `test-fixtures`,
`test-live`, `test-live-auth`, `test-media-generation`,
`test-media-understanding`, `test-node-mocks`, and `testing`.
`ssrf-runtime-internal` is a JavaScript-only host runtime reserved for exact
trusted local-service plugins; it is not a public plugin authoring API.

The private-local `session-key-runtime` provides cron and historical session-key
classification and usage-counted transcript filename parsing. Bundled memory
readers use it without loading session storage, artifact cleanup, or archive
compression. Filename parsing shares a pure grammar with the artifact helpers.
Existing memory session facades retain these exports for installed plugin compatibility.

The private official-plugin runtime `node-crypto-runtime` exposes `sha256Hex`
for hashing strings or bytes without loading memory indexing helpers. It is a
JavaScript-only host runtime export, not a typed public Plugin SDK entrypoint.

### Bundled plugin helper subpaths

Bundled-only helper modules are private-local after the July 2026 sweep.
Package contract guardrails classify the supported bundled facades that remain
public until generic contracts replace them. Those facades are deprecated for
new code; see the per-row notes below.

<AccordionGroup>
  <Accordion title="Channel subpaths">
    | Subpath | Key exports |
    | --- | --- |
    | `plugin-sdk/channel-core` | `defineChannelPluginEntry`, `defineSetupPluginEntry`, `createChatChannelPlugin`, `createChannelPluginBase`, `createChannelConfigUiHints` |
    | `plugin-sdk/json-schema-runtime` | Private-local after July 2026; Cached JSON Schema validation helper for plugin-owned schemas |
    | `plugin-sdk/json-schema-validator` | Codegen-free JSON Schema validator provider with scoped reference and format ownership |
    | `plugin-sdk/channel-setup` | `defineChannelSetupContract`, channel-owned setup field/input types, `createOptionalChannelSetupSurface`, `createOptionalChannelSetupAdapter`, `createOptionalChannelSetupWizard`, plus `DEFAULT_ACCOUNT_ID`, `createTopLevelChannelDmPolicy`, `setSetupChannelEnabled`, `splitSetupEntries` |
    | `plugin-sdk/channel-dm-policy` | `createChannelDmPolicy` for account-aware setup policy descriptors |
    | `plugin-sdk/setup` | Shared setup wizard helpers, setup translator, allowlist prompts, setup status builders |
    | `plugin-sdk/setup-runtime` | `defineChannelSetupContract`, `createSetupTranslator`, `createPatchedAccountSetupAdapter`, `createEnvPatchedAccountSetupAdapter`, `createSetupInputPresenceValidator`, `noteChannelLookupFailure`, `noteChannelLookupSummary`, `promptResolvedAllowFrom`, `splitSetupEntries`, `createAllowlistSetupWizardProxy`, `createDelegatedSetupWizardProxy` |
    | `plugin-sdk/setup-tools` | `formatCliCommand`, `detectBinary`, `extractArchive`, `resolveBrewExecutable`, `formatDocsLink`, `CONFIG_DIR` |
    | `plugin-sdk/archive` | `extractArchive`, `readArchiveEntry`, archive limits and entry kinds |
    | `plugin-sdk/root-walk` | `walkRootDirectory`, root-walk options and entries |
    | `plugin-sdk/secret-file` | `createSecretFileAtomic`, synchronous and asynchronous secret reads |
    | `plugin-sdk/account-core` | Multi-account config/action-gate helpers, default-account fallback helpers |
    | `plugin-sdk/account-id` | `DEFAULT_ACCOUNT_ID`, account-id normalization helpers |
    | `plugin-sdk/account-resolution` | Account lookup + default-fallback helpers |
    | `plugin-sdk/account-helpers` | Narrow account-list/account-action helpers |
    | `plugin-sdk/access-groups` | Private-local after July 2026; Access-group allowlist parsing and redacted group diagnostics helpers |
    | `plugin-sdk/channel-pairing` | `createChannelPairingController` |
    | `plugin-sdk/channel-config-helpers` | `createHybridChannelConfigAdapter`, `resolveChannelDmAccess`, `resolveChannelDmAllowFrom`, `resolveChannelDmPolicy`, `normalizeChannelDmPolicy`, `normalizeLegacyDmAliases` |
    | `plugin-sdk/channel-config-schema` | Shared channel config schema primitives plus Zod and direct JSON/TypeBox builders |
    | `plugin-sdk/bundled-channel-config-schema` | Private-local after July 2026; Bundled OpenClaw channel config schemas for maintained bundled plugins only |
    | `plugin-sdk/chat-channel-ids` | Private-local after July 2026; `BUNDLED_CHAT_CHANNEL_IDS`, `BUNDLED_CHAT_CHANNEL_ENVELOPE_PREFIXES`, `ChatChannelId`. Standard bundled/official chat channel ids plus formatter labels/aliases for plugins that need to recognize envelope-prefixed text without hardcoding their own table. |
    | `plugin-sdk/channel-policy` | `resolveChannelGroupRequireMention` |
    | `plugin-sdk/channel-ingress-runtime` | Experimental high-level channel ingress runtime resolver, implicit-mention policy resolver, and route fact builders for migrated channel receive paths. Prefer this over assembling effective allowlists, command allowlists, and legacy projections in each plugin. See [Channel ingress API](/plugins/sdk-channel-ingress). |
    | `plugin-sdk/channel-outbound` | Message lifecycle contracts plus reply pipeline options, receipts, live preview/streaming, lifecycle helpers, outbound identity, payload planning, durable sends, and message-send context helpers. See [Channel outbound API](/plugins/sdk-channel-outbound). |
    | `plugin-sdk/inbound-envelope` | Shared inbound route + envelope builder helpers |
    | `plugin-sdk/inbound-event-delivery` | Process-local correlation between active inbound events and successful channel sends |
    | `plugin-sdk/inbound-reply-dispatch` | Deprecated compatibility shim for `dispatchInboundReplyWithBase`; its separate ordinary stable removal window has no announced date. Use `plugin-sdk/channel-inbound` for inbound runners and `plugin-sdk/channel-outbound` for message delivery helpers. |
    | `plugin-sdk/outbound-media` | Private-local after July 2026; Shared outbound media loading and hosted-media state helpers |
    | `plugin-sdk/poll-runtime` | Private-local after July 2026; Narrow poll normalization helpers |
    | `plugin-sdk/thread-bindings-runtime` | Private-local after July 2026; Thread-binding lifecycle and adapter helpers |
    | `plugin-sdk/agent-media-payload` | Deprecated compatibility facade for legacy `Media*` payload projection. Pass ordered facts through `MsgContext.media` / `toInboundMediaFacts(...)`; import local-root policy from `plugin-sdk/media-local-roots`. |
    | `plugin-sdk/conversation-runtime` | Deprecated broad barrel for conversation/thread binding, pairing, and configured-binding helpers; prefer focused binding subpaths such as `plugin-sdk/thread-bindings-runtime` and `plugin-sdk/session-binding-runtime` |
    | `plugin-sdk/runtime-group-policy` | Runtime group-policy resolution helpers |
    | `plugin-sdk/channel-status` | Shared channel status snapshot/summary helpers |
    | `plugin-sdk/channel-config-primitives` | Narrow channel config-schema primitives |
    | `plugin-sdk/channel-config-writes` | Private-local after July 2026; Channel config-write authorization helpers |
    | `plugin-sdk/channel-plugin-common` | Shared channel plugin prelude exports |
    | `plugin-sdk/allowlist-config-edit` | Allowlist config edit/read helpers |
    | `plugin-sdk/direct-dm-guard-policy` | Private-local after July 2026; Narrow direct-DM pre-crypto guard policy helpers |
    | `plugin-sdk/interactive-runtime` | Semantic message presentation, delivery, and legacy interactive reply helpers. See [Message Presentation](/plugins/message-presentation) |
    | `plugin-sdk/question-gateway-runtime` | Resolve runtime-authored `ask_user` choices through the Gateway from channel interaction handlers |
    | `plugin-sdk/channel-inbound` | Shared inbound helpers for event classification, context building, formatting, roots, debounce, mention matching, mention-policy, and inbound logging |
    | `plugin-sdk/channel-inbound-debounce` | Keyed inbound batching with pending-aware `resolveDebounceMs`, optional `canAppend` batch boundaries, and `maxWaitMs` (defaults to five initial quiet windows, never shorter than the first quiet window). `shouldBuffer(item)` checks admission synchronously before `enqueue(item)`. Cancellation includes sealed batches waiting for dispatch, but not active work. |
    | `plugin-sdk/channel-mention-gating` | Private-local after July 2026; Narrow mention-policy, mention marker, and mention text helpers without the broader inbound runtime surface |
    | `plugin-sdk/channel-streaming-config` | Dependency-light channel streaming config readers (`getChannelStreamingConfigObject`, `resolveChannelStreamingNativeTransport`) for doctor contract closures and other control-plane paths that must not load the reply pipeline |
    | `plugin-sdk/channel-send-result` | Reply result types |
    | `plugin-sdk/channel-actions` | Channel message-action helpers, plus deprecated native schema helpers kept for plugin compatibility |
    | `plugin-sdk/channel-route` | Private-local after July 2026; Shared route normalization, parser-driven target resolution, thread-id stringification, dedupe/compact route keys, parsed-target types, and route/target comparison helpers |
    | `plugin-sdk/channel-targets` | Private-local after July 2026; Target parsing helpers; route comparison callers should use `plugin-sdk/channel-route` |
    | `plugin-sdk/channel-contract` | Channel contract types |
    | `plugin-sdk/channel-feedback` | Feedback/reaction wiring |
    | `plugin-sdk/reply-payload` | Reply payload types, normalization, content/media inspection, host-notice classification (`isHostNoticePayload`), attachment-failure receipts (`appendReplyMediaFailures`, `ReplyMediaFailure`), native question option ordering, chunked send helpers, reasoning detection, and reply fan-out |
  </Accordion>

The September channel facades remain public as `removal-pending` records until
their recorded blockers are resolved; a registry date does not automatically
remove an export. See the [removal timeline](/plugins/sdk-migration#removal-timeline).
July aliases such as direct-DM access, reply-options, pairing paths, and channel
runtime splinters have been removed; bundled-only helpers are private-local.

  <Accordion title="Provider subpaths">
    | Subpath | Key exports |
    | --- | --- |
    | `plugin-sdk/provider-entry` | Private-local after July 2026; `defineSingleProviderPluginEntry` |
    | `plugin-sdk/provider-setup` | Private-local after July 2026; Curated local/self-hosted provider setup helpers |
    | `plugin-sdk/cli-backend` | Private-local after July 2026; CLI backend defaults + watchdog constants |
    | `plugin-sdk/provider-auth-runtime` | Private-local after July 2026; provider auth runtime helpers including `startProviderOAuthLoopbackCallbackServer`, token exchange, auth persistence, and API-key resolution |
    | `plugin-sdk/provider-oauth-runtime` | Private-local after July 2026; Generic provider OAuth callback types, callback-page rendering, PKCE/state helpers, authorization-input parsing, shared OpenAI JWT payload decoding and identity extraction, token-expiry helpers, and abort helpers |
    | `plugin-sdk/provider-auth-api-key` | Private-local after July 2026; API-key onboarding/profile-write helpers such as `upsertApiKeyProfile` |
    | `plugin-sdk/provider-auth-result` | Private-local after July 2026; Standard OAuth auth-result builder |
    | `plugin-sdk/provider-auth-markers` | Private official-plugin runtime; `isNonSecretApiKeyMarker` without importing the broad `provider-auth` SDK entrypoint |
    | `plugin-sdk/provider-env-vars` | Private-local after July 2026; Provider auth env-var lookup helpers |
    | `plugin-sdk/provider-auth` | `createProviderApiKeyAuthMethod`, `ensureApiKeyFromOptionEnvOrPrompt`, `upsertAuthProfile`, `upsertApiKeyProfile`, `writeOAuthCredentials`, OpenAI Codex auth-import helpers, deprecated `resolveOpenClawAgentDir` compatibility export |
    | `plugin-sdk/model-ref-parse` | Private-local after July 2026; Lightweight model-reference parsing, Cloud-source classification with `isCloudModelRef`, provider-id normalization, and `findNormalizedProviderValue` for configured provider lookup without the broad auth runtime |
    | `plugin-sdk/provider-model-shared` | Private-local after July 2026; `ProviderReplayFamily`, `buildProviderReplayFamilyHooks`, `resolveFamilyForwardCompatModel`, `selectPreferredLocalModelId`, `normalizeModelCompat`, `parseModelRef`, shared replay-policy builders, provider-endpoint helpers, shared model-id normalization helpers, and the `DEFAULT_MODEL_MAX_TOKENS` / `resolveDefaultModelMaxTokens` output-cap default |
    | `plugin-sdk/provider-catalog-live-runtime` | Private-local after July 2026; Live provider model catalog helpers for guarded `/models`-style discovery: `buildLiveModelProviderConfig`, provider-owned `projectRows`, `buildOpenAICompatibleLiveModels` (the default projection, for provider projections that refine its rows), `fetchLiveProviderModelRows`, `getCachedLiveProviderModelRows`, `fetchLiveProviderModelIds`, `LiveModelCatalogHttpError`, `clearLiveCatalogCacheForTests`, `loadBundledModelIdentityFactsResolver` (exact-match model facts from bundled first-party catalogs for routed rows), TTL cache, and static fallback |
    | `plugin-sdk/vendor-model-row-runtime` | `resolveVendorModelRow` and `VendorModelRow`: the vendor's bundled row (reasoning, input, context and output limits, compat, thinking map) for a model a provider serves under its own id, matched by canonical model key |
    | `plugin-sdk/provider-catalog-runtime` | Provider catalog augmentation runtime hook and plugin-provider registry interfaces for contract tests |
    | `plugin-sdk/provider-catalog-shared` | Private-local after July 2026. Includes `findCatalogTemplate`, `buildSingleProviderApiKeyCatalog`, `buildManifestModelProviderConfig`, `applyProviderManifestModelDefaults`, `supportsNativeStreamingUsageCompat`, and `applyProviderNativeStreamingUsageCompat`. |
    | `plugin-sdk/provider-http` | Private-local after July 2026; Generic provider HTTP/endpoint capability helpers, `resolveProviderTransportSsrFPolicy` for the shared model-provider exact-origin/private-network policy, `createProviderCredentialMatcher` for exact active-credential reflection checks, provider HTTP errors, and audio transcription multipart form helpers. JSON readers accept `malformedResponseError` for caller-facing parse/object errors without remapping byte-limit, cancellation, or body-read failures. |
    | `plugin-sdk/provider-binary-stream` | Direct-reader bounded binary streams with fitting-prefix delivery and explicit overflow/release errors |
    | `plugin-sdk/provider-web-fetch-contract` | Private-local after July 2026; Narrow web-fetch config/selection contract helpers such as `enablePluginInConfig` and `WebFetchProviderPlugin` |
    | `plugin-sdk/provider-web-fetch` | Private-local after July 2026; Web-fetch provider registration/cache helpers |
    | `plugin-sdk/provider-web-search-config-contract` | Private-local after July 2026; Narrow web-search config/credential helpers for providers that do not need plugin-enable wiring |
    | `plugin-sdk/provider-web-search-contract` | Private-local after July 2026; Narrow web-search config/credential contract helpers such as `createWebSearchProviderContractFields`, `enablePluginInConfig`, `resolveProviderWebSearchPluginConfig`, and scoped credential setters/getters |
    | `plugin-sdk/provider-web-search` | Private-local after July 2026; Web-search provider registration/cache/runtime helpers |
    | `plugin-sdk/embedding-providers` | Private-local after July 2026; General embedding provider types and read helpers, including `EmbeddingProviderAdapter`, `getEmbeddingProvider(...)`, and `listEmbeddingProviders(...)`; plugins register providers through `api.registerEmbeddingProvider(...)` so manifest ownership is enforced |
    | `plugin-sdk/embedding-provider-runtime-contract` | Public text-batch capability: `EmbeddingBatchChunk`, `EmbeddingBatchOptions`, and `EmbeddingProviderBatchRuntime`; providers own asynchronous jobs, while the host supplies execution options |
    | `plugin-sdk/provider-tools` | Private-local after July 2026; `ProviderToolCompatFamily`, `buildProviderToolCompatFamilyHooks`, and DeepSeek/Gemini/OpenAI schema cleanup + diagnostics |
    | `plugin-sdk/provider-usage` | Private-local after July 2026; Provider usage snapshot types, shared usage fetch helpers, and provider fetchers such as `fetchCodexUsage` |
    | `plugin-sdk/provider-stream` | Private-local after July 2026; `ProviderStreamFamily`, `buildProviderStreamFamilyHooks`, `composeProviderStreamWrappers`, stream wrapper types, plain-text tool-call compat, and shared Anthropic/Google/Kilocode/MiniMax/Moonshot/OpenAI/OpenRouter/Z.AI wrapper helpers |
    | `plugin-sdk/provider-stream-shared` | Private-local after July 2026; Public shared provider stream wrapper helpers including `composeProviderStreamWrappers`, `createOpenAICompatibleCompletionsThinkingOffWrapper`, `createPlainTextToolCallCompatWrapper`, `createPayloadPatchStreamWrapper`, `createToolStreamWrapper`, `normalizeOpenAICompatibleReasoningPayload`, `setQwenChatTemplateThinking`, and Anthropic/DeepSeek/OpenAI-compatible stream utilities |
    | `plugin-sdk/provider-transport-runtime` | Private-local after July 2026; Native provider transport helpers such as guarded fetch, tool-result text extraction, transport message transforms, writable transport event streams, and `prepareSystemPrompt` for guarded Runtime-fact relocation |
    | `plugin-sdk/provider-onboard` | Private-local after July 2026; Onboarding config patch helpers |
    | `plugin-sdk/global-singleton` | Private-local after July 2026; Process-local singleton and map helpers |
    | `plugin-sdk/group-activation` | Private-local after July 2026; Narrow group activation mode and command parsing helpers |
  </Accordion>

For official plugins already using the JavaScript-only provider helpers,
move `generateOAuthState` from `openclaw/plugin-sdk/provider-auth-runtime` to
`openclaw/plugin-sdk/provider-oauth-runtime`. The state stays opaque.

Replace `parseOAuthCallbackInput` with `parseOAuthAuthorizationInput(input, { state })`
from the same OAuth module. The new parser also accepts a bare code. If your flow
requires the full redirect URL and a returned state, keep both checks. Handle a
thrown parse error where the old helper returned `{ error }`. The deprecated
one-argument parser can return `{}` and does not validate the expected state.

`createBoundedProviderBinaryStream` requires a request `cleanup` callback.
Stream cancellation and `release()` start source cancellation, unlock the reader,
and run cleanup once, then wait for both operations. Cancellation propagates
source failures; `release()` ignores them. Cleanup failures take precedence in
both cases. Overflow preserves its fitting prefix and error without waiting for
cleanup; later `release()` reports cleanup failure. After EOF or a read error,
the caller must still invoke and await `release()`.

Provider usage snapshots normally report one or more quota `windows`, each with
a label, percent used, and optional reset time. Providers that expose balance or
account-state text instead of resettable quota windows should return
`summary` with an empty `windows` array rather than fabricating percentages.
OpenClaw displays that summary text in status output; use `error` only when the
usage endpoint failed or returned no usable usage data.

  <Accordion title="Auth and security subpaths">
    | Subpath | Key exports |
    | --- | --- |
    | `plugin-sdk/command-status` | Command/help message builders such as `buildCommandsMessagePaginated` and `buildHelpMessage` |
    | `plugin-sdk/approval-auth-runtime` | Approver resolution and same-chat action-auth helpers |
    | `plugin-sdk/approval-client-runtime` | Native exec approval profile/filter helpers |
    | `plugin-sdk/approval-delivery-runtime` | Native approval capability/delivery adapters |
    | `plugin-sdk/approval-gateway-runtime` | Shared approval gateway resolver |
    | `plugin-sdk/approval-reference-runtime` | Private-local after July 2026; Stable durable-locator helper for transport-limited approval callbacks |
    | `plugin-sdk/approval-handler-adapter-runtime` | Lightweight native approval adapter loading helpers for hot channel entrypoints |
    | `plugin-sdk/approval-handler-runtime` | Broader approval handler runtime helpers; prefer the narrower adapter/gateway interfaces when they are enough |
    | `plugin-sdk/approval-native-runtime` | Native approval target, account-binding, route-gate, forwarding fallback, and local native exec prompt suppression helpers |
    | `plugin-sdk/approval-reaction-runtime` | Private-local after July 2026; Hardcoded approval reaction bindings, reaction prompt payloads, reaction target stores, reaction hint text helpers, and compatibility export for local native exec prompt suppression |
    | `plugin-sdk/approval-reply-runtime` | Exec/plugin approval reply payload helpers |
    | `plugin-sdk/approval-runtime` | Exec/plugin/system-agent approval payload helpers, approval-capability builders, approval auth/profile helpers, native approval routing/runtime helpers, and structured approval display helpers such as `formatApprovalDisplayPath` |
    | `plugin-sdk/command-auth-native` | Native command auth, dynamic argument menu formatting, and native session-target helpers |
    | `plugin-sdk/command-detection` | Shared command detection helpers |
    | `plugin-sdk/command-primitives-runtime` | Lightweight command text predicates for hot channel paths |
    | `plugin-sdk/command-surface` | Private-local after July 2026; Command-body normalization and command-surface helpers |
    | `plugin-sdk/allow-from` | Allow-from parsing, normalization, resolution, and matching helpers |
    | `plugin-sdk/provider-auth-login-flow-runtime` | Private-local after July 2026; Lazy provider auth login flow helpers for private channel and Web UI device-code pairing |
    | `plugin-sdk/channel-secret-basic-runtime` | Narrow secret-contract exports and target-registry builders for non-TTS channel/plugin secret surfaces |
    | `plugin-sdk/channel-secret-tts-runtime` | Private-local after July 2026; Narrow nested channel TTS secret assignment helpers |
    | `plugin-sdk/secret-ref-runtime` | Narrow SecretRef typing, resolution, setup-plan construction, and setup CLI building blocks for plugin-owned secret providers |
    | `plugin-sdk/secret-egress-runtime` | Private official-plugin runtime; command-scoped protected model credentials, public CA transfer, and revocable HTTPS egress through `withConfiguredModelEgress`; not a third-party plugin API |
    | `plugin-sdk/security-runtime` | Deprecated broad barrel for trust, DM gating, root-bounded file/path helpers including create-only writes, sync/async atomic file replacement, sibling temp writes, cross-device move fallback, private file-store helpers, symlink-parent guards, external-content, `redactSensitiveText`, constant-time secret comparison, and secret-collection helpers; prefer focused security/SSRF/secret subpaths |
    | `plugin-sdk/ssrf-policy` | Host allowlist and private-network SSRF policy helpers |
    | `plugin-sdk/ssrf-dispatcher` | Private-local after July 2026; Narrow pinned-dispatcher helpers without the broad infra runtime surface |
    | `plugin-sdk/ssrf-runtime` | Pinned-dispatcher, SSRF-guarded fetch, `SsrFBlockedError` and `GuardedFetchRedirectError`, SSRF policy helpers, and loopback/private host classification |
    | `plugin-sdk/secret-input` | Secret input parsing helpers and `isBuiltInDefaultSecretProviderRef(config, ref)`, which returns true when the built-in `env` or `store` provider owns its source's selected default alias, and false for a same-source explicit provider entry |
    | `plugin-sdk/secret-input-runtime` | Secret input normalization, SecretRef coercion, configured secret resolution, and manifest-owned capability availability guards |
    | `plugin-sdk/secret-ref-readonly` | Closed available/missing/blocked resolution and provider-policy checks for read-only env SecretRefs |
    | `plugin-sdk/webhook-ingress` | Webhook request/target helpers and raw websocket/body coercion |
    | `plugin-sdk/webhook-request-guards` | Request body size/timeout helpers, shared Gateway browser-origin acceptance via `resolveAcceptedBrowserOrigin`, and `runDetachedWebhookWork` for tracked post-ack processing |
  </Accordion>

### Sensitive text redaction

The retained `openclaw/plugin-sdk/security-runtime` export and its
`@openclaw/plugin-sdk/security-runtime` package facade expose
`redactSensitiveText(text, options?)`. It returns the redacted string.

- `text` is a string. Without `options`, the function uses logging configuration.
- `mode` accepts `"tools"` (the default) or `"off"`. Registered exact secrets
  are masked even when mode is `"off"`.
- `patterns` is a readonly array of strings, `RegExp` objects, or synchronous
  matcher objects. An omitted or empty array uses the default string rules. A
  nonempty array replaces that string list. Built-in form-body, structured-auth,
  and AWS bare-key protections always apply when mode is `"tools"`. String rules
  run in order after form-body and structured-auth preprocessing.
- String entries accept a regex source (default flags `gi`) or `/source/flags`.
  Strings pass the config regex safety validator. Regex entries gain `g` when
  absent. Captures select the value to mask; without captures, the whole match
  is masked.
- `sensitiveFieldPatterns` has the same entry types but is used by structured
  redaction, not by this text function.

A matcher has `source: string` (a diagnostic label) and
`exec(input): Iterable<{ match: string; groups: string[]; input: string; offset: number }>`.
It must finish synchronously and return a fresh iterable for each call. Keep
cursors and other scan state local to that call; the same object can be reused.
Each record must satisfy these requirements:

- `input` is the current string passed to `exec`, after registered-secret
  masking and earlier rules. Do not use offsets from the original user text.
- `offset` is a UTF-16 code-unit index into that current string. `match` is a
  nonempty exact substring beginning there. Emit records in ascending order
  without overlap.
- `groups` contains capture strings in order, using `""` for unmatched groups.
  The last nonempty capture selects the secret's last occurrence within
  `match`; an empty capture list selects the whole match. Include only the
  intended secret in that capture so surrounding text remains intact.

Matcher objects and `RegExp` objects are programmatic arguments. They are never
serialized into `logging.redactPatterns`, which remains a string array. OpenClaw
does not persist matcher state or migrate configuration for this argument kind.
Existing string and regex callers remain supported. Older hosts need not support
matcher objects; plugins using them must require a host version that supports them.

For structured SecretRefs, `resolveReadOnlyEnvSecretRef` returns `blocked` when the ref cannot be used, including an allowed env ref whose value is missing or empty. Callers may apply their existing fallback only for `missing`; a blocked ref must not borrow ambient or auth-profile credentials. Its provider check follows source-specific default aliases and explicit env allowlists.

Use `isLoopbackHost(host)` when a plugin must accept only the local machine. It accepts `localhost`, IPv4 loopback literals across `127.0.0.0/8`, `::1`, bracketed IPv6, and IPv4-mapped IPv6 loopback literals. It parses IP literals rather than matching text prefixes, so a DNS name such as `127.0.0.1.evil.com` is not loopback. Use `isPrivateOrLoopbackHost(host)` only when private-network hosts such as RFC 1918 addresses are also valid.

  <Accordion title="Runtime and storage subpaths">
    | Subpath | Key exports |
    | --- | --- |
    | `plugin-sdk/runtime` | Runtime/logging/backup helpers, plugin install-path warnings, and process helpers |
    | `plugin-sdk/runtime-env` | Narrow runtime env, logger, timeout, retry, and backoff helpers |
    | `plugin-sdk/runtime-profile` | Lightweight `getRuntimeExecutionProfile` and `RuntimeExecutionProfile` build facts for selecting runtime implementations |
    | `plugin-sdk/browser-cdp` | Private host runtime; `parseBrowserHttpUrl` and `redactCdpUrl` for Browser URL handling. JavaScript-only package export, not a typed third-party SDK contract. |
    | `plugin-sdk/browser-config` | Private-local after July 2026; Supported browser config facade for normalized profile/defaults, CDP URL parsing, and browser-control auth helpers |
    | `plugin-sdk/browser-extension-host` | Public Browser-plugin-owned contract: `registerBrowserExtension`, `BrowserExtensionRequest`, `BrowserExtensionRegistration`, and `ExtensionHostSession` for declaring an operator-vetted unpacked extension before managed-profile launch, attaching its service worker, resolving tab IDs, and task-scoped exclusive tab access. Close task sessions and registrations when finished; retained session methods reject after closure. |
    | `plugin-sdk/agent-harness-completion` | Private-local JavaScript-only host runtime for official harness plugins; registered native completion obligations, host-issued requester scope, retained completion custody, and a source-bound event sink; no generic Task lifecycle |
    | `plugin-sdk/agent-harness-session-runtime` | Private-local JavaScript-only host runtime for official harness plugins; binding leases, generation admission, initialization rollback, transactional deletion, and switch history selection with the record its replies carry; not a third-party plugin API |
    | `plugin-sdk/agent-harness-attempt-runtime` | Private-local JavaScript-only host runtime for official harness plugins; execution/settlement deadlines, cancellation, and lifecycle/event publication; not a third-party plugin API |
    | `plugin-sdk/agent-harness-runtime` | Agent-harness runtime helpers, including the bounded `agentHarnessStructuredInput` form/URL compilation and execution surface. `acquireSessionWriteLock`, `resolveSessionWriteLockAcquireTimeoutMs`, `resolveSessionWriteLockOptions`, and `SessionWriteLockAcquireTimeoutConfig` are deprecated. The timeout helpers return historical defaults. The handle provides no mutual exclusion and creates no lock file. Its `assertOwned()` and `release()` methods do nothing. Rely on OpenClaw's per-session lane, durable writer claim and in-transaction fence. |
    | `plugin-sdk/codex-mcp-projection` | Private-local after July 2026; Bundled Codex helper for projecting user MCP server config into Codex thread config; not for third-party plugins |
    | `plugin-sdk/native-hook-relay-runtime` | Private-local bundled runtime helper for retained native direct-child hook policy; not for third-party plugins |
    | `plugin-sdk/codex-session-transcript-runtime` | Private-local bundled Codex helper for transcript-mirror writes and owner-bound context reads, including the inactive incognito actor adapter; not for third-party plugins |
    | `plugin-sdk/channel-runtime-context` | Generic channel runtime-context registration and lookup helpers |
    | `plugin-sdk/runtime-store` | `createPluginRuntimeStore` |
    | `plugin-sdk/plugin-command-runtime` | Registry-generation-bound native plugin command candidates, terminal catalog decisions, and exact selected dispatch execution |
    | `plugin-sdk/plugin-runtime` | Deprecated broad barrel for plugin command/hook/http/interactive helpers; prefer focused plugin runtime subpaths |
    | `plugin-sdk/hook-runtime` | Deprecated broad barrel for webhook/internal hook pipeline helpers; prefer focused hook/plugin runtime subpaths |
    | `plugin-sdk/lazy-runtime` | Lazy runtime import/binding helpers such as `createLazyRuntimeModule`, `createLazyRuntimeMethod`, and `createLazyRuntimeSurface` |
    | `plugin-sdk/process-runtime` | Private-local after July 2026; Darwin process snapshots and tree inspection (native under Bun, bounded ps under Node), bounded process execution with per-stream and aggregate output caps, opt-in stream-error termination, configurable TERM-to-KILL grace, `createOwnedStdioProcess` / `closeOwnedStdioProcess`, `OwnedStdioProcess` / `OwnedStdioProcessOptions`, and `OwnedStdioCleanupError` for bidirectional CLI lifetime and cleanup, `prepareSecretInputStdio` for one-shot credential descriptors, and `createCpuTrackedWorker` for shared Worker resource and lifecycle diagnostics |
    | `plugin-sdk/node-host` | Private-local after July 2026; Node-host executable resolution and PTY resume helpers |
    | `plugin-sdk/node-selection-runtime` | Private-local bundled runtime facade for shared capability-gated node selection policy |
    | `plugin-sdk/cli-argv` | Dependency-light root-option parsing for CLI metadata, including `getRootOptionAwareCommandPath` and `consumeRootOptionToken` |
    | `plugin-sdk/cli-runtime` | Private-local after July 2026; Deprecated broad barrel for CLI formatting, wait, version, argument-invocation, and lazy command-group helpers; prefer focused CLI/runtime subpaths |
    | `plugin-sdk/node-cli-runtime` | Shared node CLI Gateway options, invoke envelope, terminal presentation, and authorization-hint error handling for plugin-owned node commands |
    | `plugin-sdk/qa-runner-runtime` | Private-local after July 2026; Supported facade exposing plugin QA scenarios through the CLI command surface |
    | `plugin-sdk/tts-runtime` | Private-local after July 2026; Supported facade for text-to-speech config schemas and runtime helpers |
    | `plugin-sdk/gateway-config-runtime` | Private-local bundled runtime facade for dependency-light named-role enforcement detection (`isNamedOperatorRoleEnforcementEnabled(config)`, true only when `gateway.roles.default` is set), Gateway port resolution (`resolveGatewayPort`), check-path classification (`classifyGatewayProbePath`), protected-path checks (`resolvePluginRoutePathContext`, `isProtectedPluginRoutePathFromContext`), unresolved-reference detection for credential paths (`hasUnresolvedConfigValue(cfg, segments)`, which takes the root runtime config and concrete path segments so bundled channels can reject requests with a `${VAR}` that did not resolve), and the person-facing operator refusal sentence (`operatorRefusalText`); not for third-party plugins |
    | `plugin-sdk/gateway-method-runtime` | Caller-scoped Gateway dispatch for authenticated plugin HTTP routes and RPC handlers that declare `contracts.gatewayMethodDispatch: ["authenticated-request"]` |
    | `plugin-sdk/gateway-request-authority` | Admitted caller scopes, individual identity, attribution, and live guards for Gateway HTTP and RPC handlers. |
    | `plugin-sdk/gateway-runtime` | Gateway client, event-loop-ready client start helper, gateway CLI RPC, gateway protocol errors, advertised LAN host resolution, and channel-status patch helpers |
    | `plugin-sdk/websocket-runtime` | Node-compatible `WebSocket`, `WebSocketServer`, and `createWebSocketStream` exports backed by the installed `ws` package, plus one-time observer tickets, WebSocket keepalive, and upgrade rejection helpers. Use this subpath when a plugin needs the full Node `ws` option and event contract across supported runtimes. |
    | `plugin-sdk/config-contracts` | Focused config surface for plugin config shapes such as `OpenClawConfig` and channel/provider config types, plus the dependency-light runtime helper `resolveGatewayPublicOrigin(cfg)` which returns the normalized `gateway.publicOrigin` (bare http(s) origin, optional reverse-proxy path, no query/hash) or `undefined` when unset, for building links back to the Gateway |
    | `plugin-sdk/plugin-config-runtime` | Deprecated compatibility facade for runtime plugin-config helpers; new plugins use `api.pluginConfig` plus focused config contracts, snapshots, and mutation helpers |
    | `plugin-sdk/config-mutation` | Transactional config mutation helpers such as `mutateConfigFile`, `replaceConfigFile`, and `logConfigUpdated` |
    | `plugin-sdk/message-tool-delivery-hints` | Private-local after July 2026; Shared message-tool delivery metadata hint strings |
    | `plugin-sdk/runtime-config-snapshot` | Current process config snapshot helpers such as `getRuntimeConfig`, `getRuntimeConfigSnapshot`, and test snapshot setters |
    | `plugin-sdk/text-autolink-runtime` | Private-local after July 2026; File-reference autolink detection without the broad text barrel |
    | `plugin-sdk/reply-runtime` | Shared inbound/reply runtime helpers, chunking, dispatch, heartbeat, reply planner |
    | `plugin-sdk/reply-dispatch-runtime` | Narrow reply dispatch/finalize and conversation-label helpers |
    | `plugin-sdk/reply-history` | Shared short-window reply-history helpers. New message-turn code should use `createChannelHistoryWindow`; lower-level map helpers remain deprecated compatibility exports only |
    | `plugin-sdk/reply-reference` | Private-local after July 2026; `createReplyReferencePlanner` |
    | `plugin-sdk/reply-chunking` | Narrow text/markdown chunking helpers, including `chunkByParagraph` with `splitLongParagraphs: false` for transport-specific final sizing |
    | `plugin-sdk/agent-scope-runtime` | Focused agent ID, directory, default-agent, and session-agent scope resolution helpers for dependency-light control-plane and migration paths. New plugins use `resolveSessionAgentIdsStrict` or `resolveSessionAgentIdStrict` with an explicit or prepared owner. The legacy resolver names preserve ambient system-agent fallback while removal is pending; see [Plugin compatibility](/plugins/compatibility#session-agent-resolution-aliases). |
    | `plugin-sdk/session-store-runtime` | Session workflow helpers (`getSessionEntry`, `listSessionEntries`, `patchSessionEntry`, `upsertSessionEntry`), repair/lifecycle helpers (`deleteSessionEntry`, `cleanupSessionLifecycleArtifacts`, `resolveSessionStoreBackupPaths`), marker helpers for transitional `sessionFile` values, bounded recent user/assistant transcript text reads by session identity, session store path/session-key helpers, and updated-at reads, without broad config writes/maintenance imports |
    | `plugin-sdk/session-catalog` | External session catalog contracts, shared cursor/parameter/transcript paging, explicit local-plus-node family composition, node-host bindings, adoption helpers, and history import |
    | `plugin-sdk/session-discussion` | External session discussion provider contracts, registration, and standard Control UI session path building |
    | `plugin-sdk/context-engine-transcript-runtime` | Context-engine transcript cursor and canonical replay: `readSessionTranscriptVisibleMessageDelta`, `readSessionTranscriptReplayGroups`, their parameter/result types, `SessionTranscriptMessageEntry`, and `SessionTranscriptReadFenceError`; see [Context engine transcript cursor](/plugins/sdk-runtime/agent#context-engine-transcript-cursor) and [Canonical replay groups](/plugins/sdk-runtime/agent#canonical-replay-groups) |
    | `plugin-sdk/session-transcript-runtime` | Private-local after July 2026; Transcript identity, bounded raw and visible cursors, scoped target/read/write helpers, read-only native transcript catalog pages with portable sender attribution, visible message-entry projection, update publishing, write locks, and transcript memory hit keys |
    | `plugin-sdk/sqlite-runtime` | Private-local after July 2026; worker-owned agent storage through `openOpenClawAgentSqliteWorkerStoreV2`, with required live authority and explicit worker preparation. Writable native handles and host SQL/callback helpers retain their released behavior but are deprecated through 2026-12-31 and removed in the first January 2027 stable release; use `sqlite-worker-runtime` only inside worker backends. Explicit read-only inspection and offline Doctor maintenance remain supported. Type-only `Generated` and `Selectable` model generated columns and selected rows in Kysely table definitions. `compileSqliteQueryBindings` compiles fixed Kysely SQL with fresh bindings for caller-owned native statements; statement lifetime stays with the caller. `iterateSqliteQuerySync` streams Kysely query rows for incremental decoding; consume the iterator before closing its database. `sqliteStringSet` binds string membership as one SQLite JSON table-valued query parameter, preserving one query snapshot without a variable-count placeholder list. `borrowOpenClawAgentDatabase` returns `{ db, release }`; active borrows prevent cache eviction, `release()` does not close the handle, and explicit owner disposal still revokes it. `withOpenClawAgentDatabaseAsync` admits a connection asynchronously and retains its original identity through the operation’s settlement; it does not move callback execution off the caller thread. |
    | `plugin-sdk/sqlite-worker-runtime` | Private-local native SQLite, Kysely query, synchronous transaction, and operation-admission primitives for worker backends and their shared helpers. `runSqliteDeferredTransactionSync` groups synchronous reads into one SQLite snapshot; its callback must not return a Promise. `admitSqliteSchema` admits a tracked connection to the shared physical catalog; `tableExists` consumes those facts without another catalog query. `getSqliteDatabaseAdmission`, `publishSqliteDatabaseAdmission`, and `SqliteDatabaseAdmissionKey` share owner-validated facts once per physical database per process, including worker reopen; publish after successful initialization or migration, and mark schema-dependent facts with `schemaDependent: true`. `hasSqliteWorkerOutcomeUnknown` classifies uncertain worker writes without importing host lifecycle code. Imports existing owners directly so workers do not load host database lifecycle code. Host store creation and lifecycle coordination remain on `sqlite-runtime`. |
    | `plugin-sdk/cron-store-runtime` | Private-local after July 2026; Cron store path/load/save helpers |
    | `plugin-sdk/cron-tool-defaults` | `resolveCronToolDefaults({ toolsAllow, defaultTools, mode })` resolves configured automation defaults before creator-policy checks and approval. It unions nonempty selections with defaults; `mode: "exact"`, empty, omitted, and null selections remain unchanged. Hosts call it before binding a new or revised proposal, never on an already approved shape or during execution. It does not grant authority or migrate saved jobs. |
    | `plugin-sdk/state-paths` | Shared config/state/OAuth path helpers. `resolveManagedResourceStateDir()` returns the inherited operator state root for shared plugin resources such as model caches and managed binaries during redirected agent execution, including explicit `--state-dir` runs. Without inherited plugin roots it equals `resolveStateDir()`; session data should continue using `resolveStateDir()`. `resolveConfigPath(env?, stateDir?, homedir?)` returns the selected local config path without loading config or opening the state database. It honors `OPENCLAW_CONFIG_PATH` (including home-relative expansion), the selected state directory, and existing legacy config candidates before the standard fallback. It may inspect filesystem existence; it does not create files, validate config contents, or establish path ownership/permission authority. Use it for pre-config native bootstrap selection instead of copying path policy; callers still enforce their filesystem and lifecycle admission checks. |
    | `plugin-sdk/plugin-state-runtime` | Private-local after July 2026; Plugin-scoped keyed-state and BLOB contracts plus connection pragma, verified WAL maintenance, and atomic STRICT-schema migration helpers. Plugin-state leases were removed; use SQLite transactions and keyed stores instead |
    | `plugin-sdk/routing` | Route/session-key/account binding helpers such as `resolveAgentRoute`, `buildAgentSessionKey`, and `resolveDefaultAgentBoundAccountId`. Use `normalizeAgentId` when omitted input should resolve to `main`; use the Result-returning `normalizeAgentIdStrict` for an explicitly supplied ID that must not fall back to the default agent. |
    | `plugin-sdk/status-helpers` | Shared channel/account status summary helpers, runtime-state defaults, and issue metadata helpers |
    | `plugin-sdk/target-resolver-runtime` | Private-local after July 2026; Shared target resolver helpers |
    | `plugin-sdk/string-normalization-runtime` | Private-local after July 2026; Slug/string normalization, ASCII control-character detection, literal chat-display sanitization, and POSIX shell-argument quoting helpers |
    | `plugin-sdk/request-url` | Private-local after July 2026; Extract string URLs from fetch/request-like inputs |
    | `plugin-sdk/run-command` | Timed command runner with normalized stdout/stderr results |
    | `plugin-sdk/param-readers` | Common tool/CLI param readers |
    | `plugin-sdk/tool-plugin` | Define a simple typed agent-tool plugin and expose static metadata for manifest generation |
    | `plugin-sdk/tool-payload` | Private-local after July 2026; Extract normalized payloads from tool result objects |
    | `plugin-sdk/tool-results` | Typed text and JSON agent tool result builders |
    | `plugin-sdk/tool-send` | Extract normalized send target fields from tool args |
    | `plugin-sdk/sandbox` | Private-local after July 2026; Sandbox backend types and SSH/OpenShell command helpers, including fail-fast exec command preflight and `resolveReadOnlyWorkspaceSkillMounts` for shared read-only skill overlays in writable workspaces |
    | `plugin-sdk/temp-path` | Shared temp-download path helpers and private secure temp workspaces. `buildRandomTempFilePath` retains relative `tmpDir` paths and trims an optional `uuid`; blank values generate a UUID, while nonblank values must be safe filename components. `sanitizeTempFileName` adds a suffix to reserved Windows device names, preserving their extension. |
    | `plugin-sdk/logging-core` | Subsystem logger and redaction helpers |
    | `plugin-sdk/markdown-table-runtime` | Private-local after July 2026; Markdown table mode and conversion helpers |
    | `plugin-sdk/model-session-runtime` | Model/session override helpers such as `applyModelOverrideToSessionEntry` and `resolveAgentMaxConcurrent` |
    | `plugin-sdk/talk-config-runtime` | Private-local after July 2026; Talk provider config resolution helpers |
    | `plugin-sdk/json-store` | Small JSON state read/write helpers |
    | `plugin-sdk/json-unsafe-integers` | Private-local after July 2026; JSON parsing helpers that preserve unsafe integer literals as strings |
    | `plugin-sdk/file-lock` | Private-local after July 2026; Owner-scoped re-entrant file-lock helpers plus Doctor-safe reclaim of definitely stale, unchanged retired lock sidecars. Nested acquisitions share a refcount only when callers pass the same logical-operation `reentrantOwner`; ownerless or different-owner calls contend normally |
    | `plugin-sdk/persistent-dedupe` | Disk-backed dedupe cache helpers |
    | `plugin-sdk/ingress-effect-once` | Durable claim/commit guard for ingress side effects that are not safe to repeat |
    | `plugin-sdk/acp-runtime` | Private-local after July 2026; ACP runtime/session and reply-dispatch helpers |
    | `plugin-sdk/acp-runtime-backend` | Private-local after July 2026; Lightweight ACP backend registration and reply-dispatch helpers for startup-loaded plugins |
    | `plugin-sdk/acp-binding-resolve-runtime` | Private-local after July 2026; Read-only ACP binding resolution without lifecycle startup imports |
    | `plugin-sdk/boolean-param` | Loose boolean param reader |
    | `plugin-sdk/dangerous-name-runtime` | Private-local after July 2026; Dangerous-name matching resolution helpers |
    | `plugin-sdk/device-bootstrap` | Device bootstrap and pairing token helpers, including `BOOTSTRAP_HANDOFF_OPERATOR_SCOPES`. Async `resolvePairingGatewayUrl(config, options)` resolves the advertised WebSocket endpoint without issuing credentials and returns `{ url, source }` or `{ error }`. Pass `env`, `networkInterfaces`, optional `publicUrl` for the pairing override, and an optional `runCommandWithTimeout` for Tailscale discovery. Default `publicOriginPreference: "fallback"` preserves device routes: `publicUrl`, preferred remote URL, Tailscale, non-preferred remote URL, bind-derived address, then `gateway.publicOrigin` before the loopback-only error. Mobile setup passes `publicOriginPreference: "mobile"` to select a non-loopback `gateway.publicOrigin` first when `gateway.roles.default` requires a verified operator. A loopback origin retains its fallback position. Cloud enrollment passes `publicOriginPreference: "prefer"` to select `publicOrigin` after `publicUrl` and before discovery. `preferRemoteUrl` moves the remote URL ahead of Tailscale; `useLocalGateway` omits it. Default `urlPathMode: "preserve"` keeps context paths in fully qualified URLs for join codes, QR setup, and cloud enrollment; `/pair` passes `urlPathMode: "origin-only"` to retain its prior URL mapping. The shared lazy runtime binder defers loading the resolver until invocation. |
    | `plugin-sdk/extension-shared` | Shared passive-channel, status, and ambient proxy helper primitives |
    | `plugin-sdk/models-provider-runtime` | `/models` command/provider reply helpers. Display `ModelsProviderData.refreshWarning` alongside usable choices, and use `MODEL_PICKER_CHANGED_MESSAGE` when a saved menu choice is no longer available. |
    | `plugin-sdk/skill-authoring-runtime` | Private official-plugin runtime; Author skills in a plugin-owned per-agent skills root (manifest `agentSkillsDir`). Core confines paths, enforces limits and frontmatter, runs the security scan, refreshes discovery, and dispatches `skill_changed` once per committed change. See [Skill authoring](/plugins/sdk-entrypoints#skill-authoring). |
    | `plugin-sdk/skill-workshop-host-runtime` | Private-local, bundled-only host facts for the Skill Workshop plugin. Core owns the `skill_workshop_changes` table; the plugin records and lists change rows here and reads host facts (active session runs, agent sandbox mode, cron payload text, utility completion) that have no public contract. Not for third-party plugins. |
    | `plugin-sdk/skill-workshop-host-cli` | Private-local, bundled-only CLI host helpers for the Skill Workshop plugin's `openclaw skills workshop` group: the skills CLI's agent resolution and Gateway-first routing plus shared CLI formatting. Core owns these helpers. Not for third-party plugins. |
    | `plugin-sdk/skill-commands-runtime` | Synchronous Skill command listing. Remote workspaces expose Gateway-owned Skills only; menus do not wait for the Harness. |
    | `plugin-sdk/native-command-registry` | Native command registry/build/serialize helpers |
    | `plugin-sdk/agent-harness` | Experimental trusted-plugin surface for low-level agent harnesses: harness types, active-run steer/abort helpers, OpenClaw tool bridge helpers, runtime-plan tool policy helpers, terminal outcome classification, tool progress formatting/detail helpers, and attempt result utilities |
    | `plugin-sdk/async-lock-runtime` | Private-local after July 2026; Process-local async lock helper for small runtime state files |
    | `plugin-sdk/channel-activity-runtime` | Private-local after July 2026; Channel activity telemetry helper |
    | `plugin-sdk/concurrency-runtime` | Private-local after July 2026; Bounded async task concurrency (`runTasksWithConcurrency`), cancellable permit admission (`createPermitPool`), and lifecycle-owned work (`AsyncWorkScope`). Owners stop new admission and await `drain()` before releasing resources; work scopes do not grant execution authority. |
    | `plugin-sdk/dedupe-runtime` | In-memory and persistent-backed dedupe cache helpers |
    | `plugin-sdk/delivery-queue-runtime` | Private-local after July 2026; Outbound pending-delivery drain helper |
    | `plugin-sdk/file-access-runtime` | Private-local after July 2026; Safe local-file, path-containment, temp-root, media-source path, directory-durability, and borrowed-handle I/O: `readFileHandleBounded` reads through EOF under a byte cap; `readFileWindowFully` fills a positional buffer through short reads; `writeFileWindowFully` completes short writes without truncation, synchronization, or rollback; `sha256File` streams a bounded SHA-256 digest from a path or borrowed handle. Borrowed handles stay open. `tempFile` creates an owned temporary child directory for staging; its default cleanup checks directory identity before removal. `resolvePathPrefixSync` observes an existing prefix with symlinks resolved and raw missing suffix, following physical symlink traversal without authorizing later access. |
    | `plugin-sdk/path-existence-runtime` | Private official-plugin runtime; Filesystem discovery with explicit access modes, executable regular-file checks, optional directory entries and metadata, entry-presence observations, and shared Node filesystem error predicates. These observations do not authorize later filesystem effects. |
    | `plugin-sdk/expect-runtime` | Private-local after July 2026; Required-value assertion helper for provable runtime invariants |
    | `plugin-sdk/number-runtime` | Private-local after July 2026; Numeric coercion helper |
    | `plugin-sdk/secure-random-runtime` | Private-local after July 2026; Secure token/UUID helpers |
    | `plugin-sdk/system-event-runtime` | Focused system event enqueue, snapshot inspection, and consumption helpers; preserve each snapshot's opaque event ID when consuming selected entries |
    | `plugin-sdk/transport-ready-runtime` | Private-local after July 2026; Transport readiness wait helper |
    | `plugin-sdk/exec-approvals-runtime` | Private-local after July 2026; Exec approval policy file helpers without the broad infra-runtime barrel |
    | `plugin-sdk/collection-runtime` | Small bounded cache helpers |
    | `plugin-sdk/collection-input-runtime` | Private-local bundled runtime; `isStringArray`, `ensureRecord`, and `normalizeOptionalTrimmedStringRecord` for collection admission and normalization; not a typed public SDK contract |
    | `plugin-sdk/http-response-runtime` | Private-local bundled runtime; JSON charset, cache, framing, and header-commit policies with their established serialization timing; not a typed public SDK contract |
    | `plugin-sdk/diagnostic-flags` | `isDiagnosticFlagEnabled` for flag-only consumers without event, trace, or redaction initialization |
    | `plugin-sdk/diagnostic-runtime` | Diagnostic flag, event, trace-context, and low-cardinality dimension normalization helpers |
    | `plugin-sdk/error-runtime` | Error graph, formatting, unknown-value coercion, shared error classification helpers, `PlatformMessageNotDispatchedError`, `isApprovalNotFoundError` |
    | `plugin-sdk/fetch-runtime` | Private-local after July 2026; Wrapped fetch, proxy, EnvHttpProxyAgent option, and pinned lookup helpers |
    | `plugin-sdk/proxy-capture` | Debug proxy configuration, async capture storage and noncreating readers, HTTP/WebSocket capture events, lifecycle helpers, and shipped synchronous compatibility APIs; see [async capture](/plugins/sdk-subpaths#asynchronous-proxy-capture) |
    | `plugin-sdk/runtime-fetch` | Private-local after July 2026; Dispatcher-aware runtime fetch without proxy/guarded-fetch imports |
    | `plugin-sdk/blob-runtime` | Private official-plugin runtime; Exact Buffer views for synchronous Blob construction |
    | `plugin-sdk/inline-image-data-url-runtime` | Private-local after July 2026; Inline image data URL sanitizer and signature sniffing helpers without the broad media runtime surface |
    | `plugin-sdk/response-limit-runtime` | Private-local after July 2026; Byte-, idle-, and deadline-bounded response-body readers without the broad media runtime surface |
    | `plugin-sdk/session-binding-runtime` | Private-local after July 2026; Current conversation binding state without configured binding routing or pairing stores |
    | `plugin-sdk/context-visibility-runtime` | Private-local after July 2026; Context visibility resolution and supplemental context filtering without broad config/security imports |
    | `plugin-sdk/string-coerce-runtime` | Browser-safe primitive coercion, string normalization, Date-valid timestamps, and UTF-16 truncation |
    | `plugin-sdk/html-entity-runtime` | Private-local after July 2026; Single-pass semicolon-terminated HTML5 entity decoding without broad text utilities |
    | `plugin-sdk/text-grapheme` | Private official-plugin facade for `findGraphemeChunkEnd`. The publication builder bundles the shared pure normalization implementation so plugins preserve grapheme boundaries on supported hosts that predate this SDK binding. |
    | `plugin-sdk/text-utility-runtime` | Private-local after July 2026; Low-level text and path helpers, including budget-aware grapheme chunk selection, UTF-8 prefix truncation, five-entity HTML escaping, and `formatInternationalPhoneNumber`, which groups possible international phone numbers beginning with `+` and returns `undefined` for unsupported input |
    | `plugin-sdk/simple-completion-runtime` | Private-local after July 2026; Prepared simple-completion model helpers and assistant text extraction for lightweight agent tasks |
    | `plugin-sdk/widget-html` | Widget CDN origins, complete-document detection, size validation, and tool input errors |
    | `plugin-sdk/status-page` | Private official-plugin runtime; asset-free status documents: `renderOpenClawMascot`, `openClawMascotStyles`, `openClawWordmarkTextSvg`, and `escapeHtml` for text and quoted attributes. Use fixed, plugin-owned mascot gradient IDs and CSS selectors. |
    | `plugin-sdk/host-runtime` | Private-local after July 2026; Hostname and SCP host normalization helpers |
    | `plugin-sdk/retry-runtime` | Private-local after July 2026; Retry config and retry runner helpers |
    | `plugin-sdk/agent-runtime` | Deprecated broad barrel for agent dir/identity/workspace helpers, including `resolveAgentDir`, `resolveDefaultAgentDir`, and the deprecated `resolveOpenClawAgentDir` compatibility export; prefer focused agent/runtime subpaths |
    | `plugin-sdk/directory-runtime` | Config-backed directory query/dedup |
    | `plugin-sdk/keyed-async-queue` | Private-local after July 2026; `KeyedAsyncQueue` |

    Private process callers declare `using prepared = prepareSecretInputStdio(stdio, secretInput)`
    before spawning, then call `await prepared?.deliverTo(child)` once. Delivery closes the writer
    and zeroes the transient credential buffer; disposal closes any untransferred descriptors,
    including when spawning throws. POSIX uses anonymous pipes that support descriptor-path readers
    without credential files; Windows retains its overlapped child pipe. Callers own child cleanup
    when delivery fails.

  </Accordion>

  <Accordion title="Capability and testing subpaths">
    | Subpath | Key exports |
    | --- | --- |
    | `plugin-sdk/media-runtime` | Deprecated broad media barrel including `saveRemoteMedia`, `saveResponseMedia`, `readRemoteMediaBuffer`, and deprecated `fetchRemoteMedia`; prefer `plugin-sdk/media-store`, `plugin-sdk/media-mime`, `plugin-sdk/outbound-media`, and capability runtime subpaths, and prefer store helpers before buffer reads when a URL should become OpenClaw media |
    | `plugin-sdk/media-local-roots` | Focused `getAgentScopedMediaLocalRoots(...)` and policy-aware `getAgentScopedMediaLocalRootsForSources(...)` helpers for plugin-owned local media reads |
    | `plugin-sdk/media-mime` | Narrow MIME normalization, file-extension mapping, MIME detection, and media-kind helpers |
    | `plugin-sdk/media-store` | Narrow media store helpers such as `saveMediaBuffer`, `saveMediaStream`, and `saveMediaSource` (local path or HTTP(S) URL into managed media with core's SSRF, byte, redirect, and timeout limits), plus `resolveChannelMediaLimit` and `formatChannelMediaLimitExceeded` for the current per-account media size limit and its over-limit reason |
    | `plugin-sdk/media-generation-runtime` | Private-local after July 2026; Shared media-generation failover helpers, candidate selection, and missing-model messaging |
    | `plugin-sdk/media-understanding` | Deprecated compatibility facade for media-understanding provider types and helpers; new providers register through the injected plugin API and keep request helpers plugin-owned |
    | `plugin-sdk/media-understanding-runtime` | Channel audio preflight/echo helpers plus image, video, audio, and structured media-understanding runtime functions |
    | `plugin-sdk/computer-use` | Computer Use v2 action and snapshot schemas, JSON parsers, validation, capability descriptors, and provider registration |
    | `plugin-sdk/native-command-config-runtime` | Dependency-light native command and skill enablement config checks |
    | `plugin-sdk/text-chunking` | Grapheme-aware outbound text and offset-preserving range chunking, opt-in inline code source maps and renderer syntax through `findCodeRegions(text, { includeSource: true, syntax: "commonmark" })` (GFM by default), the surrogate-safe `avoidTrailingHighSurrogateBreak` boundary helper, markdown chunking/render helpers, quote-aware HTML tag tokenization, markdown table conversion, directive-tag stripping, and safe-text utilities |
    | `plugin-sdk/speech` | Private-local after July 2026; Speech provider types plus provider-facing directive, registry, validation, OpenAI-compatible TTS builder, and speech helper exports |
    | `plugin-sdk/speech-core` | Private-local after July 2026; Shared speech provider types, registry, directive, normalization, and speech helper exports |
    | `plugin-sdk/speech-provider` | Private-local JavaScript-only host runtime for official plugins; speech provider types, configuration and directive helpers, and the OpenAI-compatible provider factory without host registry or synthesis imports. |
    | `plugin-sdk/speech-settings` | Lightweight TTS config resolution and normalization primitives without provider registries or synthesis runtime |
    | `plugin-sdk/realtime-transcription` | Private-local after July 2026; Realtime transcription provider types, registry helpers, and shared WebSocket session helper |
    | `plugin-sdk/realtime-transcription-provider` | Private official-plugin facade for descriptor types and shared transcript byte accounting without loading session transports. Use this when constructing capability catalogs. |
    | `plugin-sdk/realtime-transcription-session` | Private-local JavaScript-only host runtime for official plugins; shared WebSocket session construction and types without loading the host provider registry. Use this for provider implementation imports. |
    | `plugin-sdk/realtime-bootstrap-context` | Private-local after July 2026; `resolveRealtimeBootstrapContextInstructions` loads bounded profile context, with optional workspace-relative `files: readonly string[]` and `maxChars` (default `12000`). `resolveRealtimeVoiceAgentContextInstructions` adds the always-present agent-context paragraph and configured identity when `includeIdentity: true` (default `false`). Default profile names and their type remain available as `REALTIME_BOOTSTRAP_CONTEXT_FILE_NAMES` and `RealtimeBootstrapContextFileName`. |
    | `plugin-sdk/realtime-voice-audio-queue` | Private-local JavaScript-only host runtime for bundled or separately published official plugins; narrow bounded audio queue interface for lazy realtime voice provider facades without importing the broader realtime voice runtime; not for third-party plugins |
    | `plugin-sdk/realtime-voice-playback` | Private official-plugin facade for audio audibility and output activity tracking. Source workers avoid session runtimes; published plugins use the established `realtime-voice` host binding for compatibility. |
    | `plugin-sdk/realtime-voice-provider` | Private-local JavaScript-only host runtime for official plugins; provider types, audio formats/codecs, audio energy and output activity, response outcomes, and connection lifecycle primitives without host provider registries or agent-consult execution. Media workers use this surface to keep host session runtimes off their startup path. |
    | `plugin-sdk/realtime-voice-activation` | Private-local; activation-name validation and prefix normalization for Doctor and control-plane paths that must not load the realtime voice runtime |
    | `plugin-sdk/realtime-voice` | Private-local after July 2026; Realtime voice provider types, registry helpers, shared audio-energy/speech-onset gates, and realtime voice behavior helpers, including the transport-independent session harness, output activity tracking, and `registerRealtimeVoiceSelection` for a channel-owned call. `resolveSandboxedSessionCreation(client, config)` captures the placing caller’s required sandbox for later call turns. Bind each agent run to the exact call and current speaker authority; release its binding after the turn and unregister when the call closes. Replacements must revalidate the supplied request before adopting a ready connection. For official runtime consumers, sender-auth contract revision 1 forwards ingress-authenticated `senderId` and `senderIsOwner` unchanged; ingress owns authentication, and consumers requiring the handoff must reject other revisions. |
    | `plugin-sdk/meeting-page-script-runtime` | Private-local JavaScript-only host runtime for official browser-meeting plugins; shared audio capture, transcript, and leave page-script source builders; not a third-party plugin API |
    | `plugin-sdk/meeting-plugin-entry` | JavaScript-only host support for official meeting plugins. Registers a lazy meeting runtime and its live-caption source, and dispatches admitted tool actions through the selected Gateway. |
    | `plugin-sdk/meeting-runtime` | Browser-meeting session runtime, realtime audio engines/transports, `MeetingPlatformAdapter` and its declarative `defineBrowserMeetingPlugin` factory, browser/node control, agent-consult, voice-call delegation, setup checks, and SoX command helpers |
    | `plugin-sdk/image-generation` | Private-local after July 2026; Image generation provider types plus image asset/data URL helpers and the OpenAI-compatible image provider builder. `resolveImageSourceUrl` prefers a trimmed URL, otherwise inlines bytes with the image MIME default; callers supply the missing-data error text. |
    | `plugin-sdk/image-generation-core` | Private-local after July 2026; Provider environment-variable lookup |
    | `plugin-sdk/music-generation` | Private-local after July 2026; Music generation provider/request/result types |
    | `plugin-sdk/video-generation` | Private-local after July 2026; Video generation provider/request/result types |
    | `plugin-sdk/transcripts` | Private-local after July 2026; Shared transcript source provider types, registry helpers, meeting-provider bridge factory, session descriptors, and utterance metadata |
    | `plugin-sdk/webhook-targets` | Private-local after July 2026; Webhook target registry and route-install helpers |
    | `plugin-sdk/web-media` | Shared remote/local media loading helpers |
    | `plugin-sdk/plugin-test-api` | Repo-local minimal `createTestPluginApi` helper for direct plugin registration unit tests without importing repo test helper bridges |
    | `plugin-sdk/agent-runtime-test-contracts` | Repo-local native agent-runtime adapter contract fixtures for auth, delivery, fallback, tool-hook, prompt-overlay, schema, and transcript projection tests |
    | `plugin-sdk/channel-test-helpers` | Repo-local channel-oriented test helpers for generic actions/setup/status contracts, directory assertions, account startup lifecycle, send-config threading, runtime mocks, status issues, outbound delivery, and hook registration |
    | `plugin-sdk/channel-contract-testing` | Repo-local narrow channel contract test helpers without the broad testing barrel |
    | `plugin-sdk/compiled-subprocess-testing` | Repo-local side-effect-only compiled-subprocess declaration preload for test collection; no exports or production package artifacts |
    | `plugin-sdk/plugin-test-contracts` | Repo-local plugin package, registration, public artifact, runtime API, and import side-effect contract helpers |
    | `plugin-sdk/plugin-state-test-runtime` | Repo-local plugin state store, ingress queue, and state DB test helpers |
    | `plugin-sdk/provider-test-contracts` | Repo-local provider runtime, auth, discovery, onboard, catalog, wizard, media capability, replay policy, realtime STT live-audio, web-search/fetch, and stream contract helpers |
    | `plugin-sdk/provider-http-test-mocks` | Private-local after July 2026; Repo-local opt-in Vitest HTTP/auth mocks for provider tests that exercise `plugin-sdk/provider-http` |
    | `plugin-sdk/reply-payload-testing` | Repo-local reply payload, delivery settlement, threading, and metadata test helpers |
    | `plugin-sdk/sqlite-runtime-testing` | Repo-local SQLite lifecycle and worker-fault helpers for first-party tests |
    | `plugin-sdk/test-state` | Repo-local isolated OpenClaw state, config, workspace, environment, and auth-profile fixtures for plugin tests |
    | `plugin-sdk/test-fixtures` | Repo-local generic CLI runtime capture, direct-import smoke, sandbox context, skill writer, agent-message, system-event, module reload, bundled plugin path, terminal-text, chunking, auth-token, and typed-case fixtures |
    | `plugin-sdk/test-node-mocks` | Repo-local focused Node builtin mock helpers for use inside Vitest `vi.mock("node:*")` factories |

    `createMeetingBrowserAudioCaptureSource` accepts an optional `webAudioPlaybackGlobal`
    naming a page-global playback registry installed before page audio initialization.
    The registry exposes `early: boolean`, `sources(): { node: AudioNode; output: number }[]`,
    and `has(node: AudioNode, output: number): boolean`. Google Meet owns this registry
    and passes `__openclawMeetPlayback`; capture temporarily silences the original
    playback sink and restores it on cleanup. Omitting the option keeps DOM media capture.

    For bundled plugins, `markdown-table-runtime` exposes `getMarkdownTableSource(table)` for tables returned by
    `markdownToIRWithMeta(text, { tableMode: "block" })`. It returns source `start`/`end`
    offsets, a continuation `prefix`, and the original cell Markdown in `headers`/`rows`.
    Slice the same input string to preserve table bytes without reparsing Markdown containers.
    This metadata is non-enumerable; the getter returns `undefined` for tables without it.

  </Accordion>

  <Accordion title="Memory subpaths">
    | Subpath | Key exports |
    | --- | --- |
    | `plugin-sdk/memory-core-host-embedding-registry` | Private-local after July 2026; Lightweight memory embedding provider registry helpers |
    | `plugin-sdk/memory-core-host-engine-curated` | Private-local helper for extracting project keys from curated memory entries |
    | `plugin-sdk/memory-core-host-engine-foundation` | Memory host foundation engine exports |
    | `plugin-sdk/memory-core-host-engine-fs` | Private-local filesystem, file classification, and extra-path selection helpers for memory workers and doctor migrations; excludes index, database, and embedding runtimes |
    | `plugin-sdk/memory-core-host-engine-embeddings` | Private-local after July 2026; Memory host embedding contracts and batch/remote helpers. Providers register through the generic embedding provider API. |
    | `plugin-sdk/memory-core-host-engine-sessions` | Private-local after July 2026; Memory session transcript and query helpers. Runtime archive inventory uses `loadArchivedSessionsAsync`, `resolveMemorySessionTargetsAsync`; `loadArchivedSessions` retains its synchronous contract. |
    | `plugin-sdk/memory-core-host-engine-schema` | Private-local memory index schema and sqlite-vec operations shared by Doctor, host maintenance, and native publication workers |
    | `plugin-sdk/memory-core-host-engine-indexing` | Private-local immutable chunk preparation, annotations, hashes, and embedding input limits for indexing workers |
    | `plugin-sdk/memory-core-host-engine-knn` | Private-local read-only SQLite ownership checks, sqlite-vec, text/vector primitives, and query token expansion for isolated retrieval workers and children |
    | `plugin-sdk/memory-core-host-engine-storage` | Private-local after July 2026; Memory host storage engine exports |
    | `plugin-sdk/memory-core-host-secret` | Private-local after July 2026; Memory host secret helpers |
    | `plugin-sdk/memory-core-host-status` | Private-local after July 2026; Memory host status helpers |
    | `plugin-sdk/memory-core-host-transcript-stats` | Private-local JavaScript-only grouped read-only transcript statistics for indexing workers; preserves incognito access guards without loading the broader session runtime |
    | `plugin-sdk/memory-core-host-runtime-cli` | Private-local after July 2026; Memory host CLI runtime helpers |
    | `plugin-sdk/memory-core-host-runtime-core` | Private-local after July 2026; Memory host core runtime helpers |
    | `plugin-sdk/memory-core-host-runtime-files` | Private-local after July 2026; Memory host file/runtime helpers |
    | `plugin-sdk/memory-host-core` | Deprecated compatibility facade for vendor-neutral memory host helpers. New memory plugins use injected memory capabilities and host-prepared prompts; companion plugins still use the retained facade for public-artifact discovery until a focused read interface exists. |
    | `plugin-sdk/memory-host-events` | Private-local after July 2026; Vendor-neutral alias for memory host event journal helpers |
    | `plugin-sdk/memory-host-markdown` | Private-local after July 2026; Shared managed-markdown helpers for memory-adjacent plugins |
    | `plugin-sdk/memory-host-search` | Private-local after July 2026; Bundled active-memory facade for search managers, provider-neutral leases, and their local types |
  </Accordion>

  <Accordion title="Reserved bundled-helper subpaths">
    Reserved bundled-helper SDK subpaths are narrow owner-specific surfaces for
    bundled plugin code. They are tracked in the SDK inventory so package
    builds and aliasing stay predictable, but they are not general plugin
    authoring APIs. New reusable host contracts should use generic SDK subpaths
    such as `plugin-sdk/gateway-runtime` and `plugin-sdk/ssrf-runtime`.

    | Subpath | Owner and purpose |
    | --- | --- |
    | `plugin-sdk/codex-mcp-projection` | Private-local after July 2026; Bundled Codex plugin helper for projecting user MCP server config into Codex app-server thread config (default-only package export) |
    | `plugin-sdk/codex-session-transcript-runtime` | Private-local bundled Codex plugin helper for transcript-mirror writes and owner-bound context reads, including the inactive incognito actor adapter (default-only package export) |
    | `plugin-sdk/ssrf-runtime-internal` | Private-local host helper for configured loopback requests owned by bundled Ollama/browser and the exact official `@openclaw/llama-cpp-provider` package (default-only package export) |

  </Accordion>
</AccordionGroup>

## Asynchronous proxy capture

Use `initializeDebugProxyCaptureAsync`, `captureHttpExchangeAsync`,
`captureWsEventAsync`, and `finalizeDebugProxyCaptureAsync` from
`openclaw/plugin-sdk/proxy-capture` for runtime capture. Await initialization,
direct store operations, and capture calls wherever the owning flow permits.
HTTP capture reads a cloned response body: waiting for that read must not delay
handing the original response to its caller. WebSocket event callbacks likewise
leave capture completion to their lifecycle owner.

The published 2026.9.6 host does not expose these async capture operations. Plugins
supporting that host must read optional diagnostic operations from the SDK module
namespace and check availability before calling them. Ordinary channel or provider
operations continue without those diagnostics; configured proxy routing still
applies. Do not fall back to synchronous capture writes. Features that require
capture storage or readback must report an unavailable capability instead of
claiming successful capture. Remove these availability checks when the plugin's
minimum supported host includes the async operations.

For long-lived streams, observe capture completion separately and let the runtime
finalizer settle it during cleanup. If a maintenance callback returns or awaits
the capture Promise, maintenance waits for that body capture too. Use the capture
signal when the owning request must end its read before EOF.

The capture owner immediately observes callback-only writes, reports and retains
failures, and rethrows them during async finalization. Plugin invocation wrappers
can return a derived Promise, so an ignored callback call must also observe the
final returned Promise, for example
`void captureWsEventAsync(event, settings).catch(() => {});`. This observer does
not change the capture API's original rejecting Promise or replace awaited
`finalizeDebugProxyCaptureAsync(settings)` at shutdown.

Acquire an async store with `await acquireDebugProxyCaptureStoreAsync({ env })`
and always `await lease.release()` in `finally`. Finalize the runtime capture
owner and release owned leases before closing its database. Closing the underlying
database directly for maintenance invalidates capture admission; it does
not substitute for capture finalization and draining. Doctor and migration
maintenance owners drain their own capture work before releasing their execution
claims. A shared session ends only when its last claim closes; the surrounding
runtime retains its own claim. Async capture finalization targets the whole
selected session. For inspection, use
`createDebugProxyCaptureReaderAsync({ env })`: construction does not open a
database, and its async `getSessionEvents` and `readBlob` methods read existing
state without creating a missing database, returning `[]` or `null` when absent.

Synchronous capture writers, initialization/finalization, and store
constructors/accessors remain deprecated compatibility APIs for shipped plugins.
Migrate their callers and lifecycle cleanup together; removal requires a breaking
Plugin SDK release. Mixing legacy synchronous writes with async commands does
not establish one global order: synchronous writes may interleave between async
commands. `finalizeDebugProxyCapture` synchronously settles the session's legacy
capture readers and writes and releases their stores. If the host also uses
async capture, its claims and fetch capture remain active until their async
lifecycle cleanup completes. Later legacy capture calls stay inactive until
explicit initialization. Use `await finalizeDebugProxyCaptureAsync(settings)`
when the caller owns shutdown of the whole mixed session.

## Related

- [Plugin SDK overview](/plugins/sdk-overview)
- [Plugin SDK setup](/plugins/sdk-setup)
- [Building plugins](/plugins/building-plugins)
- [Plugin architecture internals](/plugins/architecture-internals)
- [Tool plugins](/plugins/tool-plugins)
