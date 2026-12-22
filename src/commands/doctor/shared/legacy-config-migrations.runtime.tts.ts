import {
  ensureRecord,
  getRecord,
  type LegacyConfigMigrationSpec,
  type LegacyConfigRule,
} from "../../../config/legacy.shared.js";
import { mergeMissing } from "../../../config/merge-missing.js";
import { isBlockedObjectKey } from "../../../infra/prototype-keys.js";
import { moveLegacyConfigKey, visitAgentEntries } from "./legacy-config-record-shared.js";

const LEGACY_TTS_PROVIDER_KEYS = ["openai", "elevenlabs", "microsoft", "edge"] as const;
const CHANNEL_ROOT_TTS_UNSUPPORTED_IDS = new Set(["discord"]);

function isLegacyEdgeProviderId(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === "edge";
}

function hasLegacyTtsProviderKeys(value: unknown): boolean {
  const tts = getRecord(value);
  if (!tts) {
    return false;
  }
  if (isLegacyEdgeProviderId(tts.provider)) {
    return true;
  }
  if (LEGACY_TTS_PROVIDER_KEYS.some((key) => Object.hasOwn(tts, key))) {
    return true;
  }
  const providers = getRecord(tts.providers);
  return Boolean(providers && Object.hasOwn(providers, "edge"));
}

function hasLegacyTtsEnabled(value: unknown): boolean {
  return typeof getRecord(value)?.enabled === "boolean";
}

function hasSpeakerAlias(config: Record<string, unknown>) {
  return ["voice", "voiceName", "voiceId"].some((key) => Object.hasOwn(config, key));
}

function hasLegacyTtsSpeakerSelection(
  value: unknown,
  review?: ReadonlySet<Record<string, unknown>>,
): boolean {
  for (const [config] of visitLegacyTtsSpeakerConfigs(value, "")) {
    if (!review?.has(config) && hasSpeakerAlias(config)) {
      return true;
    }
  }
  return false;
}

function layeredGlobalSpeakers(raw: Record<string, unknown>) {
  const review = new Set<Record<string, unknown>>();
  const globals = getRecord(getRecord(raw.tts)?.providers);
  const entries = getRecord(getRecord(raw.plugins)?.entries);
  if (!globals || !entries) {
    return review;
  }
  const layered = new Set<string>();
  const providerKey = (key: string) =>
    isLegacyEdgeProviderId(key) ? "microsoft" : key.trim().toLowerCase();
  for (const id of ["voice-call", "@openclaw/voice-call"]) {
    const config = getRecord(getRecord(entries[id])?.config);
    for (const scope of [config, ...Object.values(getRecord(config?.numbers) ?? {})]) {
      const local = getRecord(getRecord(scope)?.tts);
      for (const [key, override] of Object.entries(getRecord(local?.providers) ?? {})) {
        const record = getRecord(override);
        if (
          record &&
          (hasSpeakerAlias(record) ||
            Object.hasOwn(record, "speakerVoice") ||
            Object.hasOwn(record, "speakerVoiceId"))
        ) {
          layered.add(providerKey(key));
        }
      }
    }
  }
  for (const [key, value] of Object.entries(globals)) {
    const config = getRecord(value);
    if (config && hasSpeakerAlias(config) && layered.has(providerKey(key))) {
      review.add(config);
    }
  }
  return review;
}

type LegacyTtsMatcher = (value: unknown) => boolean;

function hasLegacyTtsInLocations(raw: Record<string, unknown>, matcher: LegacyTtsMatcher): boolean {
  for (const [tts] of visitKnownTtsConfigLocations(raw)) {
    if (matcher(tts)) {
      return true;
    }
  }
  return false;
}

