import type { TalkCatalogResult } from "@openclaw/gateway-protocol";
import { asOptionalRecord as readRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeNullableString as readTrimmedString } from "@openclaw/normalization-core/string-coerce";

type TalkProviderEntryValues = {
  model: string | null;
  speakerVoice: string | null;
};

export type TalkRealtimeSelection = ReturnType<typeof resolveTalkRealtimeSelection>;

export function resolveTalkRealtimeSelection(configObject: Record<string, unknown>) {
  const realtime = readRecord(readRecord(configObject.talk)?.realtime);
  const providerConfigs = readRecord(realtime?.providers) ?? {};
  const providerEntries: Record<string, TalkProviderEntryValues> = {};
  for (const [key, value] of Object.entries(providerConfigs)) {
    const entry = readRecord(value);
    if (!entry) {
      continue;
    }
    providerEntries[key] = {
      model: readTrimmedString(entry.model),
      speakerVoice: readTrimmedString(entry.speakerVoice) ?? readTrimmedString(entry.voice),
    };
  }
  return {
    provider: readTrimmedString(realtime?.provider),
    model: readTrimmedString(realtime?.model),
    speakerVoice:
      readTrimmedString(realtime?.speakerVoice) ?? readTrimmedString(realtime?.speakerVoiceId),
    transport: readTrimmedString(realtime?.transport),
    mode: readTrimmedString(realtime?.mode),
    consultRouting: readTrimmedString(realtime?.consultRouting)?.toLowerCase() ?? null,
    providerEntries,
  };
}

export function readOwnVoiceMapEntry<T>(
  record: Readonly<Record<string, T>> | undefined,
  model: string,
): T | undefined {
  return record && Object.hasOwn(record, model) ? record[model] : undefined;
}

export function resolveTalkModelFamilySettings(
  provider: TalkCatalogResult["realtime"]["providers"][number] | undefined,
  model: string | null,
) {
  const settings = provider?.modelFamilySettings;
  const normalized = model?.trim().toLowerCase();
  return settings &&
    (normalized === settings.family || normalized?.startsWith(`${settings.family}-`))
    ? settings
    : undefined;
}

export function talkProviderRejectsTransport(
  transports: readonly string[] | undefined,
  transport: string,
): boolean {
  return transports !== undefined && transports.length > 0 && !transports.includes(transport);
}

export function talkSchemaHasKey(schema: unknown, path: readonly string[]): boolean {
  let node = readRecord(schema);
  for (const key of path) {
    node = readRecord(readRecord(node?.properties)?.[key]);
    if (!node) {
      return false;
    }
  }
  return true;
}

const CURATED_TALK_KEYS = [
  "agentId",
  "speechLocale",
  "consultThinkingLevel",
  "consultFastMode",
  "provider",
  "silenceTimeoutMs",
  "interruptOnSpeech",
  "transcription",
];
const CURATED_REALTIME_KEYS = [
  "mode",
  "provider",
  "model",
  "speakerVoice",
  "transport",
  "vadThreshold",
  "silenceDurationMs",
  "prefixPaddingMs",
  "reasoningEffort",
  "instructions",
  "brain",
  "consultRouting",
];

const talkSettingsSchemas = new WeakMap<object, unknown>();

function withoutKeys(properties: Record<string, unknown>, keys: readonly string[]) {
  return Object.fromEntries(Object.entries(properties).filter(([key]) => !keys.includes(key)));
}

export function talkSettingsSchema(schema: unknown): unknown {
  const root = readRecord(schema);
  const talk = readRecord(readRecord(root?.properties)?.talk);
  const talkProperties = readRecord(talk?.properties);
  if (!root || !talk || !talkProperties) {
    return schema;
  }
  const hit = talkSettingsSchemas.get(root);
  if (hit !== undefined) {
    return hit;
  }
  const realtime = readRecord(talkProperties.realtime);
  const realtimeProperties = readRecord(realtime?.properties);
  const narrowed = {
    ...root,
    properties: {
      talk: {
        ...talk,
        properties: {
          ...withoutKeys(talkProperties, CURATED_TALK_KEYS),
          ...(realtime && realtimeProperties
            ? {
                realtime: {
                  ...realtime,
                  properties: withoutKeys(realtimeProperties, CURATED_REALTIME_KEYS),
                },
              }
            : {}),
        },
      },
    },
  };
  talkSettingsSchemas.set(root, narrowed);
  return narrowed;
}
