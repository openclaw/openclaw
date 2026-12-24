import {
  listDeclaredModelThinkingLevels,
  ownsThinkingProfile,
  resolveOpenAIThinkingApi,
} from "@openclaw/model-catalog-core/model-catalog-types";
import { resolveOpenAIModelReasoningEfforts } from "../../packages/ai/src/providers/openai-reasoning-effort.js";
import {
  detectOpenAICompletionsCompat,
  resolveOpenAIRequestReasoningEfforts,
} from "../../packages/ai/src/transports/openai-completions-compat.js";
import type { ModelCompatConfig } from "../config/zod-schema.model-compat.js";
import { mergeProfileDefaultOrigin } from "../plugins/provider-manifest-defaults.js";
import {
  PREPARED_THINKING_POLICY,
  type ThinkingCatalogPolicyCarrier,
} from "../plugins/provider-thinking-catalog.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import { modelTransportRoutesMatch, normalizeCatalogRouteBaseUrl } from "./model-compat-catalog.js";
import {
  hasDeclaredModelReasoningEfforts,
  resolveCatalogOwnedModelCompat,
} from "./model-thinking-compat.js";

function mergeCatalogFields<T extends object>(
  base: T | undefined,
  override: T | undefined,
): T | undefined {
  return base && override ? { ...base, ...override } : (override ?? base);
}

function catalogRouteChanges(base: ModelCatalogEntry, overlay: ModelCatalogEntry): boolean {
  if (overlay.api === undefined && overlay.baseUrl === undefined) {
    return false;
  }
  return (
    (overlay.api !== undefined && base.api !== undefined && overlay.api !== base.api) ||
    (overlay.baseUrl !== undefined &&
      base.baseUrl !== undefined &&
      normalizeCatalogRouteBaseUrl(overlay.baseUrl) !== normalizeCatalogRouteBaseUrl(base.baseUrl))
  );
}

function clearRouteBoundCatalogMetadata(
  entry: ModelCatalogEntry & ThinkingCatalogPolicyCarrier,
): ModelCatalogEntry {
  const {
    contextWindow: _contextWindow,
    contextWindowSource: _contextWindowSource,
    contextCapacitySource: _contextCapacitySource,
    contextWindows: _contextWindows,
    contextWindowDefault: _contextWindowDefault,
    contextTokens: _contextTokens,
    servingContextLimit: _servingContextLimit,
    parameterCount: _parameterCount,
    family: _family,
    reasoning: _reasoning,
    configuredReasoning: _configuredReasoning,
    thinkingPolicyProvider: _thinkingPolicyProvider,
    [PREPARED_THINKING_POLICY]: _thinkingPolicy,
    thinkingLevelMap: _thinkingLevelMap,
    catalogReasoningEfforts: _catalogReasoningEfforts,
    input: _input,
    params: _params,
    compat: _compat,
    mediaInput: _mediaInput,
    inference: _inference,
    ...routeNeutral
  } = entry;
  return routeNeutral;
}

type ThinkingLevelMap = Partial<Record<string, string | null>>;
type ThinkingFacts = {
  api?: string | null;
  thinkingLevelMap?: ThinkingLevelMap;
  compat?: { defaultThinkingLevel?: string; thinkingLevels?: readonly string[] } | null;
};

