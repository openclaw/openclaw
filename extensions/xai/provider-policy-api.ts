import type {
  ProviderDefaultThinkingPolicyContext,
  ProviderThinkingProfile,
} from "openclaw/plugin-sdk/plugin-entry";
import type { ProviderFastModePolicyContext } from "openclaw/plugin-sdk/provider-model-types";
import { resolveXaiFastModelId } from "./fast-mode.js";
import { resolveXaiCatalogEntry } from "./model-definitions.js";
import {
  isXaiGrok43ModelId,
  normalizeXaiModelId,
  normalizeXaiReasoningEfforts,
  resolveXaiIdReasoningEfforts,
} from "./model-id.js";
import { isXaiProviderId } from "./provider-id.js";

export function resolveFastModeSupport(ctx: ProviderFastModePolicyContext): boolean | undefined {
  if (!ctx.api || ctx.runtimeId !== "openclaw") {
    return undefined;
  }
  return (
    resolveXaiFastModelId({ id: ctx.modelId, provider: ctx.provider, api: ctx.api }) !== undefined
  );
}

export function resolveThinkingProfile(
  ctx: ProviderDefaultThinkingPolicyContext,
): ProviderThinkingProfile {
  const modelId = normalizeXaiModelId(ctx.modelId.trim().toLowerCase());
  const isGrok43 = isXaiGrok43ModelId(modelId);
  const catalog = resolveXaiCatalogEntry(modelId);
  const reasoning = ctx.reasoning ?? catalog?.reasoning ?? isGrok43;
  if (!isXaiProviderId(ctx.provider) || !reasoning) {
    return { levels: [{ id: "off" }], defaultLevel: "off" };
  }
  const listedEfforts = normalizeXaiReasoningEfforts(ctx.compat?.supportedReasoningEfforts ?? []);
  const bundled = resolveXaiIdReasoningEfforts(modelId);
  const efforts = listedEfforts.length ? listedEfforts : bundled;
  if (!efforts.length) {
    return { levels: [{ id: "off" }], defaultLevel: "off" };
  }
  const levels: ProviderThinkingProfile["levels"] =
    isGrok43 && efforts.join(",") === bundled.join(",")
      ? [{ id: "off" }, { id: "minimal" }, { id: "low" }, { id: "medium" }, { id: "high" }]
      : efforts.map((effort) => ({ id: effort === "none" ? "off" : effort }));
  const catalogDefault = catalog?.compat?.defaultThinkingLevel ?? (isGrok43 ? "low" : "high");
  const defaultLevel = levels.find(({ id }) => id === catalogDefault)?.id;
  return {
    levels,
    defaultLevel: defaultLevel ?? (efforts.includes("high") ? "high" : levels.at(-1)?.id),
  };
}