function ttsLocationRules(
  matcher: LegacyTtsMatcher,
  messages: Partial<Record<"tts" | "agents" | "channels" | "plugins", string>>,
): LegacyConfigRule[] {
  return Object.entries(messages).map(([scope, message]) => ({
    path: scope === "plugins" ? ["plugins", "entries"] : [scope],
    message,
    match: (value) =>
      scope === "tts"
        ? matcher(value)
        : hasLegacyTtsInLocations(
            { [scope]: scope === "plugins" ? { entries: value } : value },
            matcher,
          ),
  }));
}

function mergeLegacyTtsProviderConfig(
  tts: Record<string, unknown>,
  legacyKey: string,
  providerId: string,
  source: "tts" | "providers" = "tts",
): boolean {
  const legacyOwner = source === "providers" ? getRecord(tts.providers) : tts;
  const legacyValue = getRecord(legacyOwner?.[legacyKey]);
  if (!legacyOwner || !legacyValue) {
    return false;
  }
  const providers = source === "providers" ? legacyOwner : ensureRecord(tts, "providers");
  const existing = getRecord(providers[providerId]) ?? {};
  const merged = structuredClone(existing);
  mergeMissing(merged, legacyValue);
  providers[providerId] = merged;
  delete legacyOwner[legacyKey];
  return true;
}

function migrateLegacyTtsConfig(
  tts: Record<string, unknown> | null | undefined,
  pathLabel: string,
  changes: string[],
): void {
  if (!tts) {
    return;
  }
  if (isLegacyEdgeProviderId(tts.provider)) {
    tts.provider = "microsoft";
    changes.push(`Moved ${pathLabel}.provider "edge" → "microsoft".`);
  }
  for (const [legacyKey, providerId, source] of [
    ["openai", "openai", "tts"],
    ["elevenlabs", "elevenlabs", "tts"],
    ["microsoft", "microsoft", "tts"],
    ["edge", "microsoft", "providers"],
    ["edge", "microsoft", "tts"],
  ] as const) {
    if (!mergeLegacyTtsProviderConfig(tts, legacyKey, providerId, source)) {
      continue;
    }
    const sourcePath =
      source === "providers" ? `${pathLabel}.providers.${legacyKey}` : `${pathLabel}.${legacyKey}`;
    changes.push(`Moved ${sourcePath} → ${pathLabel}.providers.${providerId}.`);
  }
}

function migrateLegacyTtsEnabled(
  tts: Record<string, unknown> | null | undefined,
  pathLabel: string,
  changes: string[],
): void {
  if (!tts || typeof tts.enabled !== "boolean") {
    return;
  }
  const nextAuto = tts.enabled ? "always" : "off";
  delete tts.enabled;
  if (typeof tts.auto === "string" && tts.auto.trim()) {
    changes.push(`Removed ${pathLabel}.enabled because ${pathLabel}.auto is already set.`);
    return;
  }
  tts.auto = nextAuto;
  changes.push(`Moved ${pathLabel}.enabled → ${pathLabel}.auto "${nextAuto}".`);
}

function* visitLegacySpeakerSelectionScope(
  value: unknown,
  pathLabel: string,
): Generator<[Record<string, unknown>, string]> {
  const scope = getRecord(value);
  if (!scope) {
    return;
  }
  for (const [providerId, providerValue] of Object.entries(getRecord(scope.providers) ?? {})) {
    const config = getRecord(providerValue);
    if (!isBlockedObjectKey(providerId) && config) {
      yield [config, `${pathLabel}.providers.${providerId}`];
    }
  }
  for (const providerId of LEGACY_TTS_PROVIDER_KEYS) {
    const config = getRecord(scope[providerId]);
    if (config) {
      yield [config, `${pathLabel}.${providerId}`];
    }
  }
}

function* visitLegacyTtsSpeakerConfigs(
  value: unknown,
  pathLabel: string,
): Generator<[Record<string, unknown>, string]> {
  const tts = getRecord(value);
  yield* visitLegacySpeakerSelectionScope(tts, pathLabel);
  for (const [personaId, persona] of Object.entries(getRecord(tts?.personas) ?? {})) {
    if (!isBlockedObjectKey(personaId)) {
      yield* visitLegacySpeakerSelectionScope(persona, `${pathLabel}.personas.${personaId}`);
    }
  }
}

