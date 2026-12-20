---
summary: "Config normalization, legacy config key migrations, and update-time schema publication"
title: "Config and migration repairs"
read_when:
  - Doctor reports a legacy config key or a failed config migration
  - You are adding or modifying a config migration
---

Checks 0-2 cover config normalization, the legacy config key migrations, and how
Doctor publishes shared-state schema during an update.

## How migrations run

- **`openclaw doctor --fix`** applies every repair on this page. Doctor writes a
  validated repair only after it saves the original in the five-slot
  `openclaw.json.bak` / `.bak.1` through `.bak.4` backup ring.
- **`openclaw update`** runs the candidate's Doctor before it admits the new config,
  including for older supported updaters. After a direct Git/source,
  package-manager, or binary upgrade, run `openclaw doctor --fix` before normal
  commands or Gateway startup.
- **Gateway startup** applies deterministic config and stored automation
  migrations, including after direct package installs and container replacement.
  Startup does not rewrite legacy config keys, with one exception: on a writable,
  unmanaged node config without `gateway.mode: "local"`, `openclaw node run` and
  the macOS node worker save the repair with a backup when it yields valid config.
  Other invalid legacy config stays unchanged and startup prints the `openclaw doctor --fix` hint. An interactive
  terminal can offer to run Doctor and retry once; headless services stop. For a valid
  config on a single-file mount or in a read-only directory, startup warns, leaves
  the config unchanged and continues independent repairs. If a migration fails,
  startup names it and `openclaw doctor --fix`, and retries on the next start.
- **Ordinary config reads and writes** require the current format. They do not
  repair legacy keys.

Startup keeps an unconfigured implicit primary model for a config stamped
`2026.11.6` or earlier. For an unstamped config, it uses the shared database's
`schema_meta.app_version` as evidence. Without that evidence the model stays unset.
The notice names the preserved model and how to change it. A read-only config gets
a warning instead. Doctor saves that primary explicitly before it records
`meta.migrations.utilityModelSeparation: true`; existing primaries, fallbacks, and
credential bindings stay authoritative. Ordinary config writes neither choose a
primary nor set the marker.

Plugin config repairs run in order. If a repair fails, Doctor keeps the config from
before that repair, reports the failure, and continues. Repair the plugin, then run
`openclaw doctor --fix` again.

Doctor keeps model choices that a provider still serves. Retirement repairs need an
explicit provider catalog retirement declaration. When a model migration moves a
consumer between subscription/OAuth, metered API-key, and CLI credentials, Doctor
reports the consumer, model, and old and new routes. `openclaw update status`
records model-retirement repairs that wait for plugin installation.

Stale agent model-reference repair reads agent-local `models.json` (line comments and
trailing commas allowed) and leaves that file unchanged. In `models.mode: "replace"`,
only explicit providers count; model refs routed through an enabled CLI backend stay
available.

## Legacy config keys

Doctor applies these renames and removals. An existing value at the current key
wins unless the note says otherwise.

