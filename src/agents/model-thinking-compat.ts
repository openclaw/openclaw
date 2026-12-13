import { ownsThinkingProfile } from "@openclaw/model-catalog-core/model-catalog-types";
import type { ModelCompatConfig } from "../config/zod-schema.model-compat.js";
import {
  copyProfileDefaultOrigin,
  mergeProfileDefaultOrigin,
} from "../plugins/provider-manifest-defaults.js";
import { modelTransportRoutesMatch, type ModelTransportRoute } from "./model-compat-catalog.js";

export function hasDeclaredModelReasoningEfforts(model: {
  thinkingLevelMap?: unknown;
  compat?: ModelCompatConfig;
}): boolean {
  return (
    model.thinkingLevelMap !== undefined ||
    model.compat?.supportedReasoningEfforts !== undefined ||
    model.compat?.supportsReasoningEffort !== undefined ||
    model.compat?.reasoningEffortMap !== undefined
  );
}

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

/** Catalogs own route defaults; operator reasoning declarations take precedence. */
export function resolveCatalogOwnedModelCompat(params: {
  catalogRoute?: ModelTransportRoute;
  catalogCompat?: ModelCompatConfig;
  configuredRoute?: ModelTransportRoute;
  configuredCompat?: ModelCompatConfig;
}): ModelCompatConfig | undefined {
  if (
    !params.catalogRoute ||
    !modelTransportRoutesMatch(params.catalogRoute, params.configuredRoute ?? {})
  ) {
    return params.configuredCompat;
  }
  const configured = params.configuredCompat;
  // Thinking-profile settings a config states explicitly win over the catalog's.
  const thinkingOverrides = Object.fromEntries(
    (
      [
        "defaultThinkingLevel",
        "thinkingLevels",
        "adaptiveThinking",
        "thinkingRequired",
        "thinkingLevelLabels",
      ] as const
    ).flatMap((key) => (configured?.[key] === undefined ? [] : [[key, configured[key]]])),
  );
  const efforts = configured?.supportedReasoningEfforts;
  if (
    efforts === undefined &&
    configured?.supportsReasoningEffort === undefined &&
    configured?.reasoningEffortMap === undefined
  ) {
    return Object.keys(thinkingOverrides).length > 0
      ? mergeProfileDefaultOrigin(
          { ...params.catalogCompat, ...thinkingOverrides },
          params.catalogCompat,
          configured,
        )
      : params.catalogCompat;
  }
  return mergeProfileDefaultOrigin(
    {
      ...withoutOverriddenThinkingProfile(params.catalogCompat, configured),
      ...(efforts !== undefined
        ? { supportedReasoningEfforts: efforts, supportsReasoningEffort: efforts.length > 0 }
        : configured?.supportsReasoningEffort !== false &&
            (Object.keys(configured?.reasoningEffortMap ?? {}).length > 0 ||
              (configured?.supportsReasoningEffort === true &&
                params.catalogCompat?.supportedReasoningEfforts?.length === 0))
          ? { supportedReasoningEfforts: undefined, supportsReasoningEffort: true }
          : {}),
      ...(configured?.supportsReasoningEffort !== undefined
        ? { supportsReasoningEffort: configured.supportsReasoningEffort }
        : {}),
      ...(configured?.reasoningEffortMap !== undefined
        ? { reasoningEffortMap: configured.reasoningEffortMap }
        : {}),
      ...thinkingOverrides,
    },
    params.catalogCompat,
    configured,
  );
}
