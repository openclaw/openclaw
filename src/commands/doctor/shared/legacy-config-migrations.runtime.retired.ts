import {
  createLegacyConfigRule as rule,
  ensureRecord,
  getRecord,
  type LegacyConfigMigrationSpec,
} from "../../../config/legacy.shared.js";
import { mergeMissing } from "../../../config/merge-missing.js";
import { migrateConfigTranche } from "./legacy-config-migrations.runtime.config-tranche.js";
import {
  consolidateMediaCapabilityConfig,
  hasDiscordRealtimeVoice,
  hasLegacyMediaCapabilityConfig,
  hasMediaDeepgram,
  migrateDiscordVoice,
  migrateMediaDeepgram,
  stripRetiredTuningKnobs,
} from "./legacy-config-migrations.runtime.retired-media.js";
import { LEGACY_CONFIG_MIGRATION_RUNTIME_MEMORY_QMD } from "./legacy-config-migrations.runtime.retired-memory-qmd.js";
import { migrateTierEvalTranche } from "./legacy-config-migrations.runtime.tier-eval.js";
import {
  deleteRetiredPath,
  moveLegacyConfigKey,
  someAgentEntry,
  visitAgentConfigScopes,
  visitChannelEntries,
} from "./legacy-config-record-shared.js";

function migrateMessageCrossContext(raw: Record<string, unknown>, changes: string[]): void {
  const globalMessage = getRecord(getRecord(raw.tools)?.message);
  const globalBypass = globalMessage?.allowCrossContextSend;
  const globalCrossContext = getRecord(globalMessage?.crossContext);
  const migrate = (message: Record<string, unknown> | null, path: string, agent: boolean) => {
    if (!message) {
      return;
    }
    const legacy = message.allowCrossContextSend;
    const inheritedBypass = agent && globalBypass === true;
    if (legacy === undefined && !inheritedBypass) {
      return;
    }
    const crossContext = getRecord(message.crossContext) ?? {};
    if ((legacy ?? (agent ? globalBypass : undefined)) === true) {
      message.crossContext = {
        ...crossContext,
        allowWithinProvider: true,
        allowAcrossProviders: true,
      };
    } else if (inheritedBypass) {
      message.crossContext = {
        ...crossContext,
        allowWithinProvider:
          (crossContext.allowWithinProvider ?? globalCrossContext?.allowWithinProvider) !== false,
        allowAcrossProviders:
          (crossContext.allowAcrossProviders ?? globalCrossContext?.allowAcrossProviders) === true,
      };
    }
    delete message.allowCrossContextSend;
    changes.push(`Moved ${path}.allowCrossContextSend → ${path}.crossContext.`);
  };
  visitAgentConfigScopes(raw, (scope, path) => {
    if (path !== "agents.defaults") {
      migrate(getRecord(getRecord(scope.tools)?.message), `${path}.tools.message`, true);
    }
  });
  migrate(globalMessage, "tools.message", false);
}

function migrateTruncateAfterCompaction(raw: Record<string, unknown>, changes: string[]): void {
  const compaction = getRecord(getRecord(getRecord(raw.agents)?.defaults)?.compaction);
  if (!compaction || !Object.hasOwn(compaction, "truncateAfterCompaction")) {
    return;
  }
  if (
    compaction.truncateAfterCompaction === false &&
    Object.hasOwn(compaction, "maxActiveTranscriptBytes")
  ) {
    delete compaction.maxActiveTranscriptBytes;
    changes.push("Removed maxActiveTranscriptBytes to preserve truncateAfterCompaction: false.");
  }
  delete compaction.truncateAfterCompaction;
  changes.push(
    "Byte-triggered compaction now uses maxActiveTranscriptBytes alone. Removed agents.defaults.compaction.truncateAfterCompaction.",
  );
}

const RETIRED_COMPACTION_KEYS = [
  "mode",
  "provider",
  "model",
  "thinkingLevel",
  "identifierPolicy",
  "recentTurnsPreserve",
  "qualityGuard",
  "maxSummaryChars",
  "postCompactionSections",
  "midTurnPrecheck",
];

