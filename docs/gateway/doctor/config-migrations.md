---
summary: "Config normalization, legacy config key migrations, and update-time schema publication"
title: "Config and migration repairs"
read_when:
  - Doctor reports a legacy config key or a failed config migration
  - You are adding or modifying a config migration
---

Run `openclaw doctor --fix` to move an old config to the current format. This page lists every renamed or removed key and the repairs with extra rules.

## How migrations run

| Trigger                                        | What it does                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `openclaw doctor --fix`                        | Applies every repair on this page. It saves the original first, in `openclaw.json.bak` and `.bak.1` through `.bak.4`.                                                                                                                                                                                  |
| `openclaw update`                              | Runs the new version's Doctor before using the new config.                                                                                                                                                                                                                                             |
| Direct Git, package-manager, or binary upgrade | Doctor does not run automatically. Run `openclaw doctor --fix` before normal commands or Gateway startup.                                                                                                                                                                                              |
| Gateway startup                                | Applies deterministic config and stored automation migrations, but does not rewrite legacy config keys. It stops with an `openclaw doctor --fix` hint when legacy config is invalid. A read-only config gets a warning and stays unchanged. A failed migration is named and retried on the next start. |
| `openclaw node run` and the macOS node worker  | Save the repair with a backup when the config is writable, unmanaged, lacks `gateway.mode: "local"`, and the result is valid.                                                                                                                                                                          |
| Ordinary config reads and writes               | Require the current format and repair nothing.                                                                                                                                                                                                                                                         |

- If one plugin's repair fails, Doctor keeps that config as it was, reports the failure, and continues. Repair the plugin, then rerun `openclaw doctor --fix`.
- Doctor keeps models that a provider still serves. If a model migration changes between subscription, metered API-key, and CLI credentials, Doctor reports the consumer, model, and both routes. `openclaw update status` lists repairs waiting for plugin installation.
- Configs stamped `2026.11.6` or earlier without a primary model keep their former implicit one. Doctor saves it and records `meta.migrations.utilityModelSeparation: true`; the notice explains how to change it.
- Agent-local `models.json` files are read but never changed. In `models.mode: "replace"`, only explicit providers count.

## Legacy config keys

Doctor applies these renames and removals. An existing value at the current key wins unless the note says otherwise.

