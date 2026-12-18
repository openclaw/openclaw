import {
  generatedImageAssetFromBase64,
  resolveInlineImageJsonResponseMaxBytes,
  sniffImageMimeType,
  type GeneratedImageAsset,
  type ImageGenerationRequest,
} from "openclaw/plugin-sdk/image-generation";
import { resolveGeneratedImageDownloadMaxBytes } from "openclaw/plugin-sdk/media-generation-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  assertClawRouterInputImages,
  assertClawRouterProviderDefaultAuth,
  assertJsonByteLimit,
  CLAWROUTER_IMAGE_MIMES,
  postClawRouterImageJson,
  readStrictJson,
  resolveClawRouterImageOffers,
} from "./image-capability-shared.js";
import {
  isClawRouterMiniMaxH3ImageModel,
  qualifiedMiniMaxH3ImageOffers,
} from "./image-model-catalog.js";

const MAX_PROMPT_CODE_POINTS = 32_000;
const MAX_IMAGES = 10;
const MAX_INPUT_IMAGES = 16;
const MAX_INPUT_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_EDIT_REQUEST_BYTES = 8 * 1024 * 1024;
const MAX_GENERATE_REQUEST_BYTES = 1024 * 1024;
const MIN_SIZE_PIXELS = 655_360;
const MAX_SIZE_PIXELS = 20_000_000;
const MAX_ASPECT_RATIO_COMPONENT = 300;
const MAX_ASPECT_RATIO_FACTOR = 3;
const OUTPUT_FORMATS = new Set(["png", "jpeg", "webp"]);
const RESOLUTIONS = new Set(["1K", "2K", "4K"]);

function validateGeometry(req: ImageGenerationRequest) {
  const size = req.size;
  const aspectRatio = req.aspectRatio?.trim();
  const resolution = req.resolution;
  if (size !== undefined && size !== "auto") {
    const match = /^(\d+)x(\d+)$/u.exec(size);
    const width = Number(match?.[1]);
    const height = Number(match?.[2]);
    const pixels = width * height;
    if (
      !match ||
      !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) ||
      width < 1 ||
      height < 1 ||
      pixels < MIN_SIZE_PIXELS ||
      pixels > MAX_SIZE_PIXELS ||
      width > height * MAX_ASPECT_RATIO_FACTOR ||
      height > width * MAX_ASPECT_RATIO_FACTOR
    ) {
      throw new Error("ClawRouter MiniMax H3 image size is unsupported");
    }
    if (aspectRatio || resolution !== undefined) {
      throw new Error(
        "ClawRouter MiniMax H3 images cannot combine explicit size with aspectRatio or resolution",
      );
    }
  }
  if (req.aspectRatio !== undefined && aspectRatio !== "auto") {
    const match = aspectRatio ? /^(\d+):(\d+)$/u.exec(aspectRatio) : null;
    const width = Number(match?.[1]);
    const height = Number(match?.[2]);
    if (
      !match ||
      !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) ||
      width < 1 ||
      width > MAX_ASPECT_RATIO_COMPONENT ||
      height < 1 ||
      height > MAX_ASPECT_RATIO_COMPONENT ||
      width > height * MAX_ASPECT_RATIO_FACTOR ||
      height > width * MAX_ASPECT_RATIO_FACTOR
    ) {
      throw new Error("ClawRouter MiniMax H3 image aspect ratio is unsupported");
    }
  }
  if (resolution !== undefined && !RESOLUTIONS.has(resolution)) {
    throw new Error("ClawRouter MiniMax H3 image resolution is unsupported");
  }
}

function validateRequest(req: ImageGenerationRequest): {
  count: number;
  mode: "generate" | "edit";
  encodedImageBytes: number;
} {
  if (!isClawRouterMiniMaxH3ImageModel(req.model)) {
    throw new Error("Unsupported ClawRouter MiniMax H3 image model");
  }
  if (!req.prompt.trim() || Array.from(req.prompt).length > MAX_PROMPT_CODE_POINTS) {
    throw new Error("ClawRouter MiniMax H3 image prompt must contain 1–32000 characters");
  }
  const count = req.count ?? 1;
  if (!Number.isInteger(count) || count < 1 || count > MAX_IMAGES) {
    throw new Error("ClawRouter MiniMax H3 image count must be an integer from 1 to 10");
  }
  if (
    req.quality !== undefined ||
    req.background !== undefined ||
    (req.providerOptions && Object.keys(req.providerOptions).length > 0)
  ) {
    throw new Error(
      "ClawRouter MiniMax H3 images do not support quality, background, or provider options",
    );
  }
  if (req.outputFormat !== undefined && !OUTPUT_FORMATS.has(req.outputFormat)) {
    throw new Error("ClawRouter MiniMax H3 image output format must be png, jpeg, or webp");
  }
  validateGeometry(req);
  const inputImages = req.inputImages ?? [];
  if (inputImages.length > MAX_INPUT_IMAGES) {
    throw new Error("ClawRouter MiniMax H3 image editing supports at most 16 reference images");
  }
  const encodedImageBytes = inputImages.reduce(
    (bytes, image) => bytes + 4 * Math.ceil(image.buffer.byteLength / 3),
    0,
  );
  if (encodedImageBytes > MAX_EDIT_REQUEST_BYTES) {
    throw new Error("ClawRouter MiniMax H3 image edit request exceeds the 8 MiB JSON size limit");
  }
  assertClawRouterInputImages(
    inputImages,
    MAX_INPUT_IMAGE_BYTES,
    "ClawRouter MiniMax H3 reference images must be non-empty PNG, JPEG, or WebP up to 4 MiB",
  );
  return { count, mode: inputImages.length > 0 ? "edit" : "generate", encodedImageBytes };
}

