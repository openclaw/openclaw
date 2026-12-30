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

Deprecated plugin behavior normally keeps working through a compatibility window; see the [compatibility policy](/plugins/sdk-migration/compatibility-policy). The [three session-controller changes](#session-keyed-harness-registration) below are immediate, with no aliases.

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

Both hooks accept `prependContext` and `appendContext`. Ordinary `before_prompt_build` also accepts `systemPrompt`, `prependSystemContext`, `appendSystemContext`, and `toolsAllow`; authorized enrichment uses only the context fields. None of them rewrites stored history. Clone the data if you need a mutable copy. See [Prompt and session hooks](/plugins/hooks/prompt-and-session).

## MCP result compatibility window

The plugin boundary keeps MCP SDK v1 result shapes for one stable release: the first that contains this migration. The following stable release replaces them with v2 types. No date is assigned yet.

This affects `SessionMcpRuntime.callTool`, `listTools`, `listResourceTemplates`, and `getPrompt` from `openclaw/plugin-sdk/agent-harness-runtime`, its `prepareHarnessNativeMcpAppPreview.toolResult` input, and the runtime accepted by `openclaw/plugin-sdk/codex-mcp-projection`. Keep the v1 types in these adapters during the window. Plugins that only register tools or MCP connection resolvers need no new dependency.

A result that v1 cannot represent throws an error with `code: "MCP_SDK_RESULT_UNREPRESENTABLE"` and the MCP method name. Examples are non-object `structuredContent`, output schemas without `type: "object"`, non-object `properties` or non-string-array `required` in an output schema, and scalar or null values in schema `properties`.

**Narrow exceptions (string `mimeType` and `description` on text content):** Some MCP servers (e.g. AWeber) send non-standard `mimeType` (e.g. `"text/markdown"`, `"text/html"`) and/or `description` (e.g. `"HTML email body"`) string fields on text content blocks. Neither v1 nor v2 TextContent Zod schemas declare `mimeType` or `description`. These exceptions apply only at MCP wire ingress: `mcpCallToolResultSchema` tolerates **string** `mimeType` and **string** `description` on `type: "text"` content blocks by stripping them before validation. Once validated, the result is handed to the strict v1 converter (`toLegacyMcpCallToolResult`), which rejects fields the v1 schema cannot represent losslessly (such as unnormalized `mimeType` or `description` on text content, non-object `structuredContent`, or other fields the v1 schema would strip). A non-string `mimeType`, a non-string `description`, or any other unknown field on a text content block still throws `McpSdkCompatibilityError`.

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

Registration accepts only the five public identity arguments and returns a cleanup function for that run. The optional `replyOperation` does not authorize standalone registration. See [Harness attempt runtime](/plugins/sdk-agent-harness/attempt-runtime).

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

`mirror` and the `DeliveryMirror` type stay source-compatible until the next Plugin SDK major. The field is ignored, including `mirror.sessionKey`, and legacy calls warn once per plugin and process.

### Session reset freshness

Await `runtime.channel.session.resolveEntryResetFreshnessAsync(...)` to decide whether a session needs reset. The synchronous `resolveEntryResetFreshness(...)` is deprecated and removed in the first January 2027 stable release. The reset policy is unchanged.

<a id="why" />

## Where each topic lives

<a id="how-to-migrate" />
<a id="migrate-runtime-config-load%2Fwrite-helpers" />
<a id="migrate-embedded-tool-result-extensions-to-middleware" />
<a id="migrate-approval-native-handlers-to-capability-facts" />
<a id="audit-windows-wrapper-fallback-behavior" />
<a id="find-deprecated-imports" />
<a id="replace-with-focused-imports" />
<a id="replace-broad-infra-runtime-imports" />
<a id="migrate-channel-route-helpers" />
<a id="build-and-test" />

### Migration steps

[How to migrate a plugin](/plugins/sdk-migration/how-to-migrate) has the steps and the async replacements for config, sessions, approvals, bindings, auth profiles, and tool results.

<a id="import-path-reference" />
<a id="retained-channel-facade-mappings" />

### Import paths

[Import path reference](/plugins/sdk-migration/import-paths) maps each legacy import to its public subpath.

<a id="removed-compatibility-surfaces" />
<a id="process-global-api-provider-publication" />
<a id="deactivate-hook-alias" />
<a id="private-testing-barrel" />
<a id="migration-reference" />
<a id="command-auth" />
<a id="mention" />
<a id="channel-runtime-shim-and-channel-actions-helpers" />
<a id="web" />
<a id="plaintext" />
<a id="subagent-spawning" />
<a id="provider" />
<a id="thinking" />
<a id="external" />
<a id="provider-1" />
<a id="memory" />
<a id="memory-embedding-provider-api" />
<a id="raw" />
<a id="subagent-session-messages-types-renamed" />
<a id="removed-session-and-transcript-file-apis" />
<a id="agent" />
<a id="embedded" />
<a id="openclawschematype" />
<a id="runtime-tasks-flow" />

### Removed surfaces and replacements

[Removed surfaces and replacements](/plugins/sdk-migration/removed-surfaces) lists each removed or renamed hook, helper, and type, including the [Tasks and TaskFlow APIs](/plugins/sdk-migration/removed-surfaces#tasks-and-taskflow-apis-removed).

<a id="talk-and-realtime-voice-migration" />

### Talk and voice

[Talk and realtime voice migration](/plugins/sdk-migration/talk) covers the unified Talk session API and its method map.

<a id="compatibility-policy" />
<a id="retained-helper-contracts" />
<a id="harness-attempt-result-migration" />
<a id="model-provider-result-compatibility" />
<a id="memory-read-missing-results" />
<a id="config-record-migrations" />
<a id="plugin-state-migration-declarations" />
<a id="authstorage-sqlite-migration" />
<a id="published-channel-setup-compatibility" />
<a id="channel-setup-input-field-compatibility" />
<a id="verifying-readers" />
<a id="media-legacy-projection" />

### Compatibility records

[Compatibility policy and records](/plugins/sdk-migration/compatibility-policy) says what each retained API still does and when it can be removed.

<a id="removal-timeline" />

### Timeline

[Removal timeline](/plugins/sdk-migration/removal-timeline) has the removal dates.

## Related

- [Getting Started](/plugins/building-plugins) - build your first plugin
- [SDK Overview](/plugins/sdk-overview) - full subpath import reference
- [Channel Plugins](/plugins/sdk-channel-plugins) - building channel plugins
- [Provider Plugins](/plugins/sdk-provider-plugins) - building provider plugins
- [Plugin Internals](/plugins/architecture) - architecture deep dive
- [Plugin Manifest](/plugins/manifest) - manifest schema reference
- [Plugin hooks](/plugins/hooks) - typed and custom hook surfaces
