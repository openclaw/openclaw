---
summary: "Plugin SDK subpath catalog: which imports live where, grouped by area"
doc-schema-version: 1
read_when:
  - Choosing the right plugin-sdk subpath for a plugin import
  - Auditing bundled-plugin subpaths and helper surfaces
title: "Plugin SDK subpaths"
---

Catalog of the subpaths under `openclaw/plugin-sdk/`. For the authoring guide, see [Plugin SDK overview](/plugins/sdk-overview).

Subpaths listed under **Private-local** are excluded from the typed public SDK.
They serve bundled and separately published official plugins, some as
JavaScript-only exports. Third-party plugins must not import them.

Maintainers: after changing the entrypoint inventories in `scripts/lib/`, run
`pnpm plugin-sdk:sync-exports`, then `pnpm plugin-sdk:check-exports`. Audit the
public export count with `pnpm plugin-sdk:surface` and the compatibility queue with
`pnpm plugins:boundary-report:summary`.

## Plugin entry

[Feature plugins](/plugins/feature-plugins) use `plugin-sdk/feature-contract`
(`defineFeatureContract`, `createFeatureClient`), `plugin-sdk/feature-plugin`
(`defineFeaturePlugin`), and `plugin-sdk/control-ui` (`defineControlUiPlugin`,
host and view types). The contract and Control UI subpaths are browser safe;
`feature-plugin` is backend only.

