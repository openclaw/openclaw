import {
  generatedImageAssetFromBase64,
  resolveInlineImageJsonResponseMaxBytes,
  toImageDataUrl,
  type ImageGenerationOutputFormat,
  type ImageGenerationProvider,
  type ImageGenerationRequest,
} from "openclaw/plugin-sdk/image-generation";
import { resolveGeneratedImageDownloadMaxBytes } from "openclaw/plugin-sdk/media-generation-runtime";
import { isProviderApiKeyConfiguredAsync } from "openclaw/plugin-sdk/provider-auth";
import type { resolveApiKeyForProvider } from "openclaw/plugin-sdk/provider-auth-runtime";
import { postJsonResponse } from "openclaw/plugin-sdk/provider-http";
import { resolveMinimaxMediaRequestConfig } from "./media-provider-runtime.js";

const DEFAULT_MINIMAX_IMAGE_BASE_URL = "https://api.minimax.io";
const CN_MINIMAX_IMAGE_BASE_URL = "https://api.minimaxi.com";
const DEFAULT_MODEL = "image-01";
// H3 models use the Images API (/v1/images/*); image-01 keeps /v1/image_generation.
const H3_MODELS: readonly string[] = ["MiniMax-H3-Image", "MiniMax-H3-Image-Highspeed"];
const H3_RESOLUTIONS = ["1K", "2K", "4K"] as const;
const H3_OUTPUT_FORMATS: readonly ImageGenerationOutputFormat[] = ["png", "jpeg", "webp"];
const MINIMAX_MAX_IMAGE_RESULTS = 9;
const H3_MAX_IMAGE_RESULTS = 10;
const H3_MAX_INPUT_IMAGES = 16;
const H3_MAX_PROMPT_CODE_POINTS = 32_000;
const H3_MIN_PIXELS = 655_360;
const H3_MAX_PIXELS = 20_000_000;
const H3_MAX_ASPECT_RATIO_FACTOR = 3;
const H3_MAX_ASPECT_RATIO_TERM = 300;
const H3_DEFAULT_RESOLUTION = "4K";
const H3_RESOLUTION_PIXELS: Record<(typeof H3_RESOLUTIONS)[number], number> = {
  "1K": 1024 * 1024,
  "2K": 2048 * 2048,
  "4K": 4096 * 4096,
};
const H3_MAX_B64_AGGREGATE_PIXELS_PNG = 20_000_000;
const H3_MAX_B64_AGGREGATE_PIXELS_LOSSY = 80_000_000;
// A single 4K H3 request can take minutes; MiniMax documents a 600s client timeout.
const H3_TIMEOUT_MS = 610_000;
const MINIMAX_SUPPORTED_ASPECT_RATIOS = [
  "1:1",
  "16:9",
  "4:3",
  "3:2",
  "2:3",
  "3:4",
  "9:16",
  "21:9",
] as const;

const H3_CAPABILITIES: ImageGenerationProvider["capabilities"] = {
  generate: {
    maxCount: H3_MAX_IMAGE_RESULTS,
    supportsSize: true,
    supportsAspectRatio: true,
    supportsResolution: true,
  },
  edit: {
    enabled: true,
    maxCount: H3_MAX_IMAGE_RESULTS,
    maxInputImages: H3_MAX_INPUT_IMAGES,
    supportsSize: true,
    supportsAspectRatio: true,
    supportsResolution: true,
  },
  geometry: {
    // H3 accepts any integer X:Y aspect ratio from 1:3 to 3:1 (1..300).
    aspectRatios: [],
    resolutions: [...H3_RESOLUTIONS],
  },
  output: {
    formats: [...H3_OUTPUT_FORMATS],
  },
};

