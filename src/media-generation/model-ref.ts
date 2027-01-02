import { parseGenerationModelRef } from "../../packages/media-generation-core/src/model-ref.js";

export function resolveExplicitImageOverride(params: {
  capability?: "image" | "music" | "video";
  modelOverride?: string;
}) {
  return params.capability === "image" &&
    params.modelOverride?.trim() === "google/gemini-3.1-flash-image"
    ? parseGenerationModelRef(params.modelOverride)
    : null;
}

export { parseGenerationModelRef as parseImageGenerationModelRef } from "../../packages/media-generation-core/src/model-ref.js";
export { parseGenerationModelRef as parseMusicGenerationModelRef } from "../../packages/media-generation-core/src/model-ref.js";
export { parseGenerationModelRef as parseVideoGenerationModelRef } from "../../packages/media-generation-core/src/model-ref.js";
