---
doc-schema-version: 1
summary: "Removed SDK surfaces and the replacement for each removed or deprecated API"
read_when:
  - A removed export, hook, or manifest field is breaking your plugin
  - You need the replacement for a specific legacy API
title: "Removed surfaces and replacements"
sidebarTitle: "Removed surfaces"
---

Find the replacement for a removed or deprecated API. Part of the [Plugin SDK migration](/plugins/sdk-migration) guide.

## Removed compatibility surfaces

The July 2026 sweep removed the root SDK and compat barrels, the extension API bridge, expired subpath aliases, unused subpaths, and typed-public access to bundled-only modules. Upgrade affected plugins before you upgrade the host.

### Workspace memory cutover

OpenClaw 2026.12.18, 2026.12.19, and 2026.12.20 shipped five exports from
`openclaw/plugin-sdk/agent-workspace-runtime` that are absent from the newer host:
`AgentWorkspaceMemoryCopyV1`, `admitAgentWorkspaceMemoryResource`,
`listAgentWorkspaceMemoryResourceIds`, `normalizeMemoryArtifactRelativePath`, and
`withAgentWorkspaceMemoryCopy`.

The published OpenShell packages for 2026.12.18, 2026.12.19, and 2026.12.20 import
three of these names. **Do not roll out the newer source host to a Gateway that
relies on one of these packages** until you verify the replacement provider loads
and runs a sandboxed turn with that host in staging. If the provider is pinned or
its update fails, keep the working stable host and provider together. Discovery
preserves configuration but cannot supply a missing sandbox backend.

A local build can share the published 2026.12.20 package version and entry path.
The source host identifies the incompatible npm entry by its content, not just
its version. Passing discovery alone does not verify backend operation.

Provider authors should use ordinary workspace access and own staged publication.
Calling the old copy callback directly does not preserve its validation and rollback
guarantees. This exception does not cover other exports or later SDK inventories.

### Channel, config, and infrastructure compatibility facades

