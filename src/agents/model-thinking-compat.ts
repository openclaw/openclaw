import { ownsThinkingProfile } from "@openclaw/model-catalog-core/model-catalog-types";
import type { ThinkingCatalogEntry } from "../auto-reply/thinking.shared.js";
import type { ModelCompatConfig } from "../config/zod-schema.model-compat.js";
import type { Model } from "../llm/types.js";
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

const profileFields = [
  "defaultThinkingLevel",
  "thinkingLevels",
  "adaptiveThinking",
  "thinkingRequired",
  "thinkingLevelLabels",
] as const;
export const THINKING_COMPAT_FIELDS = [
  ...profileFields,
  "thinkingFormat",
  "supportedReasoningEfforts",
  "supportsReasoningEffort",
  "reasoningEffortMap",
] as const;

export function projectCatalogThinkingFields(
  compat: ModelCompatConfig | undefined,
  scope: "profile" | "request",
): ModelCompatConfig | undefined {
  if (!compat) {
    return undefined;
  }
  const fields = scope === "profile" ? profileFields : THINKING_COMPAT_FIELDS;
  const selected = fields.flatMap((key) => (compat[key] === undefined ? [] : [[key, compat[key]]]));
  return selected.length
    ? copyProfileDefaultOrigin(Object.fromEntries(selected), compat)
    : undefined;
}

// Compaction and probes must clamp against the final model's entire ladder,
// including exclusions and mandatory thinking, without exposing transport headers.
export function projectRuntimeThinkingEntry(model: Model): ThinkingCatalogEntry {
  const {
    provider,
    id,
    api,
    baseUrl,
    reasoning,
    thinkingLevelMap,
    params,
    catalogReasoningEfforts,
  } = model;
  return {
    provider,
    id,
    api,
    baseUrl,
    reasoning,
    thinkingLevelMap,
    params,
    catalogReasoningEfforts,
    compat: projectCatalogThinkingFields(model.compat, "request"),
  };
}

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
