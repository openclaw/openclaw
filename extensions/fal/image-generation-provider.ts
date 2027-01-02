import type {
  GeneratedImageAsset,
  ImageGenerationProvider,
  ImageGenerationRequest,
} from "openclaw/plugin-sdk/image-generation";
import {
  imageFileExtensionForMimeType,
  sniffImageMimeType,
  toImageDataUrl,
} from "openclaw/plugin-sdk/image-generation";
import { resolveGeneratedImageDownloadMaxBytes } from "openclaw/plugin-sdk/media-generation-runtime";
import { normalizeMimeType } from "openclaw/plugin-sdk/media-mime";
import { isProviderApiKeyConfiguredAsync } from "openclaw/plugin-sdk/provider-auth";
import {
  assertOkOrThrowHttpError,
  assertOkOrThrowProviderError,
  createProviderOperationDeadline,
  readProviderBinaryResponse,
  readProviderJsonResponse,
  resolveProviderOperationTimeoutMs,
} from "openclaw/plugin-sdk/provider-http";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import {
  isRecord,
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveFalHttpRequestConfig } from "./http-config.js";

const DEFAULT_FAL_IMAGE_MODEL = "fal-ai/flux/dev";
const DEFAULT_FAL_EDIT_SUBPATH = "image-to-image";
const FAL_KREA_2_MODEL_PREFIX = "krea/v2/";
const FAL_KREA_2_MEDIUM_MODEL = "krea/v2/medium/text-to-image";
const FAL_KREA_2_LARGE_MODEL = "krea/v2/large/text-to-image";
const FAL_NANO_BANANA_MODEL = "fal-ai/nano-banana";
const FAL_NANO_BANANA_2_MODELS: readonly string[] = [
  `${FAL_NANO_BANANA_MODEL}-2`,
  `${FAL_NANO_BANANA_MODEL}-2/edit`,
];
const FAL_NANO_BANANA_2_LITE_MODEL = "google/nano-banana-2-lite";
const FAL_GROK_IMAGINE_MODEL = "xai/grok-imagine-image";
const FAL_GPT_IMAGE_2_MODELS = ["openai/gpt-image-2", "openai/gpt-image-2/edit"] as const;
const GPT_IMAGE_SIZE_STEP = 16;
const GPT_IMAGE_MAX_EDGE = 3840;
const GPT_IMAGE_MIN_PIXELS = 655_360;
const GPT_IMAGE_MAX_PIXELS = 8_294_400;
const GPT_IMAGE_MAX_ASPECT_RATIO = 3;
const FAL_GPT_IMAGE_25_MODELS = [
  "openai/gpt-image-2.5/flare/text-to-image",
  "openai/gpt-image-2.5/flare/edit",
  "openai/gpt-image-2.5/sunburst/text-to-image",
  "openai/gpt-image-2.5/sunburst/edit",
] as const;
const GPT_IMAGE_25_EDIT_MAX_INPUT_IMAGES = 16;
const GPT_IMAGE_25_QUALITIES = ["low", "medium", "high", "xhigh", "max", "auto"] as const;
const GPT_IMAGE_25_OUTPUT_FORMATS = ["png", "jpeg", "webp"] as const;
const GPT_IMAGE_25_BACKGROUNDS = ["transparent", "opaque", "auto"] as const;
const DEFAULT_OUTPUT_FORMAT = "png";
const GPT_IMAGE_EDIT_MAX_INPUT_IMAGES = 10;
const NANO_BANANA_LEGACY_EDIT_MAX_INPUT_IMAGES = 3;
const NANO_BANANA_EDIT_MAX_INPUT_IMAGES = 14;
const GROK_IMAGINE_EDIT_MAX_INPUT_IMAGES = 3;
const KREA_STYLE_REFERENCE_MAX_INPUT_IMAGES = 10;
const FAL_OUTPUT_FORMATS = ["png", "jpeg"] as const;
const FAL_SUPPORTED_SIZES = [
  "1024x1024",
  "1024x1536",
  "1536x1024",
  "1024x1792",
  "1792x1024",
] as const;
const FAL_SUPPORTED_ASPECT_RATIOS = [
  "1:1",
  "2:3",
  "3:2",
  "2.35:1",
  "3:4",
  "4:3",
  "4:5",
  "5:4",
  "9:16",
  "16:9",
  "21:9",
  "4:1",
  "1:4",
  "8:1",
  "1:8",
] as const;
const KREA_SUPPORTED_ASPECT_RATIOS = [
  "1:1",
  "4:3",
  "3:2",
  "16:9",
  "2.35:1",
  "4:5",
  "2:3",
  "9:16",
] as const;
const NANO_BANANA_LEGACY_SUPPORTED_ASPECT_RATIOS = [
  "21:9",
  "16:9",
  "3:2",
  "4:3",
  "5:4",
  "1:1",
  "4:5",
  "3:4",
  "2:3",
  "9:16",
] as const;
const NANO_BANANA_SUPPORTED_ASPECT_RATIOS = [
  ...NANO_BANANA_LEGACY_SUPPORTED_ASPECT_RATIOS,
  "4:1",
  "1:4",
  "8:1",
  "1:8",
] as const;
const GROK_IMAGINE_SUPPORTED_ASPECT_RATIOS = [
  "2:1",
  "20:9",
  "19.5:9",
  "16:9",
  "4:3",
  "3:2",
  "1:1",
  "2:3",
  "3:4",
  "9:16",
  "9:19.5",
  "9:20",
  "1:2",
] as const;
const GROK_IMAGINE_SUPPORTED_RESOLUTIONS: readonly ("1K" | "2K" | "4K")[] = ["1K", "2K"] as const;
const KREA_CREATIVITY_LEVELS = ["raw", "low", "medium", "high"] as const;

