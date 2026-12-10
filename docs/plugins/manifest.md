---
summary: "Plugin manifest + JSON schema requirements (strict config validation)"
read_when:
  - You are building an OpenClaw plugin
  - You need to ship a plugin config schema or debug plugin validation errors
title: "Plugin manifest"
---

This page covers the **native OpenClaw plugin manifest**, `openclaw.plugin.json`. For compatible bundle layouts (Agent Plugins, Codex, Claude, Cursor), see [Plugin bundles](/plugins/bundles).

Compatible bundle formats use their own manifest files instead:

- Agent Plugins bundle: `plugin.json` at the package root, per the open [Agent Plugins standard](https://agent-plugins.org)
- Codex bundle: `.codex-plugin/plugin.json`
- Claude bundle: `.claude-plugin/plugin.json`, or the default Claude component layout with no manifest
- Cursor bundle: `.cursor-plugin/plugin.json`

OpenClaw auto-detects those layouts but does not validate them against the `openclaw.plugin.json` schema below. For a compatible bundle, OpenClaw reads bundle metadata, declared skill roots, Claude command roots, Claude `settings.json` defaults, Claude LSP defaults, and supported hook packs, when the layout matches OpenClaw's runtime expectations.

Every native OpenClaw plugin **must** ship `openclaw.plugin.json` in the **plugin root**. OpenClaw reads it to validate configuration **without executing plugin code**. A missing or invalid manifest blocks config validation and is treated as a plugin error.

See [Plugins](/tools/plugin) for the full plugin system guide, and [Capability model](/plugins/architecture#public-capability-model) for the native capability model and current external-compatibility guidance.

## What this file does

`openclaw.plugin.json` is metadata OpenClaw reads **before loading your plugin code**. Everything in it must be cheap enough to inspect without booting plugin runtime.

**Use it for:**

- plugin identity, config validation, and config UI hints
- auth, onboarding, and setup metadata (alias, auto-enable, provider env vars, auth choices)
- activation hints for control-plane surfaces
- root CLI command names, descriptions, and subcommand markers (`cliCommands`)
- shorthand model-family ownership
- static capability-ownership snapshots (`contracts`)
- dashboard widget data bindings and action verbs
- static MCP servers that should exist while the plugin is enabled
- durable and regenerable state- or agent-relative backup resources
- QA runner metadata the shared [`openclaw qa`](/concepts/qa-e2e-automation) host can inspect
- channel-specific config metadata merged into catalog and validation surfaces

**Do not use it for:** registering native runtime hooks, declaring the full plugin runtime entrypoint, or npm install metadata. Those belong in your plugin code and `package.json`.

## Where each field is documented

Every manifest field is documented on this page or on one of the seven child pages below.
The anchors from the single-page version still resolve here.

### Model fields

[Manifest model fields](/plugins/manifest/models) — Manifest model catalog, shorthand family, id normalization, and pricing fields.

- <a id="modelsupport-reference"></a>[`modelSupport`](/plugins/manifest/models#modelsupport-reference)
- <a id="modelcatalog-reference"></a>[`modelCatalog`](/plugins/manifest/models#modelcatalog-reference)
- <a id="modelidnormalization-reference"></a>[`modelIdNormalization`](/plugins/manifest/models#modelidnormalization-reference)
- <a id="modelpricing-reference"></a>[`modelPricing`](/plugins/manifest/models#modelpricing-reference)
- <a id="openclaw-provider-index"></a>[OpenClaw Provider Index](/plugins/manifest/models#openclaw-provider-index)

### Provider fields

[Manifest provider fields](/plugins/manifest/providers) — Manifest generation, media-understanding, endpoint, and request provider metadata.

- <a id="generation-provider-metadata-reference"></a>[`imageGenerationProviderMetadata`, `videoGenerationProviderMetadata`, `musicGenerationProviderMetadata`](/plugins/manifest/providers#generation-provider-metadata-reference)
- <a id="mediaunderstandingprovidermetadata-reference"></a>[`mediaUnderstandingProviderMetadata`](/plugins/manifest/providers#mediaunderstandingprovidermetadata-reference)
- <a id="providerendpoints-reference"></a>[`providerEndpoints`](/plugins/manifest/providers#providerendpoints-reference)
- <a id="providerrequest-reference"></a>[`providerRequest`](/plugins/manifest/providers#providerrequest-reference)

### Setup and auth fields

[Manifest setup and auth fields](/plugins/manifest/setup-and-auth) — Manifest setup descriptors, auth choices, conversation discovery, and config UI hints.

- <a id="native-conversation-discovery"></a>[`setup.nativeSessionCatalog`](/plugins/manifest/setup-and-auth#native-conversation-discovery)
- <a id="providerauthchoices-reference"></a>[`providerAuthChoices`](/plugins/manifest/setup-and-auth#providerauthchoices-reference)
- <a id="setup-reference"></a>[`setup`, `providerUsageAuthEnvVars`](/plugins/manifest/setup-and-auth#setup-reference)
- <a id="setup.providers-reference"></a><a id="setup-providers-reference"></a>[`setup.providers`](/plugins/manifest/setup-and-auth#setup-providers-reference)
- <a id="setup-fields"></a>[`setup` field table](/plugins/manifest/setup-and-auth#setup-fields)
- [`configGroups`](/plugins/manifest/setup-and-auth#configgroups-reference)
- <a id="uihints-reference"></a>[`uiHints`](/plugins/manifest/setup-and-auth#uihints-reference)

### Capability fields

[Manifest capability fields](/plugins/manifest/capabilities) — Manifest capability ownership, tool availability metadata, and activation planning.

- <a id="contracts-reference"></a>[`contracts`](/plugins/manifest/capabilities#contracts-reference)
- [`decisionModels`](/plugins/manifest/capabilities#decision-models-reference)
- <a id="tool-metadata-reference"></a>[`toolMetadata`](/plugins/manifest/capabilities#tool-metadata-reference)
- <a id="activation-reference"></a>[`activation`](/plugins/manifest/capabilities#activation-reference)

### Host surface fields

[Manifest host surface fields](/plugins/manifest/surfaces) — Manifest fields for icons, CLI, MCP, Control UI, dashboard, QA, channel, and backup surfaces.

- <a id="plugin-icon"></a>[Plugin icon, `doctorContract`, `doctorHealthChecks`, `sessionRouteStateOwners`](/plugins/manifest/surfaces#plugin-icon)
- <a id="transcript-sources-reference"></a>[`transcriptSources`](/plugins/manifest/surfaces#transcript-sources-reference)
- <a id="backupresources-reference"></a>[`backupResources`](/plugins/manifest/surfaces#backupresources-reference)
- <a id="mcp-server-reference"></a>[`mcpServers`](/plugins/manifest/surfaces#mcp-server-reference)
- [`uiCapabilities`](/plugins/manifest/surfaces#ui-capabilities)
- <a id="controlui-reference"></a>[`controlUi`](/plugins/manifest/surfaces#controlui-reference)
- [`themes`](/plugins/manifest/surfaces#themes)
- <a id="dashboard-reference"></a>[`dashboard`](/plugins/manifest/surfaces#dashboard-reference)
- <a id="catalog-reference"></a>[`catalog`](/plugins/manifest/surfaces#catalog-reference)
- <a id="clicommands-reference"></a>[`cliCommands`](/plugins/manifest/surfaces#clicommands-reference)
- <a id="commandaliases-reference"></a>[`commandAliases`](/plugins/manifest/surfaces#commandaliases-reference)
- <a id="qarunners-reference"></a>[`qaRunners`](/plugins/manifest/surfaces#qarunners-reference)
- <a id="channelconfigs-reference"></a>[`channelConfigs`](/plugins/manifest/surfaces#channelconfigs-reference)
- [`channelAccountKeyPolicies`](/plugins/manifest/surfaces#channelaccountkeypolicies-reference)
- <a id="replacing-another-channel-plugin"></a>[`channelConfigs.<id>.preferOver`](/plugins/manifest/surfaces#replacing-another-channel-plugin)

### Config and secret fields

[Manifest config and secret fields](/plugins/manifest/config-and-secrets) — Manifest dangerous-flag, SecretRef migration, and secret provider preset metadata.

- <a id="configcontracts-reference"></a>[`configContracts`](/plugins/manifest/config-and-secrets#configcontracts-reference)
- <a id="secretproviderintegrations-reference"></a>[`secretProviderIntegrations`](/plugins/manifest/config-and-secrets#secretproviderintegrations-reference)

### Manifest and package.json fields

[Manifest versus package.json](/plugins/manifest/package-json) — Which pre-runtime metadata lives in package.json, and which duplicate plugin id wins.

- <a id="manifest-versus-package.json"></a><a id="manifest-versus-package-json"></a>[Manifest versus `package.json`](/plugins/manifest/package-json#manifest-versus-package-json)
- <a id="package.json-fields-that-affect-discovery"></a><a id="package-json-fields-that-affect-discovery"></a>[`package.json#openclaw` fields](/plugins/manifest/package-json#package-json-fields-that-affect-discovery)
- <a id="discovery-precedence-(duplicate-plugin-ids)"></a><a id="discovery-precedence-duplicate-plugin-ids"></a>[Discovery precedence](/plugins/manifest/package-json#discovery-precedence-duplicate-plugin-ids)

## Minimal example

```json
{
  "id": "voice-call",
  "configSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {}
  }
}
```

## Rich example

```json
{
  "id": "openrouter",
  "name": "OpenRouter",
  "description": "OpenRouter provider plugin",
  "version": "1.0.0",
  "providers": ["openrouter"],
  "providerNames": {
    "openrouter": "OpenRouter"
  },
  "modelSupport": {
    "modelPrefixes": ["router-"]
  },
  "modelIdNormalization": {
    "providers": {
      "openrouter": {
        "prefixWhenBare": "openrouter"
      }
    }
  },
  "providerEndpoints": [
    {
      "endpointClass": "openrouter",
      "hostSuffixes": ["openrouter.ai"]
    }
  ],
  "providerRequest": {
    "providers": {
      "openrouter": {
        "family": "openrouter"
      }
    }
  },
  "cliBackends": ["openrouter-cli"],
  "syntheticAuthRefs": ["openrouter-cli"],
  "setup": {
    "providers": [
      {
        "id": "openrouter",
        "envVars": ["OPENROUTER_API_KEY"]
      }
    ]
  },
  "providerAuthAliases": {
    "openrouter-coding": "openrouter"
  },
  "providerAuthChoices": [
    {
      "provider": "openrouter",
      "method": "api-key",
      "choiceId": "openrouter-api-key",
      "choiceLabel": "OpenRouter API key",
      "groupId": "openrouter",
      "groupLabel": "OpenRouter",
      "optionKey": "openrouterApiKey",
      "cliFlag": "--openrouter-api-key",
      "cliOption": "--openrouter-api-key <key>",
      "cliDescription": "OpenRouter API key",
      "onboardingScopes": ["text-inference"]
    }
  ],
  "uiHints": {
    "apiKey": {
      "label": "API key",
      "placeholder": "sk-or-v1-...",
      "sensitive": true
    }
  },
  "configSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "apiKey": {
        "type": "string"
      }
    }
  }
}
```

## Generation overlap

`generationOverlap: true` opts a native plugin into replacement while previously
admitted turns finish on its old generation. Omitted or `false` preserves serialized
replacement. Other value types are rejected. Both the predecessor and successor
must opt in; the Gateway also checks their registered resource surfaces.
If both `generationOverlap` and `reload.turnHandover` are declared, overlap takes
precedence: admitted turns keep their old generation, and any serialized
replacement waits for them to finish.

Declare this only when registration, service startup, runtime state, and cleanup
are independent for each generation. A successor must not overwrite a shared
module singleton, close its predecessor's resources, or take an exclusive
listener, port, or subscription that the predecessor still needs. If successor
preparation fails, cleaning up that successor must leave the predecessor usable.
Shared persistent data must remain compatible across both generations, and its
writer coordination must span separately loaded module copies. Timers and
watchers belong to their service or instance cleanup owner, which must stop and
join them during retirement.
An opted-in service must meet the same generation ownership contract. Channel
replacement remains serialized, as do other exclusive resource surfaces.

For eligible replacements, new work selects the successor once it is published.
Already admitted turns retain their original tools, hooks, and end hooks until
they finish. The predecessor's services and registration cleanup retire after
its last admitted holder releases. The declaration does not bypass current
credentials, approvals, or external-effect authorization. See
[Plugin lifecycle and cleanup](/plugins/sdk-runtime#plugin-lifecycle-and-cleanup).

## Top-level field reference

| Field                                | Required | Type                         | What it means                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------ | -------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                                 | Yes      | `string`                     | Primary plugin id. This is the id used in `plugins.entries.<id>`. Exception: a package whose `package.json` declares multiple plugin entries registers each entry as `<id>/<entry-basename>` (for example `pack/one`), and that entry-scoped id is the `plugins.entries` key for that entry. Entry basenames must be unique within the package; colliding basenames are rejected at discovery. |
| `configSchema`                       | Yes      | `object`                     | Inline JSON Schema for this plugin's config.                                                                                                                                                                                                                                                                                                                                                   |
| `requiresPlugins`                    | No       | `string[]`                   | Plugin ids that must also be installed for this plugin to have an effect. Discovery keeps the plugin loadable but warns when any required plugin is missing.                                                                                                                                                                                                                                   |
| `generationOverlap`                  | No       | `boolean`                    | Explicit author opt-in for independently owned plugin generations to overlap during replacement. Defaults to serialized replacement; see [Generation overlap](#generation-overlap).                                                                                                                                                                                                            |
| `memoryBackends`                     | No       | `boolean`                    | Memory slot owner opt-in: while this plugin owns `plugins.slots.memory`, every other enabled memory plugin loads as a passive backend it can open. See [Memory backends](/plugins/sdk-overview/memory-and-context#memory-backends).                                                                                                                                                            |
| `enabledByDefault`                   | No       | `true`                       | Marks a bundled plugin as enabled by default. Omit it, or set any non-`true` value, to leave the plugin disabled by default.                                                                                                                                                                                                                                                                   |
| `enabledByDefaultOnPlatforms`        | No       | `string[]`                   | Marks a bundled plugin as enabled by default only on the listed Node.js platforms, for example `["darwin"]`. Explicit config still wins.                                                                                                                                                                                                                                                       |
| `legacyPluginIds`                    | No       | `string[]`                   | Legacy ids that normalize to this primary plugin id.                                                                                                                                                                                                                                                                                                                                           |
| `autoEnableWhenConfiguredProviders`  | No       | `string[]`                   | Provider ids that should auto-enable this plugin when auth, config, or model refs mention them.                                                                                                                                                                                                                                                                                                |
| `kind`                               | No       | `PluginKind \| PluginKind[]` | Declares one or more exclusive plugin kinds (`"memory"`, `"context-engine"`) used by [`plugins.slots.*`](/gateway/configuration-reference#plugins). A plugin that owns both slots declares both kinds in one array.                                                                                                                                                                            |
| `channels`                           | No       | `string[]`                   | Channel ids owned by this plugin. Used for discovery and config validation.                                                                                                                                                                                                                                                                                                                    |
| `providers`                          | No       | `string[]`                   | Provider ids owned by this plugin.                                                                                                                                                                                                                                                                                                                                                             |
| `providerNames`                      | No       | `Record<string, string>`     | Display name per provider id this manifest declares, as a person would recognise it (`"openrouter": "OpenRouter"`). Error messages and model pickers show it instead of the id. Every bundled provider must have one; `models.providers.<id>.name` in config overrides it.                                                                                                                     |
| `providerCatalogEntry`               | No       | `string`                     | Lightweight provider-catalog module path, relative to the plugin root, for manifest-scoped provider catalog metadata that can be loaded without activating the full plugin runtime.                                                                                                                                                                                                            |
| `capabilityCatalogEntry`             | No       | `string`                     | Lightweight module of typed speech, realtime transcription, and realtime voice provider descriptors, relative to the plugin root. See [Capability catalogs](#capability-catalogs).                                                                                                                                                                                                             |
| `modelSupport`                       | No       | `object`                     | Manifest-owned shorthand model-family metadata used to auto-load the plugin before runtime.                                                                                                                                                                                                                                                                                                    |
| `modelCatalog`                       | No       | `object`                     | Declarative model catalog metadata for providers owned by this plugin. This is the control-plane contract for future read-only listing, onboarding, model pickers, aliases, and suppression without loading plugin runtime.                                                                                                                                                                    |
| `modelPricing`                       | No       | `object`                     | Provider-owned hosted-pricing publication policy. Use it to opt local/self-hosted providers out of published pricing or map provider refs to supported public pricing catalogs without hardcoding provider ids in core.                                                                                                                                                                        |
| `modelIdNormalization`               | No       | `object`                     | Provider-owned model-id alias/prefix cleanup that must run before provider runtime loads.                                                                                                                                                                                                                                                                                                      |
| `providerEndpoints`                  | No       | `object[]`                   | Manifest-owned endpoint host/baseUrl metadata for provider routes that core must classify before provider runtime loads.                                                                                                                                                                                                                                                                       |
| `managesOwnAvailability`             | No       | `boolean`                    | Declares that this plugin's providers manage their own rate-limit and overload recovery. Only transient capacity cooldowns are bypassed; authentication, billing, and subscription blocks remain enforced. Read from metadata before plugin runtime loads.                                                                                                                                     |
| `reload`                             | No       | `object`                     | `{ "turnHandover": true }` lets a reload hand running agent turns to the new plugin version at their next model step instead of waiting for them to finish. Declare it only when the plugin keeps no in-memory state a later call in the same turn depends on. See [Reload-safe plugins](/plugins/sdk-runtime#reload-safe-plugins).                                                            |
| `providerRequest`                    | No       | `object`                     | Cheap provider-family and request-compatibility metadata used by generic request policy before provider runtime loads.                                                                                                                                                                                                                                                                         |
| `secretProviderIntegrations`         | No       | `Record<string, object>`     | Declarative [SecretRef](/gateway/secrets) exec provider presets that setup or install surfaces can offer without hardcoding provider-specific integrations in core.                                                                                                                                                                                                                            |
| `cliBackends`                        | No       | `string[]`                   | CLI inference backend ids owned by this plugin. Used for startup auto-activation from explicit config refs.                                                                                                                                                                                                                                                                                    |
| `syntheticAuthRefs`                  | No       | `string[]`                   | Provider or CLI backend refs whose plugin-owned synthetic auth hook should be checked during cold model discovery before runtime loads.                                                                                                                                                                                                                                                        |
| `nonSecretAuthMarkers`               | No       | `string[]`                   | Bundled-plugin-owned placeholder API key values that represent non-secret local, OAuth, or ambient credential state.                                                                                                                                                                                                                                                                           |
| `commandAliases`                     | No       | `object[]`                   | Command names owned by this plugin that should produce plugin-aware config and CLI diagnostics before runtime loads.                                                                                                                                                                                                                                                                           |
| `cliCommands`                        | No       | `object[]`                   | Root CLI commands shown in `openclaw --help` before plugin code loads. Each row requires `name`, `description`, and `hasSubcommands`.                                                                                                                                                                                                                                                          |
| `providerUsageAuthEnvVars`           | No       | `Record<string, string[]>`   | Usage/billing-only provider credentials. OpenClaw uses these names for usage discovery and secret scrubbing but never for inference auth.                                                                                                                                                                                                                                                      |
| `providerAuthAliases`                | No       | `Record<string, AuthAlias>`  | Provider ids that reuse another provider for auth lookup. A `baseUrls` condition applies only when that provider's configured endpoint matches; stored credentials retain their provider identity.                                                                                                                                                                                             |
| `providerAuthChoices`                | No       | `object[]`                   | Cheap auth-choice metadata for onboarding pickers, preferred-provider resolution, and simple CLI flag wiring.                                                                                                                                                                                                                                                                                  |
| `activation`                         | No       | `object`                     | Cheap activation planner metadata for startup, provider, command, channel, route, and capability-triggered loading. Metadata only; plugin runtime still owns actual behavior.                                                                                                                                                                                                                  |
| `backupResources`                    | No       | `object[]`                   | Manifest-owned durable or regenerable state- or agent-relative backup resources. Ordinary resources require an effectively activated, loadable plugin; declared database resources also cover retained disabled-plugin stores. No plugin runtime executes. See [backupResources reference](/plugins/manifest/surfaces#backupresources-reference).                                              |
| `setup`                              | No       | `object`                     | Cheap setup/onboarding descriptors that discovery and setup surfaces can inspect without loading plugin runtime.                                                                                                                                                                                                                                                                               |
| `doctorContract`                     | No       | `object`                     | Declares which dynamic doctor-contract surfaces the plugin artifact exports so doctor loads only relevant modules.                                                                                                                                                                                                                                                                             |
| `doctorHealthChecks`                 | No       | `boolean`                    | Declares health-check registration in the selected plugin's public API. Read by the Codex doctor health API.                                                                                                                                                                                                                                                                                   |
| `sessionRouteStateOwners`            | No       | `object[]`                   | Static session-route ownership for doctor cleanup. Each entry declares an `id`, `label`, and optional `providerIds`, `runtimeIds`, `cliSessionKeys`, and `authProfilePrefixes`.                                                                                                                                                                                                                |
| `qaRunners`                          | No       | `object[]`                   | Cheap QA runner descriptors used by the shared `openclaw qa` host before plugin runtime loads.                                                                                                                                                                                                                                                                                                 |
| `uiCapabilities`                     | No       | `string[]`                   | Static UI contribution kinds displayed in the plugin’s Capabilities section without activation. Omission means unspecified; `[]` declares none. See [UI capabilities](/plugins/manifest/surfaces#ui-capabilities).                                                                                                                                                                             |
| `dashboard`                          | No       | `object`                     | Dashboard widget data bindings and action verbs. Each entry is validated against a Gateway method registered by this plugin with the required read or write scope. See [dashboard reference](/plugins/manifest/surfaces#dashboard-reference).                                                                                                                                                  |
| `mcpServers`                         | No       | `Record<string, object>`     | Static MCP server definitions contributed while this plugin is enabled. Relative command arguments and working directories resolve from the plugin root. Operator `mcp.servers` entries override or disable definitions with the same name. See [MCP server reference](/plugins/manifest/surfaces#mcp-server-reference).                                                                       |
| `themes`                             | No       | `object[]`                   | Static theme IDs, names, descriptions, and plugin-relative JSON sources. Enabled plugins contribute to the shared settings and agent theme catalog; plugin reload refreshes palette edits without a Gateway restart. See [Themes](/plugins/manifest/surfaces#themes).                                                                                                                          |
| `contracts`                          | No       | `object`                     | Static capability ownership snapshot for external auth hooks, embeddings, speech, realtime transcription, realtime voice, media-understanding, image/video/music generation, web fetch, web search, worker providers, document/web-content extraction, and tool ownership.                                                                                                                     |
| `transcriptSources`                  | No       | `Record<string, object>`     | Static transcript source names and auto-start locator requirements for IDs declared in `contracts.transcriptSourceProviders`. See [Transcript sources reference](/plugins/manifest/surfaces#transcript-sources-reference).                                                                                                                                                                     |
| `configContracts`                    | No       | `object`                     | Manifest-owned config behavior consumed by generic core helpers: dangerous-flag detection, SecretRef migration targets, and legacy config-path narrowing. See [configContracts reference](/plugins/manifest/config-and-secrets#configcontracts-reference).                                                                                                                                     |
| `mediaUnderstandingProviderMetadata` | No       | `Record<string, object>`     | Cheap media-understanding defaults for provider ids declared in `contracts.mediaUnderstandingProviders`.                                                                                                                                                                                                                                                                                       |
| `imageGenerationProviderMetadata`    | No       | `Record<string, object>`     | Cheap image-generation auth metadata for provider ids declared in `contracts.imageGenerationProviders`, including provider-owned auth aliases and base-url guards.                                                                                                                                                                                                                             |
| `videoGenerationProviderMetadata`    | No       | `Record<string, object>`     | Cheap video-generation auth metadata for provider ids declared in `contracts.videoGenerationProviders`, including provider-owned auth aliases and base-url guards.                                                                                                                                                                                                                             |
| `musicGenerationProviderMetadata`    | No       | `Record<string, object>`     | Cheap music-generation auth metadata for provider ids declared in `contracts.musicGenerationProviders`, including provider-owned auth aliases and base-url guards.                                                                                                                                                                                                                             |
| `toolMetadata`                       | No       | `Record<string, object>`     | Cheap availability metadata for plugin-owned tools declared in `contracts.tools`. Use it when a tool should not load runtime unless config, env, or auth evidence exists.                                                                                                                                                                                                                      |
| `channelConfigs`                     | No       | `Record<string, object>`     | Manifest-owned channel config metadata merged into discovery and validation surfaces before runtime loads.                                                                                                                                                                                                                                                                                     |
| `channelAccountKeyPolicies`          | No       | `Record<string, object>`     | Stored account-key selection rules for declared channels. See [account-key policies](/plugins/manifest/surfaces#channelaccountkeypolicies-reference).                                                                                                                                                                                                                                          |
| `skills`                             | No       | `string[]`                   | Skill directories to load, relative to the plugin root.                                                                                                                                                                                                                                                                                                                                        |
| `agentSkillsDir`                     | No       | `string`                     | One folder name for learned skills that each agent keeps under its own state folder. Skill loading reads it while the plugin is enabled, ranked between bundled and managed skills, without loading the plugin.                                                                                                                                                                                |
| `name`                               | No       | `string`                     | Human-readable plugin name.                                                                                                                                                                                                                                                                                                                                                                    |
| `description`                        | No       | `string`                     | Short summary shown in plugin surfaces.                                                                                                                                                                                                                                                                                                                                                        |
| `catalog`                            | No       | `object`                     | Optional presentation hints for plugin catalog surfaces. This metadata does not install, enable, or grant trust to a plugin.                                                                                                                                                                                                                                                                   |
| `recommendedPrompts`                 | No       | `string[]`                   | Up to three author-written starter prompts, read without executing plugin code. See [Recommended prompts](#recommended-prompts).                                                                                                                                                                                                                                                               |
| `recipes`                            | No       | `object[]`                   | Static recipes other plugins discover without executing this plugin's code. See [Recipes](#recipes).                                                                                                                                                                                                                                                                                           |
| `categories`                         | No       | `string[]`                   | One to three controlled catalog category slugs, ordered with the primary category first. Bundled plugins must declare exactly one active category.                                                                                                                                                                                                                                             |
| `version`                            | No       | `string`                     | Informational plugin version.                                                                                                                                                                                                                                                                                                                                                                  |
| `configGroups`                       | No       | `object[]`                   | Author-defined Settings sections with unique ids, titles, optional integer order, and immediate config property names. See [configGroups](/plugins/manifest/setup-and-auth#configgroups-reference).                                                                                                                                                                                            |
| `uiHints`                            | No       | `Record<string, object>`     | UI labels, placeholders, and sensitivity hints for config fields.                                                                                                                                                                                                                                                                                                                              |

An `AuthAlias` is either a provider id string or an object with `provider` and
`baseUrls`. An object alias applies only to the configured model-provider
endpoint after trimming whitespace and trailing slashes. It does not rename
stored credential providers or contribute a new setup provider. Existing profile
order, explicit bindings, and plugin trust checks still apply.

## Recommended prompts

`recommendedPrompts` is optional, author-written presentation metadata for starter
prompts. Native plugins, including third-party plugins, declare it at the top level:

```json
{
  "id": "weekly-planner",
  "configSchema": { "type": "object", "additionalProperties": false },
  "recommendedPrompts": [
    "Help me plan my week around my priorities.",
    "Compare the options for my next project."
  ]
}
```

- Declare at most **three** non-empty strings, each at most **128 Unicode code
  points** after whitespace normalization. Omit the field or use `[]` when there
  are no useful recommendations.
- Write the actual user request, not a button label. Do not include a plugin
  mention in the authored text; the host owns plugin selection and mention context.
- OpenClaw trims outer whitespace and collapses internal whitespace, including
  line breaks, to single spaces. Ordering and the complete normalized text are
  preserved; overlong prompts are rejected, never truncated. Clients must display
  the same normalized text they insert.
- Invalid optional declarations are ignored as a whole, with a native manifest
  warning, rather than partially shown or used to block plugin loading.
- These strings do not install, enable, execute, or grant trust to a plugin.
  Catalog, inspection, and local discovery detail can read them without loading
  the plugin runtime.

On upgrade, previously accepted declarations with a prompt longer than 128 normalized
Unicode code points are ignored as a whole; the plugin still loads. Shorten those
prompts to restore recommendations. Existing internal whitespace is now collapsed
to single spaces, including line breaks.

The Gateway also understands `recommendedPrompts` in a registry's selected-version
`pluginManifestSummary`. Pre-install availability depends on the registry actually
publishing that field; a registry summary that omits it cannot supply recommendations.
See [Plugin bundles](/plugins/bundles#recommended-prompts) for Codex-compatible input.

The Control UI shows these prompts in an artwork panel on the plugin detail page.
The shared artwork follows the user’s primary theme color while preserving its neutral
background and raster texture. Plugins without recommendations retain their existing layout. Choosing a prompt
uses the existing install or enable flow, including any required capability review,
then opens a new chat with the plugin mention and the displayed text in the editable
composer. It never sends automatically. Installation progress and failures stay on
the plugin page, and existing chat drafts are preserved. A successful installation
can open the draft even if credentials or configuration still need attention; prompt
selection does not add a separate authentication-readiness gate.

On supported macOS desktop releases, ClawHub can open the same flow with
`openclaw://plugins/try?name=<package>&example=<digest>`. The digest is the lowercase
hex SHA-256 of the UTF-8 bytes of the normalized example as published, not its
position in the list. If the current catalog no longer contains that example,
OpenClaw only opens the plugin page. Existing `openclaw://plugins/install` links
still open the plugin page without selecting an example.

## Recipes

`recipes` lets a plugin offer small static recipes that other plugins and
clients can discover. Each consumer owns one `kind` and reads only the recipes
of that kind; [Knowledge scribes](/plugins/knowledge/scribes#scribes-from-other-plugins)
use `knowledge.scribe`.

```json
{
  "id": "gbrain-scribe",
  "name": "Learn from GBrain",
  "configSchema": { "type": "object", "additionalProperties": false },
  "recipes": [
    {
      "kind": "knowledge.scribe",
      "version": 1,
      "id": "gbrain",
      "spec": { "title": "Learn from GBrain", "skill": "knowledge-gbrain-ingest" }
    }
  ]
}
```

- `kind` is a dotted lowercase name owned by the consumer, such as
  `knowledge.scribe`. `version` is a positive integer; a consumer reads the
  versions it knows and ignores the rest.
- `id` is lowercase letters, digits and dashes, at most 64 characters, unique
  per kind within the plugin.
- `spec` is a JSON object of at most 16,384 characters. OpenClaw never reads
  it; the consumer validates it.
- A plugin declares at most 16 recipes. An invalid declaration is ignored as a
  whole, with a manifest warning, and the plugin still loads.

Discovery reads the published plugin metadata with the same activation rules
as plugin skills: a plugin that is disabled, denied, or not selected for its
memory slot offers nothing. A recipe of an enabled plugin is listed even when
its runtime failed to load. Clients with `operator.read` call
[`plugins.recipes`](/gateway/protocol/operator-methods) with a `kind`, and
native plugins call `api.runtime.plugins.listRecipes(kind)`; both return the
same frozen list of `{ pluginId, pluginName, kind, version, id, spec }`.

A recipe is data. Discovering one never runs the offering plugin's code and
grants no access to its config, state, or tools; a consumer that acts on a
recipe does so through its own permissions.

## Catalog categories

Choose the one category that best describes why someone would install the plugin.
Use its main user purpose, not every tool, provider, or runtime capability it exposes.
For example, an agent execution backend belongs in `agent-runtimes`, document extraction
belongs in `documents-files`, and a messaging adapter belongs in `channels` even when
it also provides workspace tools.

Bundled OpenClaw plugins declare exactly one active category. New ClawHub publications
also accept exactly one declared category, using the same array shape, or omit the
field for ClawHub to generate a category.

OpenClaw catalog browsing also derives Media membership from an enabled, locally known plugin’s
`imageGenerationProviders`, `videoGenerationProviders`, or `musicGenerationProviders`
contracts. This lets a Models plugin remain discoverable under Media without adding
a second purpose category to its manifest. The Gateway carries these display-only
memberships as `capabilityCategories`, separately from the declared `categories`,
and combines them when joining local entries with hosted catalog cards. The same
join applies on later pages; category ranks, identities, and the hosted cursor remain
with their existing owners. Remote-only entries without local manifest facts retain
the registry’s categories. Speech or transcription alone does not add Media membership.

Disabled plugins keep only their declared categories. These memberships do not
install or enable a plugin, grant permissions, or change provider selection.

OpenClaw's manifest reader continues to accept one to three unique, ordered categories
so previously installed and published packages remain readable. When reading older
multiple-category declarations, the first remains primary and all remain searchable.
The stricter new-publication rule does not invalidate an installed plugin's manifest.

The active categories below are listed in browse order:

| Slug                  | Use for                                                                                                                                                                                                                                     |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `channels`            | Human-agent messaging transports and channel adapters. Choose this when the main purpose is letting people talk to the agent through a messaging service, even if the adapter also exposes workspace tools.                                 |
| `models`              | General model providers, inference backends, and model routing. Agent execution engines belong in Agent runtimes; specialized speech or media generators belong in Voice or Media when that is their main purpose.                          |
| `agent-runtimes`      | Agent execution engines and backends that run model/tool loops and manage native sessions, including Codex, ACP, and Copilot runtimes. Context assembly belongs in Context; coordinating work across agents belongs in Agent orchestration. |
| `memory`              | Durable agent memory, embeddings, and retrieval across conversations. Building or compacting the active conversation context belongs in Context.                                                                                            |
| `context`             | Building, selecting, compacting, or managing the active conversation context. Durable memory belongs in Memory; an engine that runs the agent and owns its native sessions belongs in Agent runtimes.                                       |
| `voice`               | Speech synthesis, transcription, voice calls, and spoken interaction. Music and general media creation or analysis belong in Media.                                                                                                         |
| `web`                 | General web search, crawling, and fetching web pages. A tool whose main purpose is a specific research or business workflow belongs in that workflow's category.                                                                            |
| `computer-use`        | Interactive desktop and browser navigation, clicking, typing, and screenshots. Hosting execution environments belongs in Infrastructure; web search and crawling belong in Web.                                                             |
| `media`               | Creating, transforming, or understanding images, video, music, and other media. Spoken interaction and transcription belong in Voice.                                                                                                       |
| `security`            | Protecting access and enforcing trust through authentication, authorization, credential controls, security auditing, or policy. Authentication incidental to another purpose does not belong here.                                          |
| `integrations`        | General-purpose integrations, API bridges, and service integration platforms without a more specific user purpose. An integration for a particular workflow belongs in that workflow's category; exposing tools or MCP is not enough.       |
| `developer-tools`     | Writing, reviewing, testing, and debugging software, development environments, and coding workflows. Plugins whose main purpose is providing the agent execution engine belong in Agent runtimes.                                           |
| `infrastructure`      | Deploying, hosting, monitoring, and operating systems, networks, services, and execution environments. Engines that run the agent loop belong in Agent runtimes; coordinating agents belongs in Agent orchestration.                        |
| `documents-files`     | Reading, creating, extracting, transferring, and managing documents and files. Software code review belongs in Developer tools; task and project management belongs in Productivity.                                                        |
| `inbox-collaboration` | Managing email, inboxes, team communication, and collaborative workspaces. Providing a transport for people to talk to the agent belongs in Channels.                                                                                       |
| `productivity`        | Managing tasks, notes, projects, plans, and personal or team work. Appointments and availability belong in Scheduling; document processing belongs in Documents & files.                                                                    |
| `scheduling`          | Calendars, appointments, availability, and booking. Technical job scheduling belongs with the workflow it supports, or Infrastructure for general system scheduling.                                                                        |
| `finance-payments`    | Payments, billing, accounting, banking, trading, and financial workflows. General business reporting belongs in Data & analytics.                                                                                                           |
| `sales-marketing`     | Customer relationships, sales, customer support, outreach, campaigns, and marketing operations. General email or chat management belongs in Inbox & collaboration.                                                                          |
| `data-analytics`      | Querying databases, processing datasets, analysis, reporting, and business intelligence. Agent memory storage belongs in Memory; operational telemetry belongs in Infrastructure.                                                           |
| `agent-orchestration` | Coordinating agents, delegating work, and running multi-step agent workflows. Engines and backends that execute the agent loop and manage its native sessions belong in Agent runtimes.                                                     |
| `research`            | Investigating topics, evaluating sources, working with scientific literature, and synthesizing evidence. General web search and page fetching belong in Web; interactive browser control belongs in Computer use.                           |
| `other`               | Use only when the plugin's main purpose does not fit another category or the available evidence is insufficient. Do not use this just because a plugin has several capabilities.                                                            |

Legacy `tools`, `runtime`, and `gateway` declarations remain valid so existing
packages keep loading. They are retired from the active browse taxonomy. Choose
active categories for new declarations; legacy values are not automatically
translated into a different category.

Omission remains valid for external plugin compatibility. When an external catalog supplies a
derived fallback, an explicit package declaration takes precedence. Bundled OpenClaw plugins must
declare exactly one active category.

## JSON Schema requirements

- **Every plugin must ship a JSON Schema**, even if it accepts no config.
- An empty schema is acceptable (for example, `{ "type": "object", "additionalProperties": false }`).
- Config is validated against the manifest schema at config read/write time and before the plugin loads.
- Local `$ref` JSON Pointer fragments support URI percent-encoding, including encoded `/` separators. Fragments are decoded once before resolving pointer tokens; use `~1` for a slash within a key and `~0` for a tilde.
- When extending or forking a bundled plugin with new config keys, update that plugin's `openclaw.plugin.json` `configSchema` at the same time. Bundled plugin schemas are strict, so adding `plugins.entries.<id>.config.myNewKey` in user config without adding `myNewKey` to `configSchema.properties` will be rejected before the plugin runtime loads.

Example schema extension:

```json
{
  "configSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "myNewKey": {
        "type": "string"
      }
    }
  }
}
```

## Retained state checks

A source plugin may expose a lightweight `state-retention-api.ts` alongside its
Doctor contract. The core package retains this artifact separately when it
externalizes the plugin runtime. It exports `packageName` and `stateMigrations`,
using the same `defineRetiredPluginStateMigration` objects as Doctor. Checks only
inspect source presence; they must not decode, mutate, or migrate state.

Before replacing the Gateway, candidate update admission runs matching checks
for selected official installed owners and bundled owners. The package name and
migration ID must match the selected owner's manifest declaration. External
shadows and disabled installed owners retain their own contracts. Disabling
bundled runtimes does not disable these host-retained checks or activate plugins.
Admission reads checks only from the staged candidate package, independently of
runtime registry and bundle-directory overrides. Inspection failures produce a refusal verdict so published updaters preserve the
running Gateway and original files instead of falling back to older admission.

## Validation behavior

### Capability catalogs

`capabilityCatalogEntry` declares a lightweight module relative to the selected
plugin root, for example `"./capability-catalog.ts"`. It exports actual speech,
realtime transcription, or realtime voice provider descriptors without importing
the full plugin entry. See the [typed SDK contract](/plugins/sdk-subpaths#capability-catalog-entry).

Each supplied family is authoritative, including an empty array. An omitted
family, or a plugin without this declaration, retains the existing `register()`
discovery contract for installed plugins. A malformed, missing, or broken declared
entry fails with a repair diagnostic; it does not fall through to full registration.
Already registered runtime providers remain authoritative, including live broker
and readiness closures.

The entry uses the same plugin-root boundary checks, installed-owner precedence,
prepared metadata generation, and source/built artifact policy as other plugin
surfaces. Repository builds include declared entries and rewrite emitted manifest
paths to the corresponding JavaScript artifacts. Plugin reload owns invalidation;
catalog requests do not poll files for changes.

### Cloud worker profile suggestions

`contracts.workerProfileSuggestions` lists worker provider IDs whose plugin exposes
`worker-profile-api.ts` (or its built JavaScript artifact). The artifact exports
`discoverWorkerProfile`, typed as `WorkerProfileSuggestionDiscovery` from
`openclaw/plugin-sdk/plugin-entry`. It returns a proposed config entry or `undefined`.

When no cloud profiles exist, the Gateway loads only this declared setup surface,
even when the plugin declares `activation.onStartup: false`. Plugin disablement,
allowlists, and deny lists still apply. The artifact must stay lightweight, reuse
plugin lifecycle caches, and avoid importing the full plugin entry. Discovery may
inspect local CLI configuration and machine catalogs; it must not allocate machines
or modify configuration. The explicit `refresh` option rechecks discovery when an
administrator adopts the suggestion.

Suggestions are not runtime profiles. The Gateway saves an adopted suggestion
through its config owner before normal placement can use it. Existing profiles
suppress suggestions. Discovery describes configured inputs, not live provider health;
normal allocation retains its authentication and provisioning checks.

### Configuration validation

- Settings validation matches manifest IDs case-insensitively. Errors and schema defaults use the authored settings entry rather than creating a second entry with different casing.
- Required-field errors identify every missing field after schema defaults are applied. For dependencies on multiple fields, the error reports the dependency condition without claiming that fields already present are missing.
- Cached schemas validate every config value independently, including `unevaluatedProperties` and `unevaluatedItems` constraints. Node/Bun and JIT standalone hosts compile dynamic schemas; AOT standalone hosts use cached schema evaluation without generating JavaScript.
- Config format checks are local to the manifest schema: `uri` requires an absolute URL, standard descriptive formats such as `email` remain annotations, and custom registered formats are captured when the schema is prepared. They do not change format validation in other plugins or tools.
- Unknown `channels.*` keys are **errors**, unless the channel id is declared by a plugin manifest. If the same id also appears in `plugins.allow`, `plugins.entries`, or `plugins.installs` (a plugin that is referenced but not currently discoverable), OpenClaw downgrades this to a **warning** instead. An exact `{ enabled: false }` channel entry is also warning-only. Doctor preserves it when no stale-plugin evidence exists; matching evidence still permits stale-config cleanup. Unknown active entries and disabled entries with additional settings remain errors without stale-plugin evidence.
- `plugins.entries.<id>`, `plugins.allow`, and `plugins.deny` referencing unknown plugin ids are **warnings** ("stale config entry ignored"), not errors, so upgrades and removed/renamed plugins do not block gateway startup. An exact `{ enabled: false }` plugin entry is an intentional uninstall marker, so validation and Doctor keep it without a stale-config warning.
- `plugins.slots.memory` referencing an unknown plugin id is an **error**, except for the known `memory-lancedb` official external plugin, which warns instead.
- If a plugin is installed but has a broken or missing manifest or schema, validation fails and Doctor reports the plugin error.
- If plugin config exists but the plugin is **disabled**, the config is kept and a **warning** is surfaced in Doctor + logs.

See [Configuration reference](/gateway/configuration-reference#plugins) for the full `plugins.*` schema.

## Notes

- `contextEngineIds` optionally declares a nonempty list of registered engine IDs
  for a `kind: "context-engine"` plugin. IDs are case-sensitive, nonblank, and
  cannot be `legacy` or `none`. This metadata connects the engine selected in
  `plugins.slots.contextEngine` to its plugin before runtime loading. A single
  engine can be selected automatically during installation; multiple engines
  require an explicit choice. See [Plugin and engine IDs](/concepts/context-engine#plugin-and-engine-ids).

- The manifest is **required for native OpenClaw plugins**, including local filesystem loads. Runtime still loads the plugin module separately; the manifest is only for discovery + validation.
- Native manifests are parsed with JSON5, so comments, trailing commas, and unquoted keys are accepted as long as the final value is still an object.
- Only documented manifest fields are read by the manifest loader. Avoid custom top-level keys.
- `channels`, `providers`, `cliBackends`, and `skills` can all be omitted when a plugin does not need them.
- `providerCatalogEntry` must stay lightweight and should not import broad runtime code; use it for static provider catalog metadata or narrow discovery descriptors, not request-time execution.
  A live `catalog.run` descriptor supplies runtime discovery for its own provider ID.
  Full plugin registration still supplies any runtime or refreshable sibling providers
  that the entry does not cover; a static-only descriptor does not replace live discovery.
- Exclusive plugin kinds are selected through `plugins.slots.*`: `kind: "memory"` via `plugins.slots.memory` (default `memory-core`), `kind: "context-engine"` via `plugins.slots.contextEngine` (default `legacy`).
- Declare exclusive plugin kind in this manifest. Bundled plugins use manifest kinds without loading their runtime during enablement. Runtime-entry `OpenClawPluginDefinition.kind` was deprecated on 2026-07-25 and remains only as a compatibility fallback for older external plugins; its removal gate is 2026-10-01. See the [compatibility policy](/plugins/sdk-migration/compatibility-policy#compatibility-policy).
- Env-var metadata in `setup.providers[].envVars` is declarative only. Status, audit, cron delivery validation, and other read-only surfaces still apply plugin trust and effective activation policy before treating an env var as configured.
- For runtime wizard metadata that requires provider code, see [Provider runtime hooks](/plugins/architecture-internals#provider-runtime-hooks).
- If your plugin depends on native modules, document the build steps and any package-manager allowlist requirements (for example, pnpm `allow-build-scripts` + `pnpm rebuild <package>`).

## Related

<CardGroup cols={3}>
  <Card title="Building plugins" href="/plugins/building-plugins" icon="rocket">
    Getting started with plugins.
  </Card>
  <Card title="Plugin architecture" href="/plugins/architecture" icon="diagram-project">
    Internal architecture and capability model.
  </Card>
  <Card title="SDK overview" href="/plugins/sdk-overview" icon="book">
    Plugin SDK reference and subpath imports.
  </Card>
  <Card title="Model fields" href="/plugins/manifest/models" icon="list">
    Manifest model catalog, shorthand family, id normalization, and pricing fields.
  </Card>
  <Card title="Provider fields" href="/plugins/manifest/providers" icon="list">
    Manifest generation, media-understanding, endpoint, and request provider metadata.
  </Card>
  <Card title="Setup and auth fields" href="/plugins/manifest/setup-and-auth" icon="list">
    Manifest setup descriptors, auth choices, conversation discovery, and config UI hints.
  </Card>
  <Card title="Capability fields" href="/plugins/manifest/capabilities" icon="list">
    Manifest capability ownership, tool availability metadata, and activation planning.
  </Card>
  <Card title="Host surface fields" href="/plugins/manifest/surfaces" icon="list">
    Manifest fields for icons, CLI, MCP, Control UI, dashboard, QA, channel, and backup surfaces.
  </Card>
  <Card title="Config and secret fields" href="/plugins/manifest/config-and-secrets" icon="list">
    Manifest dangerous-flag, SecretRef migration, and secret provider preset metadata.
  </Card>
  <Card title="Manifest vs package.json" href="/plugins/manifest/package-json" icon="list">
    Which pre-runtime metadata lives in package.json, and which duplicate plugin id wins.
  </Card>
  <Card title="Plugin setup and config" href="/plugins/sdk-setup" icon="sliders">
    Packaging and config schemas that consume this manifest.
  </Card>
  <Card title="Plugin entry points" href="/plugins/sdk-entrypoints" icon="door-open">
    `definePluginEntry` and the other entry helpers a plugin's code exports.
  </Card>
  <Card title="Tool plugins" href="/plugins/tool-plugins" icon="wrench">
    Declaring `contracts.tools` for agent tools.
  </Card>
  <Card title="Manage plugins" href="/plugins/manage-plugins" icon="plug">
    Installing and enabling the plugins this manifest describes.
  </Card>
  <Card title="Backup" href="/cli/backup" icon="box-archive">
    The `backupResources` surface declared here.
  </Card>
</CardGroup>
