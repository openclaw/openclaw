import type {
  ProviderModelAuthPolicy,
  ProviderModelAuthPolicyContext,
} from "openclaw/plugin-sdk/provider-model-types";

const GOOGLE_GENERATION_CAPABILITIES = [
  "image-generation",
  "music-generation",
  "video-generation",
] as const;

export type GoogleGenerationCapability = (typeof GOOGLE_GENERATION_CAPABILITIES)[number];

export function resolveModelAuthPolicy(
  ctx: ProviderModelAuthPolicyContext,
): ProviderModelAuthPolicy | undefined {
  if (ctx.provider.trim().toLowerCase() !== "google") {
    return undefined;
  }
  if (
    ctx.mode === "oauth" &&
    (ctx.capability === "embedding" ||
      ctx.capability === "audio" ||
      ctx.capability === "video" ||
      ctx.capability === "decision" ||
      GOOGLE_GENERATION_CAPABILITIES.some((capability) => capability === ctx.capability))
  ) {
    return {
      authRequirement: "api-key",
      compatible: false,
      incompatibilityReason:
        "does not support this operation with the Google AI Ultra plan sign-in. Configure a Gemini API key for it",
    };
  }
  return undefined;
}
