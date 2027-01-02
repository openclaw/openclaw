import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { parseGenerationModelRef } from "../../packages/media-generation-core/src/model-ref.js";
import { bundledImageProviderIds } from "../shared/provider-names.generated.js";

export function parseQualifiedImageOverride(raw: string | undefined) {
  const ref = parseGenerationModelRef(raw);
  return ref && bundledImageProviderIds.includes(normalizeProviderId(ref.provider)) ? ref : null;
}

export { parseGenerationModelRef as parseImageGenerationModelRef };
export { parseGenerationModelRef as parseMusicGenerationModelRef } from "../../packages/media-generation-core/src/model-ref.js";
export { parseGenerationModelRef as parseVideoGenerationModelRef } from "../../packages/media-generation-core/src/model-ref.js";