function parseH3ExplicitSize(size: string): { pixels: number } {
  const match = /^([1-9]\d*)x([1-9]\d*)$/u.exec(size);
  if (!match) {
    throw new Error(
      `MiniMax H3 image size must be "auto" or canonical WIDTHxHEIGHT integers (got "${size}").`,
    );
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  const pixels = width * height;
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    !Number.isSafeInteger(pixels) ||
    pixels < H3_MIN_PIXELS ||
    pixels > H3_MAX_PIXELS ||
    width > height * H3_MAX_ASPECT_RATIO_FACTOR ||
    height > width * H3_MAX_ASPECT_RATIO_FACTOR
  ) {
    throw new Error(
      `MiniMax H3 image size "${size}" must be between ${H3_MIN_PIXELS} and ${H3_MAX_PIXELS} pixels with aspect ratio between 1:${H3_MAX_ASPECT_RATIO_FACTOR} and ${H3_MAX_ASPECT_RATIO_FACTOR}:1.`,
    );
  }
  return { pixels };
}

function validateH3AspectRatio(aspectRatio: string): void {
  const match = /^([1-9]\d*):([1-9]\d*)$/u.exec(aspectRatio);
  if (!match) {
    throw new Error(
      `MiniMax H3 image aspectRatio must be "auto" or integer X:Y between 1:3 and 3:1 (got "${aspectRatio}").`,
    );
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (
    width > H3_MAX_ASPECT_RATIO_TERM ||
    height > H3_MAX_ASPECT_RATIO_TERM ||
    width > height * H3_MAX_ASPECT_RATIO_FACTOR ||
    height > width * H3_MAX_ASPECT_RATIO_FACTOR
  ) {
    throw new Error(
      `MiniMax H3 image aspectRatio "${aspectRatio}" must use integers 1..${H3_MAX_ASPECT_RATIO_TERM} within 1:${H3_MAX_ASPECT_RATIO_FACTOR}..${H3_MAX_ASPECT_RATIO_FACTOR}:1.`,
    );
  }
}

function buildH3ImageRequestBody(
  req: ImageGenerationRequest,
  model: string,
): Record<string, unknown> {
  const trimmedPrompt = req.prompt.trim();
  const promptCodePoints = Array.from(trimmedPrompt).length;
  if (promptCodePoints < 1 || promptCodePoints > H3_MAX_PROMPT_CODE_POINTS) {
    throw new Error(
      `MiniMax H3 image prompt must contain 1–${H3_MAX_PROMPT_CODE_POINTS} characters.`,
    );
  }

  const count = req.count ?? 1;
  if (!Number.isInteger(count) || count < 1 || count > H3_MAX_IMAGE_RESULTS) {
    throw new Error(`MiniMax H3 image count must be an integer from 1 to ${H3_MAX_IMAGE_RESULTS}.`);
  }

  const inputImages = req.inputImages ?? [];
  if (inputImages.length > H3_MAX_INPUT_IMAGES) {
    throw new Error(
      `MiniMax H3 image editing supports at most ${H3_MAX_INPUT_IMAGES} reference images.`,
    );
  }

  const outputFormat = req.outputFormat;
  if (outputFormat !== undefined && !H3_OUTPUT_FORMATS.includes(outputFormat)) {
    throw new Error(
      `MiniMax H3 image outputFormat must be one of ${H3_OUTPUT_FORMATS.join(", ")}.`,
    );
  }

  const size = req.size?.trim() || undefined;
  const aspectRatio = req.aspectRatio?.trim() || undefined;
  const resolution = req.resolution;
  const explicitSize = size && size !== "auto" ? parseH3ExplicitSize(size) : undefined;

  if (explicitSize) {
    if (aspectRatio !== undefined || resolution !== undefined) {
      throw new Error(
        'MiniMax H3 explicit WIDTHxHEIGHT size cannot be combined with aspectRatio or resolution (omit them or use size="auto").',
      );
    }
  } else {
    if (aspectRatio && aspectRatio !== "auto") {
      validateH3AspectRatio(aspectRatio);
    }
    if (resolution !== undefined && !H3_RESOLUTIONS.includes(resolution)) {
      throw new Error(`MiniMax H3 image resolution must be one of ${H3_RESOLUTIONS.join(", ")}.`);
    }
  }

  const effectiveOutputFormat = outputFormat ?? "jpeg";
  const pixelsPerImage = explicitSize
    ? explicitSize.pixels
    : H3_RESOLUTION_PIXELS[resolution ?? H3_DEFAULT_RESOLUTION];
  const maxAggregatePixels =
    effectiveOutputFormat === "png"
      ? H3_MAX_B64_AGGREGATE_PIXELS_PNG
      : H3_MAX_B64_AGGREGATE_PIXELS_LOSSY;
  if (count * pixelsPerImage > maxAggregatePixels) {
    throw new Error(
      `MiniMax H3 b64_json output exceeds ${maxAggregatePixels.toLocaleString("en-US")} aggregate pixels for ${effectiveOutputFormat} (${count} × ${pixelsPerImage.toLocaleString("en-US")} px).`,
    );
  }

  const body: Record<string, unknown> = {
    model,
    prompt: trimmedPrompt,
    response_format: "b64_json",
    n: count,
  };
  if (outputFormat) {
    body.output_format = outputFormat;
  }
  if (size) {
    body.size = size;
  }
  if (!explicitSize) {
    if (aspectRatio) {
      body.aspect_ratio = aspectRatio;
    }
    if (resolution) {
      body.area = resolution;
    }
  }
  if (inputImages.length) {
    body.images = inputImages.map((ref) => ({
      image_url: toImageDataUrl({ ...ref, defaultMimeType: "image/jpeg" }),
    }));
  }
  return body;
}

function buildLegacyImageRequestBody(
  req: ImageGenerationRequest,
  model: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    prompt: req.prompt,
    response_format: "base64",
    n: req.count ?? 1,
  };
  if (req.aspectRatio?.trim()) {
    body.aspect_ratio = req.aspectRatio.trim();
  }
  const firstRef = req.inputImages?.[0];
  if (firstRef) {
    body.subject_reference = [
      {
        type: "character",
        image_file: toImageDataUrl({ ...firstRef, defaultMimeType: "image/jpeg" }),
      },
    ];
  }
  return body;
}