const FAL_IMAGE_MALFORMED_RESPONSE = "fal image generation response malformed";
const DEFAULT_HTTP_TIMEOUT_MS = 30_000;

type FalImageSize = string | { width: number; height: number };
type FalImageModelSchema = {
  geometry: "image_size" | "native_aspect_ratio";
  aspectRatios?: readonly string[];
  resolutions?: readonly ("1K" | "2K" | "4K")[];
  resolutionCase?: "lower";
  referenceImages: "image_url" | "image_urls" | "image_style_references";
  maxInputImages: number;
  referenceLimitLabel: string;
  referenceLimitNoun: "reference image" | "style reference";
  appendEditPath: false | "edit" | "image-to-image";
  supportsCount: boolean;
  supportsOutputFormat: boolean;
};
function parseFalImageGenerationResponse(payload: unknown) {
  if (!isRecord(payload)) {
    throw new Error(FAL_IMAGE_MALFORMED_RESPONSE);
  }
  const images = payload.images ?? [];
  if (!Array.isArray(images) || !images.every(isRecord)) {
    throw new Error(FAL_IMAGE_MALFORMED_RESPONSE);
  }
  return { images, prompt: normalizeOptionalString(payload.prompt) };
}

function resolveFalImageMimeType(
  buffer: Buffer,
  header: string | null,
  contentType: unknown,
): string {
  const type = normalizeMimeType(header);
  if (header && type && type !== "application/octet-stream" && type !== "binary/octet-stream") {
    return header.trim();
  }
  // The CDN can omit the type, and the requested format need not match the returned image.
  const hint = normalizeMimeType(normalizeOptionalString(contentType));
  return sniffImageMimeType(
    buffer,
    hint === "image/jpeg" || hint === "image/webp" ? hint : "image/png",
  ).mimeType;
}

function ensureFalModelPath(
  model: string,
  hasInputImages: boolean,
  schema: FalImageModelSchema,
): string {
  if (!hasInputImages || schema.appendEditPath === false) {
    return model;
  }
  if (isFalGptImage25Model(model)) {
    return model.replace(/\/text-to-image$/, "/edit");
  }
  return model.includes("/image-to-image/") ||
    [schema.appendEditPath, "edit", DEFAULT_FAL_EDIT_SUBPATH].some((suffix) =>
      model.endsWith(`/${suffix}`),
    )
    ? model
    : `${model}/${schema.appendEditPath}`;
}

function isFalGptImage25Model(model: string): boolean {
  return FAL_GPT_IMAGE_25_MODELS.some((candidate) => candidate === model);
}

