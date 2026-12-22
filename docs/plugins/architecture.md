---
summary: "Plugin internals: capability model, ownership, contracts, load pipeline, and runtime helpers"
read_when:
  - Building or debugging native OpenClaw plugins
  - Understanding the plugin capability model or ownership boundaries
  - Working on the plugin load pipeline or registry
  - Implementing provider runtime hooks or channel plugins
title: "Plugin internals"
sidebarTitle: "Architecture"
---

This page is the architecture reference for the OpenClaw plugin system. To get something done, start with [installing plugins](/tools/plugin), [building plugins](/plugins/building-plugins), [channel plugins](/plugins/sdk-channel-plugins), [provider plugins](/plugins/sdk-provider-plugins), or the [SDK overview](/plugins/sdk-overview).

## Public capability model

Native plugins register one or more capability types:

| Capability             | Registration method                              | Example plugins                                             |
| ---------------------- | ------------------------------------------------ | ----------------------------------------------------------- |
| Text inference         | `api.registerProvider(...)`                      | `anthropic`, `openai`                                       |
| CLI inference backend  | `api.registerCliBackend(...)`                    | `anthropic`, `openai`                                       |
| Embeddings             | `api.registerEmbeddingProvider(...)`             | Provider-owned vector plugins                               |
| Speech                 | `api.registerSpeechProvider(...)`                | `elevenlabs`, `microsoft`                                   |
| Realtime transcription | `api.registerRealtimeTranscriptionProvider(...)` | `openai`                                                    |
| Realtime voice         | `api.registerRealtimeVoiceProvider(...)`         | `google`, `openai`                                          |
| Media understanding    | `api.registerMediaUnderstandingProvider(...)`    | `google`, `openai`                                          |
| Transcripts source     | `api.registerTranscriptSourceProvider(...)`      | `discord`, `google-meet`, `teams-meetings`, `zoom-meetings` |
| Image generation       | `api.registerImageGenerationProvider(...)`       | `fal`, `google`, `openai`                                   |
| Music generation       | `api.registerMusicGenerationProvider(...)`       | `fal`, `google`, `minimax`                                  |
| Video generation       | `api.registerVideoGenerationProvider(...)`       | `fal`, `google`, `qwen`                                     |
| Web fetch              | `api.registerWebFetchProvider(...)`              | `firecrawl`                                                 |
| Web search             | `api.registerWebSearchProvider(...)`             | `brave`, `firecrawl`, `google`                              |
| Channel / messaging    | `api.registerChannel(...)`                       | `matrix`, `msteams`                                         |
| Gateway discovery      | `api.registerGatewayDiscoveryService(...)`       | `bonjour`                                                   |
| Migration              | `api.registerMigrationProvider(...)`             | `migrate-claude`, `migrate-hermes`                          |

A plugin that registers only hooks is **hook-only**. Plugins with tools, commands, background services, or routes but no capabilities are **non-capability** plugins. Both patterns remain supported.

### External compatibility stance

An exported helper is not automatically a frozen contract. Prefer narrow documented contracts over incidental helper exports.

| Plugin situation                                  | Guidance                                                                                         |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Existing external plugins                         | Keep hook-based integrations working; this is the compatibility baseline.                        |
| New bundled/native plugins                        | Prefer explicit capability registration over vendor-specific reach-ins or new hook-only designs. |
| External plugins adopting capability registration | Allowed, but treat capability-specific helper surfaces as evolving unless docs mark them stable. |

### Plugin shapes

OpenClaw classifies each loaded plugin by what it registers, not only by static metadata:

| Shape               | Registers                                                                                                   |
| ------------------- | ----------------------------------------------------------------------------------------------------------- |
| `plain-capability`  | Exactly one capability type, such as the provider-only `arcee` and `chutes`                                 |
| `hybrid-capability` | Multiple capability types, such as `openai` (text inference, speech, media understanding, image generation) |
| `hook-only`         | Only hooks (typed or custom)                                                                                |
| `non-capability`    | Tools, commands, services, or routes, but no capabilities                                                   |

Run `openclaw plugins inspect <id>` to see a plugin's shape and capabilities. See the [CLI reference](/cli/plugins#inspect).

### Compatibility signals

