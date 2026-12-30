---
summary: "Plugin manifest + JSON schema requirements (strict config validation)"
read_when:
  - You are building an OpenClaw plugin
  - You need to ship a plugin config schema or debug plugin validation errors
title: "Plugin manifest"
---

Every native OpenClaw plugin **must** ship `openclaw.plugin.json` in the **plugin root**. OpenClaw reads it to discover the plugin and validate its configuration **without executing plugin code**. A missing or invalid manifest is a plugin error and blocks config validation.

Compatible bundles use their own manifest files, which OpenClaw detects but does not validate against this schema. See [Plugin bundles](/plugins/bundles):

| Bundle                                     | Manifest                                                                              |
| ------------------------------------------ | ------------------------------------------------------------------------------------- |
| [Agent Plugins](https://agent-plugins.org) | `plugin.json` at the package root                                                     |
| Codex                                      | `.codex-plugin/plugin.json`                                                           |
| Claude                                     | `.claude-plugin/plugin.json`, or the default Claude component layout with no manifest |
| Cursor                                     | `.cursor-plugin/plugin.json`                                                          |

## What this file does

Use the manifest for metadata that must be readable before your code loads: identity, config schema and UI hints, auth and setup choices, activation hints, capability ownership, model metadata, and static host surfaces.

**Do not use it for** registering runtime hooks, declaring the full runtime entrypoint, or npm install metadata. Those belong in your plugin code and `package.json`.

Native manifests are parsed as JSON5, so comments, trailing commas, and unquoted keys are accepted. Only documented fields are read; avoid custom top-level keys.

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

## Where each field is documented

### Model fields

- <a id="modelsupport-reference"></a>[`modelSupport`](/plugins/manifest/models#modelsupport-reference)
- <a id="modelcatalog-reference"></a>[`modelCatalog`](/plugins/manifest/models#modelcatalog-reference)
- <a id="modelidnormalization-reference"></a>[`modelIdNormalization`](/plugins/manifest/models#modelidnormalization-reference)
- <a id="modelpricing-reference"></a>[`modelPricing`](/plugins/manifest/models#modelpricing-reference)
- <a id="openclaw-provider-index"></a>[OpenClaw Provider Index](/plugins/manifest/models#openclaw-provider-index)

### Provider fields

- <a id="generation-provider-metadata-reference"></a>[`imageGenerationProviderMetadata`, `videoGenerationProviderMetadata`, `musicGenerationProviderMetadata`](/plugins/manifest/providers#generation-provider-metadata-reference)
- <a id="mediaunderstandingprovidermetadata-reference"></a>[`mediaUnderstandingProviderMetadata`](/plugins/manifest/providers#mediaunderstandingprovidermetadata-reference)
- <a id="providerendpoints-reference"></a>[`providerEndpoints`](/plugins/manifest/providers#providerendpoints-reference)
- <a id="providerrequest-reference"></a>[`providerRequest`](/plugins/manifest/providers#providerrequest-reference)

### Setup and auth fields

- <a id="native-conversation-discovery"></a>[`setup.nativeSessionCatalog`](/plugins/manifest/setup-and-auth#native-conversation-discovery)
- <a id="providerauthchoices-reference"></a>[`providerAuthChoices`](/plugins/manifest/setup-and-auth#providerauthchoices-reference)
- <a id="setup-reference"></a>[`setup`, `providerUsageAuthEnvVars`](/plugins/manifest/setup-and-auth#setup-reference)
- <a id="setup.providers-reference"></a><a id="setup-providers-reference"></a>[`setup.providers`](/plugins/manifest/setup-and-auth#setup-providers-reference)
- <a id="setup-fields"></a>[`setup` field table](/plugins/manifest/setup-and-auth#setup-fields)
- [`configGroups`](/plugins/manifest/setup-and-auth#configgroups-reference)
- <a id="uihints-reference"></a>[`uiHints`](/plugins/manifest/setup-and-auth#uihints-reference)

### Capability fields

- <a id="contracts-reference"></a>[`contracts`](/plugins/manifest/capabilities#contracts-reference)
- [`decisionModels`](/plugins/manifest/capabilities#decision-models-reference)
- <a id="tool-metadata-reference"></a>[`toolMetadata`](/plugins/manifest/capabilities#tool-metadata-reference)
- <a id="activation-reference"></a>[`activation`](/plugins/manifest/capabilities#activation-reference)

### Host surface fields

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

- <a id="configcontracts-reference"></a>[`configContracts`](/plugins/manifest/config-and-secrets#configcontracts-reference)
- <a id="secretproviderintegrations-reference"></a>[`secretProviderIntegrations`](/plugins/manifest/config-and-secrets#secretproviderintegrations-reference)

### Manifest and package.json fields

- <a id="manifest-versus-package.json"></a><a id="manifest-versus-package-json"></a>[Manifest versus `package.json`](/plugins/manifest/package-json#manifest-versus-package-json)
- <a id="package.json-fields-that-affect-discovery"></a><a id="package-json-fields-that-affect-discovery"></a>[`package.json#openclaw` fields](/plugins/manifest/package-json#package-json-fields-that-affect-discovery)
- <a id="discovery-precedence-(duplicate-plugin-ids)"></a><a id="discovery-precedence-duplicate-plugin-ids"></a>[Discovery precedence](/plugins/manifest/package-json#discovery-precedence-duplicate-plugin-ids)

## Top-level field reference

Only `id` and `configSchema` are required.

| Field                                | Type                         | What it means                                                                                                                                                                                                       |
| ------------------------------------ | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                                 | `string`                     | Plugin id used in `plugins.entries.<id>`. A package that declares several entries in `package.json` registers each as `<id>/<entry-basename>`, for example `pack/one`. Basenames must be unique within the package. |
| `configSchema`                       | `object`                     | Inline JSON Schema for this plugin's config.                                                                                                                                                                        |
| `name`                               | `string`                     | Human-readable plugin name.                                                                                                                                                                                         |
| `description`                        | `string`                     | Short summary shown in plugin surfaces.                                                                                                                                                                             |
| `version`                            | `string`                     | Informational plugin version.                                                                                                                                                                                       |
| `requiresPlugins`                    | `string[]`                   | Plugin ids this plugin needs. A missing one causes a warning; the plugin still loads.                                                                                                                               |
| `generationOverlap`                  | `boolean`                    | Opts in to [generation overlap](#generation-overlap) during replacement.                                                                                                                                            |
| `reload`                             | `object`                     | `{ "turnHandover": true }` hands running turns to the new version at their next model step. See [Reload-safe plugins](/plugins/sdk-runtime#reload-safe-plugins).                                                    |
| `memoryBackends`                     | `boolean`                    | While this plugin owns `plugins.slots.memory`, other enabled memory plugins load as passive backends. See [Memory backends](/plugins/sdk-overview/memory-and-context#memory-backends).                              |
| `enabledByDefault`                   | `true`                       | Enables a bundled plugin by default. Any other value leaves it disabled.                                                                                                                                            |
| `enabledByDefaultOnPlatforms`        | `string[]`                   | Enables a bundled plugin by default on the listed Node.js platforms, for example `["darwin"]`. Explicit config wins.                                                                                                |
| `legacyPluginIds`                    | `string[]`                   | Old ids that normalize to this plugin id.                                                                                                                                                                           |
| `autoEnableWhenConfiguredProviders`  | `string[]`                   | Provider ids that enable this plugin when auth, config, or model refs mention them.                                                                                                                                 |
| `kind`                               | `PluginKind \| PluginKind[]` | Exclusive kinds (`"memory"`, `"context-engine"`) used by [`plugins.slots.*`](/gateway/configuration-reference#plugins).                                                                                             |
| `contextEngineIds`                   | `string[]`                   | Engine ids registered by a `context-engine` plugin. See [Exclusive slots](#exclusive-slots).                                                                                                                        |
| `channels`                           | `string[]`                   | Channel ids owned by this plugin.                                                                                                                                                                                   |
| `providers`                          | `string[]`                   | Provider ids owned by this plugin.                                                                                                                                                                                  |
| `providerNames`                      | `Record<string, string>`     | Display name per provider id, such as `"openrouter": "OpenRouter"`. Required for bundled providers; `models.providers.<id>.name` in config overrides it.                                                            |
| `providerCatalogEntry`               | `string`                     | Path to a lightweight provider-catalog module, relative to the plugin root. Do not import broad runtime code.                                                                                                       |
| `capabilityCatalogEntry`             | `string`                     | Path to a lightweight module of speech, realtime transcription, and realtime voice descriptors. See [Capability catalogs](#capability-catalogs).                                                                    |
| `modelSupport`                       | `object`                     | Shorthand model-family matching that auto-loads the plugin.                                                                                                                                                         |
| `modelCatalog`                       | `object`                     | Static model catalog rows, aliases, and suppressions.                                                                                                                                                               |
| `modelPricing`                       | `object`                     | Published-pricing policy for owned providers.                                                                                                                                                                       |
| `modelIdNormalization`               | `object`                     | Model-id alias and prefix cleanup that runs before runtime loads.                                                                                                                                                   |
| `providerEndpoints`                  | `object[]`                   | Endpoint host and base URL metadata for provider routes.                                                                                                                                                            |
| `providerRequest`                    | `object`                     | Provider-family and request-compatibility metadata.                                                                                                                                                                 |
| `managesOwnAvailability`             | `boolean`                    | Providers handle their own rate-limit and overload recovery. Skips only transient capacity cooldowns; authentication, billing, and subscription blocks still apply.                                                 |
| `secretProviderIntegrations`         | `Record<string, object>`     | [SecretRef](/gateway/secrets) exec provider presets offered during setup.                                                                                                                                           |
| `cliBackends`                        | `string[]`                   | CLI inference backend ids owned by this plugin.                                                                                                                                                                     |
| `syntheticAuthRefs`                  | `string[]`                   | Provider or CLI backend refs whose synthetic auth hook is checked during cold model discovery.                                                                                                                      |
| `nonSecretAuthMarkers`               | `string[]`                   | Bundled plugins only: placeholder API key values that stand for non-secret local, OAuth, or ambient credentials.                                                                                                    |
| `commandAliases`                     | `object[]`                   | Command names that should produce plugin-aware config and CLI diagnostics.                                                                                                                                          |
| `cliCommands`                        | `object[]`                   | Root commands shown in `openclaw --help`. Each needs `name`, `description`, and `hasSubcommands`.                                                                                                                   |
| `providerUsageAuthEnvVars`           | `Record<string, string[]>`   | Usage and billing credentials for discovery and redaction, never for inference.                                                                                                                                     |
| `providerUsageProfileTypes`          | `Record<string, string[]>`   | Credentials supporting [account usage](/plugins/manifest/setup-and-auth#setup-reference).                                                                                                                           |
| `providerAuthAliases`                | `Record<string, AuthAlias>`  | Provider IDs sharing [auth lookup](#auth-aliases).                                                                                                                                                                  |
| `providerAuthChoices`                | `object[]`                   | Auth choices for onboarding pickers and CLI flags.                                                                                                                                                                  |
| `setup`                              | `object`                     | Setup and onboarding descriptors.                                                                                                                                                                                   |
| `activation`                         | `object`                     | Hints for when to load the plugin.                                                                                                                                                                                  |
| `backupResources`                    | `object[]`                   | State- or agent-relative data to back up. See [backupResources](/plugins/manifest/surfaces#backupresources-reference).                                                                                              |
| `doctorContract`                     | `object`                     | Doctor-contract surfaces the plugin artifact exports.                                                                                                                                                               |
| `doctorHealthChecks`                 | `boolean`                    | Declares health-check registration in the plugin's public API. Read by the Codex doctor health API.                                                                                                                 |
| `sessionRouteStateOwners`            | `object[]`                   | Session-route ownership for doctor cleanup. Each entry has `id`, `label`, and optional `providerIds`, `runtimeIds`, `cliSessionKeys`, and `authProfilePrefixes`.                                                    |
| `qaRunners`                          | `object[]`                   | QA runners for the shared [`openclaw qa`](/concepts/qa-e2e-automation) host.                                                                                                                                        |
| `uiCapabilities`                     | `string[]`                   | UI contribution kinds shown without activation. Omitted means unspecified; `[]` declares none. See [UI capabilities](/plugins/manifest/surfaces#ui-capabilities).                                                   |
| `dashboard`                          | `object`                     | Dashboard widget data bindings and action verbs. See [dashboard reference](/plugins/manifest/surfaces#dashboard-reference).                                                                                         |
| `mcpServers`                         | `Record<string, object>`     | Static MCP servers available while the plugin is enabled. Operator `mcp.servers` entries with the same name override or disable them. See [MCP server reference](/plugins/manifest/surfaces#mcp-server-reference).  |
| `themes`                             | `object[]`                   | Static themes for the shared settings and agent theme catalog. See [Themes](/plugins/manifest/surfaces#themes).                                                                                                     |
| `contracts`                          | `object`                     | Static capability and tool ownership.                                                                                                                                                                               |
| `transcriptSources`                  | `Record<string, object>`     | Names and auto-start requirements for `contracts.transcriptSourceProviders` ids. See [Transcript sources reference](/plugins/manifest/surfaces#transcript-sources-reference).                                       |
| `configContracts`                    | `object`                     | Executable argument review, dangerous-flag detection, SecretRef migration targets, and legacy config paths. See [configContracts reference](/plugins/manifest/config-and-secrets#configcontracts-reference).        |
| `mediaUnderstandingProviderMetadata` | `Record<string, object>`     | Defaults for `contracts.mediaUnderstandingProviders` ids.                                                                                                                                                           |
| `imageGenerationProviderMetadata`    | `Record<string, object>`     | Auth metadata for `contracts.imageGenerationProviders` ids, including auth aliases and base-url guards.                                                                                                             |
| `videoGenerationProviderMetadata`    | `Record<string, object>`     | The same for `contracts.videoGenerationProviders`.                                                                                                                                                                  |
| `musicGenerationProviderMetadata`    | `Record<string, object>`     | The same for `contracts.musicGenerationProviders`.                                                                                                                                                                  |
| `toolMetadata`                       | `Record<string, object>`     | Availability metadata for `contracts.tools`.                                                                                                                                                                        |
| `channelConfigs`                     | `Record<string, object>`     | Channel config metadata merged into discovery and validation.                                                                                                                                                       |
| `channelAccountKeyPolicies`          | `Record<string, object>`     | Stored account-key selection rules. See [account-key policies](/plugins/manifest/surfaces#channelaccountkeypolicies-reference).                                                                                     |
| `skills`                             | `string[]`                   | Skill directories, relative to the plugin root.                                                                                                                                                                     |
| `agentSkillsDir`                     | `string`                     | Folder name for learned skills each agent keeps in its own state folder. They rank between bundled and managed skills.                                                                                              |
| `catalog`                            | `object`                     | Presentation hints for catalog surfaces. Does not install, enable, or trust a plugin.                                                                                                                               |
| `categories`                         | `string[]`                   | Catalog category slugs, primary first. See [Catalog categories](#catalog-categories).                                                                                                                               |
| `homepage`                           | `string`                     | Website of the service or publisher.                                                                                                                                                                                |
| `privacyPolicyUrl`                   | `string`                     | Privacy policy covering data the plugin sends to the service.                                                                                                                                                       |
| `termsOfServiceUrl`                  | `string`                     | Terms of service for that service.                                                                                                                                                                                  |
| `recommendedPrompts`                 | `string[]`                   | Up to three starter prompts. See [Recommended prompts](#recommended-prompts).                                                                                                                                       |
| `recipes`                            | `object[]`                   | Static [recipes](#recipes) for other plugins.                                                                                                                                                                       |
| `configGroups`                       | `object[]`                   | Settings sections. See [configGroups](/plugins/manifest/setup-and-auth#configgroups-reference).                                                                                                                     |
| `uiHints`                            | `Record<string, object>`     | Labels, placeholders, and sensitivity hints for config fields.                                                                                                                                                      |

### Service links

Use absolute HTTPS URLs for `homepage`, `privacyPolicyUrl`, and `termsOfServiceUrl`. If you publish a plugin for another company's service, link to that service's own website, privacy policy, and terms. OpenClaw ignores an invalid link without blocking the plugin. The two legal fields also accept the suffix `URL` instead of `Url`.

### Auth aliases

An `AuthAlias` is a provider id string, or an object with `provider` and `baseUrls`. An object alias applies only when the provider's configured endpoint matches, ignoring whitespace and trailing slashes. It does not rename stored credentials or add a setup provider.

### Exclusive slots

`kind: "memory"` is selected through `plugins.slots.memory` (default `memory-core`) and `kind: "context-engine"` through `plugins.slots.contextEngine` (default `legacy`). A plugin that owns both declares both kinds in one array.

`contextEngineIds` is an optional nonempty list for context-engine plugins. IDs are case-sensitive, nonblank, and cannot be `legacy` or `none`. A single engine can be selected automatically during installation; several require an explicit choice. See [Plugin and engine IDs](/concepts/context-engine#plugin-and-engine-ids).

Declare the kind in this manifest. Runtime-entry `OpenClawPluginDefinition.kind` was deprecated on 2026-07-25 and remains only as a fallback for older external plugins; its removal gate is 2026-10-01. See the [compatibility policy](/plugins/sdk-migration/compatibility-policy#compatibility-policy).

### Live provider catalogs

Use `providerCatalogEntry` for static catalog metadata or narrow discovery descriptors, not request-time execution. A live `catalog.run` descriptor supplies discovery only for its own provider ID.

## Generation overlap

`generationOverlap: true` lets a new plugin version take new work while running turns finish on the old one. Omitted or `false` replaces the versions one after the other; other value types are rejected. Both versions must opt in. If `reload.turnHandover` is also declared, overlap takes precedence.

Declare it only when both versions can run at the same time:

- The new version must not overwrite a shared module singleton, close the old version's resources, or take a listener, port, or subscription it still needs.
- If the new version fails to start, its cleanup must leave the old one usable.
- Shared persistent data must stay compatible and safe for two writers.
- Service or instance cleanup must stop timers and watchers.

Channels and other exclusive resources are still replaced one after the other. See [Plugin lifecycle and cleanup](/plugins/sdk-runtime#plugin-lifecycle-and-cleanup).

## Recommended prompts

`recommendedPrompts` declares starter prompts at the top level:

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

- Declare at most **three** non-empty strings, each at most **128 Unicode code points** after trimming and collapsing whitespace (including line breaks) to single spaces.
- Write the actual user request, not a button label. Do not mention the plugin; the host adds that.
- If any prompt is invalid or too long, the whole declaration is ignored with a manifest warning. The plugin still loads.
- Prompts never install, enable, run, or trust a plugin.

Before installation, prompts appear only if the registry publishes `recommendedPrompts` in its `pluginManifestSummary`. For Codex-compatible input, see [Plugin bundles](/plugins/bundles#recommended-prompts).

In the Control UI, choosing a prompt runs the normal install or enable flow, including capability review, then opens a new chat with the plugin mention and text in the composer. It never sends automatically.

On macOS, ClawHub can open the same flow with `openclaw://plugins/try?name=<package>&example=<digest>`, where the digest is the lowercase hex SHA-256 of the normalized prompt's UTF-8 bytes. `openclaw://plugins/install` links open the plugin page.

## Recipes

```json
{
  "recipes": [
    {
      "kind": "garden.report",
      "version": 1,
      "id": "weekly",
      "spec": { "title": "Harvest" }
    }
  ]
}
```

Declare up to 16 recipes. Use a unique `id` per kind and a positive integer `version`.
See [recipe validation and discovery](/gateway/protocol/rpc-system-and-channels#plugin-management).

## Catalog categories

Choose the one category that best describes why someone would install the plugin, not every capability it exposes. Bundled plugins must declare exactly one active category. New ClawHub publications accept one, or none to let ClawHub generate it.

Existing packages with up to three categories stay valid; the first is primary. The retired slugs `tools`, `runtime`, and `gateway` still load, but use an active category for new declarations.

An enabled plugin that declares image, video, or music generation providers also appears under Media without a second category.

Active categories, in browse order:

| Slug                  | Use for                                                                                               |
| --------------------- | ----------------------------------------------------------------------------------------------------- |
| `channels`            | Messaging transports that let people talk to the agent, even if they also expose workspace tools.     |
| `models`              | General model providers, inference backends, and model routing.                                       |
| `agent-runtimes`      | Engines that run model/tool loops and manage native sessions, including Codex, ACP, and Copilot.      |
| `memory`              | Durable agent memory, embeddings, and retrieval across conversations.                                 |
| `context`             | Building, selecting, or compacting the active conversation context.                                   |
| `voice`               | Speech synthesis, transcription, voice calls, and spoken interaction.                                 |
| `web`                 | General web search, crawling, and page fetching.                                                      |
| `computer-use`        | Interactive desktop and browser control and screenshots.                                              |
| `media`               | Creating, transforming, or understanding images, video, and music.                                    |
| `security`            | Authentication, authorization, credential controls, security auditing, or policy as the main purpose. |
| `integrations`        | General API bridges and integration platforms with no more specific purpose.                          |
| `developer-tools`     | Writing, reviewing, testing, and debugging software; coding workflows.                                |
| `infrastructure`      | Deploying, hosting, monitoring, and operating systems, networks, and execution environments.          |
| `documents-files`     | Reading, creating, extracting, transferring, and managing documents and files.                        |
| `inbox-collaboration` | Email, inboxes, team communication, and collaborative workspaces.                                     |
| `productivity`        | Tasks, notes, projects, plans, and personal or team work.                                             |
| `scheduling`          | Calendars, appointments, availability, and booking.                                                   |
| `finance-payments`    | Payments, billing, accounting, banking, trading, and financial workflows.                             |
| `sales-marketing`     | Customer relationships, sales, support, outreach, and campaigns.                                      |
| `data-analytics`      | Querying databases, processing datasets, reporting, and business intelligence.                        |
| `agent-orchestration` | Coordinating agents, delegating work, and multi-step agent workflows.                                 |
| `research`            | Investigating topics, evaluating sources, scientific literature, and synthesizing evidence.           |
| `other`               | Only when no other category fits or the evidence is insufficient.                                     |

## JSON Schema requirements

- **Every plugin must ship a JSON Schema**, even if it accepts no config, for example `{ "type": "object", "additionalProperties": false }`.
- OpenClaw validates config against it when config is read or written, and before the plugin loads.
- Local `$ref` JSON Pointer fragments support URI percent-encoding. Use `~1` for a slash within a key and `~0` for a tilde.
- Bundled plugin schemas are strict. If you fork one and add `plugins.entries.<id>.config.myNewKey`, also add `myNewKey` to `configSchema.properties`, or config validation rejects it:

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

A source plugin may ship a lightweight `state-retention-api.ts` next to its Doctor contract, for state that must be checked after its runtime moves out of the core package. It exports `packageName` and `stateMigrations`, using the same `defineRetiredPluginStateMigration` objects as Doctor. Checks may only detect that a source exists; they must not decode, change, or migrate state.

Updates run these checks even when the bundled plugin is disabled. The package name and migration ID must match the owner's manifest declaration. If a check fails, the update is refused and nothing changes.

## Validation behavior

### Capability catalogs

`capabilityCatalogEntry` points to a module such as `"./capability-catalog.ts"` that exports speech, realtime transcription, or realtime voice provider descriptors without importing the full plugin entry. See the [typed SDK contract](/plugins/sdk-subpaths#capability-catalog-entry).

Each family you export must be complete, including an empty array. Families you omit are still discovered through `register()`. A missing or broken entry fails with a repair diagnostic. Use plugin reload to pick up changes.

### Cloud worker profile suggestions

`contracts.workerProfileSuggestions` lists worker provider IDs whose plugin ships `worker-profile-api.ts` (or its built JavaScript). It exports `discoverWorkerProfiles`, typed as `WorkerProfileSuggestionsDiscovery` from `openclaw/plugin-sdk/plugin-entry`. It receives the configured `profiles` and returns proposed config entries. Skip backends that a configured profile already covers.

Each entry may include `machines` and `operatingSystems` for the picker, and an `unavailableReason` when the provider cannot allocate yet. To make the choices selectable, also return `resolveSelection({ os, machine })`. It returns the profile to save, with the same `provider`, and optionally the worker's `nodeRuntimeTarget` so the Gateway can choose a bundle or npm install.

The earlier `discoverWorkerProfile` export, typed as `WorkerProfileSuggestionDiscovery`, remains supported. It returns one entry or `undefined`, and the Gateway calls it only when no cloud profiles exist.

The Gateway loads this module even with `activation.onStartup: false`. Disablement, allowlists, and deny lists still apply. Keep the module lightweight. It may inspect local CLI configuration, machine catalogs, and read-only readiness checks, but must not allocate machines or change configuration. Cache results. When `refresh` is set, an administrator is adopting the suggestion: check again instead of reusing an earlier result.

A suggestion becomes usable only after it is saved to config. It does not prove that allocation will succeed.

### Configuration validation

| Config                                                                                            | Result                                                              |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Required fields missing                                                                           | Error naming every missing field, after defaults are applied        |
| Unknown `channels.*` key                                                                          | Error, unless a plugin manifest declares the channel                |
| Unknown channel id that also appears in `plugins.allow`, `plugins.entries`, or `plugins.installs` | Warning                                                             |
| Unknown channel set to exactly `{ enabled: false }`                                               | Warning. Doctor keeps it unless there is evidence of a stale plugin |
| Unknown plugin id in `plugins.entries.<id>`, `plugins.allow`, or `plugins.deny`                   | Warning ("stale config entry ignored")                              |
| Unknown plugin entry set to exactly `{ enabled: false }`                                          | Kept without a warning, as an uninstall marker                      |
| Unknown plugin id in `plugins.slots.memory`                                                       | Error, except `memory-lancedb`, which warns                         |
| Installed plugin with a missing or broken manifest or schema                                      | Error, reported by Doctor                                           |
| Config for a disabled plugin                                                                      | Kept, with a warning in Doctor and logs                             |

Settings match manifest IDs case-insensitively. In schemas, `uri` requires an absolute URL, formats such as `email` are annotations, and custom registered formats apply only to that plugin.

See [Configuration reference](/gateway/configuration-reference#plugins) for the full `plugins.*` schema.

## Notes

- Listing env vars in `setup.providers[].envVars` does not activate a plugin. Status and audit surfaces still apply plugin trust and activation policy before treating one as configured.
- For wizard metadata that needs provider code, see [Provider runtime hooks](/plugins/architecture-internals#provider-runtime-hooks).
- If your plugin depends on native modules, document the build steps and any package-manager allowlist (for example, pnpm `allow-build-scripts` + `pnpm rebuild <package>`).

## Related

- [Building plugins](/plugins/building-plugins)
- [Plugins](/tools/plugin)
- [Plugin architecture](/plugins/architecture) and the [capability model](/plugins/architecture#public-capability-model)
- [SDK overview](/plugins/sdk-overview)
- [Plugin setup and config](/plugins/sdk-setup)
- [Plugin entry points](/plugins/sdk-entrypoints), including `definePluginEntry`
- [Tool plugins](/plugins/tool-plugins)
- [Manage plugins](/plugins/manage-plugins)
- [Backup](/cli/backup)
