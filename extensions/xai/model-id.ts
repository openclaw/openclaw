import manifest from "./openclaw.plugin.json" with { type: "json" };

const XAI_GROK_RELEASE_ID = /^grok-(\d+)(?:\.(\d+))?(?:-(?:latest|\d{4}))?$/u;

export function isXaiGrokReleaseAtLeast(id: string, minimum: readonly [number, number]): boolean {
  const match = XAI_GROK_RELEASE_ID.exec(normalizeXaiModelId(id.trim().toLowerCase()));
  if (!match) {
    return false;
  }
  const major = Number(match[1]);
  const minor = Number(match[2] ?? 0);
  if (major === 4 && minor === 20) {
    return false;
  }
  return major > minimum[0] || (major === minimum[0] && minor >= minimum[1]);
}

function isXaiXhighModelId(id: string): boolean {
  return isXaiGrokReleaseAtLeast(id, [4, 6]);
}

export function isXaiFrontierModelId(id: string): boolean {
  return isXaiGrokReleaseAtLeast(id, [4, 5]);
}

export const XAI_REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type XaiReasoningEffort = (typeof XAI_REASONING_EFFORTS)[number];
export const XAI_GROK_5_BETA = "grok-5-beta";
export const XAI_GROK_5_SUBSCRIPTION_WINDOW = 256000;

export function isXaiDiscoveryOnlyModel(id: string): boolean {
  return manifest.modelSupport.discoveryOnlyModelIds.includes(
    id
      .trim()
      .toLowerCase()
      .replace(/^xai\//u, ""),
  );
}

export function normalizeXaiReasoningEfforts(values: readonly unknown[]): XaiReasoningEffort[] {
  return XAI_REASONING_EFFORTS.filter((effort) => values.includes(effort));
}

export function resolveXaiReasoningEfforts(
  id: string,
  compat?: {
    supportsReasoningEffort?: boolean;
    supportedReasoningEfforts?: readonly string[] | null;
  } | null,
  subscriptionWindow?: number,
): XaiReasoningEffort[] {
  if (compat?.supportsReasoningEffort === false) {
    return [];
  }
  const listed = compat?.supportedReasoningEfforts;
  const bundled = resolveXaiIdReasoningEfforts(id);
  const efforts = listed ? normalizeXaiReasoningEfforts(listed) : bundled;
  if (id !== XAI_GROK_5_BETA || subscriptionWindow === undefined) {
    return efforts;
  }
  return efforts.filter(
    (effort) =>
      bundled.includes(effort) && (effort !== "max" || (listed && subscriptionWindow >= 576000)),
  );
}

export function isXaiGrok43ModelId(id: string): boolean {
  return id === "grok-latest" || id === "grok-4.3" || id.startsWith("grok-4.3-");
}

export function resolveXaiIdReasoningEfforts(id: string): XaiReasoningEffort[] {
  if (isXaiGrok43ModelId(id)) {
    return ["none", "low", "medium", "high"];
  }
  const normalized = normalizeXaiModelId(id);
  if (normalized === XAI_GROK_5_BETA) {
    return ["low", "medium", "high", "max"];
  }
  const entry = manifest.modelCatalog.providers.xai.models.find((row) => row.id === normalized);
  if (entry?.compat?.thinkingLevels) {
    return normalizeXaiReasoningEfforts(entry.compat.thinkingLevels);
  }
  if (!isXaiFrontierModelId(id)) {
    return [];
  }
  return ["low", "medium", "high", ...(isXaiXhighModelId(id) ? (["xhigh"] as const) : [])];
}

const XAI_MODEL_ALIASES = new Map<string, string>([
  ...Object.entries(manifest.modelIdNormalization.providers.xai.aliases),
  ["grok-code-fast-1", "grok-build-0.1"],
  ["grok-code-fast", "grok-build-0.1"],
  ["grok-code-fast-1-0825", "grok-build-0.1"],
  ["grok-4-fast-reasoning", "grok-4-fast"],
  ["grok-4-1-fast-reasoning", "grok-4-1-fast"],
]);

export function normalizeXaiModelId(id: string): string {
  return XAI_MODEL_ALIASES.get(id) ?? id;
}