const RETIRED_COMPACTION_PARAMS = [
  "responsesServerCompaction",
  "responsesCompactThreshold",
  "responsesCompactEndpoint",
  "anthropicServerCompaction",
  "anthropicCompactThreshold",
];

function hasRetiredCompactionParams(scope: unknown): boolean {
  const record = getRecord(scope);
  return [
    record?.params,
    ...Object.values(getRecord(record?.models) ?? {}).map((model) => getRecord(model)?.params),
  ].some((params) =>
    RETIRED_COMPACTION_PARAMS.some((key) => Object.hasOwn(getRecord(params) ?? {}, key)),
  );
}

const LOSSLESS_CONTEXT_ENGINE_ID = "lossless-claw";

function migrateLosslessCompactionProvider(raw: Record<string, unknown>, changes: string[]): void {
  const models = new Set<string>();
  let found = false;
  visitAgentConfigScopes(raw, (scope) => {
    const compaction = getRecord(scope.compaction);
    if (
      typeof compaction?.provider !== "string" ||
      compaction.provider.trim().toLowerCase() !== LOSSLESS_CONTEXT_ENGINE_ID
    ) {
      return;
    }
    found = true;
    if (typeof compaction.model === "string" && compaction.model.trim()) {
      models.add(compaction.model.trim());
    }
  });
  if (!found) {
    return;
  }
  const existingEntries = getRecord(getRecord(raw.plugins)?.entries);
  if (getRecord(existingEntries?.[LOSSLESS_CONTEXT_ENGINE_ID])?.enabled === false) {
    changes.push(
      `Left plugins.entries.${LOSSLESS_CONTEXT_ENGINE_ID} disabled; the legacy Lossless compaction provider was not applied.`,
    );
    return;
  }
  const plugins = ensureRecord(raw, "plugins");
  const slots = ensureRecord(plugins, "slots");
  const configured = typeof slots.contextEngine === "string" ? slots.contextEngine.trim() : "";
  if (configured && configured !== LOSSLESS_CONTEXT_ENGINE_ID) {
    changes.push(
      `Left plugins.slots.contextEngine as "${configured}"; the legacy Lossless compaction provider was not applied.`,
    );
    return;
  }
  if (configured !== LOSSLESS_CONTEXT_ENGINE_ID) {
    slots.contextEngine = LOSSLESS_CONTEXT_ENGINE_ID;
    changes.push(
      `Set plugins.slots.contextEngine to "${LOSSLESS_CONTEXT_ENGINE_ID}" for legacy Lossless compaction config.`,
    );
  }
  const entry = ensureRecord(ensureRecord(plugins, "entries"), LOSSLESS_CONTEXT_ENGINE_ID);
  if (entry.enabled !== true) {
    entry.enabled = true;
    changes.push(`Enabled plugins.entries.${LOSSLESS_CONTEXT_ENGINE_ID}.`);
  }
  const config = ensureRecord(entry, "config");
  const [summaryModel] = models;
  if (models.size !== 1 || !summaryModel || config.summaryModel !== undefined) {
    return;
  }
  const llm = ensureRecord(entry, "llm");
  if (llm.allowModelOverride === false) {
    changes.push(
      `Left plugins.entries.${LOSSLESS_CONTEXT_ENGINE_ID}.llm.allowModelOverride false; the legacy Lossless compaction model "${summaryModel}" was not applied.`,
    );
    return;
  }
  config.summaryModel = summaryModel;
  llm.allowModelOverride = true;
  const allowed = Array.isArray(llm.allowedModels) ? llm.allowedModels : [];
  llm.allowedModels = allowed.includes(summaryModel) ? allowed : [...allowed, summaryModel];
  changes.push(
    `Moved the Lossless compaction model to plugins.entries.${LOSSLESS_CONTEXT_ENGINE_ID}.config.summaryModel.`,
  );
}

