import type {
  ImageGenerationProvider,
  ImageGenerationSourceImage,
  OpenAiCompatibleImageProviderRequestBody,
  OpenAiCompatibleImageProviderRequestParams,
} from "openclaw/plugin-sdk/image-generation";
import {
  createOpenAiCompatibleImageGenerationProvider,
  resolveImageSourceUrl,
} from "openclaw/plugin-sdk/image-generation";
import {
  asSafeIntegerInRange,
  clampPositiveTimerTimeoutMs,
  MAX_TIMER_TIMEOUT_MS,
} from "openclaw/plugin-sdk/number-runtime";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import {
  XAI_SUPPORTED_IMAGE_ASPECT_RATIOS,
  createXaiImageGenerationProviderMetadata,
} from "./capability-provider-metadata-factory.js";
import { XAI_BASE_URL } from "./model-definitions.js";

const IMAGE_TIMEOUT_KEY = "plugin.xai.image-generation";
const XAI_IMAGE_DEFAULT_TIMEOUT_MS = 600_000;

function resolveImageForEdit(
  input: (ImageGenerationSourceImage & { url?: string }) | undefined,
): string | undefined {
  if (!input) {
    throw new Error("xAI image edit requires an input image.");
  }
  return resolveImageSourceUrl(input, "xAI image edit input is missing both URL and buffer data.");
}

function buildRequest(
  params: OpenAiCompatibleImageProviderRequestParams,
): OpenAiCompatibleImageProviderRequestBody {
  const body: Record<string, unknown> = {
    model: params.model,
    prompt: params.req.prompt,
    n: Math.min(params.count, 4),
    response_format: "b64_json" as const,
  };

  const aspect = normalizeOptionalString(params.req.aspectRatio);
  if (aspect && (XAI_SUPPORTED_IMAGE_ASPECT_RATIOS as readonly string[]).includes(aspect)) {
    body.aspect_ratio = aspect;
  }

  const resolution = normalizeOptionalLowercaseString(params.req.resolution);
  if (resolution) {
    body.resolution = resolution;
  }

  if (params.inputImages.length > 0) {
    if (params.inputImages.length > 1) {
      body.images = params.inputImages.map((input) => ({
        url: resolveImageForEdit(input),
        type: "image_url",
      }));
    } else {
      body.image = {
        url: resolveImageForEdit(params.inputImages[0]),
        type: "image_url",
      };
    }
  }

  return { kind: "json", body };
}

export function buildXaiImageGenerationProvider(): ImageGenerationProvider {
  const provider = createOpenAiCompatibleImageGenerationProvider({
    ...createXaiImageGenerationProviderMetadata(),
    defaultBaseUrl: XAI_BASE_URL,
    resolveAllowPrivateNetwork: ({ providerConfig }) =>
      providerConfig?.request?.allowPrivateNetwork === true,
    response: { sniffMimeType: true },
    buildGenerateRequest: buildRequest,
    buildEditRequest: buildRequest,
    missingApiKeyError: "xAI API key missing",
    failureLabels: {
      generate: "xAI image generation failed",
      edit: "xAI image edit failed",
    },
  });
  return {
    ...provider,
    generateImage: (req) =>
      provider.generateImage({
        ...req,
        timeoutMs:
          clampPositiveTimerTimeoutMs(req.timeoutMs) ??
          asSafeIntegerInRange(req.cfg?.timeouts?.[IMAGE_TIMEOUT_KEY], {
            min: 1,
            max: MAX_TIMER_TIMEOUT_MS,
          }) ??
          resolveTimeoutMs(IMAGE_TIMEOUT_KEY, XAI_IMAGE_DEFAULT_TIMEOUT_MS),
      }),
  };
}