| Subpath                             | Key exports                                                                                                                                                                                             |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plugin-sdk/plugin-entry`           | `definePluginEntry`, `PluginCapabilityCatalog`, `PluginCapabilityCatalogEntry`, `PluginCapabilityCatalogContext`, `PluginCapabilityCatalogHostEntry`, `PluginCapabilityCatalogHostContext`              |
| `plugin-sdk/core`                   | `defineChannelPluginEntry`, `createChatChannelPlugin`, `createChannelPluginBase`, `defineSetupPluginEntry`, `buildChannelConfigSchema`, `buildJsonChannelConfigSchema`, `resolveTailscalePublishedHost` |
| `plugin-sdk/health`                 | Doctor health-check registration, detection, repair, selection, severity, and finding types                                                                                                             |
| `plugin-sdk/gateway-ingress`        | [Remote Control UI ingress](/plugins/sdk-gateway-ingress) contracts                                                                                                                                     |
| `plugin-sdk/channel-entry-contract` | Bundled channel entry and setup-entry contracts, feature declarations, and lazy module loading                                                                                                          |
| `plugin-sdk/migration`              | Private-local. `createMigrationItem`, reason constants, item status markers, redaction helpers, and `summarizeMigrationItems`                                                                           |
| `plugin-sdk/migration-runtime`      | Private-local. `copyMigrationFileItem`, `resolvePlannedMigrationTargets`, `withCachedMigrationConfigRuntime`, and `writeMigrationReport`                                                                |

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

- Check `host.dock` before presenting a dock action. `label` is the dock tab title.
- `openSession` replaces Home, Ask OpenClaw, or a previously docked conversation. `close()` does not restore it.
- Navigation keeps the dock open, but it hides while the same session and agent are open as the Chat or Dashboard page.
- `openSessionKey` is the visible plugin-opened session key, or `null`, including while hidden. `host.subscribe(...)` listeners fire when it changes.
- Disposing a view keeps the dock open. Disposing the plugin activation closes it only if that activation still owns it.
- Docking grants no additional session access. Read-only viewers get the read-only composer, and a session the viewer cannot open shows an error.

`context` adds an untrusted reference that the composer shows as a removable chip
labeled with `title` or the dock `label`. It accompanies only the next accepted
send, as quoted reference data. `detail` keeps at most four nonempty fields in
sorted key order, with escaped keys up to 32 characters and JSON-encoded values up
to 128 characters, including quotes; `page` is limited to 64 characters. When
`context` is omitted, the host attaches the current page's reference to every send
until the operator removes it.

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
and `realtimeVoiceProviders`. Use the same provider factories as full registration.

The export may instead be a synchronous factory receiving
`PluginCapabilityCatalogHostContext`, typed as `PluginCapabilityCatalogHostEntry`.
The context supplies host operations for readiness, auth resolution, provider
headers, bounded HTTP responses, WebSocket transcription, and capture/logging
(including `captureWsEventAsync`). Keep constructors synchronous and invoke these
operations only when needed. Construction must not query auth stores, start
sessions, or import broad host or plugin runtime modules.

The older `PluginCapabilityCatalogContext` and `PluginCapabilityCatalogEntry` types
remain available, including the deprecated synchronous `captureWsEvent` member. See
[manifest capability catalogs](/plugins/manifest#capability-catalogs) for family
coverage, artifact selection, and failure behavior.

### Compatibility and private-local helpers

Deprecated compatibility subpaths stay exported until their recorded blockers are
resolved; see the [removal timeline](/plugins/sdk-migration#removal-timeline). CI
rejects bundled imports of them. The broad barrels `plugin-sdk/agent-runtime`,
`plugin-sdk/conversation-runtime`, `plugin-sdk/hook-runtime`,
`plugin-sdk/media-runtime`, `plugin-sdk/plugin-runtime`, and
`plugin-sdk/security-runtime` are deprecated in favor of focused subpaths.

The `channel-lifecycle`, `channel-message`, `channel-reply-pipeline`,
`config-runtime`, and `infra-runtime` subpaths were removed on September 30, 2026.
See the [migration guide](/plugins/sdk-migration) for replacements.

These test-helper subpaths are repo-local and not package exports:
`agent-runtime-test-contracts`, `channel-contract-testing`, `channel-test-helpers`,
`compiled-subprocess-testing`, `plugin-state-test-runtime`, `plugin-test-api`,
`plugin-test-contracts`, `plugin-test-runtime`, `provider-http-test-mocks`,
`provider-test-contracts`, `reply-payload-testing`, `sqlite-runtime-testing`,
`test-env`, `test-fixtures`, `test-live`, `test-live-auth`,
`test-media-generation`, `test-media-understanding`, `test-node-mocks`,
`test-state`, and `testing`.

Two more private-local runtimes: `session-key-runtime` (session-key
classification and transcript filename parsing) and `node-crypto-runtime`
(`sha256Hex` for strings or bytes).

### Bundled plugin helper subpaths

<AccordionGroup>
  <Accordion title="Channel subpaths">
    | Subpath | Key exports |
    | --- | --- |
    | `plugin-sdk/channel-core` | `defineChannelPluginEntry`, `defineSetupPluginEntry`, `createChatChannelPlugin`, `createChannelPluginBase`, `createChannelConfigUiHints` |
    | `plugin-sdk/json-schema-validator` | Codegen-free JSON Schema validator provider with scoped reference and format ownership |
    | `plugin-sdk/channel-setup` | `defineChannelSetupContract`, channel-owned setup field/input types, `createOptionalChannelSetupSurface`, `createOptionalChannelSetupAdapter`, `createOptionalChannelSetupWizard`, plus `DEFAULT_ACCOUNT_ID`, `createTopLevelChannelDmPolicy`, `setSetupChannelEnabled`, `splitSetupEntries` |
    | `plugin-sdk/channel-dm-policy` | `createChannelDmPolicy` for account-aware setup policy descriptors |
    | `plugin-sdk/setup` | Shared setup wizard helpers, setup translator, allowlist prompts, setup status builders |
    | `plugin-sdk/setup-runtime` | `defineChannelSetupContract`, setup translator, account setup adapters, and wizard proxies; see [Narrow setup helper imports](/plugins/sdk-setup#narrow-setup-helper-imports) |
    | `plugin-sdk/setup-tools` | CLI, archive, binary, and docs-link helpers; see [Narrow setup helper imports](/plugins/sdk-setup#narrow-setup-helper-imports) |
    | `plugin-sdk/archive` | `extractArchive`, `readArchiveEntry`, archive limits and entry kinds |
    | `plugin-sdk/root-walk` | `walkRootDirectory`, root-walk options and entries |
    | `plugin-sdk/secret-file` | `createSecretFileAtomic`, synchronous and asynchronous secret reads |
    | `plugin-sdk/account-core` | Multi-account config/action-gate helpers, default-account fallback helpers |
    | `plugin-sdk/account-id` | `DEFAULT_ACCOUNT_ID`, account-id normalization helpers |
    | `plugin-sdk/account-resolution` | Account lookup + default-fallback helpers |
    | `plugin-sdk/account-helpers` | Narrow account-list/account-action helpers |
    | `plugin-sdk/channel-pairing` | `createChannelPairingController` |
    | `plugin-sdk/channel-config-helpers` | `createHybridChannelConfigAdapter`, `resolveChannelDmAccess`, `resolveChannelDmAllowFrom`, `resolveChannelDmPolicy`, `normalizeChannelDmPolicy`, `normalizeLegacyDmAliases` |
    | `plugin-sdk/channel-config-schema` | Shared channel config schema primitives plus Zod and direct JSON/TypeBox builders |
    | `plugin-sdk/channel-policy` | `resolveChannelGroupRequireMention` |
    | `plugin-sdk/channel-ingress-runtime` | Experimental ingress resolver, implicit-mention policy resolver, and route fact builders. See [Channel ingress API](/plugins/sdk-channel-ingress) |
    | `plugin-sdk/channel-outbound` | Message lifecycle, receipts, streaming, outbound identity, payload planning, and durable sends. See [Channel outbound API](/plugins/sdk-channel-outbound) |
    | `plugin-sdk/inbound-envelope` | Shared inbound route + envelope builder helpers |
    | `plugin-sdk/inbound-event-delivery` | Process-local correlation between active inbound events and successful channel sends |
    | `plugin-sdk/inbound-reply-dispatch` | Deprecated shim for `dispatchInboundReplyWithBase`; no removal date announced. Use `plugin-sdk/channel-inbound` and `plugin-sdk/channel-outbound` |
    | `plugin-sdk/agent-media-payload` | Deprecated facade for legacy `Media*` payloads. Pass ordered facts through `MsgContext.media` / `toInboundMediaFacts(...)`; use `plugin-sdk/media-local-roots` for local-root policy |
    | `plugin-sdk/conversation-runtime` | Deprecated broad barrel; prefer `plugin-sdk/thread-bindings-runtime` and `plugin-sdk/session-binding-runtime` |
    | `plugin-sdk/runtime-group-policy` | Runtime group-policy resolution helpers |
    | `plugin-sdk/channel-status` | Shared channel status snapshot/summary helpers |
    | `plugin-sdk/channel-config-primitives` | Narrow channel config-schema primitives |
    | `plugin-sdk/channel-plugin-common` | Shared channel plugin prelude exports |
    | `plugin-sdk/allowlist-config-edit` | Allowlist config edit/read helpers |
    | `plugin-sdk/interactive-runtime` | Semantic message presentation, delivery, and legacy interactive reply helpers. See [Message Presentation](/plugins/message-presentation) |
    | `plugin-sdk/question-gateway-runtime` | Resolve runtime-authored `ask_user` choices through the Gateway from channel interaction handlers |
    | `plugin-sdk/channel-inbound` | Event classification, context building, formatting, roots, debounce, mention matching and policy, and inbound logging |
    | `plugin-sdk/channel-inbound-debounce` | Keyed inbound batching with `resolveDebounceMs`, optional `canAppend` batch boundaries, and `maxWaitMs` (default five initial quiet windows, never shorter than the first). `shouldBuffer(item)` checks admission before `enqueue(item)`. Cancellation covers sealed waiting batches, not active work |
    | `plugin-sdk/channel-streaming-config` | Light config readers (`getChannelStreamingConfigObject`, `resolveChannelStreamingNativeTransport`) that do not load the reply pipeline |
    | `plugin-sdk/channel-send-result` | Reply result types |
    | `plugin-sdk/channel-actions` | Channel message-action helpers, plus deprecated native schema helpers |
    | `plugin-sdk/channel-contract` | Channel contract types |
    | `plugin-sdk/channel-feedback` | Feedback/reaction wiring |
    | `plugin-sdk/reply-payload` | Reply payload types, normalization, content/media inspection, `isHostNoticePayload`, `appendReplyMediaFailures`, `ReplyMediaFailure`, question option ordering, chunked sends, reasoning detection, and reply fan-out |

    **Private-local**

    | Subpath | Key exports |
    | --- | --- |
    | `plugin-sdk/json-schema-runtime` | Cached JSON Schema validation helper for plugin-owned schemas |
    | `plugin-sdk/access-groups` | Access-group allowlist parsing and redacted group diagnostics helpers |
    | `plugin-sdk/bundled-channel-config-schema` | Bundled OpenClaw channel config schemas for maintained bundled plugins only |
    | `plugin-sdk/chat-channel-ids` | `BUNDLED_CHAT_CHANNEL_IDS`, `BUNDLED_CHAT_CHANNEL_ENVELOPE_PREFIXES`, `ChatChannelId` |
    | `plugin-sdk/outbound-media` | Shared outbound media loading, hosted-media state helpers, and `readMediaDurationMs` for audio/video playback length |
    | `plugin-sdk/poll-runtime` | Narrow poll normalization helpers |
    | `plugin-sdk/thread-bindings-runtime` | Thread-binding lifecycle and adapter helpers |
    | `plugin-sdk/channel-config-writes` | Channel config-write authorization helpers |
    | `plugin-sdk/direct-dm-guard-policy` | Narrow direct-DM pre-crypto guard policy helpers |
    | `plugin-sdk/channel-mention-gating` | Mention-policy, mention marker, and mention text helpers |
    | `plugin-sdk/channel-route` | Route normalization, target resolution, thread-id stringification, route keys, and route/target comparison |
    | `plugin-sdk/channel-targets` | Target parsing; use `plugin-sdk/channel-route` for route comparison |

  </Accordion>

  <Accordion title="Provider subpaths">
    | Subpath | Key exports |
    | --- | --- |
    | `plugin-sdk/provider-auth` | `createProviderApiKeyAuthMethod`, `ensureApiKeyFromOptionEnvOrPrompt`, `upsertAuthProfile`, `upsertApiKeyProfile`, `writeOAuthCredentials`, OpenAI Codex auth-import helpers; `resolveOpenClawAgentDir` is deprecated |
    | `plugin-sdk/vendor-model-row-runtime` | `resolveVendorModelRow`, `VendorModelRow`: the vendor's bundled row for a model a provider serves under its own id |
    | `plugin-sdk/provider-catalog-runtime` | Provider catalog augmentation runtime hook and plugin-provider registry interfaces for contract tests |
    | `plugin-sdk/provider-binary-stream` | Bounded binary streams; see [Provider streams and OAuth helpers](#provider-streams-and-oauth-helpers) |
    | `plugin-sdk/embedding-provider-runtime-contract` | Text-batch capability: `EmbeddingBatchChunk`, `EmbeddingBatchOptions`, `EmbeddingProviderBatchRuntime` |

    **Private-local**

    | Subpath | Key exports |
    | --- | --- |
    | `plugin-sdk/provider-entry` | `defineSingleProviderPluginEntry` |
    | `plugin-sdk/provider-setup` | Curated local/self-hosted provider setup helpers |
    | `plugin-sdk/cli-backend` | CLI backend defaults + watchdog constants |
    | `plugin-sdk/provider-auth-runtime` | `startProviderOAuthLoopbackCallbackServer`, token exchange, auth persistence, and API-key resolution |
    | `plugin-sdk/provider-oauth-runtime` | OAuth callback types and page rendering, PKCE/state helpers, authorization-input parsing, OpenAI JWT decoding, token-expiry and abort helpers |
    | `plugin-sdk/provider-auth-api-key` | API-key onboarding/profile-write helpers such as `upsertApiKeyProfile` |
    | `plugin-sdk/provider-auth-result` | Standard OAuth auth-result builder |
    | `plugin-sdk/provider-auth-markers` | `isNonSecretApiKeyMarker` |
    | `plugin-sdk/provider-env-vars` | Provider auth env-var lookup helpers |
    | `plugin-sdk/model-ref-parse` | Model-reference parsing, `isCloudModelRef`, provider-id normalization, `findNormalizedProviderValue` |
    | `plugin-sdk/provider-model-shared` | `ProviderReplayFamily`, `buildProviderReplayFamilyHooks`, `resolveFamilyForwardCompatModel`, `selectPreferredLocalModelId`, `normalizeModelCompat`, `parseModelRef`, replay-policy builders, endpoint helpers, `DEFAULT_MODEL_MAX_TOKENS`, `resolveDefaultModelMaxTokens` |
    | `plugin-sdk/provider-catalog-live-runtime` | Live `/models`-style discovery: `buildLiveModelProviderConfig` (with provider-owned `projectRows`), `buildOpenAICompatibleLiveModels`, `fetchLiveProviderModelRows`, `getCachedLiveProviderModelRows`, `fetchLiveProviderModelIds`, `LiveModelCatalogHttpError`, `clearLiveCatalogCacheForTests`, `loadBundledModelIdentityFactsResolver` |
    | `plugin-sdk/provider-catalog-shared` | `findCatalogTemplate`, `buildSingleProviderApiKeyCatalog`, `buildManifestModelProviderConfig`, `applyProviderManifestModelDefaults`, `supportsNativeStreamingUsageCompat`, `applyProviderNativeStreamingUsageCompat` |
    | `plugin-sdk/provider-http` | Provider HTTP and endpoint helpers, `resolveProviderTransportSsrFPolicy`, `createProviderCredentialMatcher`, HTTP errors, and audio transcription form helpers. JSON readers accept `malformedResponseError` |
    | `plugin-sdk/provider-web-fetch-contract` | Web-fetch config contract, `enablePluginInConfig`, `WebFetchProviderPlugin` |
    | `plugin-sdk/provider-web-fetch` | Web-fetch provider registration/cache helpers |
    | `plugin-sdk/provider-web-search-config-contract` | Web-search config/credential helpers without plugin-enable wiring |
    | `plugin-sdk/provider-web-search-contract` | `createWebSearchProviderContractFields`, `enablePluginInConfig`, `resolveProviderWebSearchPluginConfig`, and scoped credential setters/getters |
    | `plugin-sdk/provider-web-search` | Web-search provider registration/cache/runtime helpers |
    | `plugin-sdk/embedding-providers` | `EmbeddingProviderAdapter`, `getEmbeddingProvider(...)`, `listEmbeddingProviders(...)`. Register through `api.registerEmbeddingProvider(...)` |
    | `plugin-sdk/provider-tools` | `ProviderToolCompatFamily`, `buildProviderToolCompatFamilyHooks`, and DeepSeek/Gemini/OpenAI schema cleanup + diagnostics |
    | `plugin-sdk/provider-usage` | Usage snapshot types and fetchers such as `fetchCodexUsage`; see [Provider usage snapshots](#provider-usage-snapshots) |
    | `plugin-sdk/provider-stream` | `ProviderStreamFamily`, `buildProviderStreamFamilyHooks`, `composeProviderStreamWrappers`, plain-text tool-call compat, and shared provider wrappers |
    | `plugin-sdk/provider-stream-shared` | `composeProviderStreamWrappers`, `createOpenAICompatibleCompletionsThinkingOffWrapper`, `createPlainTextToolCallCompatWrapper`, `createPayloadPatchStreamWrapper`, `createToolStreamWrapper`, `normalizeOpenAICompatibleReasoningPayload`, `setQwenChatTemplateThinking` |
    | `plugin-sdk/provider-transport-runtime` | Guarded fetch, tool-result text extraction, message transforms, writable event streams, `prepareSystemPrompt` |
    | `plugin-sdk/provider-onboard` | Onboarding config patch helpers |
    | `plugin-sdk/global-singleton` | Process-local singleton and map helpers |
    | `plugin-sdk/group-activation` | Narrow group activation mode and command parsing helpers |

  </Accordion>

  <Accordion title="Auth and security subpaths">
    | Subpath | Key exports |
    | --- | --- |
    | `plugin-sdk/command-status` | Command/help message builders such as `buildCommandsMessagePaginated` and `buildHelpMessage` |
    | `plugin-sdk/approval-auth-runtime` | Approver resolution and same-chat action-auth helpers |
    | `plugin-sdk/approval-client-runtime` | Native exec approval profile/filter helpers |
    | `plugin-sdk/approval-delivery-runtime` | Native approval capability/delivery adapters |
    | `plugin-sdk/approval-gateway-runtime` | Shared approval gateway resolver |
    | `plugin-sdk/approval-handler-adapter-runtime` | Lightweight native approval adapter loading helpers for hot channel entrypoints |
    | `plugin-sdk/approval-handler-runtime` | Broader approval handler helpers; prefer the narrower adapter/gateway subpaths |
    | `plugin-sdk/approval-native-runtime` | Native approval target, account binding, route gate, forwarding fallback, and local exec prompt suppression |
    | `plugin-sdk/approval-reply-runtime` | Exec/plugin approval reply payload helpers |
    | `plugin-sdk/approval-runtime` | Approval payload, capability, auth/profile, and routing helpers, and display helpers such as `formatApprovalDisplayPath` |
    | `plugin-sdk/command-auth-native` | Native command auth, dynamic argument menu formatting, and native session-target helpers |
    | `plugin-sdk/command-detection` | Shared command detection helpers |
    | `plugin-sdk/command-primitives-runtime` | Lightweight command text predicates for hot channel paths |
    | `plugin-sdk/allow-from` | Allow-from parsing, normalization, resolution, and matching helpers |
    | `plugin-sdk/channel-secret-basic-runtime` | Secret-contract exports and target-registry builders for non-TTS secrets |
    | `plugin-sdk/secret-ref-runtime` | SecretRef typing, resolution, setup plans, and setup CLI building blocks for plugin-owned secret providers |
    | `plugin-sdk/security-runtime` | Deprecated broad barrel for trust, DM gating, root-bounded file helpers, external content, [`redactSensitiveText`](#sensitive-text-redaction), constant-time comparison, and secret collection; prefer focused security/SSRF/secret subpaths |
    | `plugin-sdk/ssrf-policy` | Host allowlist and private-network SSRF policy helpers |
    | `plugin-sdk/ssrf-runtime` | Pinned dispatcher, SSRF-guarded fetch, `SsrFBlockedError`, `GuardedFetchRedirectError`, SSRF policy, and [host classification](#secretref-and-host-checks) |
    | `plugin-sdk/secret-input` | Secret input parsing and `isBuiltInDefaultSecretProviderRef(config, ref)`, true when the built-in `env` or `store` provider owns the selected default alias |
    | `plugin-sdk/secret-input-runtime` | Secret input normalization, SecretRef coercion, configured secret resolution, and capability availability guards |
    | `plugin-sdk/secret-ref-readonly` | Read-only env SecretRef [resolution and policy checks](#secretref-and-host-checks) |
    | `plugin-sdk/webhook-ingress` | Webhook request/target helpers and raw websocket/body coercion |
    | `plugin-sdk/webhook-request-guards` | Body size/timeout helpers, `resolveAcceptedBrowserOrigin`, and `runDetachedWebhookWork` for tracked post-ack processing |

    **Private-local**

    | Subpath | Key exports |
    | --- | --- |
    | `plugin-sdk/approval-reference-runtime` | Durable-locator helper for transport-limited approval callbacks |
    | `plugin-sdk/approval-reaction-runtime` | Approval reaction bindings, prompt payloads, target stores, and hint text |
    | `plugin-sdk/command-surface` | Command-body normalization and command-surface helpers |
    | `plugin-sdk/provider-auth-login-flow-runtime` | Provider auth login flow for device-code pairing |
    | `plugin-sdk/channel-secret-tts-runtime` | Nested channel TTS secret assignment helpers |
    | `plugin-sdk/secret-egress-runtime` | Command-scoped protected model credentials, public CA transfer, and revocable HTTPS egress through `withConfiguredModelEgress` |
    | `plugin-sdk/ssrf-dispatcher` | Pinned-dispatcher helpers |

  </Accordion>

  <Accordion title="Runtime and storage subpaths">
    | Subpath | Key exports |
    | --- | --- |
    | `plugin-sdk/runtime` | Runtime/logging/backup helpers, plugin install-path warnings, and process helpers |
    | `plugin-sdk/runtime-env` | Narrow runtime env, logger, timeout, retry, and backoff helpers |
    | `plugin-sdk/runtime-profile` | `getRuntimeExecutionProfile`, `RuntimeExecutionProfile` |
    | `plugin-sdk/agent-harness-runtime` | Agent-harness helpers, including `agentHarnessStructuredInput`. `acquireSessionWriteLock`, `resolveSessionWriteLockAcquireTimeoutMs`, `resolveSessionWriteLockOptions`, and `SessionWriteLockAcquireTimeoutConfig` are deprecated: the lock provides no mutual exclusion, and its `assertOwned()` and `release()` do nothing |
    | `plugin-sdk/channel-runtime-context` | Generic channel runtime-context registration and lookup helpers |
    | `plugin-sdk/runtime-store` | `createPluginRuntimeStore` |
    | `plugin-sdk/plugin-command-runtime` | Native plugin command candidates, catalog decisions, and selected dispatch execution |
    | `plugin-sdk/plugin-runtime` | Deprecated broad barrel for command/hook/http/interactive helpers; prefer focused subpaths |
    | `plugin-sdk/hook-runtime` | Deprecated broad barrel for webhook/internal hook helpers; prefer focused subpaths |
    | `plugin-sdk/lazy-runtime` | `createLazyRuntimeModule`, `createLazyRuntimeMethod`, `createLazyRuntimeSurface` |
    | `plugin-sdk/cli-argv` | Root-option parsing, including `getRootOptionAwareCommandPath` and `consumeRootOptionToken` |
    | `plugin-sdk/node-cli-runtime` | Node CLI Gateway options, invoke envelope, terminal presentation, and authorization-hint errors |
    | `plugin-sdk/gateway-method-runtime` | [Caller-scoped Gateway dispatch](/plugins/sdk-runtime/gateway-and-nodes#session-control) for plugins that declare `contracts.gatewayMethodDispatch: ["authenticated-request"]` |
    | `plugin-sdk/gateway-request-authority` | [Caller scopes, identity, attribution, and live guards](/plugins/sdk-runtime/gateway-and-nodes#request-authority) |
    | `plugin-sdk/gateway-runtime` | Gateway client, client start helper, CLI RPC, protocol errors, advertised LAN host resolution, and channel-status patches |
    | `plugin-sdk/websocket-runtime` | Node-compatible `WebSocket`, `WebSocketServer`, and `createWebSocketStream` from the `ws` package, plus observer tickets, keepalive, and upgrade rejection |
    | `plugin-sdk/config-contracts` | Config types such as `OpenClawConfig`, and `resolveGatewayPublicOrigin(cfg)`, which returns the normalized `gateway.publicOrigin` or `undefined` |
    | `plugin-sdk/plugin-config-runtime` | Deprecated facade; new plugins use `api.pluginConfig` plus the config contract, snapshot, and mutation subpaths |
    | `plugin-sdk/config-mutation` | Transactional config mutation helpers such as `mutateConfigFile`, `replaceConfigFile`, and `logConfigUpdated` |
    | `plugin-sdk/runtime-config-snapshot` | `getRuntimeConfig`, `getRuntimeConfigSnapshot`, and test snapshot setters |
    | `plugin-sdk/reply-runtime` | Shared inbound/reply runtime helpers, chunking, dispatch, heartbeat, reply planner |
    | `plugin-sdk/reply-dispatch-runtime` | Narrow reply dispatch/finalize and conversation-label helpers |
    | `plugin-sdk/reply-history` | Short-window reply history. Use `createChannelHistoryWindow`; lower-level map helpers are deprecated |
    | `plugin-sdk/reply-chunking` | Text/markdown chunking, including `chunkByParagraph` with `splitLongParagraphs: false` |
    | `plugin-sdk/agent-scope-runtime` | Agent ID, directory, and session-agent resolution. Use `resolveSessionAgentIdsStrict` or `resolveSessionAgentIdStrict`; the legacy names are pending removal. See [Plugin compatibility](/plugins/compatibility#session-agent-resolution-aliases) |
    | `plugin-sdk/session-store-runtime` | [Session store helpers](/plugins/sdk-runtime/agent#agent-and-session-namespaces): `getSessionEntry`, `listSessionEntries`, `patchSessionEntry`, `upsertSessionEntry`, `deleteSessionEntry`, `cleanupSessionLifecycleArtifacts`, `resolveSessionStoreBackupPaths`, `sessionFile` marker helpers, recent transcript text reads, and store path/session-key helpers |
    | `plugin-sdk/session-catalog` | External session catalog contracts, paging, local-plus-node families, node-host bindings, adoption helpers, and history import |
    | `plugin-sdk/session-discussion` | External session discussion provider contracts, registration, and Control UI session paths |
    | `plugin-sdk/context-engine-transcript-runtime` | `readSessionTranscriptVisibleMessageDelta`, `readSessionTranscriptReplayGroups`, `SessionTranscriptMessageEntry`, `SessionTranscriptReadFenceError`; see [transcript cursor](/plugins/sdk-runtime/agent#context-engine-transcript-cursor) and [replay groups](/plugins/sdk-runtime/agent#canonical-replay-groups) |
    | `plugin-sdk/cron-tool-defaults` | `resolveCronToolDefaults({ toolsAllow, defaultTools, mode })` unions nonempty selections with configured defaults; `mode: "exact"`, empty, omitted, and null selections are unchanged. Call it before approval, never on an approved shape. It grants no authority |
    | `plugin-sdk/state-paths` | Config/state/OAuth paths, `resolveStateDir()` (session data), `resolveManagedResourceStateDir()` (shared model caches and managed binaries), and `resolveConfigPath(env?, stateDir?, homedir?)`, which honors `OPENCLAW_CONFIG_PATH` without loading config |
    | `plugin-sdk/routing` | `resolveAgentRoute`, `buildAgentSessionKey`, `resolveDefaultAgentBoundAccountId`. `normalizeAgentId` resolves omitted input to `main`; `normalizeAgentIdStrict` returns a Result and never falls back |
    | `plugin-sdk/status-helpers` | Shared channel/account status summary helpers, runtime-state defaults, and issue metadata helpers |
    | `plugin-sdk/run-command` | Timed command runner with normalized stdout/stderr results |
    | `plugin-sdk/param-readers` | Common tool/CLI param readers |
    | `plugin-sdk/tool-plugin` | Simple typed agent-tool plugins with static metadata for manifest generation |
    | `plugin-sdk/tool-results` | Typed text and JSON agent tool result builders |
    | `plugin-sdk/tool-send` | Extract normalized send target fields from tool args |
    | `plugin-sdk/temp-path` | Temp-download paths and private temp workspaces. `buildRandomTempFilePath` accepts an optional `uuid` (nonblank values must be safe filename components); `sanitizeTempFileName` adds a suffix to reserved Windows device names |
    | `plugin-sdk/logging-core` | Subsystem logger and redaction helpers |
    | `plugin-sdk/model-session-runtime` | Model/session override helpers such as `applyModelOverrideToSessionEntry` and `resolveAgentMaxConcurrent` |
    | `plugin-sdk/json-store` | Small JSON state read/write helpers |
    | `plugin-sdk/persistent-dedupe` | Disk-backed dedupe cache helpers |
    | `plugin-sdk/ingress-effect-once` | Durable claim/commit guard for ingress side effects that are not safe to repeat |
    | `plugin-sdk/boolean-param` | Loose boolean param reader |
    | `plugin-sdk/device-bootstrap` | Device bootstrap and pairing tokens, `BOOTSTRAP_HANDOFF_OPERATOR_SCOPES`, and [`resolvePairingGatewayUrl`](#pairing-gateway-url) |
    | `plugin-sdk/extension-shared` | Shared passive-channel, status, and ambient proxy helper primitives |
    | `plugin-sdk/models-provider-runtime` | `/models` reply helpers. Show `ModelsProviderData.refreshWarning` with usable choices, and `MODEL_PICKER_CHANGED_MESSAGE` when a saved choice is gone |
    | `plugin-sdk/skill-commands-runtime` | Synchronous Skill command listing. Remote workspaces expose Gateway-owned Skills only |
    | `plugin-sdk/native-command-registry` | Native command registry/build/serialize helpers |
    | `plugin-sdk/agent-harness` | Experimental trusted-plugin surface: harness types, active-run steer/abort, tool bridge, tool policy, terminal outcome classification, tool progress, and attempt results |
    | `plugin-sdk/dedupe-runtime` | In-memory and persistent-backed dedupe cache helpers |
    | `plugin-sdk/system-event-runtime` | System event enqueue, snapshot inspection, and consumption; preserve each snapshot's event ID when consuming selected entries |
    | `plugin-sdk/collection-runtime` | Small bounded cache helpers |
    | `plugin-sdk/diagnostic-flags` | `isDiagnosticFlagEnabled` |
    | `plugin-sdk/diagnostic-runtime` | Diagnostic flag, event, trace-context, and low-cardinality dimension normalization helpers |
    | `plugin-sdk/error-runtime` | Error graph, formatting, unknown-value coercion, shared error classification helpers, `PlatformMessageNotDispatchedError`, `isApprovalNotFoundError` |
    | `plugin-sdk/proxy-capture` | Debug proxy configuration, [async capture](/plugins/sdk-subpaths#asynchronous-proxy-capture), lifecycle helpers, and deprecated synchronous APIs |
    | `plugin-sdk/string-coerce-runtime` | Browser-safe coercion, normalization, timestamps, and UTF-16 truncation |
    | `plugin-sdk/widget-html` | Widget CDN origins, complete-document detection, size validation, and tool input errors |
    | `plugin-sdk/agent-runtime` | Deprecated broad barrel, including `resolveAgentDir`, `resolveDefaultAgentDir`, and the deprecated `resolveOpenClawAgentDir`; prefer focused subpaths |
    | `plugin-sdk/directory-runtime` | Config-backed directory query/dedup |

    **Private-local**

    | Subpath | Key exports |
    | --- | --- |
    | `plugin-sdk/browser-cdp` | `parseBrowserHttpUrl`, `redactCdpUrl` |
    | `plugin-sdk/browser-config` | Browser profile/defaults, CDP URL parsing, and browser-control auth helpers |
    | `plugin-sdk/agent-harness-completion` | [Native completion delivery](/plugins/sdk-runtime/background-work#native-harness-completion-delivery) for official harness plugins |
    | `plugin-sdk/agent-harness-session-runtime` | Binding leases, generation admission, initialization rollback, transactional deletion, and switch history for official harness plugins |
    | `plugin-sdk/agent-harness-attempt-runtime` | Execution/settlement deadlines, cancellation, and event publication for official harness plugins |
    | `plugin-sdk/native-hook-relay-runtime` | Retained native direct-child hook policy |
    | `plugin-sdk/process-runtime` | [Process, worker, and PTY utilities](/plugins/sdk-runtime/config-and-utilities#process-and-network-utilities), [Darwin inspection](/plugins/sdk-runtime/config-and-utilities#darwin-process-inspection), `createOwnedStdioProcess` / `closeOwnedStdioProcess`, `OwnedStdioProcess` / `OwnedStdioProcessOptions`, `OwnedStdioCleanupError`, [`prepareSecretInputStdio`](#secret-input-descriptors), and `createCpuTrackedWorker` |
    | `plugin-sdk/node-host` | Node-host executable resolution and PTY resume helpers |
    | `plugin-sdk/node-selection-runtime` | Capability-gated node selection policy |
    | `plugin-sdk/cli-runtime` | Deprecated broad barrel for CLI helpers; prefer focused CLI/runtime subpaths |
    | `plugin-sdk/qa-runner-runtime` | Plugin QA scenarios through the CLI |
    | `plugin-sdk/tts-runtime` | TTS config schemas and runtime helpers |
    | `plugin-sdk/gateway-config-runtime` | `isNamedOperatorRoleEnforcementEnabled(config)` (true only when `gateway.roles.default` is set), `resolveGatewayPort`, `classifyGatewayProbePath`, `resolvePluginRoutePathContext`, `isProtectedPluginRoutePathFromContext`, `hasUnresolvedConfigValue(cfg, segments)`, `operatorRefusalText` |
    | `plugin-sdk/message-tool-delivery-hints` | Shared message-tool delivery metadata hint strings |
    | `plugin-sdk/text-autolink-runtime` | File-reference autolink detection |
    | `plugin-sdk/reply-reference` | `createReplyReferencePlanner` |
    | `plugin-sdk/session-transcript-runtime` | [Transcript identity, reads, writes, and catalog pages](/plugins/sdk-runtime/agent#agent-and-session-namespaces) |
    | `plugin-sdk/sqlite-runtime` | Agent storage through `openOpenClawAgentSqliteWorkerStoreV2`. Writable native handles and host SQL/callback helpers are deprecated through 2026-12-31 and removed in the first January 2027 stable release. Also `Generated` and `Selectable` types, `compileSqliteQueryBindings`, `iterateSqliteQuerySync` (consume before closing the database), `sqliteStringSet`, `borrowOpenClawAgentDatabase` (returns `{ db, release }`), and `withOpenClawAgentDatabaseAsync` |
    | `plugin-sdk/sqlite-worker-runtime` | Primitives for worker backends only: `runSqliteDeferredTransactionSync` (its callback must not return a Promise), `admitSqliteSchema`, `tableExists`, `getSqliteDatabaseAdmission`, `publishSqliteDatabaseAdmission` (mark schema-dependent facts with `schemaDependent: true`), `SqliteDatabaseAdmissionKey`, and `hasSqliteWorkerOutcomeUnknown` |
    | `plugin-sdk/cron-store-runtime` | Cron store path/load/save helpers |
    | `plugin-sdk/plugin-state-runtime` | Keyed-state and BLOB contracts, connection pragma, WAL maintenance, and STRICT-schema migration helpers. Plugin-state leases were removed; use SQLite transactions and keyed stores |
    | `plugin-sdk/target-resolver-runtime` | Shared target resolver helpers |
    | `plugin-sdk/string-normalization-runtime` | Slug/string normalization, UTF-16 slicing, `safeParseJsonRecord`, ASCII control-character detection, chat-display sanitization, and POSIX shell quoting |
    | `plugin-sdk/request-url` | Extract string URLs from fetch/request-like inputs |
    | `plugin-sdk/tool-payload` | Extract normalized payloads from tool result objects |
    | `plugin-sdk/sandbox` | Sandbox backend types, SSH/OpenShell command helpers, exec command preflight, and `resolveReadOnlyWorkspaceSkillMounts` |
    | `plugin-sdk/markdown-table-runtime` | Markdown table mode and conversion helpers |
    | `plugin-sdk/talk-config-runtime` | Talk provider config resolution helpers |
    | `plugin-sdk/json-unsafe-integers` | JSON parsing helpers that preserve unsafe integer literals as strings |
    | `plugin-sdk/file-lock` | Re-entrant file locks and reclaim of stale lock sidecars. Nested acquisitions share a refcount only with the same `reentrantOwner` |
    | `plugin-sdk/acp-runtime` | ACP runtime/session and reply-dispatch helpers |
    | `plugin-sdk/acp-runtime-backend` | ACP backend registration and reply dispatch for startup-loaded plugins |
    | `plugin-sdk/acp-binding-resolve-runtime` | Read-only ACP binding resolution |
    | `plugin-sdk/dangerous-name-runtime` | Dangerous-name matching resolution helpers |
    | `plugin-sdk/skill-authoring-runtime` | Write skills in a plugin-owned per-agent root (manifest `agentSkillsDir`); dispatches `skill_changed`. See [Skill authoring](/plugins/sdk-entrypoints#skill-authoring) |
    | `plugin-sdk/skill-workshop-host-runtime` | Host facts and change rows for the Skill Workshop plugin |
    | `plugin-sdk/skill-workshop-host-cli` | CLI helpers, including `displayPath`, for `openclaw skills workshop` |
    | `plugin-sdk/async-lock-runtime` | Process-local async lock helper for small runtime state files |
    | `plugin-sdk/channel-activity-runtime` | Channel activity telemetry helper |
    | `plugin-sdk/concurrency-runtime` | `runTasksWithConcurrency`, `createPermitPool`, and `AsyncWorkScope`. Owners await `drain()` before releasing resources |
    | `plugin-sdk/delivery-queue-runtime` | Outbound pending-delivery drain helper |
    | `plugin-sdk/file-access-runtime` | Local-file, containment, temp-root, and media-source paths; `readFileHandleBounded`, `readFileWindowFully`, `writeFileWindowFully`, `sha256File`, `tempFile`, `resolvePathPrefixSync`. Borrowed handles stay open |
    | `plugin-sdk/path-existence-runtime` | User-path expansion (`resolveUserPath`), filesystem discovery, executable checks, directory entries, and Node filesystem error predicates |
    | `plugin-sdk/expect-runtime` | Required-value assertion helper for provable runtime invariants |
    | `plugin-sdk/number-runtime` | Numeric coercion and `clamp` |
    | `plugin-sdk/secure-random-runtime` | Secure token/UUID helpers |
    | `plugin-sdk/transport-ready-runtime` | Transport readiness wait helper |
    | `plugin-sdk/exec-approvals-runtime` | Exec approval policy file helpers |
    | `plugin-sdk/collection-input-runtime` | `isStringArray`, `ensureRecord`, `normalizeOptionalTrimmedStringRecord` |
    | `plugin-sdk/http-response-runtime` | JSON charset, cache, framing, and header-commit policies |
    | `plugin-sdk/fetch-runtime` | Wrapped fetch, proxy, EnvHttpProxyAgent option, and pinned lookup helpers |
    | `plugin-sdk/runtime-fetch` | Dispatcher-aware runtime fetch |
    | `plugin-sdk/blob-runtime` | Exact Buffer views for synchronous Blob construction |
    | `plugin-sdk/inline-image-data-url-runtime` | Inline image data URL sanitizer and signature sniffing |
    | `plugin-sdk/response-limit-runtime` | Byte-, idle-, and deadline-bounded response-body readers |
    | `plugin-sdk/session-binding-runtime` | Current conversation binding state |
    | `plugin-sdk/context-visibility-runtime` | Context visibility resolution and supplemental context filtering |
    | `plugin-sdk/html-entity-runtime` | Single-pass HTML5 entity decoding |
    | `plugin-sdk/text-grapheme` | `findGraphemeChunkEnd` |
    | `plugin-sdk/text-utility-runtime` | Text and path helpers, grapheme chunk selection, UTF-8 truncation, HTML escaping, and `formatInternationalPhoneNumber` |
    | `plugin-sdk/simple-completion-runtime` | Prepared simple-completion model helpers and assistant text extraction |
    | `plugin-sdk/status-page` | `renderOpenClawMascot`, `openClawMascotStyles`, `openClawWordmarkTextSvg`, `escapeHtml`. Use fixed, plugin-owned gradient IDs and CSS selectors |
    | `plugin-sdk/host-runtime` | Hostname and SCP host normalization helpers |
    | `plugin-sdk/retry-runtime` | Retry config and retry runner helpers |
    | `plugin-sdk/keyed-async-queue` | `KeyedAsyncQueue` |

  </Accordion>

  <Accordion title="Capability and testing subpaths">
    | Subpath | Key exports |
    | --- | --- |
    | `plugin-sdk/media-runtime` | Deprecated broad barrel including `saveRemoteMedia`, `saveResponseMedia`, `readRemoteMediaBuffer`, and deprecated `fetchRemoteMedia`; prefer `plugin-sdk/media-store`, `plugin-sdk/media-mime`, and `plugin-sdk/outbound-media` |
    | `plugin-sdk/media-local-roots` | `getAgentScopedMediaLocalRoots(...)`, `getAgentScopedMediaLocalRootsForSources(...)` |
    | `plugin-sdk/media-mime` | Narrow MIME normalization, file-extension mapping, MIME detection, and media-kind helpers |
    | `plugin-sdk/media-store` | `saveMediaBuffer`, `saveMediaStream`, `saveMediaSource` (local path or HTTP(S) URL with core's SSRF, byte, redirect, and timeout limits), `resolveChannelMediaLimit`, `formatChannelMediaLimitExceeded` |
    | `plugin-sdk/media-understanding` | Deprecated facade; new providers register through the injected plugin API |
    | `plugin-sdk/media-understanding-runtime` | Channel audio preflight/echo and image, video, audio, and structured understanding functions |
    | `plugin-sdk/computer-use` | Computer Use v2 action and snapshot schemas, JSON parsers, validation, capability descriptors, and provider registration |
    | `plugin-sdk/native-command-config-runtime` | Dependency-light native command and skill enablement config checks |
    | `plugin-sdk/text-chunking` | Outbound text, range, and markdown chunking, `findCodeRegions(text, { includeSource: true, syntax: "commonmark" })` (GFM by default), `avoidTrailingHighSurrogateBreak`, HTML tag tokenization, table conversion, and directive-tag stripping |
    | `plugin-sdk/speech-settings` | Lightweight TTS config resolution and normalization |
    | `plugin-sdk/meeting-runtime` | Browser-meeting session runtime, realtime audio, `MeetingPlatformAdapter`, `defineBrowserMeetingPlugin`, browser/node control, agent consult, voice-call delegation, setup checks, and SoX helpers |
    | `plugin-sdk/web-media` | Shared remote/local media loading helpers |

    **Private-local**

    | Subpath | Key exports |
    | --- | --- |
    | `plugin-sdk/media-generation-runtime` | Shared media-generation failover helpers, candidate selection, and missing-model messaging |
    | `plugin-sdk/speech` | Speech provider types, directives, registry, validation, and the OpenAI-compatible TTS builder |
    | `plugin-sdk/speech-core` | Shared speech provider types, registry, directive, and normalization helpers |
    | `plugin-sdk/speech-provider` | Speech provider types, configuration, directives, and the OpenAI-compatible factory without the host registry |
    | `plugin-sdk/realtime-transcription` | Realtime transcription provider types, registry helpers, and shared WebSocket session helper |
    | `plugin-sdk/realtime-transcription-provider` | Descriptor types and transcript byte accounting; use for capability catalogs |
    | `plugin-sdk/realtime-transcription-session` | WebSocket session construction and types; use for provider implementations |
    | `plugin-sdk/realtime-bootstrap-context` | `resolveRealtimeBootstrapContextInstructions` loads bounded profile context, with optional `files` and `maxChars` (default `12000`). `resolveRealtimeVoiceAgentContextInstructions` adds agent context, and identity when `includeIdentity: true` (default `false`). Also `REALTIME_BOOTSTRAP_CONTEXT_FILE_NAMES` and `RealtimeBootstrapContextFileName` |
    | `plugin-sdk/realtime-voice-audio-queue` | Bounded audio queue interface for lazy realtime voice facades |
    | `plugin-sdk/realtime-voice-playback` | Audio audibility and output activity tracking |
    | `plugin-sdk/realtime-voice-provider` | Provider types, audio formats/codecs, audio energy, response outcomes, and connection lifecycle without host registries |
    | `plugin-sdk/realtime-voice-activation` | Activation-name validation and prefix normalization |
    | `plugin-sdk/realtime-voice` | Provider types, registry, speech-onset gates, the session harness, `registerRealtimeVoiceSelection`, and `resolveSandboxedSessionCreation(client, config)`. Bind each agent run to the exact call and speaker authority, release it after the turn, and unregister when the call closes. Sender-auth contract revision 1 forwards authenticated `senderId` and `senderIsOwner`; consumers must reject other revisions |
    | `plugin-sdk/meeting-page-script-runtime` | Audio capture, transcript, and leave page-script builders; see [Meeting audio capture](#meeting-audio-capture) |
    | `plugin-sdk/meeting-plugin-entry` | Registers a lazy meeting runtime and its live-caption source, and dispatches tool actions through the selected Gateway |
    | `plugin-sdk/image-generation` | Image provider types, asset/data URL helpers, the OpenAI-compatible provider builder, and `resolveImageSourceUrl` |
    | `plugin-sdk/image-generation-core` | Provider environment-variable lookup |
    | `plugin-sdk/music-generation` | Music generation provider/request/result types |
    | `plugin-sdk/video-generation` | Video generation provider/request/result types |
    | `plugin-sdk/transcripts` | Transcript source provider types, registry, meeting-provider bridge factory, session descriptors, and utterance metadata |
    | `plugin-sdk/live-visual` | Live visual provider, session, timed input and browser-source output types, plus `resolveLiveVisualProvider`, which binds sessions to the provider plugin's lifetime |
    | `plugin-sdk/webhook-targets` | Webhook target registry and route-install helpers |

  </Accordion>

  <Accordion title="Memory subpaths">
    | Subpath | Key exports |
    | --- | --- |
    | `plugin-sdk/memory-core-host-engine-foundation` | Memory host foundation engine exports |
    | `plugin-sdk/memory-host-core` | Deprecated facade for memory host helpers. New memory plugins use injected memory capabilities; companion plugins still use it for public-artifact discovery |

    **Private-local**

    | Subpath | Key exports |
    | --- | --- |
    | `plugin-sdk/memory-core-host-embedding-registry` | Lightweight memory embedding provider registry helpers |
    | `plugin-sdk/memory-core-host-engine-curated` | Project keys from curated memory entries |
    | `plugin-sdk/memory-core-host-engine-fs` | Filesystem, file classification, and extra-path selection for memory workers and doctor migrations |
    | `plugin-sdk/memory-core-host-engine-embeddings` | Embedding contracts and batch/remote helpers. Register through the generic embedding provider API |
    | `plugin-sdk/memory-core-host-engine-sessions` | Session transcript and query helpers, including `loadArchivedSessionsAsync`, `resolveMemorySessionTargetsAsync`, and synchronous `loadArchivedSessions` |
    | `plugin-sdk/memory-core-host-engine-schema` | Memory index schema and sqlite-vec operations |
    | `plugin-sdk/memory-core-host-engine-indexing` | Chunk preparation, annotations, hashes, and embedding input limits |
    | `plugin-sdk/memory-core-host-engine-knn` | Read-only SQLite checks, sqlite-vec, text/vector primitives, and query token expansion |
    | `plugin-sdk/memory-core-host-engine-storage` | Memory host storage engine exports |
    | `plugin-sdk/memory-core-host-secret` | Memory host secret helpers |
    | `plugin-sdk/memory-core-host-status` | Memory host status helpers |
    | `plugin-sdk/memory-core-host-transcript-stats` | Grouped read-only transcript statistics for indexing workers |
    | `plugin-sdk/memory-core-host-runtime-cli` | Memory host CLI runtime helpers |
    | `plugin-sdk/memory-core-host-runtime-core` | Memory host core runtime helpers |
    | `plugin-sdk/memory-core-host-runtime-files` | Memory host file/runtime helpers |
    | `plugin-sdk/memory-host-events` | Memory host event journal helpers |
    | `plugin-sdk/memory-host-markdown` | Shared managed-markdown helpers |
    | `plugin-sdk/memory-host-search` | Search managers, provider-neutral leases, and their types |

  </Accordion>

  <Accordion title="Reserved bundled-helper subpaths">
    Private-local, owner-specific surfaces, not general plugin authoring APIs. Use generic
    subpaths such as `plugin-sdk/gateway-runtime` and `plugin-sdk/ssrf-runtime`.

    | Subpath | Owner and purpose |
    | --- | --- |
    | `plugin-sdk/codex-mcp-projection` | Bundled Codex: project user MCP server config into Codex thread config |
    | `plugin-sdk/codex-session-transcript-runtime` | Bundled Codex: transcript-mirror writes and owner-bound context reads |
    | `plugin-sdk/ssrf-runtime-internal` | Configured loopback requests and managed local-service state for bundled Ollama/browser and the official `@openclaw/llama-cpp-provider` package |

  </Accordion>
</AccordionGroup>

### Provider streams and OAuth helpers

Official plugins using the JavaScript-only provider helpers should import
`generateOAuthState` from `openclaw/plugin-sdk/provider-oauth-runtime`, not
`openclaw/plugin-sdk/provider-auth-runtime`. Replace `parseOAuthCallbackInput` with
`parseOAuthAuthorizationInput(input, { state })` from the same module. It also
accepts a bare code, and throws where the old helper returned `{ error }`. If your
flow requires the full redirect URL and a returned state, keep both checks. The
deprecated one-argument parser does not validate the expected state.

`createBoundedProviderBinaryStream` requires a request `cleanup` callback. Stream
cancellation and `release()` cancel the source, unlock the reader, and run cleanup
once. Cancellation propagates source failures; `release()` ignores them. Cleanup
failures take precedence. Overflow keeps its fitting prefix and error. After EOF or
a read error, still await `release()`.

### Provider usage snapshots

Snapshots normally report quota `windows`, each with a label, percent used, and
optional reset time. Providers that expose balance or account-state text should
return `summary` with an empty `windows` array rather than fabricating
percentages. Use `error` only when the usage endpoint failed or returned no usable
data.

### Sensitive text redaction

The `openclaw/plugin-sdk/security-runtime` export and its
`@openclaw/plugin-sdk/security-runtime` package facade expose
`redactSensitiveText(text, options?)`, which returns the redacted string. Without
`options`, it uses logging configuration.

| Option                   | Behavior                                                                                                                                                                                                                                               |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `mode`                   | `"tools"` (default) or `"off"`. Registered exact secrets are masked even when `"off"`.                                                                                                                                                                 |
| `patterns`               | Readonly array of strings, `RegExp` objects, or synchronous matcher objects. Omitted or empty uses the default rules; a nonempty array replaces them. Built-in form-body, structured-auth, and AWS bare-key protections still apply in `"tools"` mode. |
| `sensitiveFieldPatterns` | Same entry types, used by structured redaction only.                                                                                                                                                                                                   |

String entries accept a regex source (default flags `gi`) or `/source/flags` and
must pass the config regex safety validator. Regex entries gain `g` when absent.
Captures select the value to mask; without captures, the whole match is masked.

A matcher has `source: string` (a diagnostic label) and
`exec(input): Iterable<{ match: string; groups: string[]; input: string; offset: number }>`.
It must finish synchronously and return a fresh iterable for each call:

- `input` is the string passed to `exec`, after earlier rules, not the original text.
- `offset` is a UTF-16 index into that string, and `match` is the nonempty exact substring there. Emit records in ascending order without overlap.
- `groups` contains capture strings in order, using `""` for unmatched groups. The last nonempty capture selects the secret's last occurrence within `match`; an empty list selects the whole match.

`logging.redactPatterns` remains a string array; matcher and `RegExp` objects are
programmatic only. Plugins using matcher objects must require a host version that
supports them.

### SecretRef and host checks

`resolveReadOnlyEnvSecretRef` returns `blocked` when the ref cannot be used, including an allowed env ref whose value is missing or empty. Callers may apply their fallback only for `missing`; a blocked ref must not borrow ambient or auth-profile credentials.

Use `isLoopbackHost(host)` when a plugin must accept only the local machine. It parses IP literals, so `127.0.0.1.evil.com` is not loopback. Use `isPrivateOrLoopbackHost(host)` only when private-network hosts are also valid.

### Pairing gateway URL

Async `resolvePairingGatewayUrl(config, options)` resolves the advertised WebSocket
endpoint without issuing credentials and returns `{ url, source }` or `{ error }`.
Pass `env`, `networkInterfaces`, optional `publicUrl`, and an optional
`runCommandWithTimeout` for Tailscale discovery.

| Option                   | Values                                                                                                                                                                                                                                                                                                                                   |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `publicOriginPreference` | `"fallback"` (default): `publicUrl`, preferred remote URL, Tailscale, non-preferred remote URL, bind-derived address, then `gateway.publicOrigin`. `"mobile"`: a non-loopback `gateway.publicOrigin` first when `gateway.roles.default` requires a verified operator. `"prefer"`: `publicOrigin` after `publicUrl` and before discovery. |
| `preferRemoteUrl`        | Moves the remote URL ahead of Tailscale.                                                                                                                                                                                                                                                                                                 |
| `useLocalGateway`        | Omits the remote URL.                                                                                                                                                                                                                                                                                                                    |
| `urlPathMode`            | `"preserve"` (default) keeps context paths; `"origin-only"` is used by `/pair`.                                                                                                                                                                                                                                                          |

### Secret input descriptors

Private process callers declare `using prepared = prepareSecretInputStdio(stdio, secretInput)`
before spawning, then call `await prepared?.deliverTo(child)` once. Delivery closes the writer
and zeroes the credential buffer; disposal closes untransferred descriptors, including when
spawning throws. Callers own child cleanup when delivery fails.

### Meeting audio capture

`createMeetingBrowserAudioCaptureSource` accepts an optional `webAudioPlaybackGlobal`
naming a page-global playback registry installed before page audio initialization. It
exposes `early: boolean`, `sources(): { node: AudioNode; output: number }[]`, and
`has(node: AudioNode, output: number): boolean`. Omitting it keeps DOM media capture.

### Markdown table source

For bundled plugins, `markdown-table-runtime` exposes `getMarkdownTableSource(table)` for
tables returned by `markdownToIRWithMeta(text, { tableMode: "block" })`. It returns source
`start`/`end` offsets, a continuation `prefix`, and the original cell Markdown in
`headers`/`rows`, or `undefined` for tables without that metadata.

## Asynchronous proxy capture

Use `initializeDebugProxyCaptureAsync`, `captureHttpExchangeAsync`,
`captureWsEventAsync`, and `finalizeDebugProxyCaptureAsync` from
`openclaw/plugin-sdk/proxy-capture` for runtime capture.

- Await initialization, store operations, and capture calls where the flow permits. HTTP capture reads a cloned response body; do not delay handing the original response to its caller.
- The 2026.9.6 host does not expose these operations. Plugins supporting it must check availability on the module namespace before calling them, and must not fall back to synchronous writes. Features that need capture storage or readback must report it as unavailable.
- An ignored callback call must still observe the returned Promise, for example `void captureWsEventAsync(event, settings).catch(() => {});`. Failures are rethrown by `finalizeDebugProxyCaptureAsync(settings)`, which you must still await at shutdown.
- Use the capture signal when the owning request must end its read before EOF.
- Acquire a store with `await acquireDebugProxyCaptureStoreAsync({ env })` and always `await lease.release()` in `finally`. Finalize capture and release owned leases before closing the database.
- For inspection, use `createDebugProxyCaptureReaderAsync({ env })`. Its async `getSessionEvents` and `readBlob` return `[]` or `null` when no database exists and never create one.

Synchronous capture writers, initialization/finalization, and store
constructors/accessors are deprecated; removal requires a breaking Plugin SDK
release. Migrate callers and lifecycle cleanup together: synchronous writes may
interleave with async commands. `finalizeDebugProxyCapture` settles only legacy
capture. Use `await finalizeDebugProxyCaptureAsync(settings)` when you own shutdown
of a mixed session.

## Related

- [Plugin SDK overview](/plugins/sdk-overview)
- [Plugin SDK setup](/plugins/sdk-setup)
- [Building plugins](/plugins/building-plugins)
- [Plugin architecture internals](/plugins/architecture-internals)
- [Tool plugins](/plugins/tool-plugins)
