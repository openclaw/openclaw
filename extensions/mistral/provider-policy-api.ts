import type {
  ProviderDefaultThinkingPolicyContext,
  ProviderThinkingProfile,
} from "openclaw/plugin-sdk/plugin-entry";
import type {
  ModelApi,
  ProviderModelRouteResolution,
  ProviderResolveModelRoutesContext,
} from "openclaw/plugin-sdk/provider-model-types";
import { resolveEffortThinkingProfile } from "openclaw/plugin-sdk/provider-thinking-runtime";
import { asOptionalObjectRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { MISTRAL_API_REASONING_DEFAULT_THINKING_LEVELS } from "./model-profiles/api-reasoning.generated.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };

export const MISTRAL_SMALL_LATEST_ID = "mistral-small-latest";
export const MISTRAL_SMALL_4_ID = "mistral-small-2603";
export const MISTRAL_MEDIUM_3_5_ID = "mistral-medium-3-5";

const ADAPTIVE_EFFORT = "high";

export type MistralReasoningModel = {
  id?: string;
  thinkingLevelMap?: unknown;
  compat?: unknown;
};

export const ENABLED_THINKING_LEVELS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
const canonicalLevels = new Set<string>(["off", ...ENABLED_THINKING_LEVELS, "adaptive"]);

function readEffortMap(value: unknown): Record<string, string> | undefined {
  const record = asOptionalObjectRecord(value);
  if (!record) {
    return undefined;
  }
  const efforts = new Map<string, string>();
  for (const [key, effort] of Object.entries(record)) {
    if (typeof effort !== "string" || !effort.trim()) {
      continue;
    }
    const normalized = key.trim().toLowerCase();
    const level = canonicalLevels.has(normalized) ? normalized : key;
    if (key === level || !efforts.has(level)) {
      efforts.set(level, effort.trim());
    }
  }
  return efforts.size ? Object.fromEntries(efforts) : undefined;
}

const BUNDLED_REASONING_EFFORT_MAPS: ReadonlyMap<string, Record<string, string>> = new Map(
  manifest.modelCatalog.providers.mistral.models.flatMap((row) => {
    const map = readEffortMap(row.thinkingLevelMap);
    if (!map) {
      return [];
    }
    const levels =
      row.compat?.adaptiveThinking === true ? { ...map, adaptive: ADAPTIVE_EFFORT } : map;
    return [[row.id, levels]];
  }),
);

function readSupportedReasoningEfforts(compat: Record<string, unknown> | undefined) {
  const efforts = compat?.supportedReasoningEfforts;
  return Array.isArray(efforts) && efforts.length > 0 ? efforts : undefined;
}

export type MistralReasoningCompat = {
  supportsReasoningEffort: boolean;
  reasoningEffortMap?: Record<string, string>;
};

export function resolveMistralReasoningCompat(
  model: MistralReasoningModel,
): MistralReasoningCompat {
  const compat = asOptionalObjectRecord(model.compat);
  if (
    compat?.supportsReasoningEffort === false ||
    (Array.isArray(compat?.supportedReasoningEfforts) &&
      compat.supportedReasoningEfforts.length === 0)
  ) {
    return { supportsReasoningEffort: false };
  }
  const bundled = model.id === undefined ? undefined : BUNDLED_REASONING_EFFORT_MAPS.get(model.id);
  const rowLevels = readEffortMap(model.thinkingLevelMap);
  const authored = readEffortMap(compat?.reasoningEffortMap);
  if (rowLevels || authored) {
    const levels: Record<string, string> = { ...bundled, ...rowLevels, ...authored };
    if (compat?.adaptiveThinking === true && levels.adaptive === undefined) {
      levels.adaptive = ADAPTIVE_EFFORT;
    }
    return { supportsReasoningEffort: true, reasoningEffortMap: levels };
  }
  const accepted = readSupportedReasoningEfforts(compat);
  if (accepted) {
    const levels = Object.entries(bundled ?? {}).filter(
      ([level, effort]) => accepted.includes(effort) && (level !== "off" || effort === "none"),
    );
    return levels.length
      ? { supportsReasoningEffort: true, reasoningEffortMap: Object.fromEntries(levels) }
      : { supportsReasoningEffort: true };
  }
  if (bundled) {
    return { supportsReasoningEffort: true, reasoningEffortMap: bundled };
  }
  return { supportsReasoningEffort: compat?.supportsReasoningEffort === true };
}

export function resolveThinkingProfile(
  context: ProviderDefaultThinkingPolicyContext,
): ProviderThinkingProfile | undefined {
  if (context.agentRuntime && !["auto", "openclaw"].includes(context.agentRuntime)) {
    return undefined;
  }
  const { supportsReasoningEffort, reasoningEffortMap } = resolveMistralReasoningCompat({
    id: context.modelId,
    compat: context.compat,
    thinkingLevelMap: context.thinkingLevelMap,
  });
  if (supportsReasoningEffort) {
    const accepted = context.compat?.supportedReasoningEfforts
      ?.map((effort) => effort.trim())
      .filter(Boolean);
    const bundled = manifest.modelCatalog.providers.mistral.models.find(
      (row) => row.id === context.modelId,
    )?.compat;
    const bundledMap = BUNDLED_REASONING_EFFORT_MAPS.get(context.modelId);
    if (bundledMap) {
      // These routes share a default but keep their distinct provider effort ladders.
      const fallback = MISTRAL_API_REASONING_DEFAULT_THINKING_LEVELS.get(context.modelId);
      const defaultLevel = bundled?.defaultThinkingLevel ?? fallback;
      const configured = readEffortMap(context.compat?.reasoningEffortMap);
      const mapping = reasoningEffortMap ?? bundledMap;
      const adaptive = context.compat?.adaptiveThinking ?? bundled?.adaptiveThinking;
      const candidates = ["off", ...ENABLED_THINKING_LEVELS, "adaptive"] as const;
      const levels = candidates
        .filter((level) => {
          if (level === "adaptive" ? !adaptive : context.thinkingLevelMap?.[level] === null) {
            return false;
          }
          if (
            bundled?.thinkingLevels &&
            !bundled.thinkingLevels.includes(level) &&
            !configured?.[level]
          ) {
            return false;
          }
          const effort = level === "adaptive" ? mapping?.high : mapping?.[level];
          if (
            level === "adaptive" &&
            (context.thinkingLevelMap?.high === null ||
              context.thinkingLevelMap?.medium === null ||
              mapping?.medium !== effort ||
              (mapping?.adaptive !== undefined && mapping.adaptive !== effort))
          ) {
            return false;
          }
          return effort !== undefined && (!accepted?.length || accepted.includes(effort));
        })
        .map((id) => ({ id }));
      if (!levels.length) {
        return { levels: [{ id: "off" }], defaultLevel: "off" };
      }
      const requested = context.modelProfileDefaultThinkingLevel;
      return {
        levels,
        defaultLevel: levels.find(({ id }) => id === defaultLevel)?.id ?? levels.at(-1)?.id,
        ...(fallback !== undefined &&
        requested !== undefined &&
        levels.some(({ id }) => id === requested)
          ? { requestedDefaultLevel: requested }
          : {}),
      };
    }
    if (accepted?.length) {
      const mapping = reasoningEffortMap ?? {};
      const levels = [...accepted, ...Object.keys(mapping)].filter((level) =>
        accepted.includes(mapping[level] ?? level),
      );
      const profile = levels.length ? resolveEffortThinkingProfile(levels) : undefined;
      if (!profile) {
        return { levels: [{ id: "off" }], defaultLevel: "off" };
      }
      return profile;
    }
    if (!reasoningEffortMap || ENABLED_THINKING_LEVELS.some((level) => reasoningEffortMap[level])) {
      return undefined;
    }
  }
  return { levels: [{ id: "off" }], defaultLevel: "off" };
}

export function resolveModelRoutes(
  context: ProviderResolveModelRoutesContext,
): ProviderModelRouteResolution | null {
  const { baseUrl } = manifest.modelCatalog.providers.mistral;
  const api: ModelApi = "openai-completions";
  if (
    context.provider !== "mistral" ||
    context.capability ||
    context.requestTransportOverrides === "present" ||
    [context.configuredModel, context.configuredProvider, ...(context.observedRoutes ?? [])].some(
      (route) =>
        (route?.api != null && route.api !== api) ||
        (route?.baseUrl != null &&
          (typeof route.baseUrl !== "string" ||
            route.baseUrl.trim().replace(/\/+$/, "") !== baseUrl)),
    )
  ) {
    return null;
  }
  return {
    kind: "routes",
    routes: [
      {
        api,
        baseUrl,
        authRequirement: "api-key",
        requestTransportOverrides: "none",
        runtimePolicy: { compatibleIds: ["openclaw", "acp-vibe", "vibe"] },
      },
    ],
  };
}
