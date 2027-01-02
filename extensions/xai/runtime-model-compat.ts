import type { ProviderRuntimeModel } from "openclaw/plugin-sdk/plugin-entry";
import type { ModelCompatConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { applyXaiModelCompat } from "./model-compat.js";
import {
  resolveXaiReasoningEfforts,
  XAI_GROK_5_SUBSCRIPTION_WINDOW,
  XAI_REASONING_EFFORTS,
  type XaiReasoningEffort,
} from "./model-id.js";
import { isXaiGrokProxyBaseUrl, supportsXaiPromptCacheKey } from "./provider-routing.js";

type XaiRuntimeModelCompat = Pick<ProviderRuntimeModel, "id" | "reasoning"> &
  Partial<Pick<ProviderRuntimeModel, "api" | "baseUrl" | "compat" | "contextWindow">> & {
    thinkingLevelMap?: XaiThinkingLevelMap;
  };
type XaiThinkingLevelMap = Partial<Record<"off" | XaiActiveReasoningEffort, string | null>>;

type XaiActiveReasoningEffort = Exclude<XaiReasoningEffort, "none">;

const XAI_UNSUPPORTED_REASONING_EFFORTS = {
  off: undefined,
  minimal: null,
  low: null,
  medium: null,
  high: null,
  xhigh: null,
} satisfies NonNullable<XaiRuntimeModelCompat["thinkingLevelMap"]>;

function buildReasoningEffortMap(efforts: readonly XaiReasoningEffort[]) {
  const active = efforts.filter((effort): effort is XaiActiveReasoningEffort => effort !== "none");
  const nearest = (level: XaiActiveReasoningEffort) => {
    const distance = (effort: XaiReasoningEffort) =>
      Math.abs(XAI_REASONING_EFFORTS.indexOf(effort) - XAI_REASONING_EFFORTS.indexOf(level));
    return active.reduce((best, effort) => (distance(effort) < distance(best) ? effort : best));
  };
  return {
    off: efforts.includes("none") ? "none" : null,
    minimal: nearest("minimal"),
    low: nearest("low"),
    medium: nearest("medium"),
    high: nearest("high"),
    xhigh: nearest("xhigh"),
    ...(efforts.includes("max") ? { max: "max" } : {}),
  } satisfies NonNullable<XaiRuntimeModelCompat["thinkingLevelMap"]>;
}

export function applyXaiRuntimeModelCompat<T extends XaiRuntimeModelCompat>(
  model: T,
): T & { compat: ModelCompatConfig; thinkingLevelMap: XaiThinkingLevelMap } {
  const withCompat = applyXaiModelCompat(model);
  const id = withCompat.id.trim().toLowerCase();
  const subscriptionWindow = isXaiGrokProxyBaseUrl(withCompat.baseUrl)
    ? (withCompat.contextWindow ?? XAI_GROK_5_SUBSCRIPTION_WINDOW)
    : undefined;
  const efforts = withCompat.reasoning
    ? resolveXaiReasoningEfforts(id, withCompat.compat, subscriptionWindow)
    : [];
  const supportsReasoningEffort = efforts.some((effort) => effort !== "none");
  const compat = {
    ...withCompat.compat,
    supportsReasoningEffort,
    supportedReasoningEfforts: efforts,
  };
  if (supportsXaiPromptCacheKey(withCompat)) {
    compat.supportsPromptCacheKey ??= true;
    compat.supportsLongCacheRetention ??= false;
  }
  const { max: _max, ...otherLevels } = withCompat.thinkingLevelMap ?? {};
  return {
    ...withCompat,
    compat,
    thinkingLevelMap: {
      ...otherLevels,
      ...(supportsReasoningEffort
        ? buildReasoningEffortMap(efforts)
        : XAI_UNSUPPORTED_REASONING_EFFORTS),
    },
  };
}