function mergeThinkingFields(
  base: ThinkingFacts,
  configured: ThinkingFacts,
  request?: {
    compat: ModelCompatConfig | undefined;
    accepts: (level: string, effort: string) => boolean;
    catalogOwned: boolean;
  },
) {
  const levels = configured.compat?.thinkingLevels;
  let inherited = base.thinkingLevelMap;
  if (levels?.length && inherited) {
    const entries = Object.entries(inherited).filter(
      ([level, value]) => value === null || levels.includes(level),
    );
    inherited = entries.length ? Object.fromEntries(entries) : undefined;
  }
  let overlay = configured.thinkingLevelMap;
  const preserveProfile =
    (ownsThinkingProfile(base.compat) || request?.catalogOwned) &&
    !ownsThinkingProfile(configured.compat);
  if (overlay && (preserveProfile || (request && inherited))) {
    const offered = request?.compat?.thinkingLevels;
    const declared =
      request && preserveProfile
        ? listDeclaredModelThinkingLevels({ ...base, compat: request.compat })
        : [];
    overlay = Object.fromEntries(
      Object.entries(overlay).filter(([level, value]) => {
        if (value === null) {
          return true;
        }
        const previous = inherited?.[level];
        if (
          request &&
          typeof previous === "string" &&
          typeof value === "string" &&
          !request.accepts(level, value) &&
          request.accepts(level, previous)
        ) {
          return false;
        }
        if (!preserveProfile) {
          return true;
        }
        if (!request || previous === null || (offered?.length && !offered.includes(level))) {
          return false;
        }
        return (
          (level !== "xhigh" && level !== "max") ||
          declared.includes(level) ||
          (offered?.includes(level) && typeof value === "string" && request.accepts(level, value))
        );
      }),
    );
  }
  return {
    thinkingLevelMap: inherited || overlay ? { ...inherited, ...overlay } : undefined,
    overlay,
  };
}

export function mergeConfiguredThinkingLevelMap(
  base: ThinkingFacts,
  configured: ThinkingFacts,
): ThinkingLevelMap | undefined {
  return mergeThinkingFields(base, configured).thinkingLevelMap;
}

export function mergeConfiguredRequestThinking(
  base: ThinkingFacts & { id: string; provider?: string; baseUrl?: string },
  configured: ThinkingFacts & { compat?: ModelCompatConfig },
  compat: ModelCompatConfig | undefined,
  catalogOwned = false,
) {
  const api = resolveOpenAIThinkingApi(base.api);
  const model = { id: base.id, api, provider: base.provider, baseUrl: base.baseUrl, compat };
  const accepts = (level: string, effort: string) => {
    const supported = api
      ? resolveOpenAIRequestReasoningEfforts(model, level)
      : resolveOpenAIModelReasoningEfforts({ compat });
    if (supported !== undefined) {
      return supported.includes(effort.trim());
    }
    if (api === "openai-completions" && level === "off") {
      const format =
        compat?.thinkingFormat ??
        detectOpenAICompletionsCompat({
          id: base.id,
          provider: base.provider ?? "",
          baseUrl: base.baseUrl ?? "",
          reasoning: true,
          compat,
        }).defaults.thinkingFormat;
      if (format !== "openai" && format !== "openrouter") {
        return resolveOpenAIModelReasoningEfforts(model)?.includes(effort.trim()) ?? true;
      }
    }
    return true;
  };
  const { thinkingLevelMap, overlay } = mergeThinkingFields(base, configured, {
    accepts,
    catalogOwned,
    compat,
  });
  if (
    !overlay ||
    !compat?.reasoningEffortMap ||
    configured.compat?.reasoningEffortMap !== undefined
  ) {
    return { thinkingLevelMap, compat };
  }
  const remaining = Object.entries(compat.reasoningEffortMap).filter(([key]) => {
    const level = key.trim().toLowerCase();
    const replacement = overlay[level];
    return typeof replacement !== "string" || !accepts(level, replacement);
  });
  return {
    thinkingLevelMap,
    compat: { ...compat, reasoningEffortMap: Object.fromEntries(remaining) },
  };
}

