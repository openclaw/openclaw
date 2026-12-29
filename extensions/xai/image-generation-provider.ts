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
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import {
  XAI_IMAGE_DEFAULT_TIMEOUT_MS,
  XAI_SUPPORTED_IMAGE_ASPECT_RATIOS,
  createXaiImageGenerationProviderMetadata,
} from "./capability-provider-metadata-factory.js";
import { XAI_BASE_URL } from "./model-definitions.js";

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
  const metadata = createXaiImageGenerationProviderMetadata();
  const { generateImage, isConfigured, isConfiguredAsync } =
    createOpenAiCompatibleImageGenerationProvider({
      id: metadata.id,
      label: metadata.label,
      defaultModel: metadata.defaultModel,
      models: metadata.models,
      capabilities: metadata.capabilities,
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
  return Object.assign(metadata, {
    generateImage: (req: Parameters<typeof generateImage>[0]) =>
      generateImage({
        ...req,
        timeoutMs:
          req.timeoutMs ??
          resolveTimeoutMs("plugin.xai.image-generation", XAI_IMAGE_DEFAULT_TIMEOUT_MS, req.cfg),
      }),
    isConfigured,
    isConfiguredAsync,
  });
}
