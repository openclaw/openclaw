---
summary: "Manifest capability ownership, tool availability metadata, and activation planning"
read_when:
  - You are declaring which capabilities your plugin owns
  - You want core to skip importing your runtime to find a tool
  - You are tuning when the activation planner loads your plugin
title: "Manifest capability fields"
sidebarTitle: "Capability fields"
---

Manifest fields that declare what a plugin owns and when the activation planner should load it. Part of the [Plugin manifest](/plugins/manifest) reference; the [top-level field reference](/plugins/manifest#top-level-field-reference) lists every field.

## contracts reference

Use `contracts` only for static capability ownership that OpenClaw can read without importing the plugin runtime. Each list is an optional `string[]`.

```json
{
  "contracts": {
    "agentToolResultMiddleware": ["openclaw", "codex"],
    "trustedToolPolicies": ["workflow-budget"],
    "externalAuthProviders": ["acme-ai"],
    "embeddingProviders": ["openai-compatible"],
    "decisionProviders": ["example-decisions"],
    "speechProviders": ["openai"],
    "realtimeTranscriptionProviders": ["openai"],
    "realtimeVoiceProviders": ["openai"],
    "mediaUnderstandingProviders": ["openai"],
    "imageGenerationProviders": ["openai"],
    "videoGenerationProviders": ["qwen"],
    "musicGenerationProviders": ["stability-audio"],
    "documentExtractors": ["example-docs"],
    "webContentExtractors": ["firecrawl"],
    "webFetchProviders": ["firecrawl"],
    "webSearchProviders": ["gemini"],
    "workerProviders": ["example-worker"],
    "storageProviders": ["example-storage"],
    "usageProviders": ["acme-ai"],
    "migrationProviders": ["hermes"],
    "gatewayMethodDispatch": ["authenticated-request"],
    "commandRuntimeCapabilities": ["subagents"],
    "tools": ["firecrawl_search", "firecrawl_scrape"]
  }
}
```

| Field                                                                              | Declares                                                                                                                      |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `agentToolResultMiddleware`                                                        | Runtime ids this plugin may register tool-result middleware for.                                                              |
| `trustedToolPolicies`                                                              | Plugin-local trusted pre-tool policy ids. Bundled plugins may register policies without it.                                   |
| `externalAuthProviders`                                                            | Provider ids whose external auth profile hook (`resolveExternalAuthProfiles`) this plugin owns. Undeclared hooks are ignored. |
| `embeddingProviders`                                                               | Embedding provider ids registered with `api.registerEmbeddingProvider(...)`, including for memory search.                     |
| `decisionProviders`                                                                | Decision providers registered with `api.registerDecisionProvider`, selected through `decisionModel`.                          |
| `speechProviders`, `realtimeVoiceProviders`                                        | Provider ids. List the primary id first, then aliases scoped to that capability.                                              |
| `realtimeTranscriptionProviders`                                                   | Realtime-transcription provider ids.                                                                                          |
| `mediaUnderstandingProviders`                                                      | Media-understanding provider ids.                                                                                             |
| `transcriptSourceProviders`                                                        | Transcript source provider ids.                                                                                               |
| `liveVisualProviders`                                                              | Live visual provider ids.                                                                                                     |
| `documentExtractors`                                                               | Document (for example PDF) extractor ids.                                                                                     |
| `imageGenerationProviders`, `videoGenerationProviders`, `musicGenerationProviders` | Generation provider ids.                                                                                                      |
| `webContentExtractors`, `webFetchProviders`, `webSearchProviders`                  | Web extraction, fetch, and search provider ids.                                                                               |
| `workerProviders`                                                                  | Cloud-worker provider ids registered with `api.registerWorkerProvider(...)`.                                                  |
| `workerProfileSuggestions`                                                         | Worker provider ids with a [profile suggestion artifact](/plugins/manifest#cloud-worker-profile-suggestions).                 |
| `storageProviders`                                                                 | Storage transport ids registered with `api.registerStorageProvider(...)`, selected by named storage locations.                |
| `usageProviders`                                                                   | Provider ids whose `resolveUsageAuth` and `fetchUsageSnapshot` hooks this plugin owns. Both hooks are required.               |
| `migrationProviders`                                                               | Import provider ids for [`openclaw migrate`](/cli/migrate).                                                                   |
| `gatewayMethodDispatch`                                                            | Only `"authenticated-request"`. See [Gateway method dispatch](#gateway-method-dispatch).                                      |
| `commandRuntimeCapabilities`                                                       | Capabilities a command may request: `subagents` and `scheduledTurns`.                                                         |
| `sessionScheduledTurns`                                                            | Scheduled command turns the plugin may request; currently `requester-command`.                                                |
| `conversationAccess`                                                               | Only `"read"`. See [Conversation access](#conversation-access).                                                               |
| `subagentProfiles`                                                                 | Subagent profile IDs registered through `api.agent.registerSubagentProfile`.                                                  |
| `codeModeExecutors`                                                                | Code Mode executor supplied by the plugin. See [Code Mode executors](#code-mode-executors).                                   |
| `selectDictationOnInstall`, `downloadDictationModelOnInstall`                      | Dictation setup on install. See [Dictation on install](#dictation-on-install).                                                |
| `tools`                                                                            | Agent tool names. Runtime `api.registerTool(...)` registrations must match this list.                                         |

The keys `contracts.embeddedExtensionFactories` and `contracts.memoryEmbeddingProviders` are no longer accepted. Use `contracts.agentToolResultMiddleware` with `api.registerAgentToolResultMiddleware(...)`, and `contracts.embeddingProviders`.

### Tool-result middleware and trusted policies

An installed plugin can use either only when it is explicitly enabled and declares the runtime or policy id. Undeclared policy ids are rejected before registration. Policy ids are scoped to the plugin, so two plugins may both use `workflow-budget`, but one plugin may not register the same id twice.

### Command runtime capabilities

| Command requests `runtimeCapabilities` | Also declare                                                                                                                  |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `["subagents"]`                        | `contracts.commandRuntimeCapabilities: ["subagents"]` and `requireAuth: true`                                                 |
| `["subagents", "scheduledTurns"]`      | Also `scheduledTurns` in `contracts.commandRuntimeCapabilities`, and `contracts.sessionScheduledTurns: ["requester-command"]` |

The declaration is shown for install review and grants no authority by itself; see [command-scoped native children](/plugins/sdk-runtime/background-work#command-scoped-native-children).

Before registering a scheduled-turn command, check `api.runtime.capabilities` for `command-scheduled-turns-v1`; hosts without it reject the registration. Hosts that also advertise `command-scheduled-turns-restart-v1` keep accepted schedules across a Gateway restart when the same plugin code loads again, reported as `survivesRestart`. See [requester-admitted scheduled commands](/plugins/sdk-runtime/background-work#requester-admitted-scheduled-commands).

### Document extractors

Extractors may return optional `metadata` with their text and images: `pages.processed` (1-based pages processed), `pages.total`, `pages.selection` (automatic limits or explicit request), `pages.truncated`, `textTruncated`, and `imagesTruncated`. `maxPages` caps the count; `pageNumbers` restricts an explicit selection. Omit `metadata` when you cannot establish these facts.

### Storage providers

Core reserves the id `filesystem`. Config references in `storage.locations` auto-enable bundled owners unless they are disabled or denied. External providers must be enabled explicitly. See the [storage provider contract](/plugins/sdk-overview/capabilities#storage-providers).

### Worker providers

Registration requires `resolveAllocation`, `provision`, `inspect`, and `destroy`. See the [worker provider contract](/plugins/sdk-overview/capabilities#worker-providers) for the full API.

| Member                                             | Contract                                                                                                                                                                                                                  |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolveAllocation`                                | Returns the cleanup handle and whether the host is shared, without creating a machine.                                                                                                                                    |
| `provision`                                        | Validate settings, `machineClass`, and `executionMode` before external allocation. Repeated calls with the same operation id must adopt the same lease and mode.                                                          |
| `inspect({ leaseId, profile })`                    | Returns `active`, `dormant`, `destroyed`, or `unknown`. `unknown` starts teardown. Repeats the shared-host fact for active leases.                                                                                        |
| `destroy({ leaseId, profile })`                    | Must be safe to repeat. Core passes the saved profile even after the named one changes or is removed.                                                                                                                     |
| `listMachineOptions(profile)`                      | Optional picker metadata: `id`, `label`, optional positive-integer `cpu` and `memoryGb`, and optional `default`.                                                                                                          |
| `supportedExecutionModes`                          | For session placement: exactly `["worker-turn"]`, `["remote-exec"]`, or `["worker-turn", "remote-exec"]`. `worker-turn` needs a node lease; `remote-exec` accepts node or SSH. Omitting it advertises no placement modes. |
| `resolveProvisionTimeoutMs(profile)`               | Optional positive safe integer when provisioning, setup, and cleanup can exceed the five-minute default.                                                                                                                  |
| `resolveDestroyTimeoutMs(profile)`                 | Optional equivalent for teardown and bootstrap-failure cleanup. An explicit service timeout overrides both.                                                                                                               |
| `resolveSshIdentity({ leaseId, profile, keyRef })` | Optional, for providers that mint dynamic identity refs. Otherwise core resolves the secret.                                                                                                                              |
| `allowsDesktopResize`                              | Set `true` only when desktop endpoints are safe to resize. An endpoint can refuse with `allowsResize: false`.                                                                                                             |

A direct environment create supplies no execution mode, so providers use their documented default (`worker-turn` for Crabbox).

Lease rules:

- Reference SSH private keys only through `SecretRef`. Include a public `hostKey` from trusted provisioning output as exactly `algorithm base64`, without a hostname or comment.
- `fallbackPorts` may list up to 10 unique ports, excluding the primary `port`. Core tries them only for operations that are safe to repeat.
- Set `sharedHost: true` when the SSH account also owns unrelated processes. Omitted or `false` means a dedicated host.
- Desktop metadata may list up to eight unique apps: `browser` (absolute `executablePath` and a CDP port from 1 through 65535) or `terminal` (absolute `executablePath`). Unknown apps and fields are rejected.

### Gateway method dispatch

`contracts.gatewayMethodDispatch: ["authenticated-request"]` is for native plugin HTTP routes and RPC handlers that dispatch Gateway methods in-process. It keeps the original client and applies the target method's scopes. It is not a sandbox against malicious plugins. Do substantive or mutating work through Gateway method dispatch, and keep other handling small.

A route stays reachable while Gateway root-work admission is closed only if it also declares `auth: "gateway"` and `gatewayRuntimeScopeSurface: "trusted-operator"`.

### Dictation on install

`contracts.selectDictationOnInstall` takes one ID from the plugin's `contracts.realtimeTranscriptionProviders`, for example `["parakeet-local"]`. Approving a fresh, direct install that enables the plugin sets `talk.transcription.provider` for chat dictation. Live Talk, Voice Call, and voice notes keep their settings, and updates or re-enabling leave later choices alone. Selection does not mean the provider is ready.

To request a one-time model and runtime download, also set `"downloadDictationModelOnInstall": ["parakeet-local"]` and use the `voice` category. Declare an optional `dictationInstallRequest` object in the config schema with three required strings: `id`, `provider`, and `version`. OpenClaw writes it with the selection.

Before downloading, use `api.runtime.config.mutateConfigFile` to remove the matching request from `plugins.entries.<id>.config`. Act only after that write succeeds, for the declared provider and matching `api.version`. Discard stale requests, and never infer download consent from the selected provider.

### Conversation access

`contracts.conversationAccess: ["read"]` requests raw conversation reads (conversation hooks and session forks). Approving the plugin's capabilities grants it, with no `plugins.entries.<id>.hooks.allowConversationAccess` change. A later version that adds the request asks again.

The grant applies only to the approved install. A workspace plugin, a load path that is not the recorded install, or a missing or edited approval still needs the config setting. An explicit `allowConversationAccess` value always wins, so `false` revokes the grant.

### Code Mode executors

`contracts.codeModeExecutors` declares the executor supplied by the plugin's `code-mode-executor-api` artifact, which exports `codeModeExecutor` using the `openclaw/plugin-sdk/code-mode-executor-runtime` contract. Plugins currently implement `quickjs`; core owns `node`. A selected bundled executor stays available when plugins are globally disabled or an allowlist omits it, but not when its owner is denied or disabled. External executors follow the full plugin policy. See [Code Mode executors](/tools/code-mode/executors).

## Decision models reference

Declare `decisionModels` as static picker metadata for providers in `contracts.decisionProviders`. It is separate from conversational `modelCatalog` and `providers` metadata.

```json
{
  "contracts": { "decisionProviders": ["example-decisions"] },
  "decisionModels": [
    {
      "provider": "example-decisions",
      "id": "fast",
      "name": "Fast decisions",
      "capabilities": {
        "questionTypes": ["boolean", "choice", "score"],
        "maxQuestions": 32,
        "maxChoiceAlternatives": 64,
        "maxScoreLevels": 16,
        "maxInputTokens": 8192,
        "inputTokenScope": "encoded-question",
        "requiresBooleanCriteria": true,
        "confidence": "provider-specific"
      }
    }
  ]
}
```

Each entry requires a provider ID, model ID, and display name. Users select it as `example-decisions/fast`. Disabled plugins are excluded from the picker. The first valid entry wins for a duplicate `provider/id`.

`decisionModels` stay local to the installed manifest. To publish a bundled plugin's fixed Decision models in the hosted catalog, declare them under `modelCatalog.providers` with `inference.chat: false` and an `inference.decision` block, and leave `modelCatalog.discovery` unset; see [task-specific inference metadata](/plugins/manifest/models#task-specific-inference-metadata).

Optional `capabilities` describe provider support. They do not prove readiness or raise OpenClaw's own limits. Omitted limits are not advertised.

| Field                                                                       | Accepted value                                                                                                                                           |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `questionTypes`                                                             | Required. Up to three of `boolean`, `choice`, and `score`. If missing or invalid, all of `capabilities` is ignored but the model stays.                  |
| `maxQuestions`, `maxChoiceAlternatives`, `maxScoreLevels`, `maxInputTokens` | Positive safe integers.                                                                                                                                  |
| `inputTokenScope`                                                           | `encoded-question` counts the encoded request, including provider-added rubric. `state-plus-each-criterion` counts the shared state with each criterion. |
| `requiresBooleanCriteria`                                                   | Boolean.                                                                                                                                                 |
| `confidence`                                                                | `provider-specific` (a provider metric, not a calibrated probability) or `none`.                                                                         |

Other malformed or unknown fields are ignored individually.

## Tool metadata reference

`contracts.tools` declares ownership. `toolMetadata` declares when a tool is available, so OpenClaw can avoid loading the plugin only to have its factory return `null`. Without it, OpenClaw loads the plugin whenever tool policy matches.

```json
{
  "setup": {
    "providers": [
      {
        "id": "example",
        "envVars": ["EXAMPLE_API_KEY"]
      }
    ]
  },
  "contracts": {
    "tools": ["example_search"]
  },
  "toolMetadata": {
    "example_search": {
      "profiles": ["coding", "full"],
      "authSignals": [
        {
          "provider": "example"
        }
      ],
      "configSignals": [
        {
          "rootPath": "plugins.entries.example.config",
          "overlayPath": "search",
          "required": ["apiKey"]
        }
      ]
    }
  }
}
```

`configSignals` and `authSignals` use the same shapes as [generation provider metadata](/plugins/manifest/providers#generation-provider-metadata-reference). Entries also accept:

| Field              | Meaning                                                                                                                                                                                                                                                              |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `profiles`         | Built-in tool profiles that expose the tool by default: `minimal`, `coding`, `messaging`, `full`. Operator allowlists and deny rules still win.                                                                                                                      |
| `optional`         | The tool is not required for plugin activation.                                                                                                                                                                                                                      |
| `replaySafe`       | Safe to repeat during live model retry or overflow handling in the same process, not after a Gateway restart.                                                                                                                                                        |
| `sideEffecting`    | Execution may change durable or external state.                                                                                                                                                                                                                      |
| `loading`          | `"always"` keeps the schema loaded when [Tool Search](/tools/tool-search#plugin-tools-that-stay-loaded) or Code Mode defers the rest. Default `"deferred"`. Mark only the most-used tools: plugins share one size budget equally, filled in `contracts.tools` order. |
| `policyOperations` | Extra plugin-local operation IDs of a [grouped feature tool](/plugins/feature-plugins#define-operations-once). Profiles and plugin groups include them; an exact tool-name policy grants only the matching operation.                                                |

For tools from the plugin's `mcpServers`, use the exact name the server advertises as the key. They need no `contracts.tools` entry. In Code Mode they stay in the guest catalog regardless of `loading`. `openclaw plugins build` preserves these hints.

## activation reference

Use `activation` to tell OpenClaw when to load the plugin. It is planner metadata only and does not replace `register(...)`. Prefer fields that already describe ownership, such as `providers`, `channels`, `commandAliases`, `setup.providers`, `cliBackends`, or `contracts`, and add `activation` only for triggers they cannot express.

```json
{
  "activation": {
    "onStartup": false,
    "onProviders": ["openai"],
    "onCommands": ["models"],
    "onChannels": ["web"],
    "onRoutes": ["gateway-webhook"],
    "onConfigPaths": ["browser"],
    "onCapabilities": ["provider", "tool"]
  }
}
```

All fields are optional. Except `onStartup`, each is a `string[]`.

| Field              | Load the plugin for                                                                                                                                        |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `onStartup`        | `boolean`. `true` loads it at Gateway startup; `false` waits for another trigger. Set it in every plugin: omitting it does not load the plugin at startup. |
| `onProviders`      | Provider ids.                                                                                                                                              |
| `onAgentHarnesses` | Embedded agent harness runtime ids. For CLI runtime aliases such as `claude-cli`, `my-cli`, or `google-gemini-cli`, use top-level `cliBackends`.           |
| `onCommands`       | Command ids.                                                                                                                                               |
| `onChannels`       | Channel ids.                                                                                                                                               |
| `onRoutes`         | Route kinds.                                                                                                                                               |
| `onConfigPaths`    | Root-relative config paths, when present and not explicitly disabled.                                                                                      |
| `onCapabilities`   | Broad hints: `"provider"`, `"channel"`, `"tool"`, `"hook"`. Prefer narrower fields.                                                                        |

Standalone files in `plugins.load.paths` have no manifest and behave like `onStartup: true` once enabled.

Without explicit activation metadata, the planner falls back to `providers[]` and `cliBackends[]`, `channels[]`, and `commandAliases[].cliCommand` or `commandAliases[].name`. For planner steps and diagnostic reason labels such as `activation-command-hint` and `manifest-command-alias`, see the [load pipeline](/plugins/architecture-internals/load-pipeline).

With `activation.agentHarnessesUseProviderId: true`, an unloaded harness in `onAgentHarnesses` keeps its saved runtime for the provider with the same ID. For another provider, the route policy must list the runtime in `compatibleIds`. Once registered, the harness's `supports` method checks the selected route.