`openclaw doctor`, `openclaw plugins inspect <id>`, `openclaw status --all`, and `openclaw plugins doctor` report these notices. Info and warn signals do not break the plugin.

| Signal                                     | Meaning                                                                                                       |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| **config valid**                           | Config parses fine and plugins resolve                                                                        |
| **hook-only** (info)                       | Plugin registers only hooks; a supported path, but not migrated to capability registration yet                |
| **deprecated memory-embedding API** (warn) | Non-bundled plugin uses the old memory-specific embedding provider API instead of `registerEmbeddingProvider` |
| **hard error**                             | Config is invalid or plugin failed to load                                                                    |

## Architecture overview

1. **Manifest and discovery.** OpenClaw finds candidates in configured paths, workspace roots, global plugin roots, and bundled plugins. It reads native `openclaw.plugin.json` manifests and supported bundle manifests first.
2. **Enablement and validation.** Core decides whether each plugin is enabled, disabled, blocked, or selected for an exclusive slot such as memory. Config validation uses manifest and schema metadata without executing plugin code.
3. **Runtime loading.** Native plugins load in-process and register through `register(api)` with `api.registrationMode === "full"`. Compatible bundles become registry records without importing runtime code. Capability discovery can load trusted entry code to build a non-activating registry snapshot.
4. **Surface consumption.** OpenClaw reads the registry to expose tools, channels, provider setup, hooks, HTTP routes, CLI commands, and services.

Rules for plugin authors:

- `register()` and module evaluation are synchronous. Register callable hooks before readiness, and load expensive implementations in your async service lifecycle or on first asynchronous use.
- For CLI commands, pass parse-time metadata with `registerCli(..., { descriptors: [...] })`. The CLI module itself can load on first invocation.
- A plugin with pending data migrations stays blocked until `openclaw doctor --fix` completes them. It can declare explicit recovery CLI subtrees in its Doctor contract.
- A failed registration is rolled back and stays visible in plugin diagnostics. It does not block healthy plugins.

### Web provider ownership

For each web provider ID declared in manifests, the first permitted plugin in manifest order that loaded or can load is the single owner. If that owner fails or omits the provider, the provider is not listed and explicit requests fail, with no fallback to another owner. Plugins that are disabled or excluded by the caller do not claim the ID.

### Plugin metadata snapshot and lookup table