function resolveFalImageModelSchema(model: string): FalImageModelSchema {
  const editDefaults = {
    referenceImages: "image_urls",
    referenceLimitNoun: "reference image",
    appendEditPath: "edit",
    supportsCount: true,
    supportsOutputFormat: true,
  } as const;
  if (isFalGptImage25Model(model)) {
    return {
      ...editDefaults,
      geometry: "image_size",
      maxInputImages: GPT_IMAGE_25_EDIT_MAX_INPUT_IMAGES,
      aspectRatios: [
        ...FAL_SUPPORTED_ASPECT_RATIOS.filter((aspectRatio) => {
          const { widthRatio, heightRatio } = parseAspectRatioParts(aspectRatio);
          return (
            Math.max(widthRatio, heightRatio) <=
            Math.min(widthRatio, heightRatio) * GPT_IMAGE_MAX_ASPECT_RATIO
          );
        }),
        "1:3",
      ],
      referenceLimitLabel: "fal GPT Image 2.5 edit",
    };
  }
  if (model.startsWith(FAL_KREA_2_MODEL_PREFIX)) {
    return {
      geometry: "native_aspect_ratio",
      aspectRatios: KREA_SUPPORTED_ASPECT_RATIOS,
      referenceImages: "image_style_references",
      maxInputImages: KREA_STYLE_REFERENCE_MAX_INPUT_IMAGES,
      referenceLimitLabel: "fal Krea 2",
      referenceLimitNoun: "style reference",
      appendEditPath: false,
      supportsCount: false,
      supportsOutputFormat: false,
    };
  }
  if (model === FAL_NANO_BANANA_MODEL || model.startsWith(`${FAL_NANO_BANANA_MODEL}/`)) {
    return {
      ...editDefaults,
      geometry: "native_aspect_ratio",
      aspectRatios: NANO_BANANA_LEGACY_SUPPORTED_ASPECT_RATIOS,
      resolutions: [],
      maxInputImages: NANO_BANANA_LEGACY_EDIT_MAX_INPUT_IMAGES,
      referenceLimitLabel: "fal Nano Banana",
    };
  }
  if (model.startsWith("openai/gpt-image-") || model.startsWith(`${FAL_NANO_BANANA_MODEL}-`)) {
    const isNanoBanana = model.startsWith(`${FAL_NANO_BANANA_MODEL}-`);
    return {
      ...editDefaults,
      geometry: isNanoBanana ? "native_aspect_ratio" : "image_size",
      ...(isNanoBanana ? { aspectRatios: NANO_BANANA_SUPPORTED_ASPECT_RATIOS } : {}),
      maxInputImages: isNanoBanana
        ? NANO_BANANA_EDIT_MAX_INPUT_IMAGES
        : GPT_IMAGE_EDIT_MAX_INPUT_IMAGES,
      referenceLimitLabel: isNanoBanana ? "fal Nano Banana 2" : "fal GPT Image edit",
    };
  }
  if (model.startsWith(FAL_NANO_BANANA_2_LITE_MODEL)) {
    return {
      ...editDefaults,
      geometry: "native_aspect_ratio",
      aspectRatios: NANO_BANANA_SUPPORTED_ASPECT_RATIOS,
      resolutions: [],
      maxInputImages: NANO_BANANA_EDIT_MAX_INPUT_IMAGES,
      referenceLimitLabel: "fal Nano Banana 2 Lite",
    };
  }
  if (model.startsWith(FAL_GROK_IMAGINE_MODEL)) {
    return {
      ...editDefaults,
      geometry: "native_aspect_ratio",
      aspectRatios: GROK_IMAGINE_SUPPORTED_ASPECT_RATIOS,
      resolutions: GROK_IMAGINE_SUPPORTED_RESOLUTIONS,
      resolutionCase: "lower",
      maxInputImages: GROK_IMAGINE_EDIT_MAX_INPUT_IMAGES,
      referenceLimitLabel: "fal Grok Imagine",
    };
  }
  return {
    geometry: "image_size",
    referenceImages: "image_url",
    maxInputImages: 1,
    referenceLimitLabel: "fal flux image generation currently",
    referenceLimitNoun: "reference image",
    appendEditPath: "image-to-image",
    supportsCount: true,
    supportsOutputFormat: true,
  };
}

function parseSize(
  raw: string | undefined,
  pattern = /^(\d{2,5})x(\d{2,5})$/iu,
): { width: number; height: number } | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }
  const match = pattern.exec(trimmed);
  if (!match) {
    return null;
  }
  const width = Number.parseInt(match[1] ?? "", 10);
  const height = Number.parseInt(match[2] ?? "", 10);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    return null;
  }
  return { width, height };
}