function migrateRetiredCompactionKnobs(raw: Record<string, unknown>, changes: string[]): void {
  migrateLosslessCompactionProvider(raw, changes);
  const removed: string[] = [];
  visitAgentConfigScopes(raw, (scope, path) => {
    deleteRetiredPath(scope, ["contextLimits", "postCompactionMaxChars"], removed, `${path}.`);
    for (const key of RETIRED_COMPACTION_PARAMS) {
      deleteRetiredPath(scope, ["params", key], removed, `${path}.`);
      deleteRetiredPath(scope, ["models", "*", "params", key], removed, `${path}.`);
    }
    if (path !== "agents.defaults") {
      deleteRetiredPath(scope, ["compaction"], removed, `${path}.`);
      return;
    }
    for (const key of RETIRED_COMPACTION_KEYS) {
      deleteRetiredPath(scope.compaction, [key], removed, `${path}.compaction.`);
    }
  });
  if (removed.length > 0) {
    changes.push(
      `Built-in compaction writes one checkpoint with the session model. Removed retired settings: ${[...new Set(removed)].join(", ")}.`,
    );
  }
}

function migrateFinalLayoutRenames(raw: Record<string, unknown>, changes: string[]): void {
  const agents = getRecord(raw.agents);
  const defaults = getRecord(agents?.defaults);
  moveLegacyConfigKey(defaults, "pdfMaxBytesMb", "pdfMaxMb", "agents.defaults", changes);
  if (defaults) {
    const mediaModels = getRecord(defaults.mediaModels) ?? {};
    for (const [legacyKey, canonicalKey] of [
      ["imageGenerationModel", "image"],
      ["videoGenerationModel", "video"],
      ["musicGenerationModel", "music"],
    ] as const) {
      if (!Object.hasOwn(defaults, legacyKey)) {
        continue;
      }
      if (mediaModels[canonicalKey] === undefined) {
        mediaModels[canonicalKey] = defaults[legacyKey];
        changes.push(
          `Moved agents.defaults.${legacyKey} → agents.defaults.mediaModels.${canonicalKey}.`,
        );
      } else {
        changes.push(
          `Removed agents.defaults.${legacyKey} (agents.defaults.mediaModels.${canonicalKey} already set).`,
        );
      }
      delete defaults[legacyKey];
    }
    if (Object.keys(mediaModels).length > 0) {
      defaults.mediaModels = mediaModels;
    }
  }

  visitAgentConfigScopes(raw, (scope, path) => {
    moveLegacyConfigKey(
      getRecord(getRecord(scope.tools)?.exec),
      "timeoutSec",
      "timeoutSeconds",
      `${path}.tools.exec`,
      changes,
    );
    moveLegacyConfigKey(
      getRecord(getRecord(scope.sandbox)?.browser),
      "enableNoVnc",
      "noVncEnabled",
      `${path}.sandbox.browser`,
      changes,
    );
  });
  moveLegacyConfigKey(
    getRecord(getRecord(raw.tools)?.exec),
    "timeoutSec",
    "timeoutSeconds",
    "tools.exec",
    changes,
  );

  const env = getRecord(raw.env);
  if (env) {
    const vars = getRecord(env.vars) ?? {};
    let moved = false;
    for (const [key, value] of Object.entries(env)) {
      if (key === "vars" || key === "shellEnv" || typeof value !== "string") {
        continue;
      }
      if (vars[key] === undefined) {
        vars[key] = value;
        changes.push(`Moved env.${key} → env.vars.${key}.`);
      } else {
        changes.push(`Removed env.${key} (env.vars.${key} already set).`);
      }
      delete env[key];
      moved = true;
    }
    if (moved) {
      env.vars = vars;
    }
  }

  const browser = getRecord(raw.browser);
  const ssrfPolicy = getRecord(browser?.ssrfPolicy);
  if (ssrfPolicy && Array.isArray(ssrfPolicy.hostnameAllowlist)) {
    const canonical = Array.isArray(ssrfPolicy.allowedHostnames) ? ssrfPolicy.allowedHostnames : [];
    ssrfPolicy.allowedHostnames = [
      ...new Set(
        [...canonical, ...ssrfPolicy.hostnameAllowlist].filter(
          (value) => typeof value === "string",
        ),
      ),
    ];
    delete ssrfPolicy.hostnameAllowlist;
    changes.push("Merged browser.ssrfPolicy.hostnameAllowlist → allowedHostnames.");
  }

  const legacyMedia = getRecord(raw.media);
  if (legacyMedia) {
    const attachments = ensureRecord(raw, "attachments");
    mergeMissing(attachments, legacyMedia);
    delete raw.media;
    changes.push("Moved media → attachments.");
  }

  const audit = getRecord(raw.audit);
  if (audit) {
    const logging = ensureRecord(raw, "logging");
    const canonicalAudit = getRecord(logging.audit) ?? {};
    mergeMissing(canonicalAudit, audit);
    logging.audit = canonicalAudit;
    delete raw.audit;
    changes.push("Moved audit → logging.audit.");
  }

  const nodes = getRecord(getRecord(raw.gateway)?.nodes);
  if (nodes) {
    const skills = getRecord(nodes.skills);
    if (skills && Object.hasOwn(skills, "enabled")) {
      if (nodes.allowSkills === undefined) {
        nodes.allowSkills = skills.enabled;
      }
      delete nodes.skills;
      changes.push("Moved gateway.nodes.skills.enabled → gateway.nodes.allowSkills.");
    }
    const commands = getRecord(nodes.commands) ?? {};
    for (const [legacy, canonical] of [
      ["allowCommands", "allow"],
      ["denyCommands", "deny"],
    ] as const) {
      if (!Object.hasOwn(nodes, legacy)) {
        continue;
      }
      if (commands[canonical] === undefined) {
        commands[canonical] = nodes[legacy];
      }
      delete nodes[legacy];
      changes.push(`Moved gateway.nodes.${legacy} → gateway.nodes.commands.${canonical}.`);
    }
    if (Object.keys(commands).length > 0) {
      nodes.commands = commands;
    }
  }

  visitChannelEntries(raw, "slack", (entry, path) => {
    moveLegacyConfigKey(entry, "identity", "postAs", path, changes);
  });
}

