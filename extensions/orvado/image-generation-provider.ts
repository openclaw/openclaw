import { bufferToBlobPart } from "openclaw/plugin-sdk/blob-runtime";
import {
  createOpenAiCompatibleImageGenerationProvider,
  imageSourceUploadFileName,
  type ImageGenerationProvider,
} from "openclaw/plugin-sdk/image-generation";
import { resolveClosestSize } from "openclaw/plugin-sdk/media-generation-runtime";
import { resolveIntegerOption } from "openclaw/plugin-sdk/number-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";

export const ORVADO_DEFAULT_IMAGE_BASE_URL = "https://orvado.dev/v1";
export const ORVADO_DEFAULT_IMAGE_MODEL = "gpt-image-2.6-sunburst";

const DEFAULT_IMAGE_TIMEOUT_MS = 600_000;
const DEFAULT_IMAGE_SIZE = "1024x1024";
const MAX_IMAGE_COUNT = 4;
const MAX_EDIT_INPUT_IMAGES = 4;

const ORVADO_GPT_IMAGE_MODELS = [
  "gpt-image-2.6-sunburst",
  "gpt-image-2.6-flare",
  "gpt-image-2.5-sunburst",
  "gpt-image-2.5-flare",
] as const;

const ORVADO_NANO_BANANA_IMAGE_MODELS = [
  "nano-banana-3",
  "nano-banana-pro",
  "nano-banana-2.1",
  "nano-banana-2",
  "nano-banana-2-lite",
  "gemini-nano-banana-3",
  "gemini-nano-banana-2.1",
  "gemini-3-pro-image",
  "gemini-3.1-flash-image",
  "gemini-3.1-flash-lite-image",
] as const;

export const ORVADO_IMAGE_MODELS = [
  ...ORVADO_GPT_IMAGE_MODELS,
  ...ORVADO_NANO_BANANA_IMAGE_MODELS,
] as const;

const ORVADO_IMAGE_SIZES = [
  "1024x1024",
  "1024x1536",
  "1536x1024",
  "2048x2048",
  "2048x1152",
  "1152x2048",
  "3840x2160",
  "2160x3840",
] as const;

const ORVADO_IMAGE_ASPECT_RATIOS = [
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
  "5:4",
  "4:5",
  "21:9",
] as const;

const ORVADO_IMAGE_RESOLUTIONS = ["1K", "2K", "4K"] as const;

const GPT_IMAGE_CAPABILITIES: ImageGenerationProvider["capabilities"] = {
  generate: {
    maxCount: MAX_IMAGE_COUNT,
    supportsSize: true,
    supportsAspectRatio: false,
    supportsResolution: false,
  },
  edit: {
    enabled: true,
    maxCount: MAX_IMAGE_COUNT,
    maxInputImages: MAX_EDIT_INPUT_IMAGES,
    supportsSize: true,
    supportsAspectRatio: false,
    supportsResolution: false,
  },
  geometry: {
    sizes: [...ORVADO_IMAGE_SIZES],
  },
};

const NANO_BANANA_IMAGE_CAPABILITIES: ImageGenerationProvider["capabilities"] = {
  generate: {
    maxCount: MAX_IMAGE_COUNT,
    supportsSize: false,
    supportsAspectRatio: true,
    supportsResolution: true,
  },
  edit: {
    enabled: true,
    maxCount: MAX_IMAGE_COUNT,
    maxInputImages: MAX_EDIT_INPUT_IMAGES,
    supportsSize: false,
    supportsAspectRatio: true,
    supportsResolution: true,
  },
  geometry: {
    aspectRatios: [...ORVADO_IMAGE_ASPECT_RATIOS],
    resolutions: [...ORVADO_IMAGE_RESOLUTIONS],
  },
  output: {
    formats: ["png"],
  },
};

const ORVADO_IMAGE_CAPABILITIES_BY_MODEL: Readonly<
  Record<string, ImageGenerationProvider["capabilities"]>
> = {
  ...Object.fromEntries(ORVADO_GPT_IMAGE_MODELS.map((model) => [model, GPT_IMAGE_CAPABILITIES])),
  ...Object.fromEntries(
    ORVADO_NANO_BANANA_IMAGE_MODELS.map((model) => [model, NANO_BANANA_IMAGE_CAPABILITIES]),
  ),
};

function isNanoBananaModel(model: string): boolean {
  return model.startsWith("nano-banana") || model.startsWith("gemini-");
}