const FAL_ASPECT_RATIO_SIZES = new Map([
  ["1:1", "square_hd"],
  ["4:3", "landscape_4_3"],
  ["3:4", "portrait_4_3"],
  ["16:9", "landscape_16_9"],
  ["9:16", "portrait_16_9"],
]);

function parseAspectRatioParts(aspectRatio: string): { widthRatio: number; heightRatio: number } {
  const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/u.exec(aspectRatio.trim());
  if (!match) {
    throw new Error(`Invalid fal aspect ratio: ${aspectRatio}`);
  }
  const widthRatio = Number.parseFloat(match[1] ?? "");
  const heightRatio = Number.parseFloat(match[2] ?? "");
  if (
    !Number.isFinite(widthRatio) ||
    !Number.isFinite(heightRatio) ||
    widthRatio <= 0 ||
    heightRatio <= 0
  ) {
    throw new Error(`Invalid fal aspect ratio: ${aspectRatio}`);
  }
  return { widthRatio, heightRatio };
}

function aspectRatioToDimensions(
  aspectRatio: string,
  edge: number,
): { width: number; height: number } {
  const { widthRatio, heightRatio } = parseAspectRatioParts(aspectRatio);
  if (widthRatio >= heightRatio) {
    return {
      width: edge,
      height: Math.max(1, Math.round((edge * heightRatio) / widthRatio)),
    };
  }
  return {
    width: Math.max(1, Math.round((edge * widthRatio) / heightRatio)),
    height: edge,
  };
}

function resolveFalGptImageSize(aspectRatio: string, edge: number): FalImageSize | undefined {
  const { widthRatio, heightRatio } = parseAspectRatioParts(aspectRatio);
  const landscape = widthRatio >= heightRatio;
  const ratio = landscape ? widthRatio / heightRatio : heightRatio / widthRatio;
  if (ratio > GPT_IMAGE_MAX_ASPECT_RATIO) {
    return undefined;
  }
  const requestedPixels = (edge * edge) / ratio;
  const pixels = Math.min(GPT_IMAGE_MAX_PIXELS, Math.max(GPT_IMAGE_MIN_PIXELS, requestedPixels));
  const edgeSteps = Math.sqrt(pixels * ratio) / GPT_IMAGE_SIZE_STEP;
  const longEdge = Math.min(
    GPT_IMAGE_MAX_EDGE,
    (requestedPixels < GPT_IMAGE_MIN_PIXELS ? Math.ceil(edgeSteps) : Math.floor(edgeSteps)) *
      GPT_IMAGE_SIZE_STEP,
  );
  const minShortEdge =
    Math.ceil(
      Math.max(GPT_IMAGE_MIN_PIXELS / longEdge, longEdge / GPT_IMAGE_MAX_ASPECT_RATIO) /
        GPT_IMAGE_SIZE_STEP,
    ) * GPT_IMAGE_SIZE_STEP;
  const maxShortEdge =
    Math.floor(Math.min(GPT_IMAGE_MAX_PIXELS / longEdge, longEdge) / GPT_IMAGE_SIZE_STEP) *
    GPT_IMAGE_SIZE_STEP;
  const shortEdge = Math.min(
    maxShortEdge,
    Math.max(
      minShortEdge,
      Math.round(longEdge / ratio / GPT_IMAGE_SIZE_STEP) * GPT_IMAGE_SIZE_STEP,
    ),
  );
  return landscape
    ? { width: longEdge, height: shortEdge }
    : { width: shortEdge, height: longEdge };
}

function resolveFalImageSize(
  req: ImageGenerationRequest,
  hasInputImages: boolean,
): FalImageSize | undefined {
  const parsed = parseSize(req.size);
  if (parsed) {
    return parsed;
  }

  const normalizedAspectRatio = req.aspectRatio?.trim();
  const edge = req.resolution
    ? req.resolution === "4K"
      ? 4096
      : req.resolution === "2K"
        ? 2048
        : 1024
    : undefined;
  if (
    edge &&
    (hasInputImages || req.resolution === "4K") &&
    FAL_GPT_IMAGE_2_MODELS.some((model) => model === req.model?.trim())
  ) {
    const imageSize = resolveFalGptImageSize(normalizedAspectRatio || "1:1", edge);
    if (imageSize !== undefined) {
      return imageSize;
    }
  }
  if (normalizedAspectRatio) {
    if (edge && !hasInputImages) {
      return aspectRatioToDimensions(normalizedAspectRatio, edge);
    }
    return (
      FAL_ASPECT_RATIO_SIZES.get(normalizedAspectRatio) ??
      aspectRatioToDimensions(normalizedAspectRatio, 1024)
    );
  }
  return edge ? { width: edge, height: edge } : undefined;
}

