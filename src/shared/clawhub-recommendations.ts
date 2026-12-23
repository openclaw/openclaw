import { isRecord } from "@openclaw/normalization-core/record-coerce";

export const CLAWHUB_RECOMMENDATION_LIMIT = 3;
export const CLAWHUB_PLUGIN_INSTALLATION_LIMIT = 32;
export const CLAWHUB_RECOMMENDATIONS_CHANNEL_DATA_KEY = "openclawClawHubRecommendations";

type ClawHubRecommendationKind =
  | {
      kind: "plugin";
      official: boolean;
      pluginId?: string;
      loadOn?: "interaction";
      installations?: Array<{ packageName: string; version: string }>;
    }
  | { kind: "skill"; official: true; registry: string; skillRef: string };

export type ClawHubRecommendation = {
  type: "clawhub";
  id: string;
  name: string;
  description?: string;
  iconUrl?: string;
  installed: boolean;
} & ClawHubRecommendationKind;

const sharedKeys = [
  "type",
  "id",
  "name",
  "description",
  "iconUrl",
  "installed",
  "official",
  "kind",
];
const pluginKeys = new Set([...sharedKeys, "pluginId", "loadOn", "installations"]);
const skillKeys = new Set([...sharedKeys, "registry", "skillRef"]);
const skillReference =
  /^@[a-z0-9](?:[a-z0-9._-]{0,38}[a-z0-9])?\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;

function boundedText(value: unknown, max: number, min = 0): value is string {
  return (
    typeof value === "string" &&
    value.length >= min &&
    (value.length <= max || Array.from(value).length <= max)
  );
}

function optionalText(value: unknown, max: number): value is string | undefined {
  return value === undefined || boundedText(value, max);
}

function readUrl(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().replace(/[\t\n\r]/g, "");
  return URL.canParse(normalized) && boundedText(normalized, 2048) ? normalized : undefined;
}

export function readClawHubRecommendation(value: unknown): ClawHubRecommendation | undefined {
  if (
    !isRecord(value) ||
    value.type !== "clawhub" ||
    !boundedText(value.name, 120, 1) ||
    !optionalText(value.description, 240) ||
    typeof value.installed !== "boolean" ||
    typeof value.official !== "boolean"
  ) {
    return undefined;
  }
  const iconUrl = value.iconUrl === undefined ? undefined : readUrl(value.iconUrl);
  if (value.iconUrl !== undefined && iconUrl === undefined) {
    return undefined;
  }
  const allowed = value.kind === "plugin" ? pluginKeys : skillKeys;
  for (const key in value) {
    if (!allowed.has(key)) {
      return undefined;
    }
  }
  let variant: ClawHubRecommendationKind;
  if (value.kind === "plugin") {
    if (
      !boundedText(value.id, 512) ||
      !/^ch_[A-Za-z0-9_-]+$/.test(value.id) ||
      !optionalText(value.pluginId, 256) ||
      (value.loadOn !== undefined && value.loadOn !== "interaction")
    ) {
      return undefined;
    }
    let installations: Array<{ packageName: string; version: string }> | undefined;
    if ("installations" in value) {
      if (
        !Array.isArray(value.installations) ||
        value.installations.length === 0 ||
        value.installations.length > CLAWHUB_PLUGIN_INSTALLATION_LIMIT
      ) {
        return undefined;
      }
      installations = [];
      for (const entry of value.installations) {
        if (
          !isRecord(entry) ||
          Object.keys(entry).some((key) => key !== "packageName" && key !== "version") ||
          !boundedText(entry.packageName, 214, 1) ||
          !boundedText(entry.version, 256, 1)
        ) {
          return undefined;
        }
        installations.push({ packageName: entry.packageName, version: entry.version });
      }
    }
    variant = {
      official: value.official,
      kind: "plugin",
      ...("pluginId" in value ? { pluginId: value.pluginId } : {}),
      ...(value.loadOn === "interaction" ? { loadOn: value.loadOn } : {}),
      ...(installations ? { installations } : {}),
    };
  } else {
    if (
      value.kind !== "skill" ||
      !value.official ||
      !boundedText(value.id, 256) ||
      !skillReference.test(value.id) ||
      value.skillRef !== value.id
    ) {
      return undefined;
    }
    const registry = readUrl(value.registry);
    if (registry === undefined) {
      return undefined;
    }
    variant = { official: true, kind: "skill", registry, skillRef: value.id };
  }
  return {
    type: "clawhub",
    id: value.id,
    name: value.name,
    ...("description" in value ? { description: value.description } : {}),
    ...("iconUrl" in value ? { iconUrl } : {}),
    installed: value.installed,
    ...variant,
  };
}

export function readClawHubRecommendations(
  channelData: Record<string, unknown> | undefined,
): ClawHubRecommendation[] {
  const value = channelData?.[CLAWHUB_RECOMMENDATIONS_CHANNEL_DATA_KEY];
  if (!Array.isArray(value) || value.length > CLAWHUB_RECOMMENDATION_LIMIT) {
    return [];
  }
  const recommendations: ClawHubRecommendation[] = [];
  for (const entry of value) {
    const recommendation = readClawHubRecommendation(entry);
    if (!recommendation) {
      return [];
    }
    recommendations.push(recommendation);
  }
  return recommendations;
}