function migrateFinalLayoutKills(raw: Record<string, unknown>, changes: string[]): void {
  const defaults = getRecord(getRecord(raw.agents)?.defaults);
  if (defaults && Object.hasOwn(defaults, "promptOverlays")) {
    const personality = getRecord(getRecord(defaults.promptOverlays)?.gpt5)?.personality;
    if (personality !== undefined) {
      const openaiConfig = ensureRecord(
        ensureRecord(ensureRecord(ensureRecord(raw, "plugins"), "entries"), "openai"),
        "config",
      );
      if (openaiConfig.personality === undefined) {
        openaiConfig.personality = personality;
        changes.push(
          "Moved agents.defaults.promptOverlays.gpt5.personality → plugins.entries.openai.config.personality.",
        );
      } else {
        changes.push(
          "Removed agents.defaults.promptOverlays.gpt5.personality (plugins.entries.openai.config.personality already set).",
        );
      }
    } else {
      changes.push("Removed agents.defaults.promptOverlays; built-in behavior now applies.");
    }
    delete defaults.promptOverlays;
  }
  for (const key of [
    "envelopeTimestamp",
    "envelopeElapsed",
    "envelopeTimezone",
    "timeFormat",
    "bootstrapPromptTruncationWarning",
    "mediaGenerationAutoProviderFallback",
  ]) {
    if (deleteRetiredPath(defaults, [key])) {
      changes.push(`Removed agents.defaults.${key}; built-in behavior now applies.`);
    }
  }

  const diagnostics = getRecord(raw.diagnostics);
  const otel = getRecord(diagnostics?.otel);
  const captureContent = getRecord(otel?.captureContent);
  if (otel && captureContent) {
    otel.captureContent =
      typeof captureContent.enabled === "boolean"
        ? captureContent.enabled
        : Object.entries(captureContent).some(
            ([key, value]) => key !== "enabled" && value === true,
          );
    changes.push("Collapsed diagnostics.otel.captureContent to a boolean.");
  }
  const cacheTrace = getRecord(diagnostics?.cacheTrace);
  if (
    cacheTrace &&
    (Object.keys(cacheTrace).some((key) => key !== "enabled") ||
      (cacheTrace.enabled !== undefined && typeof cacheTrace.enabled !== "boolean"))
  ) {
    diagnostics!.cacheTrace = { enabled: cacheTrace.enabled === true };
    changes.push("Removed diagnostics.cacheTrace detail fields; only enabled remains.");
  }

  if (deleteRetiredPath(raw.attachments, ["preserveFilenames"])) {
    changes.push("Removed attachments.preserveFilenames; temp-safe names now always apply.");
  }
  const browser = getRecord(raw.browser);
  if (deleteRetiredPath(browser, ["color"])) {
    changes.push("Removed browser.color; the built-in color now applies.");
  }
  for (const profile of Object.values(getRecord(browser?.profiles) ?? {})) {
    if (deleteRetiredPath(profile, ["color"])) {
      changes.push(
        "Browser profiles now use the built-in color. Removed browser.profiles.*.color.",
      );
    }
  }

  visitChannelEntries(raw, "discord", (entry, path) => {
    for (const key of ["healthyText", "degradedText", "exhaustedText"]) {
      if (deleteRetiredPath(entry.autoPresence, [key])) {
        changes.push(
          `Removed ${path}.autoPresence.${key}. Healthy presence uses the configured activity; connection problems use built-in status messages.`,
        );
      }
    }
    if (deleteRetiredPath(entry, ["ui", "components", "accentColor"])) {
      changes.push(
        `Removed ${path}.ui.components.accentColor. Components use default colors unless a message supplies its own accent color.`,
      );
    }
  });

  const messages = getRecord(raw.messages);
  if (deleteRetiredPath(messages?.statusReactions, ["emojis"])) {
    changes.push("Removed messages.statusReactions.emojis; curated defaults now apply.");
  }
  if (deleteRetiredPath(messages, ["removeAckAfterReply"])) {
    changes.push("Removed messages.removeAckAfterReply; acknowledgements are retained.");
  }

  visitChannelEntries(raw, "whatsapp", (entry, path) => {
    moveLegacyConfigKey(entry, "messagePrefix", "responsePrefix", path, changes);
  });

  visitChannelEntries(raw, "slack", (entry, path) => {
    const socketMode = getRecord(entry.socketMode);
    for (const key of ["clientPingTimeout", "serverPingTimeout", "pingPongLoggingEnabled"]) {
      if (deleteRetiredPath(socketMode, [key])) {
        changes.push(
          key === "pingPongLoggingEnabled"
            ? `Removed ${path}.socketMode.pingPongLoggingEnabled. Slack connection messages use the normal logging settings.`
            : `Removed ${path}.socketMode.${key}. Slack now uses built-in connection timeouts and reconnects automatically.`,
        );
      }
    }
    if (socketMode && Object.keys(socketMode).length === 0) {
      delete entry.socketMode;
    }
  });
  visitChannelEntries(raw, "imessage", (entry, path) => {
    if (deleteRetiredPath(entry, ["coalesceSameSenderDms"])) {
      changes.push(
        `iMessage now uses the shared incoming-message debounce settings. Removed ${path}.coalesceSameSenderDms.`,
      );
    }
  });

  for (const key of ["ownerDisplay", "ownerDisplaySecret"]) {
    if (deleteRetiredPath(raw.commands, [key])) {
      changes.push(`Removed commands.${key}; owner ids now render raw.`);
    }
  }

  const cron = getRecord(raw.cron);
  const failureDestination = getRecord(cron?.failureDestination);
  if (cron && failureDestination) {
    const failureAlert = getRecord(cron.failureAlert) ?? {};
    mergeMissing(failureAlert, failureDestination);
    cron.failureAlert = failureAlert;
    delete cron.failureDestination;
    changes.push("Merged cron.failureDestination → cron.failureAlert.");
  }
  const gateway = getRecord(raw.gateway);
  const reload = getRecord(gateway?.reload);
  if (reload?.mode === "restart" || reload?.mode === "hot") {
    reload.mode = "hybrid";
    changes.push("Mapped gateway.reload.mode to hybrid.");
  }
  const logging = getRecord(raw.logging);
  if (logging?.consoleStyle === "compact") {
    logging.consoleStyle = "pretty";
    changes.push("Mapped logging.consoleStyle compact → pretty.");
  }
  if (deleteRetiredPath(gateway?.controlUi, ["chatMessageMaxWidth"])) {
    changes.push("Removed gateway.controlUi.chatMessageMaxWidth; chat width is now browser-local.");
  }
}