// Keep previews lazy while sharing the repair walk and its supported-path exclusions.
function* visitKnownTtsConfigLocations(
  raw: Record<string, unknown>,
): Generator<[Record<string, unknown> | null, string]> {
  yield [getRecord(raw.tts), "tts"];

  const agentTts: Array<[Record<string, unknown> | null, string]> = [];
  visitAgentEntries(raw, (entry, path) => agentTts.push([getRecord(entry.tts), `${path}.tts`]));
  yield* agentTts;

  const channels = getRecord(raw.channels);
  for (const [channelId, channelValue] of Object.entries(channels ?? {})) {
    if (isBlockedObjectKey(channelId)) {
      continue;
    }
    const channel = getRecord(channelValue);
    const migrateRootTts = !CHANNEL_ROOT_TTS_UNSUPPORTED_IDS.has(channelId.trim().toLowerCase());
    if (migrateRootTts) {
      yield [getRecord(channel?.tts), `channels.${channelId}.tts`];
    }
    yield [getRecord(getRecord(channel?.voice)?.tts), `channels.${channelId}.voice.tts`];
    for (const [accountId, accountValue] of Object.entries(getRecord(channel?.accounts) ?? {})) {
      if (isBlockedObjectKey(accountId)) {
        continue;
      }
      const account = getRecord(accountValue);
      if (migrateRootTts) {
        yield [getRecord(account?.tts), `channels.${channelId}.accounts.${accountId}.tts`];
      }
      yield [
        getRecord(getRecord(account?.voice)?.tts),
        `channels.${channelId}.accounts.${accountId}.voice.tts`,
      ];
    }
  }

  const pluginEntries = getRecord(getRecord(raw.plugins)?.entries);
  if (pluginEntries && Object.prototype.propertyIsEnumerable.call(pluginEntries, "voice-call")) {
    const voiceCall = getRecord(pluginEntries["voice-call"]);
    yield [getRecord(getRecord(voiceCall?.config)?.tts), "plugins.entries.voice-call.config.tts"];
  }
}

