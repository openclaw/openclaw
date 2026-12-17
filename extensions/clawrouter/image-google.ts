import {
  buildGoogleImageGenerationBody,
  parseGoogleImageGenerationResponse,
  sniffImageMimeType,
  type ImageGenerationRequest,
} from "openclaw/plugin-sdk/image-generation";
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
import { GOOGLE_IMAGE_CAPABILITIES, qualifiedGoogleImageOffers } from "./image-model-catalog.js";

const JSON_LIMIT = 8 * 1024 * 1024;
const OUTPUT_LIMIT = 4 * 1024 * 1024;

function validateRequest(req: ImageGenerationRequest) {
  if (
    !req.prompt.trim() ||
    (req.count !== undefined && req.count !== 1) ||
    req.quality !== undefined ||
    req.outputFormat !== undefined ||
    req.background !== undefined ||
    (req.providerOptions && Object.keys(req.providerOptions).length)
  ) {
    throw new Error(
      "ClawRouter Google images require a prompt and one native generation without output overrides",
    );
  }
  const geometry = GOOGLE_IMAGE_CAPABILITIES.geometry!;
  if (
    (req.size && !geometry.sizes!.includes(req.size)) ||
    (req.aspectRatio && !geometry.aspectRatios!.includes(req.aspectRatio)) ||
    (req.resolution && !geometry.resolutions!.includes(req.resolution))
  ) {
    throw new Error("ClawRouter Google image geometry is unsupported");
  }
  if ((req.inputImages?.length ?? 0) > 5) {
    throw new Error("ClawRouter Google images accept at most five inline images");
  }
  if (
    Buffer.byteLength(req.prompt, "utf8") > JSON_LIMIT ||
    (req.inputImages ?? []).reduce((total, image) => total + image.buffer.length, 0) >
      (JSON_LIMIT * 3) / 4
  ) {
    throw new Error("ClawRouter Google image JSON exceeds 8 MiB");
  }
  assertClawRouterInputImages(
    req.inputImages,
    JSON_LIMIT,
    "ClawRouter Google images require bounded PNG, JPEG or WebP inline inputs",
  );
}

function readQualifiedImages(payload: unknown) {
  const body = asOptionalRecord(payload);
  if (
    !body ||
    body.error !== undefined ||
    !Array.isArray(body.candidates) ||
    !body.candidates.length
  ) {
    throw new Error("ClawRouter Google image response is incomplete");
  }
  for (const value of body.candidates) {
    const candidate = asOptionalRecord(value);
    const content = asOptionalRecord(candidate?.content);
    if (candidate?.finishReason !== "STOP" || !Array.isArray(content?.parts)) {
      throw new Error("ClawRouter Google image response is incomplete");
    }
    for (const partValue of content.parts) {
      const part = asOptionalRecord(partValue);
      const inline = asOptionalRecord(part?.inlineData ?? part?.inline_data);
      if (
        !part ||
        ((part.inlineData !== undefined || part.inline_data !== undefined) && !inline) ||
        part.fileData !== undefined ||
        part.file_data !== undefined ||
        (part.inlineData !== undefined && part.inline_data !== undefined) ||
        (inline &&
          (part.thought === true ||
            !CLAWROUTER_IMAGE_MIMES.has(String(inline.mimeType ?? inline.mime_type)) ||
            (inline.mimeType !== undefined && inline.mime_type !== undefined)))
      ) {
        throw new Error("ClawRouter Google image response has an unqualified asset");
      }
    }
  }
  const images = parseGoogleImageGenerationResponse(payload);
  if (
    images.length > 4 ||
    images.reduce((total, image) => total + image.buffer.length, 0) > OUTPUT_LIMIT ||
    images.some(
      (image) =>
        !CLAWROUTER_IMAGE_MIMES.has(image.mimeType) ||
        sniffImageMimeType(image.buffer, "").mimeType !== image.mimeType,
    )
  ) {
    throw new Error("ClawRouter Google image response exceeds its qualified output bounds");
  }
  return images;
}

export async function generateClawRouterGoogleImage(
  req: ImageGenerationRequest,
  remaining: () => number,
) {
  validateRequest(req);
  assertClawRouterProviderDefaultAuth(req.cfg, "ClawRouter Google images", "x-goog-api-key");
  const body = buildGoogleImageGenerationBody(req);
  assertJsonByteLimit(body, JSON_LIMIT, "ClawRouter Google image JSON exceeds 8 MiB");
  req.signal?.throwIfAborted();
  const { context, offers } = await resolveClawRouterImageOffers(
    req,
    remaining,
    "ClawRouter key missing; native Google credentials are not used",
  );
  const offer = qualifiedGoogleImageOffers(offers).find((c) => c.model?.id === req.model);
  if (!offer) {
    throw new Error("ClawRouter Google image model has no qualified current catalog offer");
  }
  const envelope =
    offer.routeKind === "manifest" ? { body, pathParams: { model: offer.model!.upstream } } : body;
  return postClawRouterImageJson(req, context, offer.url, envelope, remaining, async (response) => {
    const payload = await readStrictJson(
      response,
      "ClawRouter Google image generation failed",
      "clawrouter.google-image",
      JSON_LIMIT,
      remaining,
    );
    const images = readQualifiedImages(payload);
    req.signal?.throwIfAborted();
    return { images, model: req.model };
  });
}
