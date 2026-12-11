import type {
  ProviderFailoverErrorContext,
  ProviderWrapStreamFnContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { buildProviderReplayFamilyHooks } from "openclaw/plugin-sdk/provider-model-shared";
import { createPayloadPatchStreamWrapper } from "openclaw/plugin-sdk/provider-stream-shared";
import { buildProviderToolCompatFamilyHooks } from "openclaw/plugin-sdk/provider-tools";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { stripGoogleProviderPrefix } from "./model-id.js";
import {
  isGoogleVertexBaseUrl,
  resolveGoogleServiceTier,
  resolveGoogleThinkingProfile,
} from "./provider-policy.js";
import {
  isGoogleGemini3ThinkingLevelModel,
  sanitizeGoogleThinkingPayload,
} from "./thinking-api.js";

// The runner hands the transport `high` for adaptive (mapThinkingLevel), so the
// Interactions serializer writes a fixed level. Gemini 3 and 4 adaptive must omit
// it so Google picks the model's own default, matching GenerateContent.
function omitGoogleInteractionsAdaptiveThinkingLevel(
  payload: Record<string, unknown>,
  modelId: string,
): void {
  if (!isGoogleGemini3ThinkingLevelModel(modelId)) {
    return;
  }
  const generationConfig = payload.generation_config;
  if (generationConfig && typeof generationConfig === "object") {
    Reflect.deleteProperty(generationConfig, "thinking_level");
  }
}

function supportsGoogleInteractionsSystemInput(api?: string | null, modelId?: string): boolean {
  const id = stripGoogleProviderPrefix(normalizeLowercaseStringOrEmpty(modelId)).replace(
    /^models\//u,
    "",
  );
  return (
    api === "google-interactions" &&
    (id === "gemini-4-carbon" || id === "gemini-4-neon" || id === "gemini-4-hydrogen")
  );
}

export const GOOGLE_GEMINI_PROVIDER_HOOKS = {
  ...buildProviderReplayFamilyHooks({ family: "google-gemini" }),
  ...buildProviderToolCompatFamilyHooks("gemini"),
  resolveThinkingProfile: resolveGoogleThinkingProfile,
  wrapStreamFn: (ctx: ProviderWrapStreamFnContext) => {
    const wrapped = createPayloadPatchStreamWrapper(ctx.streamFn, ({ payload, model }) => {
      if (
        model.api !== "google-generative-ai" &&
        model.api !== "google-vertex" &&
        model.api !== "google-interactions"
      ) {
        return;
      }
      if (model.api === "google-generative-ai" || model.api === "google-vertex") {
        sanitizeGoogleThinkingPayload({
          payload,
          modelId: stripGoogleProviderPrefix(model.id).replace(/^models\//u, ""),
          thinkingLevel: ctx.thinkingLevel,
        });
      }
      if (model.api === "google-interactions" && ctx.thinkingLevel === "adaptive") {
        omitGoogleInteractionsAdaptiveThinkingLevel(
          payload,
          stripGoogleProviderPrefix(model.id).replace(/^models\//u, ""),
        );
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
    });
    return ((model, context, options) => {
      if (model.api !== "google-interactions") {
        return wrapped(model, context, options);
      }
      const resolvedOptions = {
        ...options,
        supportsSystemInput: supportsGoogleInteractionsSystemInput(model.api, model.id),
      };
      return wrapped(model, context, resolvedOptions);
    }) satisfies typeof ctx.streamFn;
  },
  // Google-family gRPC status codes stay with the shared Gemini provider hook.
  classifyFailoverReason: ({ code }: ProviderFailoverErrorContext) => {
    switch (code?.trim().toUpperCase()) {
      case "UNAVAILABLE":
        return "overloaded" as const;
      case "DEADLINE_EXCEEDED":
        return "timeout" as const;
      case "INTERNAL":
        return "server_error" as const;
      default:
        return undefined;
    }
  },
};