| Old key                                                                                                        | New key                                                             | Notes                                                                                                   |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `plugins.entries.<id>.hooks.allowPromptInjection`                                                              | `plugins.entries.<id>.hooks.allowPromptModification`                | [Details](#plugin-prompt-modification-permission)                                                       |
| `gateway.controlUi.experimental.claws`                                                                         | `gateway.controlUi.experimental.templates`                          | Boolean preserved                                                                                       |
| `tools.toolSearch.mode: "code"`                                                                                | `tools.toolSearch.mode: "tools"`                                    | Structured Tool Search                                                                                  |
| `tools.toolSearch.codeTimeoutMs`                                                                               | removed                                                             | Tool Search activation preserved                                                                        |
| `tools.codeMode.runtime: "quickjs-wasi"` (global and per-agent)                                                | `tools.codeMode.executor: "quickjs"`                                | Configs with no runtime use the `node` default; see [Code Mode executors](/tools/code-mode/executors)   |
| `tools.codeMode.languages`, `agents.entries.*.tools.codeMode.languages`                                        | removed                                                             | Code Mode runs JavaScript; activation and limits preserved                                              |
| `talk.voiceId`, `talk.voiceAliases`, `talk.modelId`, `talk.outputFormat`, `talk.apiKey`                        | missing `talk.providers.<provider>` fields                          | Filled by the ElevenLabs plugin; see [Talk speech fields](#talk-speech-fields)                          |
| `messages.tts`                                                                                                 | top-level `tts`                                                     | Old `prefsPath` kept in shared machine state; the preferences file stays intact                         |
| `messages.tts.<provider>` (`openai`/`elevenlabs`/`microsoft`/`edge`)                                           | `tts.providers.<provider>`                                          |                                                                                                         |
| `messages.tts.provider: "edge"` / `messages.tts.providers.edge`                                                | `tts.provider: "microsoft"` / `tts.providers.microsoft`             |                                                                                                         |
| `tts.enabled` (root, agents, supported channels and accounts, Discord `voice.tts`, Voice Call defaults)        | `auto` at the same scope                                            | `true` → `"always"`, `false` → `"off"`; an existing `auto` wins. Omit both to inherit a parent mode     |
| TTS speaker fields `voice` / `voiceName` / `voiceId`                                                           | `speakerVoice` / `speakerVoiceId`                                   |                                                                                                         |
| `plugins.entries.voice-call.config.tts.<provider>`                                                             | `plugins.entries.voice-call.config.tts.providers.<provider>`        |                                                                                                         |
| `plugins.entries.voice-call.config.tts.provider: "edge"` / `...tts.providers.edge`                             | `provider: "microsoft"` / `...tts.providers.microsoft`              |                                                                                                         |
| `plugins.entries.voice-call.config.provider: "log"`                                                            | `"mock"`                                                            | Voice Call plugin migration                                                                             |
| `plugins.entries.voice-call.config.twilio.from`                                                                | `plugins.entries.voice-call.config.fromNumber`                      | Voice Call plugin migration                                                                             |
| `plugins.entries.voice-call.config.streaming.sttProvider`                                                      | `plugins.entries.voice-call.config.streaming.provider`              | Voice Call plugin migration                                                                             |
| `plugins.entries.voice-call.config.streaming.openaiApiKey` / `sttModel` / `silenceDurationMs` / `vadThreshold` | `plugins.entries.voice-call.config.streaming.providers.openai.*`    | Voice Call plugin migration                                                                             |
| `realtime.agentContext.includeSystemPrompt` (Voice Call)                                                       | current Voice Call realtime shape                                   | Voice Call plugin migration                                                                             |
| `talk.realtime.voice`, Discord realtime `voice`                                                                | `speakerVoice`                                                      |                                                                                                         |
| `tools.exec.security` + `tools.exec.ask`                                                                       | `tools.exec.mode`                                                   |                                                                                                         |
| `tools.exec.timeoutSec`                                                                                        | `tools.exec.timeoutSeconds`                                         |                                                                                                         |
| `session.idleMinutes`                                                                                          | `session.reset.idleMinutes`                                         |                                                                                                         |
| `threadBindings.spawnSubagentSessions`, `threadBindings.spawnAcpSessions`                                      | `threadBindings.spawnSessions`                                      | An explicit `spawnSessions` wins at each session, channel, or account scope; otherwise any `false` wins |
| `session.maintenance.pruneDays`, `session.resetByType.dm`                                                      | `session.maintenance.pruneAfter`, `session.resetByType.direct`      |                                                                                                         |
| `session.maintenance.rotateBytes`                                                                              | removed                                                             | No replacement; other [session maintenance settings](/gateway/config-agents/sessions#session) stay      |
| `messages.responsePrefix` with explicit channel blocks                                                         | channel/account `responsePrefix`                                    | Global fallback kept for implicit and custom channels                                                   |
| `channels.whatsapp.messagePrefix`, `messages.messagePrefix`                                                    | `channels.whatsapp.responsePrefix`                                  |                                                                                                         |
| `channels.whatsapp.ackReaction`                                                                                | `messages.ackReaction` and `ackReactionScope`                       | Where translatable                                                                                      |
| `web.enabled`                                                                                                  | `channels.whatsapp.enabled`                                         |                                                                                                         |
| Discord, Google Chat, Slack `dm.policy`, `dm.allowFrom`                                                        | `dmPolicy`, `allowFrom` at the same scope                           | Review conflicts manually                                                                               |
| `channels.slack.identity`                                                                                      | `channels.slack.postAs`                                             |                                                                                                         |
| channel/account `heartbeat` or `heartbeatVisibility` blocks                                                    | ordinary automation delivery                                        | [Heartbeat cutover](#heartbeat-to-ordinary-automations)                                                 |
| `meta.lastTouchedAt`, hook installs, cron store, bundled discovery, global TTS prefs path                      | shared SQLite state                                                 |                                                                                                         |
| `models.providers.*.api: "openai"`                                                                             | `"openai-completions"`                                              | Startup skips providers with an unknown future `api` value                                              |
| `models.providers.*.contextTokens`, `contextWindow` (provider level)                                           | per-model entries                                                   | Existing per-model values win; unrepresentable agent caps are reported                                  |
| `plugins.entries.github-copilot.config.discovery.enabled`                                                      | removed                                                             | Copilot refreshes its catalog automatically                                                             |
| `mcp.servers.*.type`, `nodeHost.mcp.servers.*.type`                                                            | `transport`                                                         | `http` → `streamable-http`, `sse` → `sse`; `type: "stdio"` removed                                      |
| `disabled` in `mcp.servers.*` and `nodeHost.mcp.servers.*`                                                     | `enabled` (inverted)                                                | An existing `enabled` boolean wins                                                                      |
| MCP `connectTimeout` / `connect_timeout` / `timeout`                                                           | `connectionTimeoutMs` / `requestTimeoutMs`                          |                                                                                                         |
| MCP `workingDirectory`                                                                                         | `cwd`                                                               | Both MCP server maps                                                                                    |
| MCP `supports_parallel_tool_calls`, `ssl_verify`, `client_cert`, `client_key`                                  | `supportsParallelToolCalls`, `sslVerify`, `clientCert`, `clientKey` | Both MCP server maps                                                                                    |
| MCP `codex.default_tools_approval_mode`                                                                        | `codex.defaultToolsApprovalMode`                                    | Both MCP server maps                                                                                    |
| `tools.media.image/audio/video.models`                                                                         | `tools.media.models` with `capabilities`                            | An audio-only model gains `capabilities: ["audio"]`                                                     |
| `tools.media.asyncCompletion`                                                                                  | removed                                                             |                                                                                                         |
| media model `deepgram` options                                                                                 | `providerOptions.deepgram`                                          |                                                                                                         |
| `tools.message.allowCrossContextSend` (root and per-agent)                                                     | `tools.message.crossContext`                                        | Effective permissions preserved, including a per-agent `false`                                          |
| `tools.web.x_search.apiKey`                                                                                    | `plugins.entries.xai.config.webSearch.apiKey`                       |                                                                                                         |
| `tools.web.x_search` `enabled`, `model`, `inlineCitations`, `maxTurns`, `timeoutSeconds`, `cacheTtlMinutes`    | `plugins.entries.xai.config.xSearch`                                | Existing plugin settings win                                                                            |
| `agents.defaults.pdfMaxBytesMb`                                                                                | `agents.defaults.pdfMaxMb`                                          |                                                                                                         |
| generation model defaults                                                                                      | `agents.defaults.mediaModels.{image,video,music}`                   |                                                                                                         |
| top-level `defaultModel`                                                                                       | `agents.defaults.model`                                             |                                                                                                         |
| `agents.list`                                                                                                  | keyed `agents.entries`                                              | [Agent roster migration](#agent-roster-migration)                                                       |
| `bindings[].match.peer.kind: "dm"`                                                                             | `"direct"`                                                          | Route and ACP bindings; only the exact lowercase value changes                                          |
| `agents.entries.<id>.workspace: null`                                                                          | removed                                                             | Normal workspace resolution applies                                                                     |
| `agents.defaults.models` as an allowlist                                                                       | `agents.defaults.modelPolicy.allow`                                 | [Copied model allowlists](#copied-model-allowlists)                                                     |
| `agents.defaults.compaction.memoryFlush.model`                                                                 | removed                                                             | [Details](#memory-flush-model-selection)                                                                |
| `agents.defaults.silentReply.internal`, `surfaces.*.silentReply.internal`                                      | removed                                                             | `silentReply.group` preserved; see [Silent replies](/concepts/messages#silent-replies)                  |
| top-level `memorySearch`, `agents.defaults.memorySearch`                                                       | `memory.search`                                                     |                                                                                                         |
| `agents.entries.*.memorySearch` (and `agents.list` entries)                                                    | `agents.entries.*.memory.search`                                    | Single-file agent includes stay in their file                                                           |
| `memorySearch.provider: "auto"`                                                                                | `"openai"`                                                          |                                                                                                         |
| `browser.ssrfPolicy.hostnameAllowlist`                                                                         | `browser.ssrfPolicy.allowedHostnames`                               | Wildcard-aware                                                                                          |
| sandbox browser `enableNoVnc`                                                                                  | `noVncEnabled`                                                      |                                                                                                         |
| root `media`                                                                                                   | `attachments`                                                       |                                                                                                         |
| root `audit`                                                                                                   | `logging.audit`                                                     |                                                                                                         |
| `gateway.nodes.skills.enabled`                                                                                 | `gateway.nodes.allowSkills`                                         |                                                                                                         |
| `gateway.nodes.allowCommands` / `denyCommands`                                                                 | `gateway.nodes.commands.allow` / `deny`                             |                                                                                                         |
| `gateway.tailscale.resetOnExit`, `commands.ownerDisplay`                                                       | removed                                                             |                                                                                                         |
| `cron.failureDestination`                                                                                      | destination fields on `cron.failureAlert`                           |                                                                                                         |
| `gateway.controlUi.chatMessageMaxWidth`, presentation-only `ui.prefs` keys                                     | removed                                                             | Text scale, chat width, and sidebar activity are browser-local                                          |
| top-level `tui`                                                                                                | removed                                                             | The TUI footer uses the compact default                                                                 |
| `plugins.entries.codex.config.codexDynamicToolsProfile`                                                        | removed                                                             | Codex keeps its native workspace tools native                                                           |
| `commands.modelsWrite`                                                                                         | removed                                                             | `/models add` is deprecated                                                                             |
| `plugins.openai-codex` policy IDs                                                                              | `plugins.openai`                                                    |                                                                                                         |
| `security.preset`                                                                                              | removed                                                             | [Details](#removed-security-presets)                                                                    |
| `plugins.installs: {}` (empty)                                                                                 | removed                                                             | SQLite plugin index preserved                                                                           |
| `toolsBySender` unprefixed keys                                                                                | `id:` keys                                                          | [Details](#sender-tool-policies)                                                                        |
| Tlon flat `allowPrivateNetwork`                                                                                | `network.dangerouslyAllowPrivateNetwork`                            | [Details](#channel-private-network-opt-ins)                                                             |
| `webhookPort`, `webhookHost`; Teams `webhook.port`                                                             | `legacyWebhook: { port, host? }`; `legacyWebhook.port`              | [Details](#channel-webhook-listeners)                                                                   |
| `plugins.slots.contextEngine` set to a plugin ID                                                               | the plugin's declared engine ID                                     | [Details](#context-engine-plugin-id-selectors)                                                          |
| `cloudWorkers.profiles.<id>.settings.setupEnv`                                                                 | `settings.setupSecrets`                                             | [Details](#cloud-setup-secret-migration)                                                                |
| `skills.workshop.autonomous.enabled`, `skills.workshop.approvalPolicy`, `skills.workshop.maxPending`           | `autonomous.mode`                                                   | `true` → `"propose"`, `false` → `"off"`; queue settings removed                                         |
| `skills.workshop` (`autonomous.mode`, `autonomous.channelNotices`, `maxSkillBytes`)                            | `plugins.entries.skill-workshop.config`                             | Existing plugin settings win                                                                            |
| `diagnostics.memoryPressureSnapshot`, `diagnostics.memoryPressureBundle`                                       | removed                                                             | No automatic capture replaces it; see [diagnostics](/gateway/diagnostics)                               |
| runtime, channel, and final-layout tuning knobs retired in 2026.7                                              | removed                                                             | Built-in defaults apply                                                                                 |

Doctor prints one notice for removed tuning knobs, for example: `Removed retired runtime tuning knobs: diagnostics.memoryPressureSnapshot; built-in defaults now apply.`

Plugin bundle files keep their external MCP `type` format; an unknown bundle HTTP transport is rejected. Channel and account TTS overrides use the channel's supported schema; Feishu accepts `tts.providers.<provider>`.

### Talk speech fields

The ElevenLabs plugin fills missing speech fields for `talk.provider`, the sole provider, or `elevenlabs` when none exists. With several providers and no selection, set `talk.provider` to a key in `talk.providers`, then run `openclaw doctor --fix`.

## Repairs with extra rules

### Inbound webhook base paths

Enabled inbound hooks must use a dedicated subpath. Doctor backs up the config
and removes an invalid `hooks.path`, restoring the default `/hooks` without
changing the token or other hook settings. Update external senders to use
`/hooks`, or set a different dedicated path. Valid paths and disabled hooks are
left unchanged.

### Plugin prompt-modification permission

Doctor copies explicit `true` and `false` values to `allowPromptModification`. Conflicting or invalid values stop the repair; fix the reported keys and rerun Doctor. Inspection responses keep the `grants.hooks.allowPromptInjection` field for API compatibility.

### Code Mode executor

An explicit deny or disabled entry for `code-mode-quickjs` still blocks an explicit QuickJS selection. Read [Code Mode executors](/tools/code-mode/executors) before you enable Node execution: `node:vm` is not a security boundary.

### Retired A2UI widgets

A2UI widgets and the `registerBoardWidgetContentKind` Plugin SDK API are removed. Use [`show_widget`](/tools/show-widget) with `kind: "html"`. Calls with `kind: "a2ui"` fail with `A2UI widgets were removed; use kind "html"`.

<Warning>
Doctor backs up the agent database, then deletes stored A2UI widgets (`pluginKind: "canvas:a2ui"` or `registeredContentKind: "a2ui"`). It does not convert them to HTML. Other widgets that used the retired API become inert HTML source previews.
</Warning>

### Retired Access plugin

The OpenClaw ID Access page is part of the Control UI at `/access`. Doctor removes `openclaw-id-access` from `plugins.allow`, `plugins.deny`, and `plugins.entries`. An allowlist that named only this plugin becomes empty, which allows all plugins. Old `/plugin?plugin=openclaw-id-access&id=access` links still open `/access`.

### Skill library tool split

Personal-library authoring uses the `skill_library` tool, not `skill_workshop`. Doctor adds `skill_library` once wherever a tool policy named `skill_workshop`, then records `meta.migrations.skillLibraryToolSplit: true`. In `tools.gatewayPolicy`, it grants only the actions both tools share.

### Skill Workshop plugin policy

Skill Workshop is the bundled `skill-workshop` plugin, enabled by default. Until `meta.migrations.skillWorkshopPlugin: true` is recorded, older `skill-workshop` plugin entries and denies are ignored, and config writes that change `plugins` are refused. Run `openclaw doctor --fix`, then retry. Doctor removes the older policy and adds `skill-workshop` to a non-empty `plugins.allow`. Afterward, an exclusive `plugins.allow` without `skill-workshop`, or `plugins.enabled: false`, keeps Workshop off.

### Group allowlist fallback

For channels with legacy DM sender fallback, Doctor copies `allowFrom` into an absent `groupAllowFrom`. Explicit lists, including `[]`, are kept. Nothing is copied when `groupPolicy` disables groups.

### Copied model allowlists

A copied `agents.defaults.modelPolicy.allow` list hides models added later. When it holds only the exact `agents.defaults.models` keys, interactive `openclaw doctor` offers provider wildcards, for example `openai/gpt-6-luna` → `openai/*`. The default answer is no. `--yes`, `--non-interactive`, and `openclaw update` never change the list.

### Collaborative steering default

Collaborative steering is on by default. Doctor keeps explicit values; unset an older one to use the default. `collaborativeSteeringFallback: "reject"` stays available. See [Queue steering](/concepts/queue-steering).

### Removed security presets

Configs with `security.preset` (`personal` or `corporate`) fail startup. `openclaw doctor --fix` removes the field but does not expand the preset. Configure execution, sandbox, file, steering, and messaging controls directly if you relied on it.

### Cloud setup secret migration

Doctor replaces each `setupEnv` name with a same-name store SecretRef under `settings.setupSecrets`. The store entry must already be protected (`kind: "secret"`) with explicit destination bindings; Doctor never creates entries or infers allowed hosts. Fix the store with `openclaw secrets`, then rerun Doctor. A conflict leaves the profile unchanged, and unrepaired `setupEnv` profiles refuse new provisioning.

Reserved names (`OPENCLAW_*`, runner variables, proxy/CA variables) need manual migration: map each secret under a non-reserved `setupSecrets` key, update the setup command and repository setup files, then remove `setupEnv`. For example, `TS_AUTHKEY` can reference the existing `OPENCLAW_CW_TS_AUTHKEY` store ID.

<a id="runtime-config-migration" />

### Heartbeat to ordinary automations

`openclaw doctor --fix` converts heartbeat settings, monitors, and tasks from July 2026 or newer into ordinary automations. It keeps job identity, history, schedules, disabled state, tool authority, delivery targets, and quiet hours. A standalone `HEARTBEAT_OK` in a saved prompt becomes `NO_REPLY`. Afterward:

- Repeated updates can be delivered, and a missing route does not skip the run.
- A converted job can need a one-time approval again.
- If existing scratch differs from `HEARTBEAT.md`, Doctor keeps both and prints a notice.

| Doctor reports                                            | What to do                                                                                          |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| An older pending job without enablement facts             | Run the printed disable command, rerun `openclaw doctor --fix`, then re-enable the job if intended. |
| An unknown cron partition after the state directory moved | Run `openclaw doctor --fix` interactively to choose one. Cron stays paused until then.              |
| Invalid active hours                                      | Use `HH:MM`: correct `6:00` to `06:00`, then rerun Doctor.                                          |

See [Heartbeat migration](/gateway/heartbeat).

### Memory flush model selection

`openclaw doctor --fix` removes `agents.defaults.compaction.memoryFlush.model` and warns. Memory flushes use the active session model and its fallbacks. To keep memory extraction local, select a local session model and local fallbacks.

### Provider configuration

- Set `models.providers.codex.nativeCodexRouting: true` for an explicitly configured native Codex app-server provider, so Doctor and startup keep its catalog and references on `codex`. `codex/broker/vendor/model` selects provider `broker` and model `vendor/model`.
- GitHub Copilot needs explicit provider config, a saved Copilot auth profile, or `COPILOT_GITHUB_TOKEN`. `GH_TOKEN` and `GITHUB_TOKEN` do not activate it.

### Direct Ollama Cloud routing

When `models.providers.ollama` points to `https://ollama.com`, Doctor moves it to `ollama-cloud` and rewrites model references in agent, cron, and session settings. Localhost, LAN, and custom endpoints stay on `ollama`, as do memory embeddings with an explicit local `remote.baseUrl`.

Both providers use `OLLAMA_API_KEY`. If the key exists only in a saved `ollama` auth profile, run `openclaw onboard --auth-choice ollama-cloud`. Migrated references drop their `@profile` suffix; re-pin with `/model <provider/model>@<profile>`.

### Claude CLI model routing

Doctor rewrites `claude-cli/<model>` refs to `anthropic/<model>` with the `claude-cli` runtime pinned. It keeps the old refs and warns when an agent uses the same model through both routes. The same rule applies to `google-gemini-cli/*`.

For older configs whose default is an Anthropic model pinned to `claude-cli`, Doctor also adds `agents.defaults.models["anthropic/*"]` with that runtime. It does not do so when an Anthropic runtime or credential is already configured, including `ANTHROPIC_API_KEY` and `ANTHROPIC_OAUTH_TOKEN`.

### Command-owner target kinds

Doctor keeps channel target kinds in `commands.ownerAllowFrom`, such as `discord:user:123456789012345678`. For an active owner-targeted heartbeat, it can restore a missing `user:` from a config backup. Otherwise it reports the replacement to use after you confirm the ID.

### Legacy cron delivery settings

A delivery object must name its mode: `none`, `announce`, or `webhook`. Doctor changes a missing or null mode and `deliver` to `announce`. Jobs with an unrepaired mode stay visible but do not run; set the delivery mode explicitly. Gateway `cron.add` and `cron.update` still accept `delivery.mode: "deliver"` and store `announce`.

### Cron ownership before roster migration

Doctor assigns ownerless cron jobs to the old roster's default agent before it retires that marker, after a verified SQLite backup. Config writes that would lose this owner are refused until you run `openclaw doctor --fix`.

### Exec approval policy

Doctor moves the `default` agent exec approval policy into `main` and merges allowlist entries and MCP grants. It saves `openclaw.sqlite.pre-exec-approvals-migration-*.bak` first. Legacy policy is refused at runtime. Use `agents.main` in policies you submit; writes with `agents.default` are rejected.

### Template provenance schema

Template provenance inspection on an older database stops with `openclaw doctor --fix` guidance. Doctor saves a verified snapshot and adds the missing columns.

### Channel account routing during an update

Doctor warns when two or more `channels.<channel>.accounts` exist without `defaultAccount` or `accounts.default`, when `defaultAccount` names an unknown account, and when an unlinked WhatsApp `accounts.default` sits beside named accounts. It changes nothing. To select a named account:

```bash
openclaw config set channels.whatsapp.defaultAccount '"work"' --strict-json
```

To remove the default account after you preserve its shared policy:

```bash
openclaw channels remove --channel whatsapp --account default --delete
```

### Channel ownership during an update

When an `agents.list` roster has no `default: true` marker, Doctor binds unbound accounts to the first agent in the old list. If it reports `unresolved: original roster unavailable`, that account stays blocked while others run. Add the printed binding and restart the Gateway.

### Sender tool policies

Doctor changes unprefixed `toolsBySender` keys to `id:` entries. A leading `@` is removed, matching ignores case, and the first policy wins when keys collide; Doctor reports shadowed entries. Runtime config requires typed sender keys or `"*"`. Explicit `id:@user:server` policies stay supported.

### Agent roster migration

Doctor converts `agents.list` to keyed `agents.entries` and retires `default` markers, keeping roster order and the legacy workspace. For multi-agent rosters with no owner, it sets `agents.defaults.systemAgent.agentId` from the unique `default: true` agent, or `main` when present. If neither exists, configure the owner explicitly. Keep the original markers until Doctor finishes both config and state repairs.

If the system agent has no `workspace`, `openclaw doctor --fix` records `agents.entries.<agentId>.workspace` and copies its customized `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, `MEMORY.md`, `memory/`, and `skills/`. Nothing is moved or deleted. The workspace is `<root>/<agentId>` when `agents.defaults.workspace` is set (for example `${WORKSPACE_ROOT}/<agentId>`), otherwise the launch workspace.

A root-level `$include`, or a roster split across includes, can need manual preparation (see [include write constraints](/gateway/config-secrets-env)):

1. Back up the root config, included files, and state.
2. Merge the original legacy config into one `openclaw.json` without removing markers.
3. Run `openclaw doctor --fix`, then `openclaw config validate`.
4. Split the config again and validate it.

### Channel private-network opt-ins

Matrix, Mattermost, and Tlon read only `network.dangerouslyAllowPrivateNetwork` at channel or account scope. Doctor migrates Tlon's flat `allowPrivateNetwork` key. For Matrix and Mattermost flat keys, run `openclaw doctor --fix` on `2026.9.7` first.

### Channel webhook listeners

Feishu, Microsoft Teams, Nextcloud Talk, and Telegram receive webhooks on Gateway HTTP routes. New installs open no separate port unless `legacyWebhook: { port, host? }` sets one. For existing enabled webhook accounts, Doctor pins the old endpoint once and records `meta.migrations.webhookListeners`:

| Channel         | Pinned endpoint       | Condition                                                                                |
| --------------- | --------------------- | ---------------------------------------------------------------------------------------- |
| Feishu          | `127.0.0.1:3000`      | Not for WebSocket transport                                                              |
| Microsoft Teams | wildcard, port `3978` | Pending until credentials are available                                                  |
| Nextcloud Talk  | `0.0.0.0:8788`        |                                                                                          |
| Telegram        | `127.0.0.1:8787`      | Only when `webhookUrl` is not `gateway.publicOrigin` plus `webhookPath`; not for polling |

To close the old port:

1. Move the external callback or proxy upstream to the Gateway port and webhook path, and verify delivery. Accounts that shared a path and secret on different ports need distinct secrets or paths first.
2. Update any older standalone channel plugin, because older versions can still open the default port. Separately installed channel plugins need OpenClaw 2026.9.9 or newer.
3. Remove the pin but keep the marker. Use account-level `legacyWebhook: false` to disable an inherited endpoint.

With environment-only Teams credentials, `gateway run --ambient-channels` still controls whether Teams runs.

### Talk realtime inheritance

Doctor fills missing `talk.realtime` settings from Voice Call, including during updates that run Doctor without `--fix`. Explicit Talk settings win and SecretRefs stay references. Realtime Talk then reads only `talk.realtime`.

### ACP session metadata

Doctor normalizes ACP metadata keys and imports ACP metadata from SQLite session entries, after a verified backup. Startup refuses unmigrated ACP state that has a current session binding; run `openclaw doctor --fix`.

### ACP agents' model precedence

For an agent with `runtime.type: "acp"`, `agents.entries.*.model` or `agents.entries.*.model.primary` selects the ACP harness model. The native default comes from `agents.defaults.model`. Doctor reports this as `core/doctor/acp-agent-model` and changes nothing.

### Saved model output caps

A model with no `maxTokens` gets 32768 output tokens, or half its context window when that window is below 65,536 tokens (never below 8192 unless the window is smaller). Doctor reports `models.providers.*.models` rows with `maxTokens` 4096 or 8192 as `core/doctor/legacy-output-cap` and changes nothing. It skips Mistral and providers with their own `maxTokens`.

Older Ollama setup could save a cloud model's whole context window as its output cap. Ollama Cloud then rejects replies with "The reply length is set too high for this model." Interactive `openclaw doctor` offers to remove each such `maxTokens` (default **No**); updates, `--yes`, and `--non-interactive` leave caps alone. Local models and an explicit Ollama `params.num_predict` are never offered.

### Missing plugins during migration

A missing plugin does not block other repairs. Doctor keeps that plugin's legacy inputs, refuses edits that would change them, and prints the command to finish. Install or repair the plugin, then run `openclaw doctor --fix`. Disabling or uninstalling it does not complete its migration. `openclaw update status` also reports pending plugin upgrades.

### Context engine plugin-ID selectors

When `plugins.slots.contextEngine` holds a plugin ID and that plugin declares one different `contextEngineIds` entry, turns fall back to `legacy`. Doctor replaces the selector. With several engines, or a disabled, denied, or conflicting owner, it reports the engine ID to set. See [Plugin and engine IDs](/concepts/context-engine#plugin-and-engine-ids).

### Blocked local plugins

Doctor keeps the config entry and policy for a local plugin that discovery blocks, for example for ownership or writable-path checks. Fix the path, then rerun `openclaw doctor --fix` as the account that runs the Gateway.

### Retired TaskFlow Webhooks plugin

`plugins.entries.webhooks` is ignored with a `plugin removed: webhooks` warning. `openclaw doctor --fix` removes the entry and its `plugins.allow` or `plugins.deny` references. If Webhooks was the only allowed plugin, Doctor allows the other enabled plugins; if none remain, it sets `plugins.enabled: false`. If another active plugin claims the same legacy ID, choose noncolliding allowed plugin IDs and rerun Doctor.

Stored Tasks and TaskFlows stay. Use [Gateway HTTP hooks](/automation/cron-jobs/webhooks) and `openclaw webhooks gmail` instead; TaskFlow record actions have no HTTP equivalent.

### Auth credential fields

Doctor converts legacy auth-profile fields after a verified backup: `mode` → `type`, `type: "apiKey"` → `api_key`, `apiKey` or `api_key` → `key`, and a SecretRef in `key` or `token` → `keyRef` or `tokenRef`. Usable current-format values win. Runtime rejects legacy fields with `openclaw doctor --fix` instructions.

<a id="replay-a-july-2026-config-upgrade" />

### Local memory embeddings

Local embeddings keep the `local` provider, `memorySearch.model`, and `local.modelPath`. If managed `llama-server` setup is missing, Doctor and startup report degraded semantic recall. Run:

```bash
openclaw models --agent main auth login --provider llama-cpp --method local
openclaw memory status --deep
```

See [llama.cpp](/plugins/llama-cpp).

## Retention policy

OpenClaw supports migrations from formats written by releases published on or after July 1, 2026, by publication date. A format stays supported while any release in that window can still write or preserve it. For an older format, Doctor leaves the input and database untouched and names an intermediate release to upgrade through. See [upgrading very old versions](/install/updating#upgrading-very-old-versions).

### Deferred compaction checkpoints

Session-entry `compactionCheckpoints` stay readable past January 1, 2027, while any supported release writes or preserves them. `v2026.12.12` rewinds still write them.

<a id="retired-state-and-config-formats" />
<a id="workspace-setup" />

### Retired inputs

| Retired input                                                                                      | Upgrade through | Current form or action                                                          |
| -------------------------------------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------- |
| `<workspace>/.openclaw/workspace-state.json` (last written by `2026.6.8`)                          | `2026.9.7`      | `<workspace>/openclaw-workspace-state.json`                                     |
| `openclaw.extension.json` npm stubs                                                                | `2026.9.7`      | `openclaw plugins install npm:<package>`; update `plugins.load.paths`           |
| Discord `voice.tts.<provider>`, guild-channel `allow` and `agentId`                                | `2026.9.7`      | `voice.tts.providers.<provider>`, guild-channel `enabled`, top-level `bindings` |
| Matrix and Mattermost flat `allowPrivateNetwork`                                                   | `2026.9.7`      | `network.dangerouslyAllowPrivateNetwork`                                        |
| Voice Call JSONL call logs                                                                         | `2026.9.7`      | SQLite                                                                          |
| Telegram pre-July JSON sidecars (bot info, stickers, thread bindings, offsets, messages, topics)   | `2026.9.5`      | Restore a pre-update backup, run Doctor there                                   |
| Device Pair `device-pair-notify.json`                                                              | `2026.9.5`      | Move the file out of the state directory after import                           |
| Discord JSON model preferences and thread bindings; iMessage reply-cache, sent-echo, catchup files | `2026.9.5`      | Move retained files out of the state directory after import                     |
| Per-agent SQLite session layouts below schema 8                                                    | —               | See [agent schema history](/reference/database-schemas/agent-schema-history)    |
| Config keys listed below                                                                           | `2026.9.5`      | Run its Doctor, then install the latest version                                 |

Retired config keys that Doctor refuses:

- `agents.defaults.llm`, agent `embeddedPi`, `embeddedHarness`, whole-agent
  `agentRuntime`, `systemPromptOverride`, and `sandbox.perSession`.
- Agent and surface `silentReplyRewrite` and `silentReply.direct`.
- Agent `model.timeoutMs` and `subagents.model.timeoutMs`, including defaults.
  Timeouts on tool-model selectors stay supported.
- `memorySearch.store.path`, including its agent and `memory.search` forms.
- Nonempty or malformed `plugins.installs`, `gateway.webchat`,
  `session.parentForkMaxTokens`, `browser.relayBindHost`, and
  `browser.ssrfPolicy.allowPrivateNetwork`.
- Extension browser profiles with a legacy `cdpUrl`.
- The `openai-codex-responses` provider or model API identifier.
- Queue modes `queue`, `steer-backlog`, and `steer+backlog` in `messages.queue.mode`
  or `messages.queue.byChannel`.
- Top-level `heartbeat`, `routing.allowFrom`, and `routing.groupChat`.
- Top-level `talk.mode`, `talk.transport`, `talk.brain`, `talk.model`, and
  `talk.voice`.
- `channels.telegram.requireMention`, `channels.feishu.accounts.<id>.botName`, and
  `channels.webchat`.
- `channels.telegram.groupMentionsOnly`; use `channels.telegram.groups["*"].requireMention`.
- `channels.whatsapp.exposeErrorText`, including account overrides. It has no
  effect; remove it by hand.
- `session.threadBindings.ttlHours` and Discord/LINE/Matrix/Telegram
  `threadBindings.ttlHours`, including per-account settings.
- Telegram `dm`, `direct.*.threadReplies`, native draft preview settings, and
  `streamMode`, `chunkMode`, `blockStreaming`, `blockStreamingCoalesce`, and
  `draftChunk`, including account overrides.
- Nextcloud Talk `allowPrivateNetwork`.
- Matrix `dm.policy: "trusted"`, flat `allowPrivateNetwork`, and `allow` in
  `groups.<room>` or `rooms.<room>`, including account overrides.
- Slack `channels.<id>.allow`, including account overrides.

Doctor still handles these older files:

- **Imported:** cron `jobs.json` and `jobs-state.json`, Voice Wake settings, plugin-binding approvals, conversation bindings, `credentials/oauth.json`, and referenced OAuth sidecars under `credentials/auth-profiles/`.
- **Archived, not replayed:** cron `runs/*.jsonl`, delivery queues, plugin install indexes, ACP replay ledgers, restart sentinels, and notification caches. Old deliveries may already have been sent; inspect the archive and resend a still-needed message yourself. Reinstall a missing plugin from its archived package spec.

Until Doctor runs, `openclaw gateway run` and a local `openclaw message send` skip these files with a warning. If an OAuth key is unavailable, sign in again with `openclaw models auth login --provider openai`. If a sidecar is missing, fix `OPENCLAW_OAUTH_DIR` or restore the file, then rerun `openclaw doctor --fix`.

Doctor also removes `plugins.load.paths` entries that alias a bundled plugin, keeping independent `--link` paths. It moves Telegram SQLite update-offset versions 1 and 2 to version 3 after a verified backup. Other [Matrix DM policies](/channels/matrix#access-and-policy) stay nested.

### Google removed `adaptive` thinking migration

Automatic config repair, `openclaw update`, and `openclaw doctor --fix` migrate saved `adaptive` (or `auto`) thinking settings on non-2.5 Google models (`google`, `google-vertex`, `google-gemini-cli`) to the fixed level they previously ran (`high` on the official AI Studio `google-interactions` route; on Vertex, Gemini CLI, and explicit `google-generative-ai` or custom-`baseUrl` routes, `high` for Neon, Hydrogen, Helium, Gemini 3 Pro/Flash previews, `gemini-pro-latest`/`gemini-flash-latest`, and Gemma 4, `minimal` for Gemini 3.1/3.5 Flash-Lite and `gemini-flash-lite-latest`, and `medium` for Carbon, Argon, and Gemini 3.5-3.8 Flash). When `agents.defaults.thinkingDefault` is `"adaptive"`, Doctor pins per-model `params.thinking` on affected Google models without overwriting shared defaults so `adaptive` remains intact for Gemini 2.5 and non-Google providers such as Claude. Persisted sessions whose selected model resolves to an affected Google model are migrated on `openclaw update` and `openclaw doctor --fix`.

### Session settings

Global and project `settings.json` files with retired settings are refused. Doctor does not rewrite them; OpenClaw `2026.9.7` keeps the former readers. Back up the file, then replace:

| Retired setting                                           | Replacement                                                                                                  |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `queueMode`                                               | `steeringMode`                                                                                               |
| `websockets`                                              | `transport`: `true` becomes `"websocket"`, `false` becomes `"sse"`                                           |
| Object-shaped `skills`                                    | Its `customDirectories` array, or `[]`. Move `skills.enableSkillCommands` to top-level `enableSkillCommands` |
| `retry.maxDelayMs`                                        | `retry.provider.maxRetryDelayMs`                                                                             |
| `keybindings.json` names such as `interrupt` and `submit` | `app.interrupt` and `tui.input.submit`                                                                       |

## Schema publication during a 2026.9.2 update

When OpenClaw 2026.9.2 drives an update that needs a newer shared-state schema, Doctor applies the migration and reports `schema content applied; version publication deferred until update run <id> finishes`. The version is published once affected runs are at least five minutes old; a running row unchanged for more than 30 minutes counts as abandoned. CLI commands stay usable.

`update-schema-bump-unfenced` means Doctor could not verify the handoff, backup coverage or the shared-state metadata table is missing, or a migration failed. Follow the [manual update sequence](/install/updating#updating-from-2026.9.2-across-a-schema-bump). See [Database schemas](/reference/database-schemas#schema-bumps-and-older-updaters).

## Native Codex recovery after Tasks removal

The `codex-native-task-assignments` migration imports recoverable native Codex child work from legacy task records. Work that cannot be matched to its requester, including 2026.9.2-era records, stays in place with a warning; deliveries already marked `failed` are not restarted. Inspect the child in its original Codex account, or restore the pre-update backup with its matching OpenClaw version.

Doctor marks a pending delivery `failed` with `Undeliverable historical delivery` when its task finished and its requester no longer matches. `codex-native-assignment-repair` removes duplicate or obsolete assignments; resolve its warnings, then rerun `openclaw doctor --fix`.

## Checks 0-2

<AccordionGroup>
  <Accordion title="0. Optional update (git installs)">
    In a git checkout, interactive Doctor offers to run `openclaw update` first. Your saved update channel is unchanged. Externally managed installs skip this offer.
  </Accordion>
  <Accordion title="1. Config normalization">
    Doctor rewrites legacy value shapes into the current schema.

    Doctor warns when `plugins.allow` is non-empty and tool policy uses wildcard or plugin-owned tool entries. `tools.allow: ["*"]` matches only tools from plugins that load.

    A tool policy scope with nonempty `allow` and `alsoAllow` fails validation. `doctor --fix` merges them only when effective grants stay the same, and otherwise reports the keys to review. Sandbox lists always need manual repair.

  </Accordion>
  <Accordion title="2. Legacy config key migrations">
    Doctor, including `doctor --non-interactive`, normalizes a legacy single-file config when the result is fully valid. Includes, externally managed config, newer-written config, and remaining validation errors need `openclaw doctor --fix` or manual recovery.

    If the config changed while Doctor ran, rerun it. A backup that needs legacy transforms must be restored through Doctor.

    See [Legacy config keys](#legacy-config-keys) and [Retention policy](#retention-policy).

  </Accordion>
</AccordionGroup>