function validateFalGptImage25Size(size: FalImageSize | undefined): void {
  if (size === undefined || typeof size === "string") {
    return;
  }
  const { width, height } = size;
  const pixels = width * height;
  if (
    width % GPT_IMAGE_SIZE_STEP !== 0 ||
    height % GPT_IMAGE_SIZE_STEP !== 0 ||
    Math.max(width, height) > GPT_IMAGE_MAX_EDGE ||
    pixels < GPT_IMAGE_MIN_PIXELS ||
    pixels > GPT_IMAGE_MAX_PIXELS ||
    width > height * GPT_IMAGE_MAX_ASPECT_RATIO ||
    height > width * GPT_IMAGE_MAX_ASPECT_RATIO
  ) {
    throw new Error(
      "fal GPT Image 2.5 requires size dimensions divisible by 16, edges up to 3840, " +
        "655360-8294400 pixels, and aspect ratio between 1:3 and 3:1. " +
        "Use size 1024x1024, 1536x1024, 1024x1536, or auto instead of incompatible geometry hints.",
    );
  }
}

function aspectRatioScore(aspectRatio: string, targetRatio: number): number {
  const { widthRatio, heightRatio } = parseAspectRatioParts(aspectRatio);
  return Math.abs(Math.log(widthRatio / heightRatio) - Math.log(targetRatio));
}

function mapGptImage25Models<T>(value: () => T): Record<string, T> {
  return Object.fromEntries(FAL_GPT_IMAGE_25_MODELS.map((model) => [model, value()]));
}