function normalizeImageResolution(value: string | undefined): string | undefined {
  const normalized = normalizeOptionalString(value)?.toLowerCase();
  if (normalized === "1k" || normalized === "2k" || normalized === "4k") {
    return normalized;
  }
  return undefined;
}

function resolveGptImageSize(params: {
  size: string | undefined;
  aspectRatio: string | undefined;
}): string | undefined {
  if (params.size) {
    return params.size;
  }
  if (!params.aspectRatio) {
    return undefined;
  }
  return resolveClosestSize({
    requestedAspectRatio: params.aspectRatio,
    supportedSizes: ORVADO_IMAGE_SIZES,
  });
}

export function buildOrvadoImageGenerationProvider(): ImageGenerationProvider {
  return {
    ...createOpenAiCompatibleImageGenerationProvider({
      id: "orvado",
      label: "Orvado",
      defaultModel: ORVADO_DEFAULT_IMAGE_MODEL,
      defaultTimeoutMs: DEFAULT_IMAGE_TIMEOUT_MS,
      models: [...ORVADO_IMAGE_MODELS],
      capabilities: GPT_IMAGE_CAPABILITIES,
      defaultBaseUrl: ORVADO_DEFAULT_IMAGE_BASE_URL,
      useConfiguredRequest: true,
      resolveCount: ({ req }) =>
        resolveIntegerOption(req.count, 1, { min: 1, max: MAX_IMAGE_COUNT }),
      buildGenerateRequest: ({ req, model, count }) => {
        const nanoBanana = isNanoBananaModel(model);
        const size = normalizeOptionalString(req.size);
        const aspectRatio = normalizeOptionalString(req.aspectRatio);
        const resolution = normalizeImageResolution(req.resolution);
        const outputFormat = normalizeOptionalString(req.outputFormat)?.toLowerCase();

        const body: Record<string, unknown> = {
          model,
          prompt: req.prompt,
          n: count,
          response_format: "url",
        };

        if (nanoBanana) {
          if (aspectRatio) {
            body.aspect_ratio = aspectRatio;
          }
          if (resolution) {
            body.resolution = resolution;
          }
          if (size && !aspectRatio && !resolution) {
            body.size = size;
          }
          if (outputFormat === "png") {
            body.output_format = "png";
          }
        } else {
          body.size = resolveGptImageSize({ size, aspectRatio }) ?? DEFAULT_IMAGE_SIZE;
        }

        return { kind: "json", body };
      },
      buildEditRequest: ({ req, inputImages, model, count }) => {
        if (inputImages.length === 0) {
          throw new Error("Orvado image edit missing reference image.");
        }
        const nanoBanana = isNanoBananaModel(model);
        const size = normalizeOptionalString(req.size);
        const aspectRatio = normalizeOptionalString(req.aspectRatio);
        const resolution = normalizeImageResolution(req.resolution);
        const outputFormat = normalizeOptionalString(req.outputFormat)?.toLowerCase();

        const form = new FormData();
        form.set("model", model);
        form.set("prompt", req.prompt);
        form.set("n", String(count));
        form.set("response_format", "url");

        if (nanoBanana) {
          if (aspectRatio) {
            form.set("aspect_ratio", aspectRatio);
          }
          if (resolution) {
            form.set("resolution", resolution);
          }
          if (outputFormat === "png") {
            form.set("output_format", "png");
          }
        } else {
          const resolvedSize = resolveGptImageSize({ size, aspectRatio });
          if (resolvedSize) {
            form.set("size", resolvedSize);
          }
        }

        for (const [index, image] of inputImages.entries()) {
          const mimeType = normalizeOptionalString(image.mimeType) ?? "image/png";
          form.append(
            "image[]",
            new Blob([bufferToBlobPart(image.buffer)], { type: mimeType }),
            imageSourceUploadFileName({ image, index }),
          );
        }
        return { kind: "multipart", form };
      },
      response: { defaultMimeType: "image/png", sniffMimeType: true },
      tooManyInputImagesError: `Orvado image editing supports up to ${MAX_EDIT_INPUT_IMAGES} reference images.`,
      missingApiKeyError: "Orvado API key missing",
      emptyResponseError: "Orvado image response did not include generated image data",
      failureLabels: {
        generate: "Orvado image generation failed",
        edit: "Orvado image edit failed",
      },
    }),
    capabilitiesByModel: ORVADO_IMAGE_CAPABILITIES_BY_MODEL,
  };
}
