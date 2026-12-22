import type {
  ProviderFailoverErrorContext,
  ProviderWrapStreamFnContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { buildProviderReplayFamilyHooks } from "openclaw/plugin-sdk/provider-model-shared";
import { createPayloadPatchStreamWrapper } from "openclaw/plugin-sdk/provider-stream-shared";
import { buildProviderToolCompatFamilyHooks } from "openclaw/plugin-sdk/provider-tools";
import {
  isRecord,
  normalizeLowercaseStringOrEmpty,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { stripGoogleProviderPrefix } from "./model-id.js";
import {
  isGoogleVertexBaseUrl,
  resolveGoogleLevelMap,
  resolveGoogleServiceTier,
  resolveGoogleThinkingProfile,
  resolveHeliumThinkingFloor,
} from "./provider-policy.js";
import {
  isGoogleGemini3ThinkingLevelModel,
  sanitizeGoogleThinkingPayload,
} from "./thinking-api.js";

export const GOOGLE_GEMINI_PROVIDER_HOOKS = {
  ...buildProviderReplayFamilyHooks({
    family: "google-gemini",
  }),
  ...buildProviderToolCompatFamilyHooks("gemini"),
  resolveThinkingProfile: resolveGoogleThinkingProfile,
  wrapStreamFn: (ctx: ProviderWrapStreamFnContext) =>
    createPayloadPatchStreamWrapper(ctx.streamFn, ({ payload, model }) => {
      if (
        model.api !== "google-generative-ai" &&
        model.api !== "google-vertex" &&
        model.api !== "google-interactions"
      ) {
        return;
      }
      if (model.api === "google-generative-ai" || model.api === "google-vertex") {
        const modelId = stripGoogleProviderPrefix(model.id).replace(/^models\//u, "");
        const floor = resolveHeliumThinkingFloor(modelId, model.thinkingLevelMap);
        const level = ctx.thinkingLevel;
        const xhigh =
          (level === "xhigh" || level === "max") &&
          (floor !== undefined || isGoogleGemini3ThinkingLevelModel(modelId)) &&
          resolveGoogleLevelMap(modelId, model.thinkingLevelMap)?.xhigh === "xhigh";
        if (!floor && !xhigh) {
          sanitizeGoogleThinkingPayload({ payload, modelId, thinkingLevel: level });
          return;
        }
        // This line's public SDK helper only recognizes numbered Gemini families.
        for (const container of [payload.config, payload.generationConfig]) {
          if (!isRecord(container) || !isRecord(container.thinkingConfig)) {
            continue;
          }
          const config = container.thinkingConfig;
          const budget = config.thinkingBudget;
          delete config.thinkingBudget;
          if (xhigh) {
            config.thinkingLevel = "XHIGH";
          } else if (level === "adaptive") {
            config.thinkingLevel = "MEDIUM";
          } else if (level === "off" || level === "minimal") {
            config.thinkingLevel = floor;
          } else if (level) {
            config.thinkingLevel =
              level === "low" || level === "medium" ? level.toUpperCase() : "HIGH";
          } else if (typeof budget === "number" && budget >= 0) {
            config.thinkingLevel =
              budget === 0 ? floor : budget <= 2048 ? "LOW" : budget <= 8192 ? "MEDIUM" : "HIGH";
          }
          if (Object.keys(config).length === 0) {
            delete container.thinkingConfig;
          }
        }
      }
      if (
        model.api === "google-interactions" &&
        normalizeLowercaseStringOrEmpty(model.provider) === "google" &&
        !isGoogleVertexBaseUrl(model.baseUrl) &&
        // Plan (per-user quota) requests accept only Google's documented fields.
        ctx.auth?.mode !== "oauth"
      ) {
        const serviceTier = resolveGoogleServiceTier(ctx.extraParams);
        if (serviceTier) {
          payload.service_tier = serviceTier;
        }
      }
    }),
  // Google-family gRPC status codes stay with the shared Gemini provider hook.
  classifyFailoverReason: ({ code }: ProviderFailoverErrorContext) => {
    switch (code?.trim().toUpperCase()) {
      case "UNAVAILABLE":
        return "overloaded" as const;
      case "DEADLINE_EXCEEDED":
      case "MALFORMED_RESPONSE":
        return "timeout" as const;
      case "INTERNAL":
        return "server_error" as const;
      default:
        return undefined;
    }
  },
};