export function buildFalImageGenerationProvider(): ImageGenerationProvider {
  return {
    id: "fal",
    label: "fal",
    defaultModel: DEFAULT_FAL_IMAGE_MODEL,
    models: [
      DEFAULT_FAL_IMAGE_MODEL,
      `${DEFAULT_FAL_IMAGE_MODEL}/${DEFAULT_FAL_EDIT_SUBPATH}`,
      FAL_KREA_2_MEDIUM_MODEL,
      FAL_KREA_2_LARGE_MODEL,
      ...FAL_GPT_IMAGE_25_MODELS,
    ],
    isConfiguredAsync: (ctx) => isProviderApiKeyConfiguredAsync({ provider: "fal", ...ctx }),
    capabilities: {
      generate: {
        maxCount: 4,
        supportsSize: true,
        supportsAspectRatio: true,
        supportsResolution: true,
        supportsGeometryByModel: {
          [`${DEFAULT_FAL_IMAGE_MODEL}/${DEFAULT_FAL_EDIT_SUBPATH}`]: false,
        },
      },
      edit: {
        enabled: true,
        maxCount: 4,
        maxInputImages: 1,
        maxInputImagesByModel: {
          ...mapGptImage25Models(() => GPT_IMAGE_25_EDIT_MAX_INPUT_IMAGES),
          [FAL_NANO_BANANA_MODEL]: NANO_BANANA_LEGACY_EDIT_MAX_INPUT_IMAGES,
          [`${FAL_NANO_BANANA_MODEL}/edit`]: NANO_BANANA_LEGACY_EDIT_MAX_INPUT_IMAGES,
        },
        maxInputImagesByModelPrefix: {
          "openai/gpt-image-": GPT_IMAGE_EDIT_MAX_INPUT_IMAGES,
          [FAL_KREA_2_MODEL_PREFIX]: KREA_STYLE_REFERENCE_MAX_INPUT_IMAGES,
          [`${FAL_NANO_BANANA_MODEL}-`]: NANO_BANANA_EDIT_MAX_INPUT_IMAGES,
          [FAL_NANO_BANANA_2_LITE_MODEL]: NANO_BANANA_EDIT_MAX_INPUT_IMAGES,
          [FAL_GROK_IMAGINE_MODEL]: GROK_IMAGINE_EDIT_MAX_INPUT_IMAGES,
        },
        supportsSize: true,
        supportsAspectRatio: true,
        supportsResolution: true,
        supportsGeometryByModel: {
          [DEFAULT_FAL_IMAGE_MODEL]: false,
          [`${DEFAULT_FAL_IMAGE_MODEL}/${DEFAULT_FAL_EDIT_SUBPATH}`]: false,
        },
      },
      geometry: {
        sizes: [...FAL_SUPPORTED_SIZES],
        sizesByModel: {
          ...mapGptImage25Models(() => []),
          ...Object.fromEntries(
            FAL_NANO_BANANA_2_MODELS.map<[string, string[]]>((model) => [model, []]),
          ),
          [FAL_KREA_2_MEDIUM_MODEL]: [],
          [FAL_KREA_2_LARGE_MODEL]: [],
        },
        aspectRatios: [...FAL_SUPPORTED_ASPECT_RATIOS],
        aspectRatiosByModel: Object.fromEntries(
          [
            FAL_NANO_BANANA_MODEL,
            `${FAL_NANO_BANANA_MODEL}/edit`,
            FAL_NANO_BANANA_2_LITE_MODEL,
            `${FAL_NANO_BANANA_2_LITE_MODEL}/edit`,
            FAL_GROK_IMAGINE_MODEL,
            `${FAL_GROK_IMAGINE_MODEL}/edit`,
            `${FAL_GROK_IMAGINE_MODEL}/quality`,
            `${FAL_GROK_IMAGINE_MODEL}/quality/edit`,
            FAL_KREA_2_MEDIUM_MODEL,
            FAL_KREA_2_LARGE_MODEL,
            ...FAL_NANO_BANANA_2_MODELS,
            ...FAL_GPT_IMAGE_25_MODELS,
          ].flatMap((model) => {
            const aspectRatios = resolveFalImageModelSchema(model).aspectRatios;
            return aspectRatios ? [[model, [...aspectRatios]] as const] : [];
          }),
        ),
        resolutions: ["1K", "2K", "4K"],
        resolutionsByModel: {
          ...mapGptImage25Models(() => []),
          [FAL_KREA_2_MEDIUM_MODEL]: [],
          [FAL_KREA_2_LARGE_MODEL]: [],
          [FAL_NANO_BANANA_MODEL]: [],
          [`${FAL_NANO_BANANA_MODEL}/edit`]: [],
          [FAL_NANO_BANANA_2_LITE_MODEL]: [],
          [`${FAL_NANO_BANANA_2_LITE_MODEL}/edit`]: [],
          [FAL_GROK_IMAGINE_MODEL]: [...GROK_IMAGINE_SUPPORTED_RESOLUTIONS],
          [`${FAL_GROK_IMAGINE_MODEL}/edit`]: [...GROK_IMAGINE_SUPPORTED_RESOLUTIONS],
          [`${FAL_GROK_IMAGINE_MODEL}/quality`]: [...GROK_IMAGINE_SUPPORTED_RESOLUTIONS],
          [`${FAL_GROK_IMAGINE_MODEL}/quality/edit`]: [...GROK_IMAGINE_SUPPORTED_RESOLUTIONS],
        },
      },
      output: {
        formats: [...FAL_OUTPUT_FORMATS],
        formatsByModel: {
          ...mapGptImage25Models(() => [...GPT_IMAGE_25_OUTPUT_FORMATS]),
          [FAL_KREA_2_MEDIUM_MODEL]: [],
          [FAL_KREA_2_LARGE_MODEL]: [],
        },
        qualitiesByModel: mapGptImage25Models(() => [...GPT_IMAGE_25_QUALITIES]),
        backgroundsByModel: mapGptImage25Models(() => [...GPT_IMAGE_25_BACKGROUNDS]),
      },
    },
    async generateImage(req) {
      const deadline = createProviderOperationDeadline({
        timeoutMs: req.timeoutMs,
        label: "fal image generation",
      });
      const inputImageCount = req.inputImages?.length ?? 0;
      const hasInputImages = inputImageCount > 0;
      const requestedModel = req.model?.trim() || DEFAULT_FAL_IMAGE_MODEL;
      const isFluxEdit =
        requestedModel === `${DEFAULT_FAL_IMAGE_MODEL}/${DEFAULT_FAL_EDIT_SUBPATH}` ||
        (requestedModel === DEFAULT_FAL_IMAGE_MODEL && hasInputImages);
      if (
        isFluxEdit &&
        (req.size !== undefined || req.aspectRatio !== undefined || req.resolution !== undefined)
      ) {
        throw new Error(
          "fal FLUX dev edit does not support size, aspectRatio, or resolution overrides",
        );
      }
      const schema = resolveFalImageModelSchema(requestedModel);
      const isGptImage25 = isFalGptImage25Model(requestedModel);
      if (isGptImage25 && req.resolution) {
        throw new Error(
          "fal GPT Image 2.5 does not support resolution overrides; use size instead",
        );
      }
      if (isGptImage25 && req.size && req.size !== "auto" && !parseSize(req.size)) {
        throw new Error("fal GPT Image 2.5 size must be WIDTHxHEIGHT or auto");
      }
      const isNanoBanana2 = FAL_NANO_BANANA_2_MODELS.includes(requestedModel);
      let imageSize: FalImageSize | undefined;
      if (isNanoBanana2) {
        imageSize = parseSize(req.size, /^(\d+)\s*x\s*(\d+)$/iu) ?? undefined;
      } else if (isGptImage25 && req.size === "auto") {
        imageSize = "auto";
      } else if (isGptImage25 && req.aspectRatio && !req.size) {
        const { width, height } = aspectRatioToDimensions(req.aspectRatio, 1536);
        imageSize = { width: Math.round(width / 16) * 16, height: Math.round(height / 16) * 16 };
      } else {
        imageSize = resolveFalImageSize(req, hasInputImages);
      }
      if (isGptImage25) {
        validateFalGptImage25Size(imageSize);
      }
      const model = ensureFalModelPath(requestedModel, hasInputImages, schema);

      if (hasInputImages && inputImageCount > schema.maxInputImages) {
        const limit = schema.maxInputImages === 1 ? "one" : String(schema.maxInputImages);
        const noun =
          schema.maxInputImages === 1 ? schema.referenceLimitNoun : `${schema.referenceLimitNoun}s`;
        throw new Error(
          `${schema.referenceLimitLabel} supports at most ${limit} ${noun} (requested ${inputImageCount})`,
        );
      }

      if (hasInputImages && schema.referenceImages === "image_url" && req.aspectRatio) {
        throw new Error("fal flux image edit endpoint does not support aspectRatio overrides");
      }
      if (!schema.supportsCount && (req.count ?? 1) > 1) {
        throw new Error(`fal ${requestedModel} supports one output image per request`);
      }
      if (!schema.supportsOutputFormat && req.outputFormat) {
        throw new Error(`fal ${requestedModel} does not support outputFormat overrides`);
      }
      const { baseUrl, headers, dispatcherPolicy } = await resolveFalHttpRequestConfig({
        req,
        capability: "image",
      });
      const maxImageBytes = resolveGeneratedImageDownloadMaxBytes(req.cfg);
      const requestBody: Record<string, unknown> = {
        prompt: req.prompt,
        ...(schema.supportsCount ? { num_images: req.count ?? 1 } : {}),
        ...(schema.supportsOutputFormat
          ? { output_format: req.outputFormat ?? DEFAULT_OUTPUT_FORMAT }
          : {}),
        ...(isGptImage25 && req.quality ? { quality: req.quality } : {}),
        ...(isGptImage25 && req.background ? { background: req.background } : {}),
      };
      if (schema.referenceImages === "image_style_references") {
        const falOptions = isRecord(req.providerOptions?.fal) ? req.providerOptions.fal : undefined;
        const normalized = normalizeLowercaseStringOrEmpty(falOptions?.creativity);
        requestBody.creativity = KREA_CREATIVITY_LEVELS.some((level) => level === normalized)
          ? normalized
          : "medium";
      }
      let sizeHintRatio: string | undefined;
      if (schema.geometry === "native_aspect_ratio") {
        if (req.resolution && schema.referenceImages === "image_style_references") {
          throw new Error("fal Krea 2 supports aspectRatio but not resolution overrides");
        }
        let nativeAspectRatio = req.aspectRatio?.trim();
        const allowedAspectRatios = schema.aspectRatios;
        const sizeForAspectRatio = req.size ? imageSize : undefined;
        if (nativeAspectRatio) {
          if (allowedAspectRatios && !allowedAspectRatios.includes(nativeAspectRatio)) {
            throw new Error(
              `${schema.referenceLimitLabel} supports aspectRatio values: ${allowedAspectRatios.join(", ")}`,
            );
          }
        } else if (
          allowedAspectRatios &&
          sizeForAspectRatio &&
          typeof sizeForAspectRatio !== "string"
        ) {
          const targetRatio = sizeForAspectRatio.width / sizeForAspectRatio.height;
          nativeAspectRatio = allowedAspectRatios.reduce<string | undefined>((best, candidate) => {
            if (!best) {
              return candidate;
            }
            return aspectRatioScore(candidate, targetRatio) < aspectRatioScore(best, targetRatio)
              ? candidate
              : best;
          }, undefined);
        }
        if (nativeAspectRatio) {
          requestBody.aspect_ratio = nativeAspectRatio;
          if (isNanoBanana2 && sizeForAspectRatio) {
            sizeHintRatio = nativeAspectRatio;
          }
        }
        if (req.resolution && schema.referenceImages === "image_urls") {
          const allowedResolutions = schema.resolutions;
          if (allowedResolutions === undefined) {
            requestBody.resolution = req.resolution;
          } else if (allowedResolutions.length === 0) {
            throw new Error(`${schema.referenceLimitLabel} does not support resolution overrides`);
          } else if (!allowedResolutions.includes(req.resolution)) {
            throw new Error(
              `${schema.referenceLimitLabel} supports resolution values: ${allowedResolutions.join(", ")}`,
            );
          } else {
            requestBody.resolution =
              schema.resolutionCase === "lower" ? req.resolution.toLowerCase() : req.resolution;
          }
        }
      } else if (!isFluxEdit && imageSize !== undefined) {
        requestBody.image_size = imageSize;
      }

      if (hasInputImages) {
        const encoded = (req.inputImages ?? []).map(toImageDataUrl);
        if (schema.referenceImages === "image_urls") {
          requestBody.image_urls = encoded;
        } else if (schema.referenceImages === "image_style_references") {
          requestBody.image_style_references = encoded.map((imageUrl) => ({
            image_url: imageUrl,
          }));
        } else {
          requestBody.image_url = encoded[0];
        }
      }
      const { response, release } = await fetchWithSsrFGuard({
        url: `${baseUrl}/${model}`,
        signal: req.signal,
        init: {
          method: "POST",
          headers,
          body: JSON.stringify(requestBody),
        },
        timeoutMs:
          deadline.timeoutMs === undefined
            ? undefined
            : resolveProviderOperationTimeoutMs({
                deadline,
                defaultTimeoutMs: deadline.timeoutMs,
              }),
        dispatcherPolicy,
        auditContext: "fal-image-generate",
      });
      try {
        await assertOkOrThrowHttpError(response, "fal image generation failed");

        const payload = parseFalImageGenerationResponse(
          await readProviderJsonResponse(response, "fal.image-generation"),
        );
        const images: GeneratedImageAsset[] = [];
        for (const entry of payload.images) {
          const url = normalizeOptionalString(entry.url);
          if (!url) {
            throw new Error(FAL_IMAGE_MALFORMED_RESPONSE);
          }
          const { response: download, release: releaseDownload } = await fetchWithSsrFGuard({
            url,
            signal: req.signal,
            timeoutMs: resolveProviderOperationTimeoutMs({
              deadline,
              defaultTimeoutMs: deadline.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
            }),
            auditContext: "fal-image-download",
          });
          try {
            await assertOkOrThrowProviderError(download, "fal image download failed");
            const buffer = await readProviderBinaryResponse(
              download,
              "fal generated image download",
              "image",
              {
                maxBytes: maxImageBytes,
                chunkTimeoutMs: 0,
                onOverflow: ({ maxBytes }) =>
                  new Error(`fal generated image download exceeds ${maxBytes} bytes`),
              },
            );
            const mimeType = resolveFalImageMimeType(
              buffer,
              download.headers.get("content-type"),
              entry.content_type,
            );
            images.push({
              buffer,
              mimeType,
              fileName: `image-${images.length + 1}.${imageFileExtensionForMimeType(mimeType)}`,
            });
          } finally {
            await releaseDownload();
          }
        }

        if (images.length === 0) {
          throw new Error("fal image generation response missing image data");
        }

        return {
          images,
          model,
          metadata:
            payload.prompt || sizeHintRatio
              ? {
                  ...(payload.prompt ? { prompt: payload.prompt } : {}),
                  ...(sizeHintRatio
                    ? {
                        requestedSize: req.size,
                        normalizedAspectRatio: sizeHintRatio,
                        ...(req.aspectRatio ? {} : { aspectRatioDerivedFromSize: true }),
                      }
                    : {}),
                }
              : undefined,
        };
      } finally {
        await release();
      }
    },
  };
}
