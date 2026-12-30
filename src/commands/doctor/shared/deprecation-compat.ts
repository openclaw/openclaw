type DoctorDeprecationCompatStatus = "active" | "deprecated" | "removal-pending" | "removed";

type DoctorDeprecationCompatOwner =
  | "agent-runtime"
  | "audio"
  | "browser"
  | "channel"
  | "config"
  | "gateway"
  | "plugin"
  | "provider"
  | "tools"
  | "tts";

export type DoctorDeprecationCompatRecord = {
  code: string;
  status: DoctorDeprecationCompatStatus;
  owner: DoctorDeprecationCompatOwner;
  introduced: string;
  deprecated?: string;
  warningStarts?: string;
  removeAfter?: string;
  previousRemoveAfter?: string;
  renewedAt?: string;
  source: string;
  migration: string;
  replacement: string;
  docsPath: string;
  notes?: string;
};

const DOCTOR_COMPAT_RENEWED_AT = "2026-08-29";
const DOCTOR_COMPAT_RENEWED_REMOVE_AFTER = "2026-11-29";

type CompatRecordInput = Omit<
  DoctorDeprecationCompatRecord,
  "code" | "status" | "removeAfter" | "renewedAt"
>;

function compatRecord(
  code: string,
  status: DoctorDeprecationCompatStatus,
  record: CompatRecordInput,
): DoctorDeprecationCompatRecord {
  return {
    code,
    status,
    deprecated: record.introduced,
    warningStarts: record.introduced,
    previousRemoveAfter: "2026-07-26",
    ...record,
    renewedAt: DOCTOR_COMPAT_RENEWED_AT,
    removeAfter: DOCTOR_COMPAT_RENEWED_REMOVE_AFTER,
  };
}

const DIRECT_UPGRADE_REMOVAL_BLOCKER =
  "Removal blocker: releases in the 2026.6.33–6.35 and 2026.7.33–7.35 lines accept this input without running this migration. Under /gateway/doctor/config-migrations#retention-policy, keep the migration while a supported release can write or preserve the input on a direct upgrade.";

function julyDeprecatedCompatRecord(
  code: string,
  record: Omit<CompatRecordInput, "previousRemoveAfter">,
): DoctorDeprecationCompatRecord {
  return compatRecord(code, "removal-pending", {
    previousRemoveAfter: "2026-09-18",
    notes: DIRECT_UPGRADE_REMOVAL_BLOCKER,
    ...record,
  });
}

