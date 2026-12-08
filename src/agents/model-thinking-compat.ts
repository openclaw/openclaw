import { ownsThinkingProfile } from "@openclaw/model-catalog-core/model-catalog-types";
import type { ModelCompatConfig } from "../config/zod-schema.model-compat.js";
import {
  copyProfileDefaultOrigin,
  mergeProfileDefaultOrigin,
} from "../plugins/provider-manifest-defaults.js";
import {
  classifyModelTransportRouteMatch,
  type ModelTransportRoute,
} from "./model-compat-catalog.js";

/**
 * Configured effort facts (list, map or support flag) replace a profile the catalog row owns,
 * unless config states its own ladder or default, so the provider derives the ladder from them.
 */
export function withoutOverriddenThinkingProfile(
  catalogCompat: ModelCompatConfig | undefined,
  configuredCompat: ModelCompatConfig | undefined,
): ModelCompatConfig | undefined {
  const declaresEfforts =
    configuredCompat?.supportedReasoningEfforts !== undefined ||
    configuredCompat?.supportsReasoningEffort !== undefined ||
    configuredCompat?.reasoningEffortMap !== undefined;
  if (!catalogCompat || !declaresEfforts || ownsThinkingProfile(configuredCompat)) {
    return catalogCompat;
  }
  const { defaultThinkingLevel: _default, thinkingLevels: _levels, ...rest } = catalogCompat;
  return copyProfileDefaultOrigin(rest, undefined);
}

/**
 * Catalogs own primary-route defaults (with operator reasoning overrides).
 * Declared alternate regional endpoints inherit missing catalog compat while
 * preserving explicitly authored compat fields.
 */
export function resolveCatalogOwnedModelCompat(params: {
  catalogRoute?: ModelTransportRoute;
  catalogCompat?: ModelCompatConfig;
  configuredRoute?: ModelTransportRoute;
  configuredCompat?: ModelCompatConfig;
}): ModelCompatConfig | undefined {
  const routeMatch = params.catalogRoute
    ? classifyModelTransportRouteMatch(params.catalogRoute, params.configuredRoute ?? {})
    : "none";
  if (routeMatch === "none") {
    return params.configuredCompat;
  }
  const configured = params.configuredCompat;
  if (!configured) {
    return params.catalogCompat;
  }
  const explicitOverrides =
    routeMatch === "alternate"
      ? Object.fromEntries(Object.entries(configured).filter(([, value]) => value !== undefined))
      : Object.fromEntries(
          (
            [
              "defaultThinkingLevel",
              "thinkingLevels",
              "adaptiveThinking",
              "thinkingRequired",
              "thinkingLevelLabels",
            ] as const
          ).flatMap((key) => (configured[key] === undefined ? [] : [[key, configured[key]]])),
        );
  const efforts = configured.supportedReasoningEfforts;
  if (
    efforts === undefined &&
    configured.supportsReasoningEffort === undefined &&
    configured.reasoningEffortMap === undefined
  ) {
    return Object.keys(explicitOverrides).length > 0
      ? mergeProfileDefaultOrigin(
          { ...params.catalogCompat, ...explicitOverrides },
          params.catalogCompat,
          configured,
        )
      : params.catalogCompat;
  }
  return mergeProfileDefaultOrigin(
    {
      ...withoutOverriddenThinkingProfile(params.catalogCompat, configured),
      ...explicitOverrides,
      ...(efforts !== undefined
        ? { supportedReasoningEfforts: efforts, supportsReasoningEffort: efforts.length > 0 }
        : configured.supportsReasoningEffort !== false &&
            (Object.keys(configured.reasoningEffortMap ?? {}).length > 0 ||
              (configured.supportsReasoningEffort === true &&
                params.catalogCompat?.supportedReasoningEfforts?.length === 0))
          ? { supportedReasoningEfforts: undefined, supportsReasoningEffort: true }
          : {}),
      ...(configured.supportsReasoningEffort !== undefined
        ? { supportsReasoningEffort: configured.supportsReasoningEffort }
        : {}),
      ...(configured.reasoningEffortMap !== undefined
        ? { reasoningEffortMap: configured.reasoningEffortMap }
        : {}),
    },
    params.catalogCompat,
    configured,
  );
}
