import type { FallbackAttempt } from "../agents/model-fallback.types.js";
import type { ImageGenerationRequest } from "./provider-types.js";
import type {
  ImageGenerationIgnoredOverride,
  ImageGenerationNormalization,
  ImageGenerationResolution,
  ImageGenerationResult,
} from "./types.js";

export type GenerateImageParams = Omit<ImageGenerationRequest, "provider" | "model" | "agent"> & {
  agentId?: string;
  modelOverride?: string;
  /** Resolution inferred from reference images; omitted for incompatible fallback models. */
  inferredResolution?: ImageGenerationResolution;
  autoProviderFallback?: boolean;
};

export type GenerateImageRuntimeResult = Omit<ImageGenerationResult, "model"> & {
  provider: string;
  model: string;
  attempts: FallbackAttempt[];
  appliedResolution?: ImageGenerationResolution;
  normalization?: ImageGenerationNormalization;
  ignoredOverrides: ImageGenerationIgnoredOverride[];
};