| Old key                                                                                                        | New key                                                             | Notes                                                                                                   |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `plugins.entries.<id>.hooks.allowPromptInjection`                                                              | `plugins.entries.<id>.hooks.allowPromptModification`                | [Details](#plugin-prompt-modification-permission)                                                       |
| `gateway.controlUi.experimental.claws`                                                                         | `gateway.controlUi.experimental.templates`                          | Boolean preserved                                                                                       |
| `tools.toolSearch.mode: "code"`                                                                                | `tools.toolSearch.mode: "tools"`                                    | Structured Tool Search                                                                                  |
| `tools.toolSearch.codeTimeoutMs`                                                                               | removed                                                             | Tool Search activation preserved                                                                        |
| `tools.codeMode.runtime: "quickjs-wasi"` (global and per-agent)                                                | `tools.codeMode.executor: "quickjs"`                                | Configs with no runtime use the `node` default; see [Code Mode executors](/tools/code-mode/executors)   |
| `tools.codeMode.languages`, `agents.entries.*.tools.codeMode.languages`                                        | removed                                                             | Code Mode runs JavaScript; activation and limits preserved                                              |
| `tools.openclaw`, `agents.entries.*.tools.openclaw`                                                            | removed                                                             | Config changes use `openclaw config` through exec approvals                                             |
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

When Doctor removes retired tuning knobs, it prints one notice, for example:
`Removed retired runtime tuning knobs: diagnostics.memoryPressureSnapshot; built-in defaults now apply.`

The Voice Call plugin supplies its own migrations. Current-format settings win over
legacy values, and Doctor reports retained destinations. Plugin bundle files keep
their external MCP `type` format; an unknown bundle HTTP transport is rejected. In
both MCP server maps, existing correctly typed options win over old spellings.

Flat TTS provider settings move into `tts.providers` at the top level and in Voice
Call defaults. Channel and account overrides use the channel's supported schema;
Feishu accepts `tts.providers.<provider>`. Discord `voice.tts.<provider>` blocks are
[retired inputs](#retired-inputs).

### Talk speech fields

Doctor trims Talk provider IDs. The ElevenLabs plugin fills missing speech fields
for `talk.provider`, the sole provider, or `elevenlabs` when none exists. With
several providers and no selection, Doctor leaves the old fields; set
`talk.provider` to a key in `talk.providers`, then run `openclaw doctor --fix`.

Explicit QuickJS selection works even when generic plugins are disabled or
allowlisted. An explicit deny or disabled entry for `code-mode-quickjs` still blocks
it. Read [Code Mode executors](/tools/code-mode/executors) before you enable Node
execution: `node:vm` is not a security boundary.

## Repairs with extra rules

### Plugin prompt-modification permission

Doctor copies explicit `true` and `false` values to `allowPromptModification` and
leaves an unset grant unset. Conflicting or invalid values stop the repair; fix the
reported keys and run Doctor again. Ordinary reads reject the retired key.
Plugin-owned `config` fields are not renamed. Inspection responses keep the
`grants.hooks.allowPromptInjection` field for API compatibility.

### Retired A2UI widgets

A2UI widgets and the `registerBoardWidgetContentKind` Plugin SDK API are removed. Use
[`show_widget`](/tools/show-widget) with `kind: "html"`. Calls with `kind: "a2ui"`
fail with `A2UI widgets were removed; use kind "html"`.

Doctor backs up the agent database, then deletes stored widgets with
`pluginKind: "canvas:a2ui"` or `registeredContentKind: "a2ui"` and warns with the
count. It does not convert them to HTML. Other widgets that used the retired
registered-renderer API become inert HTML source previews.

### Retired Access plugin

The OpenClaw ID Access page is part of the Control UI at `/access`. Doctor removes
`openclaw-id-access` (case-insensitive) from `plugins.allow`, `plugins.deny`, and
`plugins.entries`. An allowlist that named only this plugin becomes empty, which
allows all plugins. The page is available to owners and members while OpenClaw ID
is on. Old `/plugin?plugin=openclaw-id-access&id=access` links, including their
`p.member`, `p.device`, and `p.request` parameters, open `/access`.

### Skill library tool split

Personal-library authoring uses the `skill_library` tool, not `skill_workshop`.
Until `meta.migrations.skillLibraryToolSplit: true` is set, Doctor adds
`skill_library` wherever a tool policy list named `skill_workshop`. In
`tools.gatewayPolicy`, it grants only the intersection of the `skill_workshop`
actions and the personal-library actions. After the marker exists, Doctor never
changes tool policy for the split again.

### Skill Workshop plugin policy

Skill Workshop is the bundled `skill-workshop` plugin, enabled by default. Until a
config records `meta.migrations.skillWorkshopPlugin: true`, the runtime ignores an
older `plugins.entries.skill-workshop` entry and a `skill-workshop` ID in
`plugins.deny`, and config writes that change `plugins` are refused. Run
`openclaw doctor --fix`, then retry.

Doctor removes that older policy, adds `skill-workshop` to a non-empty
`plugins.allow`, and records the marker. It never changes `plugins.enabled`. After
the migration, an exclusive `plugins.allow` without `skill-workshop`, or
`plugins.enabled: false`, keeps Workshop off; the Skill Workshop health check warns.

### Group allowlist fallback

For channels with legacy DM sender fallback, Doctor copies `allowFrom` into an absent
`groupAllowFrom`. Explicit lists, including `[]`, are kept. Lists stay absent when
the effective `groupPolicy` disables groups.

### Copied model allowlists

The copied `agents.defaults.modelPolicy.allow` list keeps old restrictions but hides
models added later. When an allowlist holds only the exact `agents.defaults.models`
keys, interactive `openclaw doctor` offers provider wildcards (for example
`openai/gpt-6-luna` → `openai/*`, `clawrouter/anthropic/claude-opus-5-5` →
`clawrouter/anthropic/*`). The default answer is no. `--yes`, `--non-interactive`,
runs without a terminal, and `openclaw update` never change the list. Lists that
differ from the model map or already use a wildcard are not offered.

### Collaborative steering default

Collaborative steering is on by default. Doctor does not write a steering override
and keeps explicit `true` and `false` values. Unset an older explicit value to use
the default. `collaborativeSteeringFallback: "reject"` stays available. See
[Queue steering](/concepts/queue-steering).

### Removed security presets

Configs with `security.preset` (`personal` or `corporate`) fail startup.
`openclaw doctor --fix` removes the field. It does not expand the preset; configure
execution, sandbox, file, steering, and messaging controls directly if you relied on
it.

### Cloud setup secret migration

Doctor replaces each `setupEnv` name with a same-name store SecretRef under
`settings.setupSecrets`. The store entry must already be protected
(`kind: "secret"`) with explicit destination bindings. A conflicting host value or
existing `setupSecrets` mapping leaves the profile unchanged.

Reserved names (`OPENCLAW_*`, runner variables, proxy/CA variables) need manual
migration: map each secret under a non-reserved `setupSecrets` key, update the setup
command and repository setup files, then remove `setupEnv`. For example,
`TS_AUTHKEY` can reference the existing `OPENCLAW_CW_TS_AUTHKEY` store ID.

Doctor never creates store entries or infers allowed hosts. Fix the store with
`openclaw secrets`, then rerun Doctor. Unrepaired `setupEnv` profiles refuse new
provisioning, with no plaintext fallback.

<a id="runtime-config-migration" />

### Heartbeat to ordinary automations

`openclaw doctor --fix` converts July 2026 or newer heartbeat settings, persisted
monitors, and structured heartbeat tasks into ordinary automations. It keeps job
identity, history, scratch, disabled state, schedules, tool authority, delivery
targets, and quiet hours. A standalone `HEARTBEAT_OK` marker in a saved prompt
becomes `NO_REPLY`.

Migrated jobs use standard Automations delivery: repeated updates can be delivered,
and a missing route does not skip the run. A converted definition can need a
one-time approval again. When existing scratch differs from `HEARTBEAT.md`, Doctor
keeps both and prints a notice.

If an interrupted cutover left an older pending job without its enablement facts,
Doctor keeps the job and prints its exact disable command. Disable it, rerun
`openclaw doctor --fix`, then re-enable it if intended.

If the state directory was moved before its default cron partition was recorded,
interactive `openclaw doctor --fix` asks which partition to use. Cron stays paused
until you choose. Noninteractive runs and `--yes` do not guess; they report: run
`openclaw doctor --fix` interactively to select the cron partition and migrate
heartbeat settings.

Invalid active-hour values stay unchanged with a diagnostic. Times need `HH:MM`:
correct `6:00` to `06:00`, then rerun `openclaw doctor --fix`. See
[Heartbeat migration](/gateway/heartbeat).

### Memory flush model selection

`openclaw doctor --fix` removes `agents.defaults.compaction.memoryFlush.model` and
warns. Memory flushes use the active session model and its fallback chain. To keep
memory extraction local, select a local session model and local fallbacks.

### Provider configuration

Set `models.providers.codex.nativeCodexRouting: true` when you provision a catalog
for an explicitly configured native Codex app-server provider. Doctor and startup
then keep the catalog and references on `codex`. A reference such as
`codex/broker/vendor/model` selects provider `broker` and model `vendor/model`.

GitHub Copilot needs explicit provider config, a saved Copilot auth profile, or
`COPILOT_GITHUB_TOKEN`. `GH_TOKEN` and `GITHUB_TOKEN` do not activate it.

### Direct Ollama Cloud routing

When `models.providers.ollama` points to `https://ollama.com`, Doctor moves it to
`ollama-cloud` and rewrites model references in agent defaults, allowlists,
per-agent settings, utility, subagent, and compaction models, cron jobs, and session
overrides. Localhost, LAN, and custom endpoints stay on `ollama`. Doctor does not
infer hosted routing from a model name. An explicit local `remote.baseUrl` for
memory embeddings keeps `ollama`.

Both providers use `OLLAMA_API_KEY`. If the key exists only in a saved `ollama` auth
profile, run `openclaw onboard --auth-choice ollama-cloud`. Migrated references drop
their `@profile` suffix; re-pin with `/model <provider/model>@<profile>`.

### Claude CLI model routing

Claude CLI sign-in writes `agents.defaults.models["anthropic/*"]` with the
`claude-cli` runtime. Doctor adds that wildcard for older configs when the default
model is an Anthropic model pinned to `claude-cli`, no `anthropic/*` entry or
provider-level Anthropic runtime exists, and no Anthropic credential is configured
(auth profile, provider API key, `ANTHROPIC_API_KEY`, or `ANTHROPIC_OAUTH_TOKEN`).

Doctor rewrites `claude-cli/<model>` refs to `anthropic/<model>` with the
`claude-cli` runtime pinned. It keeps the old refs and warns when an agent uses the
same model through both routes. The same rule applies to `google-gemini-cli/*`.

### Command-owner target kinds

Doctor keeps channel target kinds in `commands.ownerAllowFrom`, such as
`discord:user:123456789012345678`. For an active owner-targeted heartbeat, it can
restore a `user:` kind from the `.bak` through `.bak.4` history. Otherwise it reports
the exact replacement to use after you confirm the ID.

### Legacy cron delivery settings

A delivery object must name its mode: `none`, `announce`, or `webhook`. Doctor
changes a missing or null mode and `deliver` to `announce`, and lowercases known
modes. Unknown modes stay unchanged. The scheduler keeps unrepaired jobs visible,
reports `openclaw doctor --fix`, and does not run them. For an unknown mode, review
the intended route and set the delivery mode explicitly. Gateway `cron.add` and
`cron.update` still accept `delivery.mode: "deliver"` and store `announce`.

### Cron ownership before roster migration

Before Doctor retires a legacy roster's default marker, it pins ownerless cron jobs to
that historical agent and saves a verified SQLite backup. Ordinary config writes
that would lose the historical owner are refused with `openclaw doctor --fix`
guidance. Restricted agent views wait for Doctor when ownership is unresolved.

### Exec approval policy

Doctor moves the `default` agent exec approval policy into `main`, merges allowlist
entries and MCP grants, and gives string allowlist entries stable IDs. It saves
`openclaw.sqlite.pre-exec-approvals-migration-*.bak` first. Runtime readers refuse
legacy policy with `openclaw doctor --fix` guidance. Use `agents.main` in policies
you submit; writes with `agents.default` are rejected.

### Template provenance schema

Template provenance inspection needs the current provenance columns. Older databases
stop with `openclaw doctor --fix` guidance. Doctor saves a verified snapshot and adds
the missing columns.

### Channel account routing during an update

Doctor keeps channel account maps and their implicit default route. When a
policy-only, unlinked WhatsApp `accounts.default` sits beside named accounts, Doctor
warns and changes nothing. To select a named account:
`openclaw config set channels.whatsapp.defaultAccount '"work"' --strict-json`. To
remove the default account after you preserve its shared policy:
`openclaw channels remove --channel whatsapp --account default --delete`.

Doctor also warns when two or more `channels.<channel>.accounts` exist without
`defaultAccount` or `accounts.default`, or when `defaultAccount` names an unknown
account.

### Channel ownership during an update

When Doctor migrates an `agents.list` roster without a `default: true` marker, it
binds unbound accounts to the first agent from the old list. Existing bindings stay.
If the original roster is unavailable, Doctor reports
`unresolved: original roster unavailable` with the binding to add. That account stays
blocked while other accounts run. Add the binding and restart the Gateway.

### Sender tool policies

Doctor changes unprefixed `toolsBySender` keys to `id:` entries. A leading `@` is
removed, matching ignores case, and the first policy wins when keys collide; Doctor
reports shadowed entries. Runtime config requires typed sender keys or `"*"`.
After a direct binary replacement, run `openclaw doctor --fix` before you start the
Gateway. Explicit `id:@user:server` policies stay supported.

### Agent roster migration

Ordinary reads require keyed `agents.entries`. Doctor converts `agents.list` and
retires `default` markers, keeping roster order, the historical owner, and the legacy
workspace. For multi-agent rosters with no owner, Doctor sets
`agents.defaults.systemAgent.agentId` from the unique `default: true` agent, or
`main` when present. If no default can be identified, configure the system-agent
owner explicitly. Keep the original markers until Doctor finishes both config and state repairs.

If the system agent has no `workspace`, `openclaw doctor --fix` copies its customized
`AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, `MEMORY.md`, `memory/`, and
`skills/` files and records `agents.entries.<agentId>.workspace`:

- With `agents.defaults.workspace` set, the pin is `<root>/<agentId>`, written with
  your original root (for example `${WORKSPACE_ROOT}/<agentId>`).
- Without it, the pin is the launch workspace.

Nothing is moved or deleted. `openclaw doctor` without `--fix` only describes the
copies; accept "Apply recommended config repairs now?" to apply them.

A root-level `$include`, or a roster split across includes, can need manual
preparation (see [include write constraints](/gateway/config-secrets-env)). Back up
everything, merge the original legacy config into one `openclaw.json` without
removing markers, run `openclaw doctor --fix`, check with `openclaw config validate`,
then split it again.

### Channel private-network opt-ins

Matrix, Mattermost, and Tlon read only `network.dangerouslyAllowPrivateNetwork` at
channel or account scope. Tlon's Doctor migrates the flat `allowPrivateNetwork` key.
For Matrix and Mattermost flat keys, run `openclaw doctor --fix` on `2026.9.7` first.

### Channel webhook listeners

Feishu, Microsoft Teams, Nextcloud Talk, and Telegram receive webhooks on Gateway HTTP
routes. New installs open no separate port unless `legacyWebhook: { port, host? }`
sets one. For existing enabled webhook accounts, Doctor pins the old endpoint once:

| Channel         | Pinned endpoint       | Condition                                                                                |
| --------------- | --------------------- | ---------------------------------------------------------------------------------------- |
| Feishu          | `127.0.0.1:3000`      | Not for WebSocket transport                                                              |
| Microsoft Teams | wildcard, port `3978` | Pending until credentials are available                                                  |
| Nextcloud Talk  | `0.0.0.0:8788`        |                                                                                          |
| Telegram        | `127.0.0.1:8787`      | Only when `webhookUrl` is not `gateway.publicOrigin` plus `webhookPath`; not for polling |

Explicit objects and `legacyWebhook: false` stay authoritative. Doctor records
`meta.migrations.webhookListeners`; keep the marker when you remove a pin. To close
the old port, move the external callback or proxy upstream to the Gateway port and
webhook path, verify delivery, then remove the pin. Use account-level
`legacyWebhook: false` to disable an inherited endpoint. Update a retained older
standalone channel plugin before you remove its pin; older plugin versions can still
open the historical default port. Accounts that shared a path and
secret on different ports need distinct secrets or paths first. Separately installed
channel plugins need OpenClaw 2026.9.9 or newer. With environment-only Teams
credentials, `gateway run --ambient-channels` still controls whether Teams runs.

### Talk realtime inheritance

Doctor fills missing `talk.realtime` settings from Voice Call, including in valid
configs and during published updates that run Doctor without `--fix`. Explicit Talk
settings win and SecretRefs stay references. Repeating the repair only fills missing
destinations. After the repair, realtime Talk reads only `talk.realtime`.

### ACP session metadata

Doctor moves raw, agent-prefixed, and ownerless ACP metadata keys to normalized keys
and imports ACP metadata from SQLite session entries, after a verified backup.
Startup refuses unmigrated ACP state that has a current session binding; run
`openclaw doctor --fix`.

### ACP agents' model precedence

For an agent with `runtime.type: "acp"`, `agents.entries.*.model` or
`agents.entries.*.model.primary` selects the ACP harness model. The native default
comes from `agents.defaults.model`. Doctor reports this as
`core/doctor/acp-agent-model` and changes nothing.

### Saved model output caps

The default output cap for a model with no `maxTokens` is 32768 tokens, or half the
context window when that window is below 65,536 tokens (never below 8192 unless the
window is smaller). Doctor reports `models.providers.*.models` rows with `maxTokens`
4096 or 8192 as `core/doctor/legacy-output-cap`, skipping Mistral and providers with
their own `maxTokens`. It changes nothing.

Older Ollama setup could save a cloud model's whole context window as its output cap,
and Ollama Cloud then rejects replies with "The reply length is set too high for
this model." Interactive `openclaw doctor` offers to remove each such `maxTokens`
field (default **No**). Updates, `--yes`, `--non-interactive`, and runs without a
terminal leave caps alone. Local models, curated limits, provider-level caps, and an
explicit Ollama `params.num_predict` are never offered.

### Missing plugins during migration

A missing or uninstallable plugin does not block other repairs. Doctor keeps that
plugin's legacy inputs, warns with the plugin and the command to finish, and refuses
migration-aware edits that would change those inputs. Install or repair the plugin,
then run `openclaw doctor --fix`. Disabling or uninstalling the plugin does not
complete its migration. Doctor and `openclaw update status` report pending plugin
upgrades.

### Context engine plugin-ID selectors

When `plugins.slots.contextEngine` holds a plugin ID and that plugin declares one
different `contextEngineIds` entry, the selector never resolves and turns fall back
to `legacy`. Doctor replaces the selector. Values that are
already engine IDs, `legacy`, or `none` stay. With several engines or a disabled,
denied, or conflicting owner, Doctor reports the engine ID to set. See
[Plugin and engine IDs](/concepts/context-engine#plugin-and-engine-ids).

### Blocked local plugins

Doctor keeps the config entry and policy for a local plugin that discovery blocks,
for example for ownership or writable-path checks. Fix the path, then rerun
`openclaw doctor --fix` as the account that runs the Gateway.

### Retired TaskFlow Webhooks plugin

`plugins.entries.webhooks` is ignored with a `plugin removed: webhooks` warning.
`openclaw doctor --fix` removes the entry and its `plugins.allow` or `plugins.deny`
references. Stored Tasks and TaskFlows stay. If Webhooks was the only allowed plugin,
Doctor lists other enabled plugins in `plugins.allow`; if none remain, it sets
`plugins.enabled: false`. Use [Gateway HTTP hooks](/automation/cron-jobs/webhooks)
and `openclaw webhooks gmail` instead; TaskFlow record actions have no HTTP
equivalent. If an active plugin's legacy ID aliases to a different owner, Doctor
leaves the stale settings and warns; choose noncolliding allowed plugin IDs, then
rerun `openclaw doctor --fix`.

### Auth credential fields

Doctor converts legacy auth-profile fields in JSON imports and SQLite stores after a
verified backup: `mode` → `type`, `type: "apiKey"` → `api_key`, `apiKey` or `api_key`
→ `key`, and a SecretRef in `key` or `token` → `keyRef` or `tokenRef`. Usable
current-format values win. Runtime rejects convertible legacy fields with
`openclaw doctor --fix` instructions.

<a id="replay-a-july-2026-config-upgrade" />

### Local memory embeddings

Local embeddings keep the `local` provider and model. If managed `llama-server` setup
is missing, Doctor and startup report degraded semantic recall. Run:

```bash
openclaw models --agent main auth login --provider llama-cpp --method local
```

Then verify with `openclaw memory status --deep`. Doctor keeps both
`memorySearch.model` and `local.modelPath`. See [llama.cpp](/plugins/llama-cpp).

## Retention policy

OpenClaw supports migrations from formats written by releases published on or after
July 1, 2026, by publication date. A format stays supported while any release in that
window can still write or preserve it. For an older format, Doctor refuses the input,
leaves it and the database untouched, and names an intermediate release to upgrade
through. See [upgrading very old versions](/install/updating#upgrading-very-old-versions).

### Deferred compaction checkpoints

Runtime still reads session-entry `compactionCheckpoints`. `v2026.12.12` rewinds
write them back, so the readers stay past January 1, 2027 while any supported release
writes or preserves the format.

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

Doctor still imports these older files: cron `jobs.json` and `jobs-state.json`
(`runs/*.jsonl` is archived), Voice Wake settings, plugin-binding approvals,
conversation bindings, `credentials/oauth.json`, and referenced OAuth sidecars under
`credentials/auth-profiles/`. It archives delivery queues, plugin install indexes, ACP
replay ledgers, restart sentinels, and notification caches without replaying them.
Old delivery payloads may already have been sent: inspect the archive and resend a
still-needed message yourself. Reinstall a missing plugin from its archived package
spec. Until Doctor runs, `openclaw gateway run` and a local `openclaw message send`
skip these files with a warning and keep working.
If an OAuth key is unavailable, sign in again with
`openclaw models auth login --provider openai`. If a sidecar is missing, fix
`OPENCLAW_OAUTH_DIR` or restore the file, then rerun `openclaw doctor --fix`.

`openclaw doctor --fix` removes `plugins.load.paths` entries that alias an
available bundled plugin and keeps independent `--link` paths. Other
[Matrix DM policies](/channels/matrix#access-and-policy) stay nested.

Telegram SQLite update-offset versions 1 and 2 stay supported; Doctor moves them to
version 3 after a verified backup.

### Session settings

Global and project `settings.json` readers refuse retired settings and name them.
Back up the file, then replace:

- `queueMode` with `steeringMode`.
- `websockets` with `transport`: `true` becomes `"websocket"`, `false` becomes `"sse"`.
- An object-shaped `skills` with its `customDirectories` array, or `[]`. Move
  `skills.enableSkillCommands` to top-level `enableSkillCommands`.
- `retry.maxDelayMs` with `retry.provider.maxRetryDelayMs`.

The `keybindings.json` reader refuses retired action names such as `interrupt` and
`submit`; rename them to `app.interrupt` and `tui.input.submit`. Doctor does not
rewrite these files. OpenClaw `2026.9.7` keeps the former readers.

## Schema publication during a 2026.9.2 update

When OpenClaw 2026.9.2 drives an update that needs a newer shared-state schema,
Doctor applies the migration and reports
`schema content applied; version publication deferred until update run <id> finishes`.
The version is published once affected runs are at least five minutes old; a running
row unchanged for more than 30 minutes counts as abandoned. CLI commands stay usable.

Doctor reports `update-schema-bump-unfenced` when it cannot verify the handoff, backup
coverage is missing, the shared-state metadata table is absent, or a migration fails.
Follow the
[manual update sequence](/install/updating#updating-from-2026.9.2-across-a-schema-bump).
See [Database schemas](/reference/database-schemas#schema-bumps-and-older-updaters).

## Native Codex recovery after Tasks removal

The Codex plugin's `codex-native-task-assignments` migration imports recoverable
native child work from legacy `task_runs` rows (`runtime = 'subagent'`,
`task_kind = 'codex-native'`) whose owner stamp matches the current requester session,
lifecycle, and Codex connection. Unstamped rows, including 2026.9.2-era rows, and
ambiguous or mismatched work stay in place with a recoverable warning. Terminal
deliveries already marked `failed` stay historical and are not restarted. Inspect the
child in its original Codex account, or restore the pre-update backup with its
matching OpenClaw version.

Doctor marks a pending delivery `failed` with `Undeliverable historical delivery` when
its task finished and its requester binding no longer matches.
`codex-native-assignment-repair` removes duplicate or obsolete assignments; ordinary
Gateway startup does not run it. Resolve its recoverable warnings, then rerun
`openclaw doctor --fix`. After a
direct binary replacement, run `openclaw doctor --fix` before you start the Gateway.

## Checks 0-2

<AccordionGroup>
  <Accordion title="0. Optional update (git installs)">
    In a git checkout, interactive Doctor offers to update first through the normal `openclaw update` lifecycle. Your saved update channel is unchanged. Externally managed installs skip this offer.
  </Accordion>
  <Accordion title="1. Config normalization">
    Doctor rewrites legacy value shapes into the current schema, such as the Talk provider map.

    Doctor warns when `plugins.allow` is non-empty and tool policy uses wildcard or plugin-owned tool entries. `tools.allow: ["*"]` matches only tools from plugins that load.

    A tool policy scope with nonempty `allow` and `alsoAllow` fails validation. `doctor --fix` merges them only when effective grants stay the same, and keeps `alsoAllow: []`. Otherwise it reports the keys to review. Sandbox lists always need manual repair.

  </Accordion>
  <Accordion title="2. Legacy config key migrations">
    Doctor, including `doctor --non-interactive`, normalizes a legacy single-file config when the migrations produce a fully valid result. Includes, externally managed config, newer-written config, and remaining validation errors need `openclaw doctor --fix` or manual recovery. Older Git updaters can need `openclaw doctor --fix` after the update.

    Doctor checks that the config, included files, and resolved values did not change before it writes. If they changed, rerun Doctor. A backup that needs legacy transforms must be restored through Doctor.

    See [Legacy config keys](#legacy-config-keys) for the full table and [Retention policy](#retention-policy) for retired formats.

  </Accordion>
</AccordionGroup>
