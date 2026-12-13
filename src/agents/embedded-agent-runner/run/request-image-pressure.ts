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
  if (typeof data !== "string") {
    return IMAGE_BLOCK_TOKENS;
  }
  const start = replay ? /^data:image\/[\w.+-]+;base64,/iu.exec(data.slice(0, 128))?.[0].length : 0;
  if (start === undefined) {
    return IMAGE_BLOCK_TOKENS;
  }
  const readHeader = (chars: number) =>
    readImageMetadataFromHeader(Buffer.from(data.slice(start, start + chars), "base64"));
  // JPEG dimensions can follow large EXIF segments. Probe past them only when the first read misses.
  const size =
    readHeader(8192) ??
    (data.length > start + 8192 && data.startsWith("/9j/", start)
      ? readHeader(4 * Math.ceil((256 * 1024) / 3))
      : null);
  if (!size) {
    // An opaque file ID or an unreadable header is not evidence of a maximum-size image.
    return IMAGE_BLOCK_TOKENS;
  }
  const detail = replay ? block.detail : "auto";
  const limit = detail === "low" ? 256 : detail === "high" ? 2_500 : 30_000;
  const patches = Math.ceil(size.width / 32) * Math.ceil(size.height / 32);
  return Math.ceil(Math.min(limit, patches) * 1.2);
}

const astra = {
  image: estimateAstraImage,
  message: createMessageTokenPressureEstimator(estimateAstraImage),
};
const generic = { image: () => IMAGE_BLOCK_TOKENS, message: estimateMessageTokenPressure };

export function requestImagePressure(model: Model | undefined) {
  return model?.imageTokenProfile === "openai-astra-patches" ? astra : generic;
}