function buildWireBody(
  req: ImageGenerationRequest,
  model: string,
  count: number,
  mode: "generate" | "edit",
  includeImageData = true,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    prompt: req.prompt,
    n: count,
    response_format: "b64_json",
  };
  if (req.outputFormat !== undefined) {
    body.output_format = req.outputFormat;
  }
  if (req.size !== undefined) {
    body.size = req.size;
  }
  const aspectRatio = req.aspectRatio?.trim();
  if (aspectRatio) {
    body.aspect_ratio = aspectRatio;
  }
  if (req.resolution !== undefined) {
    body.area = req.resolution;
  }
  if (mode === "edit") {
    body.images = (req.inputImages ?? []).map((image) => ({
      image_url: `data:${image.mimeType};base64,${includeImageData ? image.buffer.toString("base64") : ""}`,
    }));
  }
  return body;
}

function assertRequestBodyWithinLimit(
  body: Record<string, unknown>,
  mode: "generate" | "edit",
  encodedImageBytes = 0,
) {
  assertJsonByteLimit(
    body,
    (mode === "edit" ? MAX_EDIT_REQUEST_BYTES : MAX_GENERATE_REQUEST_BYTES) - encodedImageBytes,
    mode === "edit"
      ? "ClawRouter MiniMax H3 image edit request exceeds the 8 MiB JSON size limit"
      : "ClawRouter MiniMax H3 image request exceeds the 1 MiB JSON size limit",
  );
}

function readQualifiedImages(
  payload: unknown,
  count: number,
  maxBytes: number,
): GeneratedImageAsset[] {
  const body = asOptionalRecord(payload);
  if (!body) {
    throw new Error("ClawRouter MiniMax H3 image response is malformed");
  }
  const baseResp = asOptionalRecord(body.base_resp);
  if (typeof baseResp?.status_code === "number" && baseResp.status_code !== 0) {
    throw new Error(`ClawRouter MiniMax H3 image API error (${baseResp.status_code})`);
  }
  if (!Array.isArray(body.data) || body.data.length === 0 || body.data.length > count) {
    throw new Error("ClawRouter MiniMax H3 image response returned an invalid image count");
  }
  const images: GeneratedImageAsset[] = [];
  let failedEntries = 0;
  for (const [index, entryValue] of body.data.entries()) {
    const entry = asOptionalRecord(entryValue);
    if (!entry) {
      throw new Error("ClawRouter MiniMax H3 image response entry is malformed");
    }
    if (entry.url !== undefined && entry.url !== null) {
      throw new Error("ClawRouter MiniMax H3 image response remote URLs are not permitted");
    }
    if (entry.b64_json === undefined || entry.b64_json === null) {
      failedEntries += 1;
      continue;
    }
    if (typeof entry.b64_json !== "string") {
      throw new Error("ClawRouter MiniMax H3 image response returned malformed image base64");
    }
    const image = generatedImageAssetFromBase64({
      base64: entry.b64_json,
      index,
      sniffMimeType: true,
    });
    if (!image) {
      throw new Error("ClawRouter MiniMax H3 image response returned malformed image base64");
    }
    if (image.buffer.byteLength > maxBytes) {
      throw new Error("ClawRouter MiniMax H3 generated image exceeds the download size limit");
    }
    const detected = sniffImageMimeType(image.buffer, "");
    if (!CLAWROUTER_IMAGE_MIMES.has(detected.mimeType) || image.mimeType !== detected.mimeType) {
      throw new Error(
        "ClawRouter MiniMax H3 image response returned invalid image content or MIME type",
      );
    }
    images.push(image);
  }
  if (images.length === 0) {
    throw new Error(
      failedEntries > 0
        ? `ClawRouter MiniMax H3 image generation returned no images (${failedEntries} failed)`
        : "ClawRouter MiniMax H3 image generation returned no images",
    );
  }
  return images;
}

export async function generateClawRouterMiniMaxH3Image(
  req: ImageGenerationRequest,
  remaining: () => number,
) {
  const { count, mode, encodedImageBytes } = validateRequest(req);
  assertClawRouterProviderDefaultAuth(req.cfg, "ClawRouter MiniMax H3 images");
  const preflightBody = buildWireBody(req, req.model, count, mode, false);
  assertRequestBodyWithinLimit(preflightBody, mode, encodedImageBytes);
  req.signal?.throwIfAborted();

  const { context, offers } = await resolveClawRouterImageOffers(
    req,
    remaining,
    "ClawRouter key missing; upstream MiniMax credentials are not used",
  );
  const offer = qualifiedMiniMaxH3ImageOffers(offers, mode).find(
    (candidate) => candidate.model?.id === req.model,
  );
  if (!offer) {
    throw new Error(
      `ClawRouter MiniMax H3 image ${mode} model has no qualified current catalog offer`,
    );
  }
  const body = buildWireBody(req, String(offer.model!.upstream), count, mode);
  assertRequestBodyWithinLimit(body, mode);
  const envelope = offer.routeKind === "manifest" ? { body } : body;
  req.signal?.throwIfAborted();
  return postClawRouterImageJson(req, context, offer.url, envelope, remaining, async (response) => {
    const maxBytes = resolveGeneratedImageDownloadMaxBytes(req.cfg);
    const payload = await readStrictJson(
      response,
      "ClawRouter MiniMax H3 image generation failed",
      "clawrouter.minimax-h3-image",
      resolveInlineImageJsonResponseMaxBytes(count, maxBytes),
      remaining,
    );
    const images = readQualifiedImages(payload, count, maxBytes);
    req.signal?.throwIfAborted();
    return { images, model: req.model };
  });
}
