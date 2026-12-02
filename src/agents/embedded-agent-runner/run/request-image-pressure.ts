import { supportsNativeOpenAIResponsesEndpoint } from "@openclaw/ai/internal/openai-responses-payload-policy";
import { usesNativeOpenAICodexResponsesBackend } from "@openclaw/ai/transports";
import type { Model } from "@openclaw/llm-core";
import { readImageMetadataFromHeader } from "../../../media/image-header-metadata.js";
import { IMAGE_BLOCK_TOKENS } from "../../runtime/index.js";
import {
  createMessageTokenPressureEstimator,
  estimateMessageTokenPressure,
} from "../../sessions/context-token-pressure.js";

// OpenAI's Astra auto detail uses original-size 32px patches. Checked 2026-12-02:
// https://developers.openai.com/api/docs/guides/images-vision#patch-based-image-tokenization
function estimateAstraImage(block: Record<string, unknown>): number {
  const replay = block.type === "input_image";
  const data = replay ? block.image_url : block.data;
  if (!replay && !data) {
    // The serializer omits image metadata without inline bytes.
    return IMAGE_BLOCK_TOKENS;
  }
  const prefix = typeof data === "string" ? data.slice(0, 8192) : "";
  const header = replay ? /^data:image\/[\w.+-]+;base64,(.*)$/isu.exec(prefix)?.[1] : prefix;
  const size = header ? readImageMetadataFromHeader(Buffer.from(header, "base64")) : null;
  // A file ID, an unusually long header, or an oversized image must not get a small-image discount.
  // Larger images can be resized or rejected; these are upper bounds for accepted inputs.
  const detail = replay ? block.detail : "auto";
  const limit = detail === "low" ? 256 : detail === "high" ? 2_500 : 30_000;
  const patches = size ? Math.ceil(size.width / 32) * Math.ceil(size.height / 32) : limit;
  return Math.ceil(Math.min(limit, patches) * 1.2);
}

const astra = {
  image: estimateAstraImage,
  message: createMessageTokenPressureEstimator(estimateAstraImage),
};
const generic = { image: () => IMAGE_BLOCK_TOKENS, message: estimateMessageTokenPressure };

export function requestImagePressure(model: Model | undefined) {
  return model?.id === "gpt-6-astra" &&
    model.input.includes("image") &&
    (usesNativeOpenAICodexResponsesBackend(model) || supportsNativeOpenAIResponsesEndpoint(model))
    ? astra
    : generic;
}