export function overlayCatalogMetadata(
  base: ModelCatalogEntry,
  overlay: ModelCatalogEntry,
  options?: {
    preserveBaseCompat?: boolean;
    preserveBaseRoute?: boolean;
  },
): ModelCatalogEntry {
  const routeChanged = catalogRouteChanges(base, overlay);
  const clearBaseCapabilities =
    options?.preserveBaseCompat && !options.preserveBaseRoute
      ? !modelTransportRoutesMatch(base, overlay)
      : routeChanged;
  const routeBase = clearBaseCapabilities ? clearRouteBoundCatalogMetadata(base) : base;
  const params = mergeCatalogFields(routeBase.params, overlay.params);
  const thinkingLevelMap = mergeConfiguredThinkingLevelMap(routeBase, overlay);
  const {
    contextWindows: _baseContextWindows,
    contextWindowDefault: _baseContextWindowDefault,
    inference: _baseInference,
    catalogReasoningEfforts: baseCatalogReasoningEfforts,
    thinkingLevelMap: _thinkingLevelMap,
    ...selectionNeutralBase
  } = routeBase;
  const overlayDeclaresEfforts = hasDeclaredModelReasoningEfforts(overlay);
  const replacesContextWindows = overlay.contextWindows !== undefined;
  const contextWindows = replacesContextWindows ? overlay.contextWindows : routeBase.contextWindows;
  const contextWindowDefault = replacesContextWindows
    ? overlay.contextWindowDefault
    : (overlay.contextWindowDefault ?? routeBase.contextWindowDefault) || undefined;
  const applyRoute = !options?.preserveBaseRoute;
  const inferenceRouteChanged = !modelTransportRoutesMatch(base, overlay);
  const inference =
    !applyRoute && inferenceRouteChanged
      ? base.inference
      : (overlay.inference ??
        (!inferenceRouteChanged
          ? base.inference
          : base.inference?.chat === false
            ? { chat: false }
            : undefined));
  return {
    ...selectionNeutralBase,
    ...(contextWindows !== undefined ? { contextWindows } : {}),
    ...(contextWindowDefault !== undefined ? { contextWindowDefault } : {}),
    ...(routeChanged ? { name: overlay.name } : {}),
    ...(applyRoute && overlay.api !== undefined ? { api: overlay.api } : {}),
    ...(applyRoute && overlay.baseUrl !== undefined ? { baseUrl: overlay.baseUrl } : {}),
    ...(overlay.contextWindow !== undefined ? { contextWindow: overlay.contextWindow } : {}),
    ...(overlay.contextWindow !== undefined
      ? { contextWindowSource: overlay.contextWindowSource }
      : {}),
    ...(overlay.contextTokens !== undefined ? { contextTokens: overlay.contextTokens } : {}),
    ...(overlay.parameterCount !== undefined ? { parameterCount: overlay.parameterCount } : {}),
    ...(overlay.family !== undefined ? { family: overlay.family } : {}),
    ...(overlay.contextCapacitySource
      ? { contextCapacitySource: overlay.contextCapacitySource }
      : {}),
    ...(overlay.reasoning !== undefined ? { reasoning: overlay.reasoning } : {}),
    ...(overlay.configuredReasoning !== undefined
      ? { configuredReasoning: overlay.configuredReasoning }
      : {}),
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    ...(baseCatalogReasoningEfforts && !overlayDeclaresEfforts
      ? { catalogReasoningEfforts: true }
      : {}),
    ...(overlay.input !== undefined ? { input: overlay.input } : {}),
    ...(params ? { params } : {}),
    ...(overlay.mediaInput !== undefined ? { mediaInput: overlay.mediaInput } : {}),
    ...(inference !== undefined ? { inference } : {}),
    ...(overlay.providerOrder !== undefined ? { providerOrder: overlay.providerOrder } : {}),
    ...(overlay.status !== undefined ? { status: overlay.status } : {}),
    ...(overlay.statusReason !== undefined ? { statusReason: overlay.statusReason } : {}),
    ...(overlay.replaces !== undefined ? { replaces: overlay.replaces } : {}),
    ...(overlay.replacedBy !== undefined ? { replacedBy: overlay.replacedBy } : {}),
    compat: options?.preserveBaseCompat
      ? resolveCatalogOwnedModelCompat({
          catalogRoute: base,
          catalogCompat: base.compat,
          configuredRoute: {
            api: overlay.api ?? base.api,
            baseUrl: overlay.baseUrl ?? base.baseUrl,
          },
          configuredCompat: overlay.compat,
        })
      : mergeProfileDefaultOrigin(
          mergeCatalogFields(routeBase.compat, overlay.compat),
          routeBase.compat,
          overlay.compat,
        ),
  };
}