const DOCTOR_DEPRECATION_COMPAT_RECORDS = [
  {
    code: "doctor-pre-july-retired-state",
    status: "removal-pending",
    owner: "config",
    introduced: "2026-10-16",
    deprecated: "2026-10-16",
    warningStarts: "2026-10-16",
    removeAfter: "2026-11-29",
    source:
      "pre-July JSON runtime state, OAuth sidecars, cron jobs, queues, and sandbox registries",
    migration: "src/commands/doctor-retired-state-repair.ts",
    replacement: "canonical SQLite state and byte-preserving archives for obsolete sources",
    docsPath: "/cli/doctor/state-migrations",
    notes:
      "Temporary fix for the #174343 upgrade dead end, restored by #174489; removal requested by Peter. Removal blocker: #174343 showed the 2026.9.7 bridge failing for a 2026.5.26 state, and docs/install/updating.md promises that current Doctor imports these formats without an intermediate release. Removable once a bridge release completes for that state and the docs drop the direct-import promise.",
  },
  compatRecord("doctor-context-budget-one-knob", "removal-pending", {
    previousRemoveAfter: "2026-11-16",
    owner: "config",
    introduced: "2026-08-16",
    source:
      "models.providers.* context defaults and agents.defaults/entries/list contextTokens caps",
    migration: "src/commands/doctor/shared/legacy-context-budget.ts",
    replacement:
      "models.providers.<provider>.models[].contextTokens active-input caps and per-model contextWindow metadata",
    docsPath: "/concepts/model-providers",
    notes: DIRECT_UPGRADE_REMOVAL_BLOCKER,
  }),
  compatRecord("doctor-cli-backends-plugin-registration", "removal-pending", {
    previousRemoveAfter: "2026-09-22",
    owner: "agent-runtime",
    introduced: "2026-07-21",
    source: "agents.defaults.cliBackends adapter DSL",
    migration: "src/commands/doctor/shared/legacy-config-migrations.runtime.cli-backends.ts",
    replacement: "registerCliBackend plugin registrations and model-scoped agentRuntime.id",
    docsPath: "/plugins/cli-backend-plugins",
    notes: DIRECT_UPGRADE_REMOVAL_BLOCKER,
  }),
  compatRecord("doctor-model-compat-catalog-ownership", "removal-pending", {
    previousRemoveAfter: "2026-09-22",
    owner: "provider",
    introduced: "2026-07-21",
    source: "model compat capability ownership moved from known-model config to provider catalogs",
    migration: "src/commands/doctor/shared/legacy-config-migrations.runtime.models.ts",
    replacement: "provider catalog compat metadata, with config compat reserved for custom routes",
    docsPath: "/gateway/config-tools",
    notes: DIRECT_UPGRADE_REMOVAL_BLOCKER,
  }),
  julyDeprecatedCompatRecord("doctor-tier-eval-tranche", {
    owner: "config",
    introduced: "2026-07-20",
    source: "approved tier-eval tranche 6a and small hookify retirements",
    migration: "src/commands/doctor/shared/legacy-config-migrations.runtime.retired.ts",
    replacement:
      "canonical config owners, shared SQLite state, built-in defaults, and plugin hooks",
    docsPath: "/gateway/doctor",
  }),
  julyDeprecatedCompatRecord("doctor-final-layout-polish", {
    owner: "config",
    introduced: "2026-07-19",
    source: "final layout renames, removed knobs, and agents.list",
    migration: "src/commands/doctor/shared/legacy-config-migrations.runtime.retired.ts",
    replacement: "canonical final layout and built-in defaults",
    docsPath: "/gateway/doctor",
  }),
  julyDeprecatedCompatRecord("doctor-phase4-product-config-retirements", {
    owner: "config",
    introduced: "2026-07-19",
    source: "systemAgent; crestodian; marketplaces; cli.banner.taglineMode; commitments",
    migration: "src/commands/doctor/shared/legacy-config-migrations.runtime.retired.ts",
    replacement: "built-in rescue, marketplace, banner, and retired commitments behavior",
    docsPath: "/gateway/doctor",
  }),
  julyDeprecatedCompatRecord("doctor-media-models-consolidation", {
    owner: "tools",
    introduced: "2026-07-19",
    source: "tools.media.image/audio/video models",
    migration: "src/commands/doctor/shared/legacy-config-migrations.runtime.retired.ts",
    replacement: "capability-tagged tools.media.models plus per-capability policy and defaults",
    docsPath: "/nodes/media-understanding",
  }),
  julyDeprecatedCompatRecord("doctor-runtime-tuning-knobs-purge", {
    owner: "config",
    introduced: "2026-07-19",
    source: "retired runtime and bundled-channel numeric tuning knobs",
    migration: "src/commands/doctor/shared/legacy-config-migrations.runtime.retired.ts",
    replacement: "built-in runtime and channel defaults",
    docsPath: "/gateway/doctor",
  }),
  julyDeprecatedCompatRecord("doctor-phase2-channel-dm-aliases", {
    owner: "channel",
    introduced: "2026-07-18",
    source:
      "Discord, Slack and Google Chat dm.policy and dm.allowFrom at channel and account scope",
    migration: "src/config/channel-alias-migration.ts",
    replacement: "dmPolicy and allowFrom at the same channel or account level",
    docsPath: "/gateway/doctor/config-migrations#checks-0-2",
  }),
  julyDeprecatedCompatRecord("doctor-phase1-retired-runtime-config", {
    owner: "config",
    introduced: "2026-07-18",
    source:
      "tui; commands.modelsWrite; messages.messagePrefix; tools media/message aliases; realtime voice aliases",
    migration: "src/commands/doctor/shared/legacy-config-migrations.runtime.retired.ts",
    replacement:
      "canonical channel, media providerOptions, crossContext, and speakerVoice settings",
    docsPath: "/cli/doctor",
  }),
  julyDeprecatedCompatRecord("doctor-root-default-model", {
    owner: "config",
    introduced: "2026-07-18",
    source: "defaultModel",
    migration: "src/commands/doctor/shared/legacy-config-migrations.runtime.models.ts",
    replacement: "agents.defaults.model",
    docsPath: "/gateway/doctor",
    notes:
      "Removal blocker: retiring it can strand an upgrade on a stray root defaultModel (see #207863). Doctor would refuse a config that also holds a valid agents.defaults.model, and the 2026.9.5 bridge may not open databases a newer release has upgraded.",
  }),
  julyDeprecatedCompatRecord("doctor-session-prune-reset-aliases", {
    owner: "config",
    introduced: "2026-07-18",
    source: "session.maintenance.pruneDays; session.resetByType.dm",
    migration: "src/commands/doctor/shared/legacy-config-migrations.runtime.session.ts",
    replacement: "session.maintenance.pruneAfter; session.resetByType.direct",
    docsPath: "/gateway/configuration-reference",
  }),
  julyDeprecatedCompatRecord("doctor-mcp-timeout-aliases", {
    owner: "config",
    introduced: "2026-07-18",
    source:
      "connectTimeout, connect_timeout and timeout in mcp.servers.* and nodeHost.mcp.servers.*",
    migration: "src/commands/doctor/shared/legacy-config-migrations.runtime.mcp.ts",
    replacement:
      "Convert connection and request timeouts from seconds to connectionTimeoutMs and requestTimeoutMs. Existing millisecond values win.",
    docsPath: "/gateway/doctor/config-migrations#checks-0-2",
  }),
  julyDeprecatedCompatRecord("doctor-cron-webhook-fallback", {
    owner: "config",
    introduced: "2026-07-18",
    source: "cron.webhook",
    migration: "src/commands/doctor/shared/legacy-config-migrations.runtime.cron.ts",
    replacement: "per-job delivery.to or delivery.completionDestination",
    docsPath: "/automation/cron-jobs",
  }),
  julyDeprecatedCompatRecord("doctor-canvas-host-root", {
    owner: "plugin",
    introduced: "2026-07-18",
    source: "canvasHost",
    migration: "extensions/canvas/setup-api.ts",
    replacement: "plugins.entries.canvas.config.host",
    docsPath: "/plugins/reference/canvas",
  }),
  julyDeprecatedCompatRecord("doctor-phase1-channel-noops-aliases", {
    owner: "channel",
    introduced: "2026-07-18",
    source: "Slack DM reply mode; Google Chat reactions; thread binding spawn aliases",
    migration: "src/commands/doctor/shared/legacy-config-migrations.channels.ts",
    replacement: "canonical channel settings or removal",
    docsPath: "/channels/channel-routing",
  }),
  compatRecord("doctor-agent-llm-timeout", "removed", {
    owner: "agent-runtime",
    introduced: "2026-04-27",
    source: "agents.defaults.llm.idleTimeoutSeconds",
    migration: "src/commands/doctor/shared/legacy-config-migrations.runtime.agents.ts",
    replacement: "models.providers.<id>.timeoutSeconds",
    docsPath: "/gateway/config-agents",
    notes:
      "Pre-June configs must pass through OpenClaw 2026.9.5 Doctor before upgrading; current Doctor no longer migrates this key.",
  }),
  julyDeprecatedCompatRecord("doctor-memory-search-owner-consolidation", {
    owner: "config",
    introduced: "2026-07-19",
    source: "memorySearch; agents.defaults.memorySearch; agents.list[].memorySearch",
    migration: "src/commands/doctor/shared/legacy-config-migrations.runtime.agents.ts",
    replacement: "memory.search; agents.entries.<id>.memory.search",
    docsPath: "/reference/memory-config",
  }),
  julyDeprecatedCompatRecord("doctor-session-typing-mode-owner", {
    owner: "agent-runtime",
    introduced: "2026-07-19",
    source: "session.typingMode",
    migration: "src/commands/doctor/shared/legacy-config-migrations.runtime.agents.ts",
    replacement: "agents.defaults.typingMode or agents.entries.<id>.typingMode",
    docsPath: "/concepts/typing-indicators",
  }),
  compatRecord("doctor-top-level-heartbeat", "removed", {
    owner: "config",
    introduced: "2026-04-26",
    source: "heartbeat",
    migration: "src/commands/doctor/shared/legacy-config-migrations.runtime.agents.ts",
    replacement: "agents.defaults.heartbeat and channels.defaults.heartbeat",
    docsPath: "/automation",
    notes:
      "Pre-June configs must pass through OpenClaw 2026.9.5 Doctor before upgrading; current Doctor no longer migrates this key.",
  }),
  compatRecord("doctor-mcp-server-type-alias", "removal-pending", {
    owner: "config",
    introduced: "2026-04-27",
    source: "mcp.servers.*.type and nodeHost.mcp.servers.*.type",
    migration: "src/commands/doctor/shared/legacy-config-migrations.runtime.mcp.ts",
    replacement:
      "Keep an explicit transport. Map http to streamable-http, preserve streamable-http and sse, and drop the stdio type on command servers.",
    docsPath: "/gateway/doctor/config-migrations#checks-0-2",
    notes:
      "Preserve the repair for supported upgrades with CLI-native server types. Runtime adapters supply the backend-specific type fields.",
  }),
  compatRecord("doctor-gateway-bind-host-aliases", "removal-pending", {
    owner: "gateway",
    introduced: "2026-04-26",
    source: "gateway.bind host aliases such as 0.0.0.0 and localhost",
    migration: "src/commands/doctor/shared/legacy-config-migrations.runtime.gateway.ts",
    replacement: "Set gateway.bind to loopback for localhost or lan for 0.0.0.0",
    docsPath: "/gateway/configuration",
    notes:
      "Keep normalizing literal gateway.bind hosts until supported upgrades no longer need this repair (#120868). Preserve Control UI origin handling for non-loopback binds. The last literal-host writer is unverified (#224291).",
  }),
  compatRecord("doctor-audio-transcription-command", "removal-pending", {
    owner: "audio",
    introduced: "2026-04-26",
    source: "audio.transcription",
    migration: "src/commands/doctor/shared/legacy-config-migrations.audio.ts",
    replacement:
      "Add the CLI command to tools.media.models with the audio capability unless an audio model is already configured.",
    docsPath: "/tools/media-overview",
    notes:
      "The 2026.6.35 and 2026.7.35 config schemas still accept audio.transcription. Keep the repair while supported upgrades can preserve the command, its arguments and timeout.",
  }),
  compatRecord("doctor-channel-thread-binding-ttl", "removed", {
    owner: "channel",
    introduced: "2026-04-26",
    source:
      "threadBindings.ttlHours in session and Discord, LINE, Matrix and Telegram channel and account settings",
    migration: "src/commands/doctor/shared/retired-config-formats.ts",
    replacement: "threadBindings.idleHours",
    docsPath: "/gateway/doctor/config-migrations#retired-state-and-config-formats",
    notes:
      "Current Doctor refuses these inputs. Run OpenClaw 2026.9.5 Doctor with --fix before upgrading. Other plugins own their thread binding settings.",
  }),
  compatRecord("doctor-channel-dm-aliases", "removal-pending", {
    owner: "channel",
    introduced: "2026-04-26",
    source: "Nested dm.policy and dm.allowFrom for scopes opted in by the channel plugin",
    migration: "src/channels/plugins/dm-access.ts",
    replacement:
      "Promote to dmPolicy and allowFrom in the same scope. Leave conflicting values for review.",
    docsPath: "/gateway/doctor/config-migrations#checks-0-2",
    notes:
      "Keep the shared normalizer while supported upgrades need the Discord, Google Chat or Slack repairs. Telegram dm objects and Matrix dm.policy set to trusted require an intermediate upgrade.",
  }),
  compatRecord("doctor-channel-streaming-aliases", "removal-pending", {
    owner: "channel",
    introduced: "2026-04-26",
    source: "streamMode, scalar streaming, chunkMode, blockStreaming, draftChunk, nativeStreaming",
    migration: "src/config/channel-compat-normalization.ts",
    replacement: "channels.<id>.streaming.*",
    docsPath: "/channels/channel-routing",
    notes:
      "Runtime reads are nested-only; doctor keeps this migration to move shipped configs during upgrade.",
  }),
  compatRecord("doctor-webchat-channel-config", "removed", {
    owner: "channel",
    introduced: "2026-05-18",
    deprecated: "2026-05-31",
    warningStarts: "2026-05-31",
    previousRemoveAfter: "2026-08-31",
    source: "channels.webchat",
    migration: "src/commands/doctor/shared/legacy-config-migrations.channels.ts",
    replacement: "chat.history maxChars per-request override when a custom client needs it",
    docsPath: "/web/webchat",
    notes:
      "WebChat is an internal control surface, not a configurable outbound channel. Doctor refuses this retired key with an intermediate-upgrade path.",
  }),
  julyDeprecatedCompatRecord("doctor-tts-top-level-owner", {
    owner: "tts",
    introduced: "2026-07-19",
    source: "messages.tts",
    migration: "src/commands/doctor/shared/legacy-config-migrations.runtime.tts.ts",
    replacement: "top-level tts",
    docsPath: "/tools/tts",
  }),
  compatRecord("doctor-tts-provider-aliases", "removal-pending", {
    owner: "tts",
    introduced: "2026-04-26",
    source: "messages.tts.openai/elevenlabs/edge and plugins.entries.voice-call.config.tts aliases",
    migration: "src/commands/doctor/shared/legacy-config-migrations.runtime.tts.ts",
    replacement: "tts.providers.<provider> and microsoft instead of edge",
    docsPath: "/tools/tts",
    notes:
      "Keep migrating messages.tts and Voice Call TTS aliases until supported upgrades no longer need this repair (#120868). Normalize edge to microsoft and fill only missing canonical provider settings.",
  }),
  compatRecord("doctor-tts-enabled-auto-mode", "removal-pending", {
    owner: "tts",
    introduced: "2026-04-29",
    source:
      "tts.enabled (formerly messages.tts.enabled), agent entries, supported channel or account TTS blocks and Voice Call defaults",
    migration: "src/commands/doctor/shared/legacy-config-migrations.runtime.tts.ts",
    replacement: 'tts.auto in the same block ("always" for true, "off" for false)',
    docsPath: "/tools/tts",
    notes:
      "2026.12.12 still accepts enabled. Keep this repair while supported versions can write the toggle. An explicit auto in the same block wins. Review inherited modes before upgrading.",
  }),
  compatRecord("doctor-tts-speaker-selection-fields", "removal-pending", {
    owner: "tts",
    introduced: "2026-05-28",
    source: "TTS provider speaker selection fields named voice, voiceName, and voiceId",
    migration: "src/commands/doctor/shared/legacy-config-migrations.runtime.tts.ts",
    replacement: "speakerVoice and speakerVoiceId",
    notes:
      "v2026.5.7 supported provider and persona voice fields. Voice Call v2026.12.12 accepts voice and voiceId for defaults and numbers. Its Doctor contract leaves ambiguous or layered speakers for review.",
    docsPath: "/tools/tts",
  }),
  compatRecord("doctor-bundled-plugin-load-paths", "removal-pending", {
    owner: "plugin",
    introduced: "2026-04-25",
    deprecated: "2026-04-26",
    warningStarts: "2026-04-26",
    source: "plugins.load.paths entries that point at bundled plugin source/dist locations",
    migration: "src/commands/doctor/shared/bundled-plugin-load-paths.ts",
    replacement: "packaged bundled plugins and the persisted plugin registry",
    docsPath: "/cli/plugins#registry",
    notes:
      "The v2026.6.35 updater wrote bundled paths for explicit path installs. Keep the repair while direct upgrades can carry these aliases. Preserve unrelated paths from plugins install --link.",
  }),
  compatRecord("doctor-bundled-provider-discovery-allowlist", "removal-pending", {
    owner: "plugin",
    introduced: "2026-04-25",
    deprecated: "2026-04-26",
    warningStarts: "2026-04-26",
    source: "plugins.allow configs created before bundled provider discovery was explicit",
    migration: "src/infra/state-migrations.config-machine-state.ts",
    replacement:
      "Use explicit plugin IDs in plugins.allow and plugins.entries.<id>.enabled as appropriate. Bundled discovery mode is machine-owned.",
    docsPath: "/cli/plugins#registry",
    notes:
      "Supported upgrades can carry the v2026.6.35 bundledDiscovery marker or legacy restrictive allowlists (#120868). Keep importing the marker or inferring compatibility without overriding existing machine state.",
  }),
  compatRecord("doctor-codex-supervisor-plugin-config", "removal-pending", {
    owner: "plugin",
    introduced: "2026-05-29",
    deprecated: "2026-07-09",
    warningStarts: "2026-07-09",
    previousRemoveAfter: "2026-10-09",
    source: "plugins.entries.codex-supervisor and codex-supervisor plugin policy references",
    migration: "src/commands/doctor/shared/legacy-config-migrations.runtime.providers.ts",
    replacement: "plugins.entries.codex.config.supervision",
    docsPath: "/plugins/codex-supervision",
    notes: `The core bootstrap migration must remain available when the external Codex plugin is not installed yet. ${DIRECT_UPGRADE_REMOVAL_BLOCKER}`,
  }),
  compatRecord("doctor-web-search-plugin-config", "removal-pending", {
    owner: "provider",
    introduced: "2026-04-26",
    source: "tools.web.search.apiKey and tools.web.search.<provider>",
    migration: "src/commands/doctor/shared/legacy-web-tools-migrate.ts",
    replacement: "plugins.entries.<plugin>.config.webSearch",
    docsPath: "/tools/web",
    notes:
      "Provider/plugin ownership can move as bundled providers externalize; verify the current manifest owner before deleting migration support.",
  }),
  compatRecord("doctor-web-fetch-plugin-config", "removal-pending", {
    owner: "provider",
    introduced: "2026-04-26",
    source: "tools.web.fetch.firecrawl",
    migration: "src/commands/doctor/shared/legacy-web-tools-migrate.ts",
    replacement: "plugins.entries.firecrawl.config.webFetch",
    docsPath: "/tools/web-fetch",
    notes:
      "The retired fetch opt-out cannot be mapped to plugin enablement without also affecting search and scrape. Verify the fallback selection and explicit plugin settings before retiring this migration.",
  }),
  compatRecord("doctor-x-search-plugin-config", "removal-pending", {
    owner: "provider",
    introduced: "2026-04-26",
    source: "tools.web.x_search",
    migration: "src/commands/doctor/shared/legacy-web-tools-migrate.ts",
    replacement:
      "plugins.entries.xai.config.xSearch for settings, plugins.entries.xai.config.webSearch.apiKey for the API key",
    notes:
      "v2026.6.35 accepted six X Search options. Preserve them on upgrade and keep explicit plugin values.",
    docsPath: "/tools/grok-search",
  }),
  compatRecord("doctor-talk-provider-shape", "removal-pending", {
    owner: "tts",
    introduced: "2026-04-26",
    source: "legacy talk speech fields and unnormalized provider ids",
    migration: "src/commands/doctor/shared/legacy-talk-config-normalizer.ts",
    replacement: "talk.providers.<provider> for speech settings and talk.provider to select one",
    docsPath: "/gateway/doctor/config-migrations",
    notes:
      "v2026.4.2 could persist the five speech fields directly under talk. Preserve them until the ElevenLabs plugin can fill missing provider values. Ambiguous maps require a provider choice.",
  }),
  compatRecord("doctor-legacy-tools-by-sender", "removal-pending", {
    owner: "tools",
    introduced: "2026-04-26",
    source: "untyped toolsBySender keys",
    migration: "src/commands/doctor/shared/legacy-tools-by-sender.ts",
    replacement: "Convert untyped sender IDs to id: keys. Preserve typed keys and the * wildcard.",
    docsPath: "/gateway/doctor/config-migrations#sender-tool-policies",
    notes:
      "OpenClaw 2026.9.35 accepted unprefixed keys as sender IDs. Keep the repair for upgrades from that format. Strip a leading @ and preserve the first policy when IDs match without regard to case.",
  }),
] as const satisfies readonly DoctorDeprecationCompatRecord[];

export function listDoctorDeprecationCompatRecords(): readonly DoctorDeprecationCompatRecord[] {
  return DOCTOR_DEPRECATION_COMPAT_RECORDS;
}