function removeUiAssistantIdentity(raw: Record<string, unknown>, changes: string[]): void {
  if (deleteRetiredPath(raw, ["ui", "assistant"])) {
    changes.push(
      "Removed retired ui.assistant. Configure each agent’s identity in agents.entries instead.",
    );
  }
}

function probedMigration(
  id: string,
  message: string,
  apply: LegacyConfigMigrationSpec["apply"],
): LegacyConfigMigrationSpec {
  return {
    id,
    legacyRules: [
      rule([], message, (_value, root) => {
        const changes: string[] = [];
        apply(structuredClone(root), changes);
        return changes.length > 0;
      }),
    ],
    apply,
  };
}

export const LEGACY_CONFIG_MIGRATIONS_RUNTIME_RETIRED: LegacyConfigMigrationSpec[] = [
  LEGACY_CONFIG_MIGRATION_RUNTIME_MEMORY_QMD,
  {
    id: "runtime.automatic-local-model-lean",
    legacyRules: [
      rule(
        ["wizard", "localModelLeanAutoModel"],
        "wizard.localModelLeanAutoModel is retired; local models now use Tool Search without reducing their capabilities.",
      ),
    ],
    apply: (raw, changes) => {
      const wizard = getRecord(raw.wizard);
      if (!wizard || !Object.hasOwn(wizard, "localModelLeanAutoModel")) {
        return;
      }
      const autoModel = wizard.localModelLeanAutoModel;
      const defaults = getRecord(getRecord(raw.agents)?.defaults);
      const model = defaults?.model;
      const primary = typeof model === "string" ? model : getRecord(model)?.primary;
      const experimental = getRecord(defaults?.experimental);
      if (experimental?.localModelLean === true) {
        if (typeof autoModel === "string" && autoModel === primary) {
          delete experimental.localModelLean;
          changes.push(
            "Removed onboarding-owned agents.defaults.experimental.localModelLean. Local models now use Tool Search without reducing their capabilities.",
          );
        } else {
          changes.push(
            "Retained explicit or unowned agents.defaults.experimental.localModelLean=true; remove it or set it to false to restore the full tool capabilities through Tool Search.",
          );
        }
      }
      delete wizard.localModelLeanAutoModel;
      changes.push(
        "Removed wizard.localModelLeanAutoModel. Onboarding no longer reduces local-model capabilities automatically.",
      );
    },
  },
  {
    id: "runtime.messages-suppress-tool-errors",
    legacyRules: [
      rule(
        ["messages", "suppressToolErrors"],
        "messages.suppressToolErrors is retired; tool failure warnings now appear only when a run ends without a reply.",
      ),
    ],
    apply: (raw, changes) => {
      if (deleteRetiredPath(raw.messages, ["suppressToolErrors"])) {
        changes.push(
          "Removed messages.suppressToolErrors (tool failure warnings now appear only when a run ends without a reply).",
        );
      }
    },
  },
  {
    id: "runtime.retired-internal-hook-handlers",
    legacyRules: [
      {
        path: ["hooks", "internal", "handlers"],
        message:
          'hooks.internal.handlers is retired. Move each module to a managed/workspace hook directory with HOOK.md + handler file before running "openclaw doctor --fix"; the fix removes retired registrations and does not materialize executable files.',
      },
    ],
    apply: (raw, changes) => {
      const internal = getRecord(getRecord(raw.hooks)?.internal);
      if (!internal || !Object.hasOwn(internal, "handlers")) {
        return;
      }

      delete internal.handlers;
      changes.push(
        "Removed hooks.internal.handlers registrations. Move custom hooks to managed or workspace hook directories with HOOK.md and a handler file.",
      );

      const entries = getRecord(internal.entries);
      const extraDirs = getRecord(internal.load)?.extraDirs;
      const hasNamedEntries = Boolean(entries && Object.keys(entries).length > 0);
      const hasExtraDirs =
        Array.isArray(extraDirs) &&
        extraDirs.some((dir) => typeof dir === "string" && dir.trim().length > 0);
      if (internal.enabled === true && !hasNamedEntries && !hasExtraDirs) {
        delete internal.enabled;
        changes.push(
          "Removed legacy-only hooks.internal.enabled to avoid enabling broad hook discovery.",
        );
      }
    },
  },
  probedMigration(
    "runtime.doctor-tier-eval-tranche",
    "Approved tier-eval configuration surfaces were consolidated.",
    migrateTierEvalTranche,
  ),
  probedMigration(
    "runtime.final-layout-polish",
    "Final layout aliases were retired.",
    migrateFinalLayoutRenames,
  ),
  probedMigration(
    "runtime.final-layout-kills",
    "Final layout tuning knobs were retired.",
    migrateFinalLayoutKills,
  ),
  {
    id: "runtime.media-models-consolidation",
    legacyRules: [
      rule(
        ["tools", "media"],
        "Per-capability media model settings moved to capability-tagged tools.media.models entries.",
        hasLegacyMediaCapabilityConfig,
      ),
    ],
    apply: (raw, changes) => {
      migrateMediaDeepgram(raw, changes);
      consolidateMediaCapabilityConfig(raw, changes);
    },
  },
  probedMigration(
    "runtime.config-tranche",
    "Presentation-only preferences and duplicate tuning options moved to current defaults.",
    migrateConfigTranche,
  ),
  {
    id: "runtime.tuning-knobs-purge",
    legacyRules: [
      rule(
        [],
        "Numeric runtime tuning knobs were retired and now use built-in defaults.",
        (_value, root) => stripRetiredTuningKnobs(structuredClone(root)),
      ),
    ],
    apply: stripRetiredTuningKnobs,
  },
  {
    id: "runtime.retired-compaction-knobs",
    legacyRules: [
      rule(
        ["agents", "defaults", "compaction"],
        "Compaction strategy, summarizer and summary-shaping settings were retired; compaction now writes one checkpoint with the session model.",
        (value) =>
          RETIRED_COMPACTION_KEYS.some((key) => Object.hasOwn(getRecord(value) ?? {}, key)),
      ),
      rule(
        ["agents"],
        "agents.entries.*.compaction was retired; compaction settings live in agents.defaults.compaction.",
        (value) => someAgentEntry(value, (agent) => agent.compaction !== undefined),
      ),
      rule(
        ["agents", "defaults", "contextLimits", "postCompactionMaxChars"],
        "agents.defaults.contextLimits.postCompactionMaxChars was retired; compaction no longer re-injects AGENTS.md excerpts.",
      ),
      rule(
        ["agents"],
        "agents.entries.*.contextLimits.postCompactionMaxChars was retired; compaction no longer re-injects AGENTS.md excerpts.",
        (value) =>
          someAgentEntry(value, (agent) =>
            Object.hasOwn(getRecord(agent.contextLimits) ?? {}, "postCompactionMaxChars"),
          ),
      ),
      rule(
        ["agents"],
        "Model params for provider server compaction (responsesServerCompaction, responsesCompactThreshold, responsesCompactEndpoint, anthropicServerCompaction, anthropicCompactThreshold) were retired with it.",
        (value) =>
          hasRetiredCompactionParams(getRecord(value)?.defaults) ||
          someAgentEntry(value, hasRetiredCompactionParams),
      ),
    ],
    apply: migrateRetiredCompactionKnobs,
  },
  {
    id: "runtime.ui-assistant-identity",
    legacyRules: [
      rule(["ui", "assistant"], "ui.assistant was retired; use agents.entries.*.identity instead."),
    ],
    apply: removeUiAssistantIdentity,
  },
  {
    id: "runtime.retired-config-keys",
    legacyRules: [
      rule(["tui"], "tui was retired and is ignored."),
      rule(["commands", "modelsWrite"], "commands.modelsWrite was retired and is ignored."),
      rule(
        ["messages", "messagePrefix"],
        "messages.messagePrefix moved to channels.whatsapp.responsePrefix.",
      ),
      rule(
        ["tools", "media", "asyncCompletion"],
        "tools.media.asyncCompletion.directSend was retired and is ignored.",
      ),
      rule(
        ["tools", "message", "allowCrossContextSend"],
        "tools.message.allowCrossContextSend moved to tools.message.crossContext.",
      ),
      rule(
        ["agents"],
        "Per-agent tools.message.allowCrossContextSend moved to tools.message.crossContext on the same agent.",
        (value) => {
          let found = false;
          visitAgentConfigScopes({ agents: value }, (scope, path) => {
            found ||=
              path !== "agents.defaults" &&
              Object.hasOwn(
                getRecord(getRecord(scope.tools)?.message) ?? {},
                "allowCrossContextSend",
              );
          });
          return found;
        },
      ),
      rule(["tools", "experimental"], "tools.experimental.planTool moved to tools.updatePlan."),
      rule(
        ["talk", "realtime", "voice"],
        "talk.realtime.voice moved to talk.realtime.speakerVoice.",
      ),
      rule(
        ["channels", "discord"],
        "Discord realtime voice aliases moved to speakerVoice.",
        hasDiscordRealtimeVoice,
      ),
      rule(
        ["tools", "media"],
        "Legacy Deepgram options moved to providerOptions.deepgram.",
        hasMediaDeepgram,
      ),
      rule(
        ["agents", "defaults", "compaction", "truncateAfterCompaction"],
        "agents.defaults.compaction.truncateAfterCompaction is retired; byte-triggered compaction now opts in via maxActiveTranscriptBytes alone.",
      ),
      rule(
        ["agents", "defaults", "compaction", "memoryFlush", "model"],
        "agents.defaults.compaction.memoryFlush.model is retired; memory flushes now use the active session model and its fallback chain.",
      ),
    ],
    apply: (raw, changes) => {
      migrateTruncateAfterCompaction(raw, changes);
      if (deleteRetiredPath(raw, ["agents", "defaults", "compaction", "memoryFlush", "model"])) {
        changes.push(
          "Removed agents.defaults.compaction.memoryFlush.model; memory flushes now use the active session model and its fallback chain.",
        );
      }
      if (deleteRetiredPath(raw, ["tui"])) {
        changes.push("Removed retired tui config; the footer uses the default compact display.");
      }
      if (deleteRetiredPath(raw.commands, ["modelsWrite"])) {
        changes.push(
          "Removed commands.modelsWrite. This switch was ignored and needs no replacement.",
        );
      }
      const messages = getRecord(raw.messages);
      if (messages && Object.hasOwn(messages, "messagePrefix")) {
        const whatsapp = ensureRecord(ensureRecord(raw, "channels"), "whatsapp");
        if (whatsapp.responsePrefix === undefined) {
          whatsapp.responsePrefix = messages.messagePrefix;
          changes.push("Moved messages.messagePrefix → channels.whatsapp.responsePrefix.");
        } else {
          changes.push(
            "Removed messages.messagePrefix (channels.whatsapp.responsePrefix already set).",
          );
        }
        delete messages.messagePrefix;
      }
      if (deleteRetiredPath(getRecord(raw.tools)?.media, ["asyncCompletion"])) {
        changes.push(
          "Removed tools.media.asyncCompletion.directSend. This switch was ignored and needs no replacement.",
        );
      }
      migrateMessageCrossContext(raw, changes);
      const tools = getRecord(raw.tools);
      const experimentalTools = getRecord(tools?.experimental);
      if (tools && experimentalTools) {
        if (Object.hasOwn(experimentalTools, "planTool") && tools.updatePlan === undefined) {
          tools.updatePlan = experimentalTools.planTool;
          changes.push("Moved tools.experimental.planTool → tools.updatePlan.");
        } else {
          changes.push("Removed tools.experimental; tools.updatePlan now owns the switch.");
        }
        delete tools.experimental;
      }
      const talkRealtime = getRecord(getRecord(raw.talk)?.realtime);
      moveLegacyConfigKey(talkRealtime, "voice", "speakerVoice", "talk.realtime", changes);
      migrateDiscordVoice(raw, changes);
      migrateMediaDeepgram(raw, changes);
    },
  },
];
