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

Use `contracts` only for static capability ownership metadata that OpenClaw can read without importing the plugin runtime.

`contracts.codeModeExecutors` declares the supported executor supplied by a plugin's
`code-mode-executor-api` public artifact. Plugins currently implement `quickjs`;
the other selectable executor, `node`, is owned by core. The plugin's installation
ID is separate from this executor ID. Selecting QuickJS loads only its
admitted owner. Selected bundled executors remain available when plugins are
globally disabled or an allowlist names other plugins, preserving their former
core runtime availability. An explicit owner deny or disabled entry still blocks
selection; external executors follow the full plugin policy.
The artifact exports `codeModeExecutor` using the
`openclaw/plugin-sdk/code-mode-executor-runtime` contract. It does not register
model tools or replace host tool authorization. See [Code Mode executors](/tools/code-mode/executors).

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

Each list is optional. For `speechProviders` and `realtimeVoiceProviders`, list the primary provider ID first, followed by any aliases scoped to that capability:

| Field                            | Type       | What it means                                                                                                                        |
| -------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `agentToolResultMiddleware`      | `string[]` | Runtime ids this plugin may register tool-result middleware for.                                                                     |
| `trustedToolPolicies`            | `string[]` | Plugin-local trusted pre-tool policy ids an installed plugin may register. Bundled plugins may register policies without this field. |
| `externalAuthProviders`          | `string[]` | Provider ids whose external auth profile hook this plugin owns.                                                                      |
| `embeddingProviders`             | `string[]` | General embedding provider ids this plugin owns for reusable vector embedding use, including memory.                                 |
| `decisionProviders`              | `string[]` | Typed decision providers registered with `api.registerDecisionProvider`; selected through `decisionModel`.                           |
| `speechProviders`                | `string[]` | Speech provider ids this plugin owns.                                                                                                |
| `realtimeTranscriptionProviders` | `string[]` | Realtime-transcription provider ids this plugin owns.                                                                                |
| `realtimeVoiceProviders`         | `string[]` | Realtime-voice provider ids this plugin owns.                                                                                        |
| `mediaUnderstandingProviders`    | `string[]` | Media-understanding provider ids this plugin owns.                                                                                   |
| `transcriptSourceProviders`      | `string[]` | Transcript source provider ids this plugin owns.                                                                                     |
| `documentExtractors`             | `string[]` | Document (for example PDF) extractor provider ids this plugin owns.                                                                  |
| `imageGenerationProviders`       | `string[]` | Image-generation provider ids this plugin owns.                                                                                      |
| `videoGenerationProviders`       | `string[]` | Video-generation provider ids this plugin owns.                                                                                      |
| `musicGenerationProviders`       | `string[]` | Music-generation provider ids this plugin owns.                                                                                      |
| `webContentExtractors`           | `string[]` | Web-page content-extraction provider ids this plugin owns.                                                                           |
| `webFetchProviders`              | `string[]` | Web-fetch provider ids this plugin owns.                                                                                             |
| `webSearchProviders`             | `string[]` | Web-search provider ids this plugin owns.                                                                                            |
| `workerProviders`                | `string[]` | Cloud-worker provider ids this plugin owns for provisioning and profile-backed lease lifecycle.                                      |
| `workerProfileSuggestions`       | `string[]` | Worker provider ids with a lightweight [profile suggestion artifact](/plugins/manifest#cloud-worker-profile-suggestions).            |
| `storageProviders`               | `string[]` | Storage transport ids registered with `api.registerStorageProvider`; selected by named storage locations.                            |
| `usageProviders`                 | `string[]` | Provider ids whose usage-auth and usage-snapshot hooks this plugin owns.                                                             |
| `migrationProviders`             | `string[]` | Import provider ids this plugin owns for [`openclaw migrate`](/cli/migrate).                                                         |
| `gatewayMethodDispatch`          | `string[]` | Reserved entitlement for authenticated plugin HTTP routes that dispatch Gateway methods in-process.                                  |
| `commandRuntimeCapabilities`     | `string[]` | Command runtime capabilities a command may request: `subagents` and `scheduledTurns`.                                                |
| `sessionScheduledTurns`          | `string[]` | Scheduled command turns the plugin may request; currently `requester-command`.                                                       |
| `conversationAccess`             | `string[]` | `["read"]` requests raw conversation reads (conversation hooks and session forks); approving the plugin's capabilities grants it.    |
| `subagentProfiles`               | `string[]` | Plugin-local native subagent profile IDs registered through `api.agent.registerSubagentProfile`.                                     |
| `tools`                          | `string[]` | Agent tool names this plugin owns.                                                                                                   |

Document extractors may return optional completeness metadata with their text and images. `pages.processed` is a bounded list of 1-based pages actually processed; `pages.total` is the document page count; `pages.selection` distinguishes automatic limits from an explicit request; and `pages.truncated`, `textTruncated`, and `imagesTruncated` report known omissions. `maxPages` is a count cap; automatic page choice remains extractor-owned, while `pageNumbers` restricts an explicit selection. Omit `metadata` when the extractor cannot establish these facts; do not infer completeness downstream.

The legacy `contracts.embeddedExtensionFactories` family has been removed. Tool-result transforms declare `contracts.agentToolResultMiddleware` and register with `api.registerAgentToolResultMiddleware(...)`. Installed plugins may use the same middleware interface only when explicitly enabled and only for runtimes they declare in `contracts.agentToolResultMiddleware`.

Installed plugins that need the host-trusted pre-tool policy tier must declare each registered local id in `contracts.trustedToolPolicies` and be explicitly enabled. Bundled plugins keep the existing trusted-policy path, but installed plugins with undeclared policy ids are rejected before registration. Policy ids are scoped to the registering plugin, so two plugins may both declare and register `workflow-budget`; a single plugin may not register the same local id twice.

Commands requesting `runtimeCapabilities: ["subagents"]` must also declare
`contracts.commandRuntimeCapabilities: ["subagents"]` and set `requireAuth: true`.
This declaration is install-review metadata, not tool or operator authority.
The host grants the optional facade only for an eligible current invocation;
see [command-scoped native children](/plugins/sdk-runtime/background-work#command-scoped-native-children).

Commands requesting `runtimeCapabilities: ["subagents", "scheduledTurns"]` also
declare `scheduledTurns` in `contracts.commandRuntimeCapabilities` and
`contracts.sessionScheduledTurns: ["requester-command"]`. Probe
`api.runtime.capabilities` for `command-scheduled-turns-v1` before registering
such a command: hosts without it reject the registration. Hosts that also
advertise `command-scheduled-turns-restart-v1` keep accepted schedules across a
Gateway restart when the same plugin code loads again, including core-bundled
plugins on the same OpenClaw build; each accepted schedule reports this as
`survivesRestart`. See
[requester-admitted scheduled commands](/plugins/sdk-runtime/background-work#requester-admitted-scheduled-commands).

Runtime `api.registerTool(...)` registrations must match `contracts.tools`. Tool discovery uses this list to load only the plugin runtimes that can own the requested tools.

Provider plugins that implement `resolveExternalAuthProfiles` should declare `contracts.externalAuthProviders`; undeclared external-auth hooks are ignored.

Provider plugins that implement both `resolveUsageAuth` and `fetchUsageSnapshot` should declare each auto-discovered provider id in `contracts.usageProviders`. Usage discovery reads this contract before loading runtime code, then verifies both hooks after loading only the declared owners.

Embedding providers must declare `contracts.embeddingProviders` for each adapter registered with `api.registerEmbeddingProvider(...)`. The same generic contract serves reusable vector generation and memory search. The retired `contracts.memoryEmbeddingProviders` key is no longer accepted.

Storage providers must declare each `api.registerStorageProvider(...)` id in
`contracts.storageProviders`. Core reserves `filesystem`. Config references in
`storage.locations` auto-enable bundled owners through this declaration; explicit
disablement and deny rules still apply. External providers require explicit plugin
enablement. See the [storage provider contract](/plugins/sdk-overview/capabilities#storage-providers).

Worker providers must declare each `api.registerWorkerProvider(...)` id in `contracts.workerProviders`. Registration requires `resolveAllocation`, `provision`, `inspect`, and `destroy`. The allocation resolver returns the exact operation cleanup handle and an explicit shared-host fact without creating or preparing a machine; see the [worker provider contract](/plugins/sdk-overview/capabilities#worker-providers). Core persists durable intent before calling `provision`; providers validate their settings and optional per-dispatch `machineClass` and `executionMode` before external allocation, and repeated calls with the same operation id must adopt the same lease without changing the selected mode. Providers may implement asynchronous `listMachineOptions(profile)` to expose process-stable picker metadata; omit it when machine selection is not meaningful. Machine options contain only `id`, `label`, optional positive-integer `cpu` and `memoryGb`, and optional `default`. Session-placement providers declare a closed, unique, fixed-order `supportedExecutionModes` tuple: `["worker-turn"]`, `["remote-exec"]`, or `["worker-turn", "remote-exec"]`. Empty lists, duplicates, unknown values, and unrecognized orders are rejected. `worker-turn` requires a node lease; `remote-exec` accepts a node lease or an SSH lease. Omission advertises no session-placement modes while leaving direct lifecycle operations available. A direct environment create supplies no session execution mode; providers use their documented default, which is `worker-turn` for Crabbox. Providers whose bounded provisioning exceeds core's five-minute default may implement `resolveProvisionTimeoutMs(profile)` and include acquisition, provider-owned setup, and cleanup in the returned positive millisecond budget. The optional `resolveDestroyTimeoutMs(profile)` supplies the equivalent budget for requested teardown and bootstrap-failure cleanup, including snapshot capture before confirmed release. Both hooks must return positive safe integers within the platform timer limit; an explicit service timeout override takes precedence. Core also persists that validated settings snapshot and passes it with `leaseId` to `inspect({ leaseId, profile })` and `destroy({ leaseId, profile })`, including after the named profile is changed or removed. Destruction is safe to repeat, inspection returns the closed `active` / `dormant` / `destroyed` / `unknown` status union, and SSH private-key material is referenced only through `SecretRef`. Provisioned SSH endpoints must also include a public `hostKey` from trusted provisioning output as exactly `algorithm base64`, without a hostname or comment, so core can pin the host before connecting. They may include up to 10 ordered, unique `fallbackPorts`, excluding the primary `port`; core persists those candidates and rotates among them only for checks safe to repeat, content-addressed transfers, receipt/lock-guarded artifact installation, convergent managed-worktree mirroring, and tunnel reconnects. Ambiguous unguarded stateful commands are rejected and are not replayed across candidates. A lease may set `sharedHost: true` when the SSH account also owns unrelated processes; core then avoids host-wide process freezing during workspace reconciliation. Omitted or `false` means a dedicated worker host. Active inspection repeats this fact so core can reconcile provider-owned isolation for leases persisted before the field existed; tunnel startup waits for that first authoritative inspection. Optional desktop metadata may advertise up to eight unique closed apps: `browser` with an absolute `executablePath` and a CDP port from 1 through 65535, or `terminal` with an absolute `executablePath`. Core rejects unknown app ids and fields and persists the validated metadata with the existing desktop record. Providers that mint dynamic identity refs may implement authoritative `resolveSshIdentity({ leaseId, profile, keyRef })`; providers without it use core's generic secret resolver. An authoritative `unknown` fences the environment and enters the normal teardown; it does not bypass the exact worker-stop acknowledgment required on shared or unknown hosts.

`contracts.gatewayMethodDispatch` accepts a single value, `"authenticated-request"`. It is an API hygiene gate for authenticated native plugin HTTP routes and registered RPC handlers that intentionally dispatch Gateway methods in-process, not a sandbox against malicious native plugins. Dispatch retains the original authenticated client and profile, applies the target method’s scopes, and never creates a synthetic caller. Use it only for tightly reviewed surfaces. RPC handlers still pass ordinary Gateway admission; this contract adds no suspension bypass. An entitled route remains reachable while Gateway root-work admission is closed only when it also declares `auth: "gateway"` and the route-specific `gatewayRuntimeScopeSurface: "trusted-operator"`; ordinary sibling routes from the same plugin remain behind the admission boundary. This keeps suspension status and resume reachable without granting the whole plugin an admission bypass. Keep parsing and response shaping bounded outside dispatch; substantive or mutating work must go through Gateway method dispatch, which owns admission and scope enforcement.

`contracts.selectDictationOnInstall` takes one ID from the same plugin’s `contracts.realtimeTranscriptionProviders`, for example `"selectDictationOnInstall": ["parakeet-local"]`. Approving a fresh, direct install that enables the plugin replaces `talk.transcription.provider` for chat dictation. Selection does not mean the provider is ready. Live Talk, Voice Call, and voice notes keep their settings. Updates and re-enabling the plugin leave later choices alone. Older hosts ignore the opt-in.

To request a one-time model and runtime download, also set `"downloadDictationModelOnInstall": ["parakeet-local"]` and use the `voice` category for catalog card disclosure. The Install button discloses both effects. Declare an optional `dictationInstallRequest` object in the plugin config schema with three required strings: `id` (unique request ID), `provider`, and `version`. OpenClaw writes it with the selection, including when that provider is already selected.

Before starting work, use `api.runtime.config.mutateConfigFile` to remove the matching request from `plugins.entries.<id>.config`. Only act after a successful write that consumed that ID, for the declared provider and matching `api.version`. Discard stale requests. Never infer download consent from the selected provider. The plugin owns download, activation, and readiness.

`contracts.conversationAccess` accepts a single value, `"read"`. It puts conversation access in the capability review shown when the plugin is installed or enabled, and approving that review grants it: no `plugins.entries.<id>.hooks.allowConversationAccess` config change is needed. The grant binds to the approved install, so it applies only while that install is what loads, including through a `plugins.load.paths` entry that points at it. A workspace plugin, a load path that is not the recorded install, or a plugin whose approval is missing or edited still needs the config setting. An explicit `allowConversationAccess` value always wins, so `false` revokes the grant. A later version that adds the request re-prompts like any widened capability.

Worker providers may set `allowsDesktopResize: true` when their desktop endpoints are safe to resize, such as dedicated virtual displays. Omission or `false` does not grant permission. An endpoint can further restrict this provider-wide permission with `allowsResize: false`, for example for a native display. Core carries this fact as optional `canResize` in desktop observation results for both SSH and node transports. It is permission to request a resize, not negotiated VNC support. The viewer must also hold control and complete authentication before requesting a resize.

## Decision models reference

Declare `decisionModels` as static picker metadata for providers owned by
`contracts.decisionProviders`. These entries are separate from conversational
`modelCatalog` and `providers` metadata. Discovery reads the manifest without
loading the provider runtime or resolving credentials.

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

Each entry requires a provider ID, model ID, and display name. The selector uses
`example-decisions/fast`. Disabled plugins are excluded from the decision picker;
saved unavailable selections remain visible for the operator to repair.

The hosted model catalog publishes only canonical `modelCatalog` rows. A bundled
plugin with a fixed Decision model list declares it under `modelCatalog.providers`
with `inference.chat: false` and an `inference.decision` block (see
[task-specific inference metadata](/plugins/manifest/models#task-specific-inference-metadata)),
and leaves `modelCatalog.discovery` unset for that provider: the Gateway lists
`runtime` and `refreshable` providers from their runtime listing, not hosted rows.
`decisionModels` entries stay local to the installed manifest.

`capabilities` is optional static metadata. It describes provider support for
discovery and guidance; it does not prove that credentials or the runtime are
ready, and its limits do not raise OpenClaw's host admission bounds.

| Field                     | Required | Accepted value                                                             | Omission semantics                                                                                        |
| ------------------------- | -------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `questionTypes`           | Yes      | Non-empty array containing up to three of `boolean`, `choice`, and `score` | The entire `capabilities` object is omitted when this field is absent or invalid; duplicates are removed. |
| `maxQuestions`            | No       | Positive safe integer                                                      | No provider-specific question limit is advertised.                                                        |
| `maxChoiceAlternatives`   | No       | Positive safe integer                                                      | No provider-specific Choice-alternative limit is advertised.                                              |
| `maxScoreLevels`          | No       | Positive safe integer                                                      | No provider-specific Score-level limit is advertised.                                                     |
| `maxInputTokens`          | No       | Positive safe integer                                                      | No provider-specific input-token limit is advertised.                                                     |
| `inputTokenScope`         | No       | `encoded-question` or `state-plus-each-criterion`                          | The provider does not declare how `maxInputTokens` is accounted.                                          |
| `requiresBooleanCriteria` | No       | Boolean                                                                    | No extra Boolean-criteria requirement is advertised.                                                      |
| `confidence`              | No       | `provider-specific` or `none`                                              | No confidence-result semantic is advertised.                                                              |

`encoded-question` means the provider counts its encoded request, including
provider-added rubric overhead. `state-plus-each-criterion` means the shared
state is counted with each criterion evaluation. `provider-specific` confidence
is a provider metric, not a calibrated probability that an answer is correct;
`none` declares that the provider does not return confidence.

Malformed optional fields and unknown fields are ignored individually. A
malformed `questionTypes` value removes the whole capability descriptor but does
not remove the model entry. Duplicate `provider/id` entries keep the first valid
model descriptor.

## Tool metadata reference

For a [grouped feature tool](/plugins/feature-plugins#define-operations-once), `policyOperations` lists its additional plugin-local operation IDs. Profiles and plugin groups include those operations; an exact tool-name policy still grants only the matching operation.

`toolMetadata` uses the same `configSignals` and `authSignals` shapes as generation provider metadata, keyed by tool name. `contracts.tools` declares ownership. `toolMetadata` declares cheap availability evidence so OpenClaw can avoid importing a plugin runtime just to have its tool factory return `null`.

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

`toolMetadata` entries also accept:

- `profiles`: built-in tool profiles that expose the plugin tool by default. Valid values are `minimal`, `coding`, `messaging`, and `full`. These contributions merge into the corresponding profile allowlist; explicit operator allowlists and deny rules remain authoritative.
- `optional`: marks the tool as non-required for plugin activation.
- `replaySafe`: marks tool execution as safe to repeat during live model retry or overflow handling in the same process. It does not enable execution replay after a Gateway restart.
- `sideEffecting`: marks execution as potentially changing durable or external state.
- `loading`: `"always"` keeps the tool's schema loaded when [Tool Search](/tools/tool-search#plugin-tools-that-stay-loaded) or Code Mode defers the rest, so the model can call it without searching first. Omit it, or use `"deferred"`, for the default. Mark only the few tools the model uses most; each plugin that marks tools gets an equal share of one size budget, and its marked tools take that share in their `contracts.tools` order. `openclaw plugins build` keeps that order.

These fields supplement the shared `configSignals` and `authSignals` fields above.

If a tool has no `toolMetadata`, OpenClaw preserves the existing behavior and loads the owning plugin when the tool contract matches policy. For hot-path tools whose factory depends on auth/config, plugin authors should declare `toolMetadata` instead of making core import runtime to ask.

## activation reference

Use `activation` when the plugin can cheaply declare which control-plane events should include it in an activation/load plan.

This block is planner metadata, not a lifecycle API. It does not register runtime behavior, does not replace `register(...)`, and does not promise that plugin code has already executed. The activation planner uses these fields to narrow candidate plugins before falling back to existing manifest ownership metadata such as `providers`, `channels`, `commandAliases`, `setup.providers`, `contracts.tools`, and hooks.

Prefer the narrowest metadata that already describes ownership. Use `providers`, `channels`, `commandAliases`, setup descriptors, or `contracts` when those fields express the relationship. Use `activation` for extra planner hints that cannot be represented by those ownership fields. Use top-level `cliBackends` for CLI runtime aliases such as `claude-cli`, `my-cli`, or `google-gemini-cli`; `activation.onAgentHarnesses` is only for embedded agent harness ids that do not already have an ownership field.

Every plugin should set `activation.onStartup` intentionally. Set it to `true` only when the plugin must run during Gateway startup. Set it to `false` when the plugin is inert at startup and should load only from narrower triggers. Omitting `onStartup` no longer startup-loads the plugin implicitly; use explicit activation metadata for startup, channel, config, agent-harness, memory, or other narrower activation triggers. Manifestless standalone files listed in `plugins.load.paths` have no manifest to declare this and start like `onStartup: true` once enabled. Adding an `openclaw.plugin.json` beside such a file replaces that implicit startup, so plugin diagnostics, including `openclaw plugins inspect`, `openclaw plugins doctor`, and `openclaw doctor`, show a warning when that manifest sets no `activation.onStartup` and the plugin is enabled in `plugins.entries` or `plugins.allow`. The selected context engine plugin, and the selected memory plugin when its manifest declares `kind: "memory"`, start through their slot and get no warning; neither does a memory-only plugin the slot leaves out, which `onStartup` cannot start. The warning does not fail `openclaw plugins doctor` or plain `openclaw doctor`, but the opt-in `openclaw doctor --lint --all` reports it as a finding and exits `1`. Set `onStartup` to `true` or `false` to clear it.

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

| Field              | Required | Type                                                 | What it means                                                                                                                                                                               |
| ------------------ | -------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `onStartup`        | No       | `boolean`                                            | Explicit Gateway startup activation. Every plugin should set this. `true` imports the plugin during startup; `false` keeps it startup-lazy unless another matched trigger requires loading. |
| `onProviders`      | No       | `string[]`                                           | Provider ids that should include this plugin in activation/load plans.                                                                                                                      |
| `onAgentHarnesses` | No       | `string[]`                                           | Embedded agent harness runtime ids that should include this plugin in activation/load plans. Use top-level `cliBackends` for CLI backend aliases.                                           |
| `onCommands`       | No       | `string[]`                                           | Command ids that should include this plugin in activation/load plans.                                                                                                                       |
| `onChannels`       | No       | `string[]`                                           | Channel ids that should include this plugin in activation/load plans.                                                                                                                       |
| `onRoutes`         | No       | `string[]`                                           | Route kinds that should include this plugin in activation/load plans.                                                                                                                       |
| `onConfigPaths`    | No       | `string[]`                                           | Root-relative config paths that should include this plugin in startup/load plans when the path is present and not explicitly disabled.                                                      |
| `onCapabilities`   | No       | `Array<"provider" \| "channel" \| "tool" \| "hook">` | Broad capability hints used by control-plane activation planning. Prefer narrower fields when possible.                                                                                     |

With `activation.agentHarnessesUseProviderId: true`, an unloaded harness in
`onAgentHarnesses` retains its saved runtime for the provider with the same ID.
For a different provider, the route policy must explicitly list the runtime in
`compatibleIds`. Once registered, the harness’s `supports` method checks the selected route.

Activation planner consumers:

- Gateway startup planning uses `activation.onStartup` for explicit startup import.
- Command-triggered CLI planning falls back to legacy `commandAliases[].cliCommand` or `commandAliases[].name`.
- Agent-runtime startup planning uses `activation.onAgentHarnesses` for embedded harnesses and top-level `cliBackends[]` for CLI runtime aliases.
- Channel-triggered setup/channel planning falls back to legacy `channels[]` ownership when explicit channel activation metadata is missing.
- Startup plugin planning uses `activation.onConfigPaths` for non-channel root config surfaces such as the bundled browser plugin's `browser` block.
- Provider-triggered setup/runtime planning falls back to legacy `providers[]` and top-level `cliBackends[]` ownership when explicit provider activation metadata is missing.

Planner diagnostics can distinguish explicit activation hints from manifest ownership fallback. For example, `activation-command-hint` means `activation.onCommands` matched, while `manifest-command-alias` means the planner used `commandAliases` ownership instead. These reason labels are for host diagnostics and tests; plugin authors should keep declaring the metadata that best describes ownership. The [load pipeline](/plugins/architecture-internals/load-pipeline) reference is authoritative for the planner narrowing steps and the complete reason-label table.
