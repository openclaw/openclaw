---
summary: "Plugin internals: capability model, ownership, contracts, reload behavior, and trust"
read_when:
  - Building or debugging native OpenClaw plugins
  - Understanding the plugin capability model or ownership boundaries
  - Working out what a plugin reload picks up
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

- `register()` and module evaluation are synchronous. Register callable hooks before readiness. Load expensive implementations in your async service lifecycle or on first asynchronous use.
- For CLI commands, pass parse-time metadata with `registerCli(..., { descriptors: [...] })`. The CLI module itself can load on first invocation.
- A plugin with pending data migrations stays blocked until `openclaw doctor --fix` completes them. It can declare explicit recovery CLI subtrees in its Doctor contract.
- A failed registration is rolled back and stays visible in plugin diagnostics. It does not block healthy plugins.

### Web provider ownership

If several plugins declare the same web provider ID, the first permitted plugin in manifest order owns it. If that plugin fails or omits the provider, explicit requests fail; no other plugin takes over. Disabled plugins do not claim the ID.

Web-fetch execution awaits necessary cold provider discovery through the asynchronous loader, which prepares external plugin sources in the existing worker. Provider selection and undeclared-provider discovery stay the same; plugin evaluation and registration still run in their original owner.

### Plugin metadata snapshot and lookup table