export const LEGACY_CONFIG_MIGRATIONS_RUNTIME_TTS: LegacyConfigMigrationSpec[] = [
  {
    id: "tts.top-level-owner",
    legacyRules: [
      {
        path: ["messages", "tts"],
        message: 'messages.tts moved to top-level tts. Run "openclaw doctor --fix".',
      },
    ],
    apply: (raw, changes) => {
      const messages = getRecord(raw.messages);
      if (!messages || !Object.hasOwn(messages, "tts")) {
        return;
      }
      const legacy = getRecord(messages.tts);
      if (!legacy) {
        delete messages.tts;
        changes.push("Removed messages.tts (invalid value).");
        return;
      }
      // Root tts has no realtime block; realtime speaker voice is owned by
      // talk.realtime.speakerVoice, so route the legacy alias there first.
      const legacyRealtime = getRecord(legacy.realtime);
      if (legacyRealtime) {
        const legacyVoice = legacyRealtime.speakerVoice ?? legacyRealtime.voice;
        const talk = getRecord(raw.talk) ?? {};
        const talkRealtime = getRecord(talk.realtime) ?? {};
        if (legacyVoice !== undefined && talkRealtime.speakerVoice === undefined) {
          talkRealtime.speakerVoice = legacyVoice;
          talk.realtime = talkRealtime;
          raw.talk = talk;
          changes.push("Moved messages.tts.realtime voice → talk.realtime.speakerVoice.");
        } else {
          changes.push("Removed messages.tts.realtime (talk.realtime already configured).");
        }
        delete legacy.realtime;
      }
      const canonical = getRecord(raw.tts) ?? {};
      mergeMissing(canonical, legacy);
      raw.tts = canonical;
      delete messages.tts;
      changes.push("Moved messages.tts to top-level tts.");
    },
  },
  {
    id: "tts.providers-generic-shape",
    legacyRules: ttsLocationRules(hasLegacyTtsProviderKeys, {
      tts: 'tts legacy provider aliases/keys are legacy; use provider: "microsoft" and tts.providers.<provider>. Run "openclaw doctor --fix".',
      plugins:
        'plugins.entries.voice-call.config.tts legacy provider aliases/keys are legacy; use provider: "microsoft" and plugins.entries.voice-call.config.tts.providers.<provider>. Run "openclaw doctor --fix".',
    }),
    apply: (raw, changes) => {
      // Provider aliases have a narrower migration scope than speaker keys and enabled.
      for (const [tts, pathLabel] of visitKnownTtsConfigLocations({
        tts: raw.tts,
        plugins: raw.plugins,
      })) {
        migrateLegacyTtsConfig(tts, pathLabel, changes);
      }
    },
  },
  {
    id: "tts.speaker-selection-keys",
    legacyRules: [
      {
        path: ["tts"],
        match: (value, raw) => hasLegacyTtsSpeakerSelection(value, layeredGlobalSpeakers(raw)),
        message:
          'tts speaker selection fields voice/voiceName/voiceId are legacy; use speakerVoice or speakerVoiceId. Run "openclaw doctor --fix".',
      },
      {
        path: ["tts"],
        match: (_value, raw) => layeredGlobalSpeakers(raw).size > 0,
        reviewOnly: true,
        message:
          "Compare global and Voice Call speakers together before renaming layered fields. Check streaming and native playback.",
      },
      ...ttsLocationRules(hasLegacyTtsSpeakerSelection, {
        agents:
          'agents.entries.*.tts speaker selection fields voice/voiceName/voiceId are legacy; use speakerVoice or speakerVoiceId. Run "openclaw doctor --fix".',
        channels:
          'supported channel TTS speaker selection fields voice/voiceName/voiceId are legacy; use speakerVoice or speakerVoiceId. Run "openclaw doctor --fix".',
      }),
    ],
    apply: (raw, changes) => {
      const review = layeredGlobalSpeakers(raw);
      for (const [tts, pathLabel] of visitKnownTtsConfigLocations({
        tts: raw.tts,
        agents: raw.agents,
        channels: raw.channels,
      })) {
        for (const [config, path] of visitLegacyTtsSpeakerConfigs(tts, pathLabel)) {
          if (review.has(config)) {
            continue;
          }
          for (const [legacyKey, canonicalKey] of [
            ["voice", "speakerVoice"],
            ["voiceName", "speakerVoice"],
            ["voiceId", "speakerVoiceId"],
          ] as const) {
            moveLegacyConfigKey(config, legacyKey, canonicalKey, path, changes);
          }
        }
      }
    },
  },
  {
    id: "tts.enabled-auto-mode",
    legacyRules: ttsLocationRules(hasLegacyTtsEnabled, {
      tts: 'tts.enabled is legacy; use tts.auto. Run "openclaw doctor --fix".',
      agents:
        'agents.entries.*.tts.enabled is legacy; use agents.entries.*.tts.auto. Run "openclaw doctor --fix".',
      channels:
        'supported channel TTS enabled fields are legacy; use the same TTS block auto field. Run "openclaw doctor --fix".',
      plugins:
        'plugins.entries.voice-call.config.tts.enabled is legacy; use plugins.entries.voice-call.config.tts.auto. Run "openclaw doctor --fix".',
    }),
    apply: (raw, changes) => {
      for (const [tts, pathLabel] of visitKnownTtsConfigLocations(raw)) {
        migrateLegacyTtsEnabled(tts, pathLabel, changes);
      }
    },
  },
];
