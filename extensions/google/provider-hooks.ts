import type {
  ProviderFailoverErrorContext,
  ProviderWrapStreamFnContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { buildProviderReplayFamilyHooks } from "openclaw/plugin-sdk/provider-model-shared";
import { createPayloadPatchStreamWrapper } from "openclaw/plugin-sdk/provider-stream-shared";
import { isGoogleThinkingLevelModel } from "openclaw/plugin-sdk/provider-thinking-runtime";
import { buildProviderToolCompatFamilyHooks } from "openclaw/plugin-sdk/provider-tools";
import {
  isRecord,
  normalizeLowercaseStringOrEmpty,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { normalizeGoogleModelId, stripGoogleProviderPrefix } from "./model-id.js";
import { GOOGLE_GEMINI_TEXT_MODEL_BY_ID } from "./provider-catalog.js";
import {
  isGoogleVertexBaseUrl,
  resolveGoogleServiceTier,
  resolveGoogleThinkingProfile,
} from "./provider-policy.js";
import { sanitizeGoogleThinkingPayload } from "./thinking-api.js";

export const GOOGLE_GEMINI_PROVIDER_HOOKS = {
  ...buildProviderReplayFamilyHooks({ family: "google-gemini" }),
  ...buildProviderToolCompatFamilyHooks("gemini"),
  resolveThinkingProfile: resolveGoogleThinkingProfile,
  wrapStreamFn: (ctx: ProviderWrapStreamFnContext) => {
    return createPayloadPatchStreamWrapper(ctx.streamFn, ({ payload, model }) => {
      if (
        model.api !== "google-generative-ai" &&
        model.api !== "google-vertex" &&
        model.api !== "google-interactions"
      ) {
        return;
      }
      const modelId = stripGoogleProviderPrefix(model.id).replace(/^models\//u, "");
      const thinkingLevelMap =
        model.thinkingLevelMap ??
        GOOGLE_GEMINI_TEXT_MODEL_BY_ID.get(normalizeGoogleModelId(modelId))?.thinkingLevelMap;
      if (model.api !== "google-interactions") {
        sanitizeGoogleThinkingPayload({
          payload,
          modelId,
          thinkingLevel: ctx.thinkingLevel,
          thinkingLevelMap,
        });
        return;
      }
      if (
        ctx.thinkingLevel === "adaptive" &&
        isGoogleThinkingLevelModel({ id: modelId, thinkingLevelMap }) &&
        isRecord(payload.generation_config)
      ) {
        delete payload.generation_config.thinking_level;
      }
      if (
        normalizeLowercaseStringOrEmpty(model.provider) === "google" &&
        !isGoogleVertexBaseUrl(model.baseUrl) &&
        ctx.auth?.mode !== "oauth"
      ) {
        const serviceTier = resolveGoogleServiceTier(ctx.extraParams);
        if (serviceTier) {
          payload.service_tier = serviceTier;
        }
      }
    });
  },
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
