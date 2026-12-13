import { ownsThinkingProfile } from "@openclaw/model-catalog-core/model-catalog-types";
import { mergeProfileDefaultOrigin } from "../plugins/provider-manifest-defaults.js";
import {
  PREPARED_THINKING_POLICY,
  type ThinkingCatalogPolicyCarrier,
} from "../plugins/provider-thinking-catalog.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import { modelTransportRoutesMatch, normalizeCatalogRouteBaseUrl } from "./model-compat-catalog.js";
import { resolveCatalogOwnedModelCompat } from "./model-thinking-compat.js";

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
  thinkingLevelMap?: ThinkingLevelMap;
  compat?: { defaultThinkingLevel?: string; thinkingLevels?: readonly string[] } | null;
};

/**
 * Merges a configured thinking map over a catalog row's, per key. When the catalog row owns its
 * thinking profile (`ownsThinkingProfile`) and the configured row does not, config can only
 * exclude levels: a map written for the earlier provider hook must not widen the profile.
 */
export function mergeConfiguredThinkingLevelMap(
  base: ThinkingFacts,
  configured: ThinkingFacts,
): ThinkingLevelMap | undefined {
  const exclusionsOnly =
    ownsThinkingProfile(base.compat) && !ownsThinkingProfile(configured.compat);
  const overlay =
    exclusionsOnly && configured.thinkingLevelMap
      ? Object.fromEntries(
          Object.entries(configured.thinkingLevelMap).filter(([, value]) => value === null),
        )
      : configured.thinkingLevelMap;
  return base.thinkingLevelMap || overlay ? { ...base.thinkingLevelMap, ...overlay } : undefined;
}

export function overlayCatalogMetadata(
  base: ModelCatalogEntry,
  overlay: ModelCatalogEntry,
  options?: {
    preserveBaseCompat?: boolean;
    /** Keep the donor transport for subsequent route projection. */
    preserveBaseRoute?: boolean;
  },
): ModelCatalogEntry {
  // Catalog rows with one logical provider/id may describe different physical
  // routes. Capabilities are atomic with their route; never carry them across
  // an API/endpoint change when the new source omits those facts.
  const routeChanged = catalogRouteChanges(base, overlay);
  // Applied configured routes need exact capability provenance, while names
  // retain the existing rule for known transport changes.
  const clearBaseCapabilities =
    options?.preserveBaseCompat && !options.preserveBaseRoute
      ? !modelTransportRoutesMatch(base, overlay)
      : routeChanged;
  const routeBase = clearBaseCapabilities ? clearRouteBoundCatalogMetadata(base) : base;
  const params = mergeCatalogFields(routeBase.params, overlay.params);
  const thinkingLevelMap = mergeConfiguredThinkingLevelMap(routeBase, overlay);
  // Options + default are one normalized unit (default ∈ options): an overlay
  // that replaces the options list must also own the default, or a base default
  // absent from the new list would leak through the field-by-field merge.
  const {
    contextWindows: _baseContextWindows,
    contextWindowDefault: _baseContextWindowDefault,
    inference: _baseInference,
    catalogReasoningEfforts: baseCatalogReasoningEfforts,
    ...selectionNeutralBase
  } = routeBase;
  // An overlay that declares effort metadata makes those fields operator-owned;
  // only catalog-derived effort metadata stays replaceable.
  const overlayDeclaresEfforts =
    overlay.thinkingLevelMap !== undefined ||
    overlay.compat?.supportedReasoningEfforts !== undefined ||
    overlay.compat?.supportsReasoningEffort !== undefined ||
    overlay.compat?.reasoningEffortMap !== undefined;
  const replacesContextWindows = overlay.contextWindows !== undefined;
  const contextWindows = replacesContextWindows ? overlay.contextWindows : routeBase.contextWindows;
  const contextWindowDefault = replacesContextWindows
    ? overlay.contextWindowDefault
    : (overlay.contextWindowDefault ?? routeBase.contextWindowDefault) || undefined;
  const applyRoute = !options?.preserveBaseRoute;
  const inferenceRouteChanged = !modelTransportRoutesMatch(base, overlay);
  // Losing route provenance keeps only an explicit chat veto, so a typed-only row never
  // becomes legacy chat and Decision facts never reach another route.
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
