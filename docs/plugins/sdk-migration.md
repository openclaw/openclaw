---
summary: "Migrate from the legacy backwards-compatibility layer to the modern plugin SDK"
title: "Plugin SDK migration"
sidebarTitle: "Migrate to SDK"
read_when:
  - You used api.registerEmbeddedExtensionFactory before OpenClaw 2026.4.25
  - You are updating a plugin to the modern plugin architecture
  - You maintain an external OpenClaw plugin
---

OpenClaw plugins import small, focused SDK subpaths. If your plugin predates that layout, this guide moves it to the current contracts.

For synchronous SQLite APIs, use the [complete async migration guide](/plugins/sdk-migration/sqlite-async). The final compatibility day is **2026-12-31**. Removal ships in the **first January 2027 stable release**, without a Plugin SDK major version.

## What changed

These broad import surfaces are removed. Plugins that import them no longer load. Follow the [import path mappings](/plugins/sdk-migration/import-paths) before you upgrade.

| Removed                                                                              | Use instead                                                                                                                 |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `openclaw/plugin-sdk`, `openclaw/plugin-sdk/compat`                                  | A documented subpath                                                                                                        |
| `openclaw/plugin-sdk/infra-runtime`                                                  | [Focused imports](/plugins/sdk-migration/how-to-migrate#replace-broad-infra-runtime-imports)                                |
| `openclaw/plugin-sdk/config-runtime`, including `loadConfig` and `writeConfigFile`   | [Runtime config helpers](/plugins/sdk-migration/how-to-migrate#migrate-runtime-config-load%2Fwrite-helpers)                 |
| `openclaw/plugin-sdk/channel-lifecycle`, `channel-message`, `channel-reply-pipeline` | Focused outbound and inbound contracts                                                                                      |
| `openclaw/extension-api`                                                             | `api.runtime`                                                                                                               |
| `api.registerEmbeddedExtensionFactory(...)`                                          | [Agent tool-result middleware](/plugins/sdk-migration/how-to-migrate#migrate-embedded-tool-result-extensions-to-middleware) |
| Channel-branded provider helpers                                                     | Generic SDK subpaths. Bundled plugins keep provider helpers in their own `api.ts`, `contract-api.ts`, or `runtime-api.ts`   |

Documented plugin behavior normally changes through a compatibility adapter, diagnostics, docs, and a deprecation window; see the [compatibility policy](/plugins/sdk-migration/compatibility-policy). The [three session-controller changes](#session-keyed-harness-registration) below are immediate, with no aliases. Not every SDK build entrypoint is a public plugin API.

`ChatCommandDefinition.category` still accepts `"docks"`, shown under **Tools**. Use `"tools"` in new definitions.

## Audio input in provider plugins

`ProviderModel["input"]` and user content in `ProviderContext` from `openclaw/plugin-sdk/llm` include `"audio"` alongside `"text"`, `"image"`, and `"video"`. The standard `Model` and `Context` types are unchanged. Add an `audio` case to a `switch` or lookup table, even if the transport cannot send audio:

```ts
import type { ProviderModel } from "openclaw/plugin-sdk/llm";

const supported: Record<ProviderModel["input"][number], boolean> = {
  text: true,
  image: true,
  video: false,
  audio: false,
};
```

An `AudioContent` block carries base64 audio in `data` and its type in `mimeType` (`audio/wav` or `audio/mpeg`). Send it only when the model and transport both accept audio. Otherwise reject the turn before you send any text. A [recording caption](/web/control-ui/chat#send-a-recording) does not replace the audio.

## Memory flush model selection

Remove `model` from plans returned by `flushPlanResolver` or `providerFlushPlanResolver`. `MemoryFlushPlan`, `MemoryFlushFilePlanDraft`, and `MemoryFlushToolsPlan` no longer expose it, and a returned `model` is ignored. Memory flushes use the session model and its fallback chain; to keep extraction local, select a local session model and local fallbacks. Doctor removes `agents.defaults.compaction.memoryFlush.model` with a warning; see [config migrations](/gateway/doctor/config-migrations#memory-flush-model-selection).

## Prompt hook history is read-only

`before_prompt_build` and `agent_turn_prepare` receive frozen nested message content. Changing it throws a `TypeError` in strict mode. Return a contribution instead:

```ts
api.on("before_prompt_build", () => ({
  prependContext: "Use the project's documented conventions for this turn.",
}));
```

Both hooks accept `prependContext` and `appendContext`. Ordinary `before_prompt_build` also accepts `systemPrompt`, `prependSystemContext`, `appendSystemContext`, and `toolsAllow`; authorized enrichment uses only the context fields. None of them rewrites stored history. Message arrays are fresh per dispatch, and handlers in one dispatch share array edits in priority order. Clone the data if you need a mutable copy. See [Prompt and session hooks](/plugins/hooks/prompt-and-session).

## MCP result compatibility window

The plugin boundary keeps MCP SDK v1 result shapes for one stable release: the first that contains this migration. The following stable release replaces them with v2 types. No date is assigned yet.

This affects `SessionMcpRuntime.callTool`, `listTools`, `listResourceTemplates`, and `getPrompt` from `openclaw/plugin-sdk/agent-harness-runtime`, its `prepareHarnessNativeMcpAppPreview.toolResult` input, and the runtime accepted by `openclaw/plugin-sdk/codex-mcp-projection`. Keep the v1 types in these adapters during the window. Plugins that only register tools or MCP connection resolvers need no new dependency.

A result that v1 cannot represent throws an error with `code: "MCP_SDK_RESULT_UNREPRESENTABLE"` and the MCP method name. Examples are non-object `structuredContent`, output schemas without `type: "object"`, non-object `properties` or non-string-array `required` in an output schema, and scalar or null values in schema `properties`.

**Narrow exception (string mimeType on text content):** Some MCP servers (e.g. AWeber) send a `mimeType` field on text content blocks (e.g. `"text/markdown"`). Neither v1 nor v2 TextContent Zod schemas declare `mimeType`. The exception applies only at MCP wire ingress — `mcpCallToolResultSchema` tolerates a **string** `mimeType` on `type: "text"` content blocks by stripping it before validation. Once validated, the result is handed to the strict v1 converter (`toLegacyMcpCallToolResult`), which rejects fields the v1 schema cannot represent losslessly (such as an unnormalized `mimeType` on text content, non-object `structuredContent`, or other fields the v1 schema would strip). A non-string `mimeType` or any other unknown field on a text content block still throws `McpSdkCompatibilityError`.

When v2 types ship, import result and client types from `@modelcontextprotocol/client`, schema validators from `@modelcontextprotocol/core`, and the AJV adapter from `@modelcontextprotocol/client/validators/ajv`. Treat `structuredContent` as `unknown` and narrow it first:

```ts
import type { CallToolResult } from "@modelcontextprotocol/client";

function readSummary(result: CallToolResult): string | undefined {
  const value = result.structuredContent;
  if (value && typeof value === "object" && "summary" in value) {
    return typeof value.summary === "string" ? value.summary : undefined;
  }
  return undefined;
}
```

## Session and harness changes

### Session-keyed harness registration

Standalone session-keyed `setActiveEmbeddedRun(...)` calls throw `AgentHarnessPreflightError` with code `SESSION_CONTROLLER_ADMISSION_REQUIRED`. Register native runs from the host-provided, admitted harness attempt. A session key, agent ID, or plugin-created operation does not grant admission.

Registration accepts only the five public identity arguments and returns a cleanup function for that run. The optional `replyOperation` refers to the same admitted controller and does not authorize standalone registration. Host-owned detached work can carry a session key for policy, but cannot own that session's turn, queue, or Stop. See [Harness attempt runtime](/plugins/sdk-agent-harness/attempt-runtime).

### Gateway session control

`GatewayRequestHandlerOptions.context` no longer exposes `chatAbortControllers` or `chatQueuedTurns`. Reading either fails with code `PLUGIN_CAPABILITY_REMOVED` and the capability name.

Keep `api.registerGatewayMethod(...)` for plugin methods. To call session operations from an authenticated handler, declare `contracts: { gatewayMethodDispatch: ["authenticated-request"] }` in the manifest and import `dispatchGatewayMethod` from `openclaw/plugin-sdk/gateway-method-runtime`. The declaration grants no additional scopes.

| Goal              | Method                                                |
| ----------------- | ----------------------------------------------------- |
| Submit input      | `chat.send`                                           |
| Cancel a chat run | `chat.abort` with `{ sessionKey, runId? }`            |
| Cancel a session  | `sessions.abort` with `{ key, runId?, clearQueued? }` |
| Await a run       | `agent.wait`                                          |
| Observe activity  | `sessions.list`                                       |

Bundled or trusted official plugins can also use `api.runtime.gateway.request`. See [Gateway runtime](/plugins/sdk-runtime/gateway-and-nodes#session-control).

### Agent turn start observation

`AgentTurnStartOwner.observe()` returns `startDeadlineAtMs` instead of `expiresAtMs`. Reading the old property fails with `PLUGIN_CAPABILITY_REMOVED`. Update consumers of the `onStartOwner` callback from `context.createAgentTurnFacade`.

| Value                   | Meaning                                   |
| ----------------------- | ----------------------------------------- |
| Finite number           | The deadline for execution to start       |
| `null`                  | A live wait with no finite start deadline |
| Field absent            | No controller deadline is available yet   |
| Observation `undefined` | The captured owner is no longer current   |

Stop watching once `executionStarted` is true. The field is not the run's execution timeout. Other fields named `expiresAtMs` are unchanged.

### Session and command preparation

Await these instead of their synchronous counterparts. Missing entries are `undefined`, and read failures propagate.

| Need                          | Use                                                                                                                                                                                                                                                                                 |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session reads                 | `getSessionEntryAsync`, `readSessionUpdatedAtAsync`, `getConversationSessionAsync`, `readAmbientTranscriptWatermarkAsync`, `loadTranscriptEvents`, `readTranscriptStatsAsync` from `openclaw/plugin-sdk/session-store-runtime`, or `api.runtime.agent.session.getSessionEntryAsync` |
| Settle accepted input         | `UserTurnTranscriptRecorder.completeProcessingAsync(outcome)` instead of `completeProcessing`                                                                                                                                                                                       |
| Catalog titles (bundled only) | `readSessionTranscriptCatalogTitleAsync` from the private-local `openclaw/plugin-sdk/session-transcript-runtime`                                                                                                                                                                    |
| Native commands               | `resolveStoredModelOverrideAsync`, `resolveCommandArgMenuAsync` from `openclaw/plugin-sdk/command-auth-native`. The menu helper is also in `openclaw/plugin-sdk/native-command-registry`                                                                                            |
| Cross-session store view      | `loadCombinedSessionStoreForGatewayAsync` from `openclaw/plugin-sdk/session-transcript-hit`. It excludes incognito sessions                                                                                                                                                         |
| Publish auth snapshots        | `replaceRuntimeAuthProfileStoreSnapshotsAsync` from `agent-runtime`                                                                                                                                                                                                                 |

### ACP sessions (bundled integrations)

`openclaw/plugin-sdk/acp-runtime` is a JavaScript compatibility facade, not typed public SDK. Await `readAcpSessionEntryAsync` and `getAcpSessionManager().resolveSessionAsync()`. The synchronous `readAcpSessionEntry` and `resolveSession()` still work for durable sessions through 2026-12-31 and are removed in the first January 2027 stable release.

- `storeReadFailed` means the store was unreadable, not that the session is missing. Keep bindings when it is set. Do not treat worker failures as an absent session.
- Incognito targets reject synchronous access with `IncognitoSessionSyncAccessError`. Let it and `IncognitoSessionEndedError` propagate: call `rethrowIncognitoSessionError(error)` before you handle other failures. For incognito startup cleanup, use `prepareAcpSessionEntryRead`.
- `resolveThreadBindingTargetKind` from `openclaw/plugin-sdk/thread-bindings-session-runtime` returns the stored `"subagent"`, `"session"`, or `"acp"` kind. Pass the config, optional agent owner, channel display name, and a required `assertCurrent`. Recheck authority when you create and commit the binding.

### Native session lineage

Use `resolvePreparedNativeSessionBinding` or `retainNativeSessionGenerationAuthority` from `openclaw/plugin-sdk/agent-harness-session-runtime`. Call `release()` on the returned capture in `finally`, after the last effect and cleanup. `authority.withLiveness(assertCurrent)` borrows the capture for cleanup and does not extend it. Use `createNativeSessionBindingScope` when there is no stored lineage.

Deprecated: `createNativeSessionBindingAuthority`, `combineNativeSessionBindingAuthority`, `prepareNativeSessionGenerationAuthority`, and `resolveNativeSessionBindingWithAuthority`.

### Exec approval reads

Use `openclaw/plugin-sdk/exec-approvals-runtime`. The synchronous `loadExecApprovals` and `readExecApprovalsSnapshot` are supported through 2026-12-31 and removed in the first January 2027 stable release.

| Replacement                      | Result                                                                           |
| -------------------------------- | -------------------------------------------------------------------------------- |
| `loadExecApprovalsReadOnlyAsync` | A shared, frozen policy. Use `structuredClone(file)` before you prepare an edit. |
| `readExecApprovalsSnapshotAsync` | A private mutable snapshot for edit-then-save callers.                           |

Keeping a snapshot does not keep execution authority. Current policy is checked again immediately before command execution.

### Durable-send destination history

Remove `mirror` from calls to `sendDurableMessageBatch` and `withDurableMessageSendContext` in `openclaw/plugin-sdk/channel-outbound`. Confirmed sends are recorded automatically in the destination conversation.

`session.key` names the conversation whose turn produced the send; a send back to it is not recorded twice. For proactive or scheduled sends with no producing turn, pass the destination as `session.policyKey` (for example with `buildOutboundSessionContext({ policySessionKey })`). Otherwise the send adds no history row.

`mirror` and the `DeliveryMirror` type stay source-compatible with the 2026.10.1 SDK until the next Plugin SDK major, which needs explicit breaking-release approval. Legacy calls warn once per plugin and process. The field is ignored, including `mirror.sessionKey`.

### Session reset freshness

Await `runtime.channel.session.resolveEntryResetFreshnessAsync(...)` to decide whether a session needs reset. The synchronous `resolveEntryResetFreshness(...)` is deprecated and removed in the first January 2027 stable release. The reset policy is unchanged.

<a id="why" />

## Where each topic lives

### Migration steps

[How to migrate a plugin](/plugins/sdk-migration/how-to-migrate) — the ordered migration steps.

- [Await personal model-account operations](/plugins/sdk-migration/how-to-migrate#await-personal-model-account-operations)
- [Await session transcript persistence](/plugins/sdk-migration/how-to-migrate#await-session-transcript-persistence)
- [Await extension session changes](/plugins/sdk-migration/how-to-migrate#await-extension-session-changes)
- [Await provider replay metadata](/plugins/sdk-migration/how-to-migrate#await-provider-replay-metadata)
- <a id="how-to-migrate" />[How to migrate](/plugins/sdk-migration/how-to-migrate#how-to-migrate)
- <a id="migrate-runtime-config-load%2Fwrite-helpers" />[Migrate runtime config load/write helpers](/plugins/sdk-migration/how-to-migrate#migrate-runtime-config-load%2Fwrite-helpers)
- <a id="migrate-embedded-tool-result-extensions-to-middleware" />[Migrate embedded tool-result extensions to middleware](/plugins/sdk-migration/how-to-migrate#migrate-embedded-tool-result-extensions-to-middleware)
- <a id="migrate-approval-native-handlers-to-capability-facts" />[Migrate approval-native handlers to capability facts](/plugins/sdk-migration/how-to-migrate#migrate-approval-native-handlers-to-capability-facts)
- <a id="audit-windows-wrapper-fallback-behavior" />[Audit Windows wrapper fallback behavior](/plugins/sdk-migration/how-to-migrate#audit-windows-wrapper-fallback-behavior)
- <a id="find-deprecated-imports" />[Find deprecated imports](/plugins/sdk-migration/how-to-migrate#find-deprecated-imports)
- <a id="replace-with-focused-imports" />[Replace with focused imports](/plugins/sdk-migration/how-to-migrate#replace-with-focused-imports)
- <a id="replace-broad-infra-runtime-imports" />[Replace broad `infra-runtime` imports](/plugins/sdk-migration/how-to-migrate#replace-broad-infra-runtime-imports)
- <a id="migrate-channel-route-helpers" />[Migrate channel route helpers](/plugins/sdk-migration/how-to-migrate#migrate-channel-route-helpers)
- <a id="build-and-test" />[Build and test](/plugins/sdk-migration/how-to-migrate#build-and-test)

### Import paths

[Import path reference](/plugins/sdk-migration/import-paths) — which typed-public subpath replaces each legacy import.

- <a id="import-path-reference" />[Import path reference](/plugins/sdk-migration/import-paths#import-path-reference)
- <a id="retained-channel-facade-mappings" />[Removed channel facade mappings](/plugins/sdk-migration/import-paths#retained-channel-facade-mappings)

### Removed surfaces and replacements

[Removed surfaces and replacements](/plugins/sdk-migration/removed-surfaces) — what was removed, and the replacement for each legacy API.

- [Heartbeat executor and wake helpers](/plugins/sdk-migration/removed-surfaces#heartbeat-executor-and-wake-helpers)
- <a id="removed-compatibility-surfaces" />[Removed compatibility surfaces](/plugins/sdk-migration/removed-surfaces#removed-compatibility-surfaces)
- <a id="process-global-api-provider-publication" />[Process-global API-provider publication](/plugins/sdk-migration/removed-surfaces#process-global-api-provider-publication)
- <a id="deactivate-hook-alias" />[Deactivate hook alias](/plugins/sdk-migration/removed-surfaces#deactivate-hook-alias)
- <a id="private-testing-barrel" />[Private testing barrel](/plugins/sdk-migration/removed-surfaces#private-testing-barrel)
- <a id="migration-reference" />[Migration reference](/plugins/sdk-migration/removed-surfaces#migration-reference)
- <a id="command-auth" />[`command-auth` help builders -> `command-status`](/plugins/sdk-migration/removed-surfaces#command-auth-help-builders-command-status)
- <a id="mention" />[Mention gating helpers -> `resolveInboundMentionDecision`](/plugins/sdk-migration/removed-surfaces#mention-gating-helpers-resolveinboundmentiondecision)
- <a id="channel-runtime-shim-and-channel-actions-helpers" />[Channel runtime shim and channel actions helpers](/plugins/sdk-migration/removed-surfaces#channel-runtime-shim-and-channel-actions-helpers)
- <a id="web" />[Web search provider `tool()` helper -> `createTool()` on the plugin](/plugins/sdk-migration/removed-surfaces#web-search-provider-tool-helper-createtool-on-the-plugin)
- <a id="plaintext" />[Plaintext channel envelopes -> `BodyForAgent`](/plugins/sdk-migration/removed-surfaces#plaintext-channel-envelopes-bodyforagent)
- <a id="subagent-spawning" />[`subagent_spawning` hook -> core thread binding](/plugins/sdk-migration/removed-surfaces#subagent-spawning-hook-core-thread-binding)
- <a id="provider" />[Provider discovery types -> provider catalog types](/plugins/sdk-migration/removed-surfaces#provider-discovery-types-provider-catalog-types)
- <a id="thinking" />[Thinking policy hooks -> `resolveThinkingProfile`](/plugins/sdk-migration/removed-surfaces#thinking-policy-hooks-resolvethinkingprofile)
- <a id="external" />[External auth providers -> `contracts.externalAuthProviders`](/plugins/sdk-migration/removed-surfaces#external-auth-providers-contracts-externalauthproviders)
- <a id="provider-1" />[Provider env-var lookup -> `setup.providers[].envVars`](/plugins/sdk-migration/removed-surfaces#provider-env-var-lookup-setup-providers-envvars)
- <a id="memory" />[Memory plugin registration -> `registerMemoryCapability`](/plugins/sdk-migration/removed-surfaces#memory-plugin-registration-registermemorycapability)
- <a id="memory-embedding-provider-api" />[Memory embedding provider API](/plugins/sdk-migration/removed-surfaces#memory-embedding-provider-api)
- <a id="raw" />[Raw channel send results -> `OutboundDeliveryResult`](/plugins/sdk-migration/removed-surfaces#raw-channel-send-results-outbounddeliveryresult)
- <a id="subagent-session-messages-types-renamed" />[Subagent session messages types renamed](/plugins/sdk-migration/removed-surfaces#subagent-session-messages-types-renamed)
- <a id="removed-session-and-transcript-file-apis" />[Removed session and transcript file APIs](/plugins/sdk-migration/removed-surfaces#removed-session-and-transcript-file-apis)
- <a id="agent" />[Agent harness attempt params -> V2 host-capability contract](/plugins/sdk-migration/removed-surfaces#agent-harness-attempt-params-v2-host-capability-contract)
- <a id="embedded" />[Embedded extension factories -> agent tool-result middleware](/plugins/sdk-migration/removed-surfaces#embedded-extension-factories-agent-tool-result-middleware)
- <a id="openclawschematype" />[`OpenClawSchemaType` alias -> `OpenClawConfig`](/plugins/sdk-migration/removed-surfaces#openclawschematype-alias-openclawconfig)

### Talk and voice

[Talk and realtime voice migration](/plugins/sdk-migration/talk) — the unified Talk session API and its method map.

- <a id="talk-and-realtime-voice-migration" />[Talk and realtime voice migration](/plugins/sdk-migration/talk#talk-and-realtime-voice-migration)

### Compatibility records

[Compatibility policy and records](/plugins/sdk-migration/compatibility-policy) — what is retained, why, and on what condition it can be removed.

- <a id="compatibility-policy" />[Compatibility policy](/plugins/sdk-migration/compatibility-policy#compatibility-policy)
- <a id="retained-helper-contracts" />[Retained helper contracts](/plugins/sdk-migration/compatibility-policy#retained-helper-contracts)
- <a id="harness-attempt-result-migration" />[Harness attempt result migration](/plugins/sdk-migration/compatibility-policy#harness-attempt-result-migration)
- <a id="model-provider-result-compatibility" />[Model-provider result compatibility](/plugins/sdk-migration/compatibility-policy#model-provider-result-compatibility)
- <a id="memory-read-missing-results" />[Memory read missing results](/plugins/sdk-migration/compatibility-policy#memory-read-missing-results)
- <a id="config-record-migrations" />[Config record migrations](/plugins/sdk-migration/compatibility-policy#config-record-migrations)
- <a id="plugin-state-migration-declarations" />[Plugin state migration declarations](/plugins/sdk-migration/compatibility-policy#plugin-state-migration-declarations)
- <a id="authstorage-sqlite-migration" />[AuthStorage SQLite migration](/plugins/sdk-migration/compatibility-policy#authstorage-sqlite-migration)
- <a id="published-channel-setup-compatibility" />[Published channel setup compatibility](/plugins/sdk-migration/compatibility-policy#published-channel-setup-compatibility)
- <a id="channel-setup-input-field-compatibility" />[Channel setup input field compatibility](/plugins/sdk-migration/compatibility-policy#channel-setup-input-field-compatibility)
- <a id="verifying-readers" />[Verifying readers](/plugins/sdk-migration/compatibility-policy#verifying-readers)
- <a id="media-legacy-projection" />[Media legacy projection](/plugins/sdk-migration/compatibility-policy#media-legacy-projection)

### Timeline

[Removal timeline](/plugins/sdk-migration/removal-timeline) — when deprecated surfaces become eligible for removal.

- <a id="removal-timeline" />[Removal timeline](/plugins/sdk-migration/removal-timeline#removal-timeline)

## Related

- [Getting Started](/plugins/building-plugins) - build your first plugin
- [SDK Overview](/plugins/sdk-overview) - full subpath import reference
- [Channel Plugins](/plugins/sdk-channel-plugins) - building channel plugins
- [Provider Plugins](/plugins/sdk-provider-plugins) - building provider plugins
- [Plugin Internals](/plugins/architecture) - architecture deep dive
- [Plugin Manifest](/plugins/manifest) - manifest schema reference
- [Plugin hooks](/plugins/hooks) - typed and custom hook surfaces

<a id="runtime-tasks-flow" />

For the removed Tasks and TaskFlow surfaces, see [Tasks and TaskFlow API removal](/plugins/sdk-migration/removed-surfaces#tasks-and-taskflow-apis-removed).