| Removed (September 30, 2026)                                     | Replacement                                                                                                                          |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `channel-lifecycle`, `channel-message`, `channel-reply-pipeline` | Focused outbound and inbound contracts; see [channel mappings](/plugins/sdk-migration/import-paths#retained-channel-facade-mappings) |
| `config-runtime`                                                 | Supplied config, snapshots, and mutation helpers; see [config steps](/plugins/sdk-migration/how-to-migrate#how-to-migrate)           |
| `infra-runtime`                                                  | Matching focused runtime or injected API; system events use `system-event-runtime`                                                   |

Some helpers and named types need caller changes, not only a new import path.

### Command, Discord, and Telegram account facades

`command-auth`, `discord`, and `telegram-account` were removed on October 2, 2026. Older published `@openclaw/discord` packages still import them. See the [per-surface mappings](/plugins/sdk-migration/import-paths#removed-command-and-channel-facades).

### Codex app-server extension factories

| Removed                                           | Replacement                                                                                            |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `api.registerCodexAppServerExtensionFactory(...)` | `api.registerAgentToolResultMiddleware(...)`                                                           |
| `contracts.embeddedExtensionFactories`            | `contracts.agentToolResultMiddleware: ["codex"]` (middleware also supports `openclaw` and `agentsapi`) |

`createCodexAppServerToolResultExtensionRunner` and its `CodexAppServer*` types stay in `agent-harness` and `agent-harness-runtime`, with no removal date.

### Heartbeat executor and wake helpers

Periodic heartbeat monitoring runs as ordinary Automations jobs. These surfaces were removed on October 3 and 12, 2026.

| Removed surface                                                                                                                                                                    | Replacement                                                                                                                                                                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api.runtime.system.requestHeartbeat`, `requestHeartbeatNow`, and `runHeartbeatOnce`                                                                                               | For immediate work, use `captureSessionEventTarget` and `enqueueSessionEvent` on the same runtime namespace. For periodic work, create an ordinary automation job.                                        |
| `openclaw/plugin-sdk/heartbeat-runtime`                                                                                                                                            | No replacement subpath. Use the runtime session-event methods for waking work; use `system-event-runtime` for passive event inspection and consumption.                                                   |
| `reply-runtime`: `HEARTBEAT_PROMPT`, `DEFAULT_HEARTBEAT_ACK_MAX_CHARS`, `resolveHeartbeatPromptCore`, `stripHeartbeatToken`, `resolveHeartbeatReplyPayload`, and `HEARTBEAT_TOKEN` | Remove executor-specific prompt and acknowledgment handling. Ordinary jobs use their own prompt, delivery policy, and terminal reply. `SILENT_REPLY_TOKEN` and ordinary silence parsing remain supported. |
| `agent-harness-runtime`: `HeartbeatToolResponse`, `HEARTBEAT_RESPONSE_TOOL_NAME`, and `normalizeHeartbeatToolResponse`                                                             | Remove the `heartbeat_respond` tool and fallback. Publish the ordinary terminal reply through the harness completion contract.                                                                            |
| Private `provider-model-shared`: `GPT5_HEARTBEAT_PROMPT_OVERLAY` and `GPT5_FRIENDLY_PROMPT_OVERLAY`                                                                                | Remove heartbeat overlays. `GPT5_FRIENDLY_CHAT_PROMPT_OVERLAY` remains available to its existing consumers.                                                                                               |

Reply options `isHeartbeat`, `useHeartbeatFailureCopy`, `heartbeatModelOverride`,
`enableHeartbeatTool`, `forceHeartbeatTool`, and `continuesConversation`, heartbeat
typing policy, and context-engine `isHeartbeat` callback parameters are also
removed. Use ordinary admitted turns and automation configuration instead.

For async plugin work, capture the destination before awaiting, then pass the opaque target to `enqueueSessionEvent`. Check the receipt's `accepted` before committing bookkeeping and `settled` before reporting completion. Use passive `enqueueSystemEvent` when no immediate turn is wanted. See [runtime session events](/plugins/sdk-runtime/state-and-system#api-runtime-system).

Doctor still migrates legacy heartbeat config and tasks. See [Heartbeat migration](/gateway/heartbeat).

### Hosted media, global transforms, and executor controllers

Removed on October 19, 2026:

| Removed method                             | Migration                                                                                                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `api.registerHostedMediaResolver(...)`     | No generic replacement. Pass a directly loadable media URL or an allowed local path. Built-in Canvas document URLs still resolve normally. |
| `api.registerTextTransforms(...)`          | Declare `textTransforms` on your own provider or CLI backend. This does not replace an overlay across other plugins' backends.             |
| `api.registerAgentExecutorController(...)` | No replacement registrar. Use AgentsAPI `openai_hosted` or an externally managed `self_hosted` environment.                                |

`resolveAgentExecutorController` and its types stay importable, but lookup throws `PLUGIN_CAPABILITY_REMOVED`. Controller-owned AgentsAPI bindings and `executorController` config are rejected. Retire or migrate those sessions on the previous host before upgrading. See [AgentsAPI](/plugins/agentsapi).

### Retroactively recorded shipped exports

These exports shipped in `v2026.9.8`. The `provider-auth` Copilot exports were removed on 2026-10-02 and the rest on 2026-10-05.

| Removed export (`openclaw/plugin-sdk/` prefix)                                                                                                                                                       | Replacement                                                                              |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `allow-from.mapBasicAllowlistResolutionEntries`                                                                                                                                                      | None; read `BasicAllowlistResolutionEntry` fields in your plugin.                        |
| `computer-use.compileComputerUseValidator`                                                                                                                                                           | `Compile(schema).Check` from `typebox/compile`, using the exported Computer Use schemas. |
| `extension-shared.runStoppablePassiveMonitor`                                                                                                                                                        | `channel-outbound.runPassiveAccountLifecycle` with `stop: (monitor) => monitor.stop()`.  |
| `gateway-runtime.resolveAdvertisedLanHost`                                                                                                                                                           | None.                                                                                    |
| `json-store.readJsonFileWithFallback`                                                                                                                                                                | None; handle JSON parsing, fallback, and missing files in your plugin.                   |
| `provider-auth.normalizeSecretInputModeInput`                                                                                                                                                        | None; validate input as the exported `SecretInputMode` values `plaintext` or `ref`.      |
| `persistent-dedupe`: `PersistentDedupeLegacyJsonMigrationOptions`, `PersistentDedupeLegacyJsonMigrationResult`, `listPersistentDedupeLegacyJsonFileEntries`, `migratePersistentDedupeLegacyJsonFile` | None; the legacy JSON migration was retired. Runtime dedupe APIs still work.             |
| `provider-auth`: `CachedCopilotToken`, `DEFAULT_COPILOT_API_BASE_URL`, `deriveCopilotApiBaseUrlFromToken`, `resolveCopilotApiToken`                                                                  | None in the public SDK. Your plugin must do its own Copilot token exchange and caching.  |

### Reply silence parsing

| Removed from `openclaw/plugin-sdk/reply-chunking` | Replacement                                                                                |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `isSilentReplyText`, `isSilentReplyPayloadText`   | Whole-reply classifier in `openclaw/plugin-sdk/reply-runtime`, for raw producer input only |
| `SILENT_REPLY_TOKEN`                              | `SILENT_REPLY_TOKEN` from `openclaw/plugin-sdk/reply-runtime`                              |

Delivery plugins must forward prepared text without reclassifying it: a literal `NO_REPLY` can be a visible answer. Harness producers call `prepareAgentRunTerminalReply` from `openclaw/plugin-sdk/agent-harness-runtime` once on the raw final text, then deliver the full returned text (not the bounded `terminalReply.text`). See [Silent replies](/concepts/messages#silent-replies) for the `NO_REPLY` rules.

### Tool argument redaction

`sanitizeToolArgs` was removed from `openclaw/plugin-sdk/agent-harness-runtime`, together with automatic masking of tool arguments and results. Remove the import and pass arguments unchanged. Logging and diagnostic redaction helpers remain.

### Gateway tool call connection options

`callGatewayTool` and `listNodes` in `openclaw/plugin-sdk/agent-harness-runtime` accept only `timeoutMs`. `gatewayUrl` and `gatewayToken` were removed and are ignored. To reach another Gateway, configure `gateway.remote.url` and its credentials.

### Process-global API-provider publication

`registerApiProvider(...)` and `unregisterApiProviders(...)` were removed from `openclaw/plugin-sdk/llm`. Provider plugins register text-inference providers with `api.registerProvider(...)`. Code that constructs an `ApiRegistry` registers directly on that registry.

### Deactivate hook alias

The `api.on("deactivate", handler)` compatibility alias was removed. Register
the same shutdown cleanup with `gateway_stop`:

```typescript
// Before
api.on("deactivate", async (event, ctx) => {
  await stopPluginService(ctx);
});

// After
api.on("gateway_stop", async (event, ctx) => {
  await stopPluginService(ctx);
});
```

### Skill Workshop proposal hooks

The `skill_proposal_evaluate` and `skill_proposal_changed` hooks, their `runSkillProposal*` hook runner methods, and their event and result types were removed. Skill Workshop applies each change immediately. A handler for a removed hook never runs and logs an `unknown typed hook` warning.

`openclaw/plugin-sdk/plugin-entry` no longer exports
`PluginHookSkillProposalEvaluateEvent`, `PluginHookSkillProposalEvaluateResult`,
`PluginHookSkillProposalEvaluationOutcome`, `PluginHookSkillProposalChangedEvent`,
`PluginHookSkillProposalKind`, `PluginHookSkillEvaluationFinding`,
`PluginHookSkillBundleFile`, or `PluginHookSkillBundleSnapshot`.
`PluginHookSkillChangedEvent` has no `proposal` field.

To observe Workshop skill writes, register `skill_changed` and filter on
`source: "workshop"`. There is no replacement for evaluation before a change.

### Private testing barrel

`openclaw/plugin-sdk/testing` was removed. Repository tests use focused subpaths such as `plugin-sdk/plugin-test-runtime`, `plugin-sdk/channel-test-helpers`, `plugin-sdk/test-env`, and `plugin-sdk/test-fixtures`.

### Credential prompt builder

`buildCredentialSafetyPrompt` from `openclaw/plugin-sdk/agent-harness-runtime` takes `{ controlToolsAvailable }`: whether the `openclaw` and `gateway` tools are callable. The legacy string argument (deprecated 2026-09-09) is accepted but ignored, so the helper then returns only the private login-code handoff line.

### Agent-core compaction summarizer

| Surface                                                         | Status                                                                                       |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `compact`, `generateSummary` (`openclaw/plugin-sdk/agent-core`) | Importable; calls throw `PluginCapabilityRemovedError` with code `PLUGIN_CAPABILITY_REMOVED` |
| `generateSummary` (`openclaw/plugin-sdk/agent-sessions`)        | Removed; importing it fails to load the plugin                                               |
| `CompactionSummaryPrompt` type                                  | Removed                                                                                      |
| `shouldCompact`                                                 | Supported                                                                                    |

Compact through the Gateway `sessions.compact` method, or own compaction in a context engine plugin.

### Compaction providers

`api.registerCompactionProvider(...)` was removed with the `agents.defaults.compaction.provider` setting. A plugin that still calls it fails to register with `api.registerCompactionProvider is not a function`. To own compaction, register a context engine with `api.registerContextEngine(...)`. OpenClaw calls its `compact()` for `/compact`, `sessions.compact`, and overflow recovery, and skips its own checkpoint when the engine sets `ownsCompaction`.

`openclaw doctor --fix` deletes `compaction.provider` from existing configs. A
`compaction.provider: "lossless-claw"` setting moves to the context-engine slot.

### Anthropic server compaction plan

`resolveAnthropicServerCompactionPlan` was removed from
`openclaw/plugin-sdk/provider-stream-shared` together with Anthropic server-side
compaction and the `anthropicServerCompaction` model parameter. It has no
replacement: compaction always runs through the OpenClaw checkpoint.

## Migration reference

Mappings for removed surfaces and active deprecations. A mapping does not mean the old surface still exists; check the [removal timeline](/plugins/sdk-migration/removal-timeline).

<AccordionGroup>
  <Accordion title="command-auth help builders -> command-status">
    **Old (`openclaw/plugin-sdk/command-auth`)**: `buildCommandsMessage`,
    `buildCommandsMessagePaginated`, `buildHelpMessage`.

    **New (`openclaw/plugin-sdk/command-status`)**: same signatures. The `command-auth` re-exports are removed.

  </Accordion>

  <Accordion title="Mention gating helpers -> resolveInboundMentionDecision">
    **Old**: `resolveMentionGating(params)` and
    `resolveMentionGatingWithBypass(params)` from
    `openclaw/plugin-sdk/channel-inbound` or
    `openclaw/plugin-sdk/channel-mention-gating`.

    **New**: `resolveInboundMentionDecision({ facts, policy })`, which returns
    one decision object.

  </Accordion>

  <Accordion title="Channel runtime shim and channel actions helpers">
    `openclaw/plugin-sdk/channel-runtime` has been removed. Use
    `openclaw/plugin-sdk/channel-runtime-context` for registering runtime
    objects.

    The native message schema helpers in `openclaw/plugin-sdk/channel-actions`
    were also removed. Declare what your channel renders (cards, buttons,
    selects) through the semantic `presentation` surface instead.

  </Accordion>

  <Accordion title="Web search provider tool() helper -> createTool() on the plugin">
    **Old**: `tool()` factory from `openclaw/plugin-sdk/provider-web-search`.

    **New**: implement `createTool(...)` directly on the provider plugin.

  </Accordion>

  <Accordion title="Plaintext channel envelopes -> BodyForAgent">
    **Old**: `api.runtime.channel.reply.formatInboundEnvelope(...)` and the
    `channelEnvelope` field on inbound message objects.

    **New**: `BodyForAgent` plus structured user-context blocks. Attach routing metadata (thread, topic, reply-to, reactions) as typed fields. `formatAgentEnvelope(...)` stays supported for synthesized assistant-facing envelopes.

    This affects `inbound_claim`, `message_received`, and any channel plugin that
    parsed the old envelope text.

  </Accordion>

  <Accordion title="subagent_spawning hook -> core thread binding">
    **Old**: `api.on("subagent_spawning", handler)` returning
    `threadBindingReady` or `deliveryOrigin`.

    **New**: let core prepare `thread: true` subagent bindings through the
    channel session-binding adapter. Use `api.on("subagent_spawned", handler)`
    only for post-launch observation.

    ```typescript
    // Before
    api.on("subagent_spawning", async () => ({
      status: "ok",
      threadBindingReady: true,
      deliveryOrigin: { channel: "discord", to: "channel:123", threadId: "456" },
    }));

    // After
    api.on("subagent_spawned", async (event) => {
      await observeSubagentLaunch(event);
    });
    ```

    The `subagent_spawning` hook and its event/result types are removed.

  </Accordion>

  <Accordion title="Provider discovery types -> provider catalog types">
    Removed discovery type aliases:

    | Old alias                 | New type                  |
    | ------------------------- | ------------------------- |
    | `ProviderDiscoveryOrder`  | `ProviderCatalogOrder`    |
    | `ProviderDiscoveryContext`| `ProviderCatalogContext`  |
    | `ProviderDiscoveryResult` | `ProviderCatalogResult`   |
    | `ProviderPluginDiscovery` | `ProviderPluginCatalog`   |

    The legacy `ProviderCapabilities` static bag is also removed. Use explicit provider hooks such as `buildReplayPolicy`, `normalizeToolSchemas`, and `wrapStreamFn`.

  </Accordion>

  <Accordion title="Thinking policy hooks -> resolveThinkingProfile">
    **Old** (three separate hooks on `ProviderThinkingPolicy`):
    `isBinaryThinking(ctx)`, `supportsXHighThinking(ctx)`, and
    `resolveDefaultThinkingLevel(ctx)`.

    **New**: one `resolveThinkingProfile(ctx)` that returns a `ProviderThinkingProfile` with `id`, optional `label`, and a ranked level list. OpenClaw clamps unsupported requests by rank and keeps the stored preference across model switches. The context includes `provider`, `modelId`, and optional merged `reasoning` and model `compat` facts. The legacy hooks are removed.

  </Accordion>

  <Accordion title="External auth providers -> contracts.externalAuthProviders">
    **Old**: implementing external auth hooks without declaring the provider
    in the plugin manifest.

    **New**: declare `contracts.externalAuthProviders` in the plugin manifest
    **and** implement `resolveExternalAuthProfiles(...)`.

    ```json
    {
      "contracts": {
        "externalAuthProviders": ["anthropic", "openai"]
      }
    }
    ```

  </Accordion>

  <Accordion title="Provider env-var lookup -> setup.providers[].envVars">
    **Old** manifest field: `providerAuthEnvVars: { anthropic: ["ANTHROPIC_API_KEY"] }`.

    **New**: the same lookup in manifest `setup.providers[].envVars`. `providerAuthEnvVars` is not accepted.

  </Accordion>

  <Accordion title="Memory plugin registration -> registerMemoryCapability">
    **Old**: three separate calls - `api.registerMemoryPromptSection(...)`,
    `api.registerMemoryFlushPlan(...)`, `api.registerMemoryRuntime(...)`.

    **New**: one call on the memory-state API -
    `registerMemoryCapability(pluginId, { promptBuilder, flushPlanResolver, runtime })`.

    `registerMemoryPromptSupplement` and `registerMemoryCorpusSupplement` are unchanged.

  </Accordion>

  <Accordion title="Memory embedding provider API">
    **Old**: `api.registerMemoryEmbeddingProvider(...)` plus
    `contracts.memoryEmbeddingProviders`.

    **New**: `api.registerEmbeddingProvider(...)` plus
    `contracts.embeddingProviders`.

    The memory-specific API and manifest contract were removed after **2026-08-21**.

  </Accordion>

  <Accordion title="Raw channel send results -> OutboundDeliveryResult">
    **Old**: return `{ ok, messageId, error }` through
    `ChannelSendRawResult` and normalize it with
    `createRawChannelSendResultAdapter(...)`.

    **New**: return `OutboundDeliveryResult` fields and attach the channel with
    `createAttachedChannelResultAdapter(...)`. Throw on failed sends. Put the destination in `target: { kind: "chat" | "channel" | "room" | "conversation", id }`; `chatId`, `channelId`, `roomId`, and `conversationId` result fields are not accepted. The raw result type stays until a separately announced stable release.

  </Accordion>

  <Accordion title="Subagent session messages types renamed">
    Deprecated type aliases:

    | Old                           | New                             |
    | ----------------------------- | ------------------------------- |
    | `SubagentReadSessionParams`   | `SubagentGetSessionMessagesParams` |
    | `SubagentReadSessionResult`   | `SubagentGetSessionMessagesResult` |

    The runtime method `readSession` is deprecated in favor of `getSessionMessages` (same signature).

  </Accordion>

  <Accordion title="Removed session and transcript file APIs">
    APIs that exposed active `sessions.json` stores, JSONL transcript paths, or session file lists are removed or deprecated. Use session identity and SDK runtime helpers instead of active files.

    | Migrating surface | Replacement |
    | ----------------- | ----------- |
    | Removed `loadSessionStore(...)` and `resolveSessionStoreEntry(...)`, including package-root `loadSessionStore(...)` | `await getSessionEntryAsync(...)` for one scoped row or `await listSessionEntriesAsync(...)` for scoped metadata iteration from `openclaw/plugin-sdk/session-store-runtime`. |
    | Removed `updateSessionStore(...)`, package-root `saveSessionStore(...)`, and SDK file-store writes | Use `openclaw/plugin-sdk/session-store-runtime` to [patch a single entry](/plugins/sdk-migration/how-to-migrate#prepare-session-entry-changes). Use `await prepareSessionEntryPatch(...)` for a callback or `await applySessionEntryPatch(...)` for prepared data. For upserts and deletes, await `upsertSessionEntry(...)` or `deleteSessionEntry(...)`. |
    | Removed `LoadSessionStoreOptions` and `UpdateSessionStoreOptions` | Parameters accepted by the scoped row APIs; the whole-store cache and callback options no longer apply. |
    | Removed `resolveSessionFilePath(...)` | For raw events, use `await loadTranscriptEvents({ agentId, sessionKey, sessionId, storePath })` from `openclaw/plugin-sdk/session-store-runtime`. Use Gateway history for visible messages. |
    | Removed `resolveSessionTranscriptPathInDir(...)` and `resolveAndPersistSessionFile(...)` | Session identity and Gateway methods that operate on the current session. |
    | `readLatestAssistantTextFromSessionTranscript(...)` | Identity-backed transcript readers exposed by the current runtime context, or Gateway history/session methods when the plugin is outside the transcript owner path. |
    | `SessionTranscriptUpdate.sessionFile` | `SessionTranscriptUpdate.target` with `agentId`, `sessionKey`, and `sessionId`. |
    | Memory sync inputs such as `sessionFiles` | Identity-backed transcript/session sources provided by the host; do not crawl active JSONL files for live sessions. |
    | Runtime options named `transcriptPath` or `sessionFile` for active sessions | `sessionTarget`/runtime target objects that carry storage-neutral session identity. |

    JSONL transcript files stay valid for import, archive, export, and support.

    `@openclaw/codex` and `@openclaw/feishu` from `v2026.7.1-beta.5` are not supported. Upgrade them before you upgrade OpenClaw.

    `openclaw/plugin-sdk/session-store-runtime` and `resolveStorePath(...)` stay supported. Pass `agentId` explicitly to scoped row operations.

    `openclaw plugins inspect --all --runtime` reports non-bundled plugins that still reference these APIs. Use `@openclaw/plugin-inspector` `0.3.17` or newer for external package scans.

  </Accordion>

  <Accordion title="Agent harness attempt params -> V2 host-capability contract">
    Harness plugins should implement `AgentHarnessV2` and use
    `AgentHarnessAttemptParamsV2`, `EmbeddedRunAttemptParamsV2`, or
    `AgentHarnessSideQuestionParamsV2`. These types require `hostCapabilities`.
    Declare `openclaw.compat.pluginApi: ">=2026.8.1"` (or newer) in the package manifest.

    To move from `AgentHarness`, `AgentHarnessAttemptParams`, `EmbeddedRunAttemptParams`, or `AgentHarnessSideQuestionParams`, change the imported type name and bind tool or native-action surfaces through `params.hostCapabilities`.

  </Accordion>

  <Accordion title="Tasks and TaskFlow APIs removed">
    The Tasks registry and TaskFlow orchestration APIs were removed, including
    `api.runtime.tasks`, `registerDetachedTaskRuntime`, and the
    `agent-harness-task-runtime` SDK subpath. Use native subagent
    launch/wait/history APIs, cron run history, and the ordinary Lobster runner
    instead. Harness completion routing uses the `agent-harness-completion`
    subpath. The Codex plugin's [Doctor migration](/gateway/doctor/config-migrations#native-codex-recovery-after-tasks-removal) keeps native recovery facts.
  </Accordion>

  <Accordion title="Embedded extension factories -> agent tool-result middleware">
    `api.registerEmbeddedExtensionFactory(...)` is replaced by `api.registerAgentToolResultMiddleware(...)` with a runtime list in `contracts.agentToolResultMiddleware`. See [How to migrate](/plugins/sdk-migration/how-to-migrate#how-to-migrate).
  </Accordion>

  <Accordion title="OpenClawSchemaType alias -> OpenClawConfig">
    The `OpenClawSchemaType` root-SDK alias was removed. Use the primary
    `OpenClawConfig` name.

    ```typescript
    // Before
    import type { OpenClawSchemaType } from "openclaw/plugin-sdk";
    // After
    import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
    ```

  </Accordion>
</AccordionGroup>