function isMinimaxCnHost(value: string | undefined): boolean {
  const trimmed = value?.trim();
  if (!trimmed) {
    return false;
  }
  const candidate = /^[a-z][a-z\d+.-]*:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`;
  const hostname = URL.parse(candidate)?.hostname.toLowerCase();
  return hostname === "minimaxi.com" || (hostname?.endsWith(".minimaxi.com") ?? false);
}

function resolveMinimaxImageBaseUrl(
  cfg: Parameters<typeof resolveApiKeyForProvider>[0]["cfg"],
  providerId: string,
): string {
  // MiniMax image generation uses dedicated endpoints that are separate from
  // the text/chat API endpoints. First check MINIMAX_API_HOST env var,
  // then fall back to the provider's configured baseUrl to determine region.
  const apiHost = process.env.MINIMAX_API_HOST;
  if (isMinimaxCnHost(apiHost)) {
    return CN_MINIMAX_IMAGE_BASE_URL;
  }
  // CN onboarding stores region in provider config without requiring env var
  const providerBaseUrl = cfg?.models?.providers?.[providerId]?.baseUrl;
  if (isMinimaxCnHost(providerBaseUrl)) {
    return CN_MINIMAX_IMAGE_BASE_URL;
  }
  return DEFAULT_MINIMAX_IMAGE_BASE_URL;
}

export function buildMinimaxImageGenerationProvider(
  providerId = "minimax",
): ImageGenerationProvider {
  return {
    id: providerId,
    label: "MiniMax",
    defaultModel: DEFAULT_MODEL,
    models: [DEFAULT_MODEL, ...H3_MODELS],
    isConfiguredAsync: (ctx) => isProviderApiKeyConfiguredAsync({ provider: providerId, ...ctx }),
    capabilities: {
      generate: {
        maxCount: MINIMAX_MAX_IMAGE_RESULTS,
        supportsSize: false,
        supportsAspectRatio: true,
        supportsResolution: false,
      },
      edit: {
        enabled: true,
        maxCount: MINIMAX_MAX_IMAGE_RESULTS,
        maxInputImages: 1,
        supportsSize: false,
        supportsAspectRatio: true,
        supportsResolution: false,
      },
      geometry: {
        aspectRatios: [...MINIMAX_SUPPORTED_ASPECT_RATIOS],
        resolutions: [],
      },
    },
    capabilitiesByModel: Object.fromEntries(H3_MODELS.map((model) => [model, H3_CAPABILITIES])),
    async generateImage(req) {
      const model = req.model || DEFAULT_MODEL;
      const isH3 = H3_MODELS.includes(model);
      const body = isH3
        ? buildH3ImageRequestBody(req, model)
        : buildLegacyImageRequestBody(req, model);

      const baseUrl = resolveMinimaxImageBaseUrl(req.cfg, providerId);
      const {
        baseUrl: resolvedBaseUrl,
        allowPrivateNetwork,
        headers,
        dispatcherPolicy,
      } = await resolveMinimaxMediaRequestConfig({
        cfg: req.cfg,
        providerId,
        agentDir: req.agentDir,
        authStore: req.authStore,
        baseUrl,
        capability: "image",
      });

      const path = isH3
        ? req.inputImages?.length
          ? "/v1/images/edits"
          : "/v1/images/generations"
        : "/v1/image_generation";
      const data = await postJsonResponse<{
        data?:
          | { image_base64?: string[] }
          | Array<{ b64_json?: string; error?: { code?: string; message?: string } }>;
        metadata?: {
          success_count?: number;
          failed_count?: number;
        };
        id?: string;
        base_resp?: {
          status_code?: number;
          status_msg?: string;
        };
      }>({
        url: `${resolvedBaseUrl}${path}`,
        headers,
        body,
        signal: req.signal,
        timeoutMs: req.timeoutMs ?? (isH3 ? H3_TIMEOUT_MS : undefined),
        fetchFn: fetch,
        allowPrivateNetwork,
        ssrfPolicy: req.ssrfPolicy,
        dispatcherPolicy,
        errorLabel: "MiniMax image generation failed",
        responseLabel: "minimax.image-generation",
        readOptions: {
          maxBytes: resolveInlineImageJsonResponseMaxBytes(
            isH3 ? H3_MAX_IMAGE_RESULTS : MINIMAX_MAX_IMAGE_RESULTS,
            resolveGeneratedImageDownloadMaxBytes(req.cfg),
          ),
        },
      });

      const baseResp = data.base_resp;
      if (baseResp && typeof baseResp.status_code === "number" && baseResp.status_code !== 0) {
        const msg = baseResp.status_msg ?? "";
        throw new Error(`MiniMax image generation API error (${baseResp.status_code}): ${msg}`);
      }

      // H3 returns one entry per requested image; failed entries carry only `error`.
      const entries = Array.isArray(data.data)
        ? data.data
        : (data.data?.image_base64 ?? []).map((b64_json) => ({ b64_json, error: undefined }));
      const images = entries.flatMap((entry, index) => {
        if (!entry.b64_json) {
          return [];
        }
        const image = generatedImageAssetFromBase64({
          base64: entry.b64_json,
          index,
          sniffMimeType: true,
        });
        if (!image) {
          throw new Error("MiniMax image generation returned malformed image base64");
        }
        return [image];
      });

      if (images.length === 0) {
        const errors = entries.flatMap(({ error }) =>
          error ? [`${error.code}: ${error.message}`] : [],
        );
        const failedCount = data.metadata?.failed_count ?? 0;
        const reason =
          errors.join("; ") ||
          (failedCount > 0 ? `${failedCount} image(s) failed to generate` : "no images returned");
        throw new Error(`MiniMax image generation returned no images: ${reason}`);
      }

      return {
        images,
        model,
      };
    },
  };
}