The Gateway builds one immutable plugin inventory at startup. It covers all configured agent workspaces, including disabled plugins, and is reused until an explicit plugin lifecycle operation replaces it: install, update, removal, or reload. There is no time-based expiry. See [Plugin cache boundary](/plugins/architecture-internals#plugin-cache-boundary).

- Background runs such as skill workshop reviews and isolated cron jobs reuse their agent's prepared plugins. Their execution directory and file access stay limited to the task root.
- `resolveEffectiveEnableState` accepts `rootConfig`, so enablement checks do not need a normalized `config` copy. An explicit normalized `config` takes precedence.
- Tool resolution does not retry plugins that are recorded as disabled or failed on each turn.
- Gateway `plugins.list` answers without waiting for hosted catalog data. While that data is pending, the response uses bundled metadata and includes a pending diagnostic. Refresh the list to read the completed facts.
- A provider or harness plugin that fails to load is unavailable, but models on healthy plugins keep working. Inspect it with `openclaw plugins inspect <id> --runtime --json`. Run `openclaw doctor --fix` for supported installation repairs or fix the plugin code, then request `plugins.reload` through the admin Gateway API.

#### What a reload does

[`openclaw plugins reload`](/cli/plugins/uninstall-and-update#reload) replaces the requested plugins and keeps unchanged ones running. A retained plugin keeps its registration and its original `api` object, so `api.pluginConfig` stays the registration-time snapshot. Plugins with hot or no-op config policies must read those settings from the current runtime config.

| Stage             | Behavior                                                                                                                                                                                                                                                                                       |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Drain             | New agent runs wait while admitted runs finish. The budget is 20 seconds, or ten minutes with `--wait`. If work does not finish, the reload fails and the previous version keeps serving. Ctrl+C or a disconnect cancels a `--wait` before publication. The deadline never cancels agent runs. |
| Retry             | New plugin versions and config changes apply automatically after the work finishes, unless `gateway.reload.mode` is `off`. Until then, the previous version stays ready and new runs continue. For same-version source edits, or with reload off, retry yourself or use `--wait`.              |
| Start and cleanup | Candidate startup and service cleanup each have a five-second deadline. A replacement never takes over resources that the old plugin has not released.                                                                                                                                         |
| Failure           | Before publication, OpenClaw tries to restore the previous code and config, waiting up to 60 seconds for pending cleanup. After publication, the new generation stays committed and the error is reported.                                                                                     |
| Unsafe recovery   | Detailed readiness reports `failing: ["plugin-reload"]` with the plugin IDs and a reason. Retry `openclaw plugins reload <id>` after the work settles, or restart the Gateway.                                                                                                                 |
| Success           | The Gateway logs the replacement and emits `plugins.changed`. Connected clients refresh.                                                                                                                                                                                                       |

While a reload is pending, `status` reports it with its drain deadline in JSON. Do not reload a plugin from its own active callback; that request fails. Arbitrary nested cross-plugin dependency chains are best effort: cancel `--wait` or restart if a chain cannot settle.

When a config edit waits for a busy plugin, `config.set`, `config.patch`, `config.apply`, `agents.create`, `agents.update`, and `agents.delete` report it as not applied, with the saved revision, the reason, and when it can apply. The Control UI shows **Saved; waiting to apply**. The file is saved; the previous plugin configuration stays active until the automatic retry succeeds or the Gateway restarts.

Other effects during a reload:

- Queued replies keep their order and wait for the replacement. If the plugin stays disabled, durable input is kept for re-enablement.
- A continuation refused at startup can deliver a failure notice. Check the conversation and logs before you retry.
- A final channel reply is delivered after an unrelated reload only if its channel registration, channel settings (including shared defaults), and owning-plugin settings are unchanged. Telegram also requires the same resolved bot credential.
- Session lists may briefly show base thinking levels for the provider being replaced.

After a forced stop, the next process reclaims the stopped process's plugin lease. A contended lease logs its holder and expiry while waiting.

Model-runtime build diagnostics report source preparation under `pluginPreparation.*`, next to `runtimePluginMs`. `hashReadBytes` counts bytes read for content hashing. `workerMs` and `hostMs` overlap, so do not add them together.

### Runtime instance and source lifetime

Each managed plugin instance owns its module results, registered callables, and runtime-store slots. Non-bundled plugins also run from a captured copy of their source, so later edits apply only on the next reload.

| Plugin source                            | What reload picks up                                                                                                                                                                                                                                           |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| External on-disk plugin                  | Updated source and dependencies.                                                                                                                                                                                                                               |
| Bundled plugin, host, or SDK code        | Registrations only, with `restartRequired: true`. Rebuild if the installation loads compiled output, then restart the Gateway.                                                                                                                                 |
| Bundled plugin code during development   | Its own package tree and the build chunks listed in `dist/runtime-dependency-ownership.json`, when `OPENCLAW_DEV_RELOAD_BUNDLED_PLUGINS=1` is set. See [reload edited bundled code](/cli/plugins/uninstall-and-update#development-reload-edited-bundled-code). |
| Code embedded in a standalone executable | Nothing. Build a new executable. It ignores the development variable.                                                                                                                                                                                          |

What to know when you write or package a plugin:

- Keep top-level await out of synchronous entrypoints. Start asynchronous work from lifecycle callbacks or a later dynamic import. Dynamic TypeScript imports support top-level await.
- `import.meta.url`, `import.meta.filename`, `import.meta.dirname`, `__filename`, and `__dirname` point to the captured source, so relative asset reads work. Node module URLs and CommonJS cache keys can differ from source filenames.
- Package shared inputs as dependencies. Linked non-module resources outside the plugin root are not captured.
- A first `import()` or `require()` after load can observe later source edits.
- With Jiti TypeScript paths (`JITI_TSCONFIG_PATHS`), keep the tsconfig files available while the plugin is active.
- The host Plugin SDK always uses the host's module graph. Source hosts need a native TypeScript loader. On Bun, local package import and export targets must exist before loading.
- An edit that preserves every recorded file identity field of a native package cannot be detected.
- Edit plugin sources between Doctor runs, not during one.
- Retiring an instance closes ordinary calls after a five-second budget and refuses late results. Cleanup continues until it settles. See [Plugin lifecycle and cleanup](/plugins/sdk-runtime#plugin-lifecycle-and-cleanup).

Errors you may need to act on:

| Symptom                                                | Action                                                                                                                                               |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| A native dependency resolves a different OpenClaw host | The error names the peer path, resolved target, and selected host. Run `openclaw doctor --fix` with that host, then reload the plugin.               |
| The plugin asks for file symlink support               | Enable file symlinks on that system. Other plugins keep loading.                                                                                     |
| Less than 512 MiB free                                 | OpenClaw refuses a new capture on that volume. Free space and retry. Captures on the state volume fall back to the system temporary directory first. |
| Native reference verification makes no progress        | After 180 seconds the model-catalog worker stops and names the plugin. Reload the plugin or restart the Gateway.                                     |

#### Captured files and cleanup

Captures live under `<stateDir>/tmp/plugin-captures/<instanceId>/captures/`, next to an `owner.sqlite` token that marks the live owner. During updates with an explicit `TMPDIR`, they use that volume instead. State backups exclude this directory because its contents can be rebuilt. There is no total disk quota.

Cleanup runs at startup and then hourly while the Gateway is idle. Startup can remove a retired instance immediately. The hourly pass removes instances older than one hour whose owner is gone, plus stale `openclaw-plugin-build-*` and `openclaw-model-catalog-*` directories that have no token or native files. Age alone never removes an instance that has a token. Files that are in use, or whose owner is unknown, are kept.

`openclaw doctor` also reports older untracked capture directories in the state temporary directory, `~/.openclaw/tmp`, the system temporary directory, `/tmp` on POSIX hosts, and recorded service `TMPDIR` locations. `openclaw doctor --fix` removes them only when it holds Gateway maintenance and can confirm that no other OpenClaw process is running, and prints the paths and sizes it removed. Windows and recognized container environments report without removing. For a container that shares the host's temporary directory, stop the OpenClaw containers and run maintenance on the host.

#### Model catalog workers

Configured agents share one model-catalog worker per plugin inventory. Its V8 old-generation heap limit is 512 MiB, separate from the Gateway's heap flags. Provider discovery has a 180-second deadline. When a worker fails, the Gateway logs the reason, counts it in `status` as `workerPools.modelCatalog.workerFailures`, and normally republishes the affected catalogs on a new worker. Timeouts while importing or preparing a plugin, before or after native reference verification, also recover this way. Recovery publishes a static catalog and does not replay the failed request, so a persistent filesystem stall can recur on a later discovery request. Only a native reference verification stall stops the worker without recovery.

### Activation planning

OpenClaw can find the plugins relevant to a command, provider, channel, route, agent harness, or capability before it loads the full registry. The planner reads:

- `activation.*` fields, which are explicit hints
- `providers`, `channels`, `commandAliases`, `setup.providers`, `contracts.tools`, and hooks, which are the ownership fallback

Plans include reason labels that distinguish hints from ownership.

<Warning>
Do not treat `activation` as a lifecycle hook or a replacement for `register(...)`. It is metadata used to narrow loading. Prefer ownership fields when they already describe the relationship.
</Warning>

### Channel plugins and the shared message tool

Channel plugins do not register their own send, edit, or react tools. Core owns one shared `message` tool, its prompt wiring, session and thread bookkeeping, and dispatch. Channel plugins own action discovery, capability discovery, channel-specific schema fragments, session conversation grammar (how conversation ids encode thread ids or inherit from parents), and the final action through their action adapter.

Implement `ChannelMessageActionAdapter.describeMessageTool(...)` to return visible actions, capabilities, and schema contributions together. Action names are a closed, core-owned vocabulary: add a name through a core PR, not at runtime.

When a parameter carries a local path or media URL, also return `mediaSourceParams`. Core uses it for sandbox path normalization and outbound media access. Scope it per action, so a profile-only media parameter is not normalized on actions like `send`.

Discovery receives this scope, so a plugin can show or hide actions by account, room, thread, or requester:

- `accountId`, `agentId`, `sessionKey`, `sessionId`
- `currentChannelId`, `currentThreadTs`, `currentMessageId`
- `chatType` (`direct`, `group`, or `channel`); absent when the inbound route did not establish it, so do not infer it from a channel id
- trusted inbound `requesterSenderId`

Keep the execution runtime in your own plugin modules. There are no `plugin-sdk/*-action-runtime` subpaths, and core does not import channel-branded helpers. Bundled plugins must not re-export their own `openclaw/plugin-sdk/<plugin-id>` facade from `runtime-api.ts`; those facades are compatibility shims. Use local exports and generic subpaths such as `openclaw/plugin-sdk/channel-policy`, `openclaw/plugin-sdk/runtime-store`, or `openclaw/plugin-sdk/webhook-ingress`.

For polls:

- `outbound.sendPoll` is the shared baseline for channels that fit the common poll model.
- `actions.handleAction("poll")` is preferred for channel-specific poll semantics. It runs before the shared poll parser, so it can accept extra fields.

See [Plugin architecture internals](/plugins/architecture-internals) for the startup sequence.

## Capability ownership model

A **plugin** is the ownership boundary for a company or a feature. A **capability** is a core contract that several plugins can implement or consume.

| Plugin kind              | Owns                                                                                        | Examples                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Vendor multi-capability  | All of that vendor's OpenClaw-facing surfaces                                               | `google`: text inference, CLI backend, embeddings, speech, realtime voice, media understanding, image/music/video generation, web search. `openai`: text inference, embeddings, speech, realtime transcription and voice, media understanding, image generation. `minimax`: text inference, media understanding, speech, image/music/video generation, web search. |
| Vendor single-capability | One surface, until it needs more                                                            | `arcee` and `chutes`: text inference. `microsoft`: speech.                                                                                                                                                                                                                                                                                                         |
| Feature                  | The full feature surface, consuming shared capabilities instead of importing vendor plugins | `voice-call`: call transport, tools, CLI, routes, and Twilio media-stream bridging.                                                                                                                                                                                                                                                                                |

Channels consume shared capabilities and do not depend on which vendor provides them. To add a new domain, define the capability in core, expose it through the typed plugin API and runtime, wire channels and features to it, then let vendor plugins register implementations. See [Adding capabilities](/plugins/adding-capabilities).

### Capability layering

| Layer                  | Owns                                                                                                            |
| ---------------------- | --------------------------------------------------------------------------------------------------------------- |
| Core capability        | Shared orchestration, policy, fallback, config merge rules, delivery semantics, typed contracts                 |
| Vendor plugin          | Vendor APIs, auth, model catalogs, speech synthesis, image generation, video backends, usage endpoints          |
| Channel/feature plugin | Integrations such as Discord, Slack, or voice-call that consume core capabilities and present them on a surface |

For example, core owns reply-time TTS policy, fallback order, prefs, and channel delivery. `elevenlabs`, `google`, `microsoft`, and `openai` own synthesis. `voice-call` consumes the telephony TTS runtime helper.

### Multi-capability company plugin example

```ts
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { exampleAiMedia } from "./exampleai-media.js";

export default definePluginEntry({
  id: "exampleai",
  name: "ExampleAI",
  description: "ExampleAI models and media capabilities.",
  register(api) {
    api.registerProvider({
      id: "exampleai",
      // auth/model catalog/runtime hooks
    });

    api.registerSpeechProvider({
      id: "exampleai",
      // vendor speech config — implement the SpeechProviderPlugin interface directly
    });

    api.registerMediaUnderstandingProvider({
      id: "exampleai",
      capabilities: ["image", "audio", "video"],
      describeImage: (req) => exampleAiMedia.describeImage(req),
      transcribeAudio: (req) => exampleAiMedia.transcribeAudio(req),
      describeVideo: (req) => exampleAiMedia.describeVideo(req),
    });

    api.registerWebSearchProvider({
      id: "exampleai-search",
      createTool() {
        // Return the vendor-owned web search tool.
      },
    });
  },
});
```

Provider request translation and HTTP helpers stay in the vendor plugin. Channels and feature plugins call `api.runtime.*` helpers, not vendor code.

<a id="capability-example-video-understanding" />

Media understanding follows the same model: core defines the contract and fallback behavior, vendor plugins register `describeImage`, `transcribeAudio`, and `describeVideo` as applicable, and channels consume the shared behavior. Video generation uses `api.registerVideoGenerationProvider(...)` in the same way.

## Contracts and enforcement

`OpenClawPluginApi` defines the supported registration points and runtime helpers. The registry validates registrations as plugins load. Duplicate provider ids, duplicate speech provider ids, and malformed registrations produce plugin diagnostics. Contract tests assert which bundled plugin owns each model provider, speech provider, and web search provider.

### What belongs in a contract

A good contract is typed, small, capability-specific, owned by core, reusable by several plugins, and usable by channels without vendor knowledge.

Avoid vendor policy hidden in core, escape hatches that bypass the registry, channel code that reaches into a vendor implementation, and ad hoc runtime objects outside `OpenClawPluginApi` or `api.runtime`.

## Skill previews

The Control UI previews a declared plugin skill without installing or executing it. Opening a preview loads the file list and `SKILL.md`; other files load when you select them, and failed reads can be retried.

Catalog previews are pinned to the selected package version and verify paths, sizes, and SHA-256 hashes. Installed previews stay inside the plugin root, reject unsafe links, and reject a changed plugin version. Both enforce file-count, tree-depth, per-file, and total bundle limits. Reopen the preview to see installed files edited in place.

## Execution model

Native OpenClaw plugins run **in-process** with the Gateway. They are not sandboxed. A loaded native plugin has the same process-level trust boundary as core code.

<Warning>
Native plugin implications: a plugin can register tools, network handlers, hooks, and services; a plugin bug can crash or destabilize the gateway; and a malicious native plugin is equivalent to arbitrary code execution inside the OpenClaw process.
</Warning>

Plugin authors must handle asynchronous errors from their own clients and sockets; see [Handle native client errors](/plugins/sdk-runtime#handle-native-client-errors).

Compatible bundles are safer by default because OpenClaw treats them as metadata and content packs, mostly bundled skills.

Use allowlists and explicit install/load paths for non-bundled plugins. Treat workspace plugins as development-time code, not production defaults.

Bundled workspace packages are named `@openclaw/<id>`, or use an approved typed suffix such as `-provider`, `-plugin`, `-speech`, `-sandbox`, or `-media-understanding` when the package exposes a narrower role.

<Note>
**Trust note:** `plugins.allow` permits **plugin ids** to load. It does not verify source provenance or choose which same-id copy loads. An auto-discovered workspace plugin does not shadow a bundled plugin merely because that id is enabled or allowlisted.

An unverified-source warning logs once per plugin until its source or provenance changes or the Gateway restarts. `openclaw plugins inspect <id>` still shows the diagnostic.

To override a plugin locally, set `plugins.load.paths`. Tracked global installs can also override ordinary bundled copies. On source installs, plugins built with the host take priority over tracked globals, including when `OPENCLAW_DEV_SOURCE_ROOT` is unset. See [Discovery precedence](/plugins/manifest/package-json#discovery-precedence-duplicate-plugin-ids) for the full order.

A configured path or install record that points to the host's own bundled plugin tree keeps bundled provenance. A different local copy does not inherit trust from its name or allowlist entry. Trust comes from the manifest and code on disk, so a corrupted install record cannot widen it. See [development debugging](</help/debugging#dev-profile-%2B-dev-gateway-(--dev)>).
</Note>

## Export boundary

Keep capability registration public. Do not export bundled-plugin-specific helper subpaths, internal runtime plumbing, vendor convenience helpers, or setup and onboarding implementation details.

Keep owner-specific helpers inside the owning plugin package. Promote only reusable host behavior to generic SDK contracts such as `plugin-sdk/gateway-runtime`, `plugin-sdk/security-runtime`, and injected plugin API capabilities.

## Internals and reference

For the load pipeline, registry model, provider runtime hooks, Gateway HTTP routes, message tool schemas, channel target resolution, provider catalogs, and context engine plugins, see [Plugin architecture internals](/plugins/architecture-internals).

## Related

- [Building plugins](/plugins/building-plugins)
- [Plugin manifest](/plugins/manifest)
- [Plugin SDK setup](/plugins/sdk-setup)
- [Context engines](/concepts/context-engine)
- [Plugin Runtime](/plugins/sdk-runtime) - the `api.runtime` helpers plugins call