The Gateway reads its plugin inventory at startup and reuses it until you install, update, remove, or reload a plugin. See [Plugin cache boundary](/plugins/architecture-internals/load-pipeline#plugin-cache-boundary).

- A plugin that fails to load is unavailable, but healthy plugins keep working. Inspect it with `openclaw plugins inspect <id> --runtime --json`. Run `openclaw doctor --fix` for supported installation repairs or fix the plugin code, then reload the plugin.
- Gateway `plugins.list` answers without waiting for hosted catalog data and includes a pending diagnostic. Refresh the list to read the completed facts.
- `resolveEffectiveEnableState` accepts `rootConfig`. An explicit normalized `config` takes precedence.

#### What a reload does

[`openclaw plugins reload`](/cli/plugins/uninstall-and-update#reload) replaces the requested plugins and keeps unchanged ones running. A retained plugin keeps its registration and its original `api` object, so `api.pluginConfig` stays the registration-time snapshot. Plugins with hot or no-op config policies must read those settings from the current runtime config.

| Stage             | Behavior                                                                                                                                                                                                                    |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Drain             | New agent runs wait while current runs finish, for up to 20 seconds, or ten minutes with `--wait`. If work does not finish, the reload fails and the previous version keeps serving. The deadline never cancels agent runs. |
| Retry             | New plugin versions and config changes apply automatically after the work finishes, unless `gateway.reload.mode` is `off`. For same-version source edits, or with reload off, retry yourself or use `--wait`.               |
| Start and cleanup | Candidate startup and service cleanup each have a five-second deadline.                                                                                                                                                     |
| Failure           | If the replacement cannot start, OpenClaw tries to restore the previous code and config. If an error happens after the switch, the new version stays active and the error is reported.                                      |
| Unsafe recovery   | Detailed readiness reports `failing: ["plugin-reload"]` with the plugin IDs and a reason. Retry `openclaw plugins reload <id>` after the work settles, or restart the Gateway.                                              |
| Success           | The Gateway logs the replacement and emits `plugins.changed`. Connected clients refresh.                                                                                                                                    |

While a reload is pending, `status` reports it with its drain deadline in JSON. Do not reload a plugin from its own active callback; that request fails. If plugins that call each other cannot finish, cancel `--wait` or restart the Gateway.

When a config edit waits for a busy plugin, `config.set`, `config.patch`, `config.apply`, `agents.create`, `agents.update`, and `agents.delete` report it as not applied, with the saved revision, the reason, and when it can apply. The Control UI shows **Saved; waiting to apply**. The previous plugin configuration stays active until the automatic retry succeeds or the Gateway restarts.

Queued replies keep their order and wait for the replacement. If the plugin stays disabled, saved messages are kept until you enable it again. A final reply is not delivered if its channel settings, owning-plugin settings, or Telegram bot credential changed during the reload.

### Runtime instance and source lifetime

Non-bundled plugins run from a captured copy of their source, so later edits apply only on the next reload.

| Plugin source                            | What reload picks up                                                                                                                                                                                                                                           |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| External on-disk plugin                  | Updated source and dependencies.                                                                                                                                                                                                                               |
| Bundled plugin, host, or SDK code        | Registrations only, with `restartRequired: true`. Rebuild if the installation loads compiled output, then restart the Gateway.                                                                                                                                 |
| Bundled plugin code during development   | Its own package tree and the build chunks listed in `dist/runtime-dependency-ownership.json`, when `OPENCLAW_DEV_RELOAD_BUNDLED_PLUGINS=1` is set. See [reload edited bundled code](/cli/plugins/uninstall-and-update#development-reload-edited-bundled-code). |
| Code embedded in a standalone executable | Nothing. Build a new executable. It ignores the development variable.                                                                                                                                                                                          |

What to know when you write or package a plugin:

- Keep top-level await out of synchronous entrypoints. Start asynchronous work from lifecycle callbacks or a later dynamic import. Dynamic TypeScript imports support top-level await.
- `import.meta.url`, `import.meta.filename`, `import.meta.dirname`, `__filename`, and `__dirname` point to the captured source, so relative asset reads work.
- Package shared inputs as dependencies. Linked non-module resources outside the plugin root are not captured.
- A first `import()` or `require()` after load can observe later source edits.
- With Jiti TypeScript paths (`JITI_TSCONFIG_PATHS`), keep the tsconfig files available while the plugin is active.
- Source hosts need a native TypeScript loader. On Bun, local package import and export targets must exist before loading.
- Edit plugin sources between Doctor runs, not during one.
- Stopping a plugin allows five seconds for ordinary calls and refuses late results. See [Plugin lifecycle and cleanup](/plugins/sdk-runtime#plugin-lifecycle-and-cleanup).

Errors you may need to act on:

| Symptom                                                | Action                                                                                                                                               |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| A native dependency resolves a different OpenClaw host | The error names the peer path, resolved target, and selected host. Run `openclaw doctor --fix` with that host, then reload the plugin.               |
| The plugin asks for file symlink support               | Enable file symlinks on that system. Other plugins keep loading.                                                                                     |
| Less than 512 MiB free                                 | OpenClaw refuses a new capture on that volume. Free space and retry. Captures on the state volume fall back to the system temporary directory first. |
| Native reference verification makes no progress        | After 180 seconds the model-catalog worker stops and names the plugin. Reload the plugin or restart the Gateway.                                     |

#### Captured files and cleanup

Source copies live under `<stateDir>/tmp/plugin-captures/`. State backups exclude this directory because its contents can be rebuilt. There is no disk quota. The Gateway removes unused copies at startup and then hourly while it is idle; files that are in use are kept.

`openclaw doctor` reports older untracked copies in the state temporary directory, `~/.openclaw/tmp`, the system temporary directory, `/tmp` on POSIX hosts, and recorded service `TMPDIR` locations. `openclaw doctor --fix` removes them only when it can confirm that no other OpenClaw process is running, and prints what it removed. Windows and container environments only report. For a container that shares the host's temporary directory, stop the OpenClaw containers and run Doctor on the host.

#### Model catalog workers

Provider discovery has a 180-second deadline and a 512 MiB heap limit, separate from the Gateway's heap flags. When it fails, the Gateway logs the reason, counts it in `status` as `workerPools.modelCatalog.workerFailures`, and normally retries.

### Activation planning

OpenClaw finds the plugins relevant to a command, provider, channel, route, agent harness, or capability before it loads any of them. It reads `activation.*` fields first, then falls back to `providers`, `channels`, `commandAliases`, `setup.providers`, `contracts.tools`, and hooks.

<Warning>
Do not treat `activation` as a lifecycle hook or a replacement for `register(...)`. It is metadata used to narrow loading. Prefer ownership fields when they already describe the relationship.
</Warning>

### Channel plugins and the shared message tool

Core owns one shared `message` tool, its prompt wiring, session and thread bookkeeping, and dispatch. Channel plugins do not register their own send, edit, or react tools. They own action discovery, capability discovery, channel-specific schema fragments, session conversation grammar (how conversation ids encode thread ids or inherit from parents), and the final action.

Implement `ChannelMessageActionAdapter.describeMessageTool(...)` to return visible actions, capabilities, and schema contributions together. Action names are a closed, core-owned vocabulary: add a name through a core PR, not at runtime.

When a parameter carries a local path or media URL, also return `mediaSourceParams`, scoped per action. Core uses it for sandbox path normalization and outbound media access.

Discovery receives this scope, so a plugin can show or hide actions by account, room, thread, or requester:

- `accountId`, `agentId`, `sessionKey`, `sessionId`
- `currentChannelId`, `currentThreadTs`, `currentMessageId`
- `chatType` (`direct`, `group`, or `channel`); absent when the inbound route did not establish it, so do not infer it from a channel id
- trusted inbound `requesterSenderId`

Keep the execution runtime in your own plugin modules. There are no `plugin-sdk/*-action-runtime` subpaths. Bundled plugins must not re-export their own `openclaw/plugin-sdk/<plugin-id>` facade from `runtime-api.ts`. Use local exports and generic subpaths such as `openclaw/plugin-sdk/channel-policy`, `openclaw/plugin-sdk/runtime-store`, or `openclaw/plugin-sdk/webhook-ingress`.

For polls:

- `outbound.sendPoll` is the shared baseline for channels that fit the common poll model.
- `actions.handleAction("poll")` is preferred for channel-specific poll semantics. It runs before the shared poll parser, so it can accept extra fields.

## Capability ownership model

A **plugin** is the ownership boundary for a company or a feature. A **capability** is a core contract that several plugins can implement or consume.

| Plugin kind              | Owns                                                                                        | Examples                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Vendor multi-capability  | All of that vendor's OpenClaw-facing surfaces                                               | `google`, `openai`, `minimax`                                                       |
| Vendor single-capability | One surface, until it needs more                                                            | `arcee` and `chutes`: text inference. `microsoft`: speech.                          |
| Feature                  | The full feature surface, consuming shared capabilities instead of importing vendor plugins | `voice-call`: call transport, tools, CLI, routes, and Twilio media-stream bridging. |

Channels consume shared capabilities and do not depend on which vendor provides them. To add a new domain, see [Adding capabilities](/plugins/adding-capabilities).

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

`OpenClawPluginApi` defines the supported registration points and runtime helpers. The registry validates registrations as plugins load. Duplicate provider ids, duplicate speech provider ids, and malformed registrations produce plugin diagnostics.

### What belongs in a contract

A good contract is typed, small, capability-specific, owned by core, reusable by several plugins, and usable by channels without vendor knowledge.

Avoid vendor policy hidden in core, escape hatches that bypass the registry, channel code that reaches into a vendor implementation, and ad hoc runtime objects outside `OpenClawPluginApi` or `api.runtime`.

## Skill previews

The Control UI previews a declared plugin skill without installing or executing it. Catalog previews are pinned to the selected package version and verify hashes. Installed previews stay inside the plugin root. Reopen the preview to see installed files edited in place.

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
`plugins.allow` permits **plugin ids** to load. It does not verify source provenance or choose which same-id copy loads.

To override a plugin locally, set `plugins.load.paths`. Tracked global installs can also override ordinary bundled copies. On source installs, plugins built with the host take priority over tracked globals. See [Discovery precedence](/plugins/manifest/package-json#discovery-precedence-duplicate-plugin-ids) for the full order.

`openclaw plugins inspect <id>` shows a diagnostic when a plugin's source is unverified. A local copy does not inherit trust from its name or allowlist entry.
</Note>

## Export boundary

Keep capability registration public. Do not export bundled-plugin-specific helper subpaths, internal runtime plumbing, vendor convenience helpers, or setup and onboarding implementation details. Keep owner-specific helpers inside the owning plugin package.

## Internals and reference

For the load pipeline, registry model, provider runtime hooks, Gateway HTTP routes, message tool schemas, channel target resolution, provider catalogs, and context engine plugins, see [Plugin architecture internals](/plugins/architecture-internals).

## Related

- [Building plugins](/plugins/building-plugins)
- [Plugin manifest](/plugins/manifest)
- [Plugin SDK setup](/plugins/sdk-setup)
- [Context engines](/concepts/context-engine)
- [Plugin Runtime](/plugins/sdk-runtime) - the `api.runtime` helpers plugins call
