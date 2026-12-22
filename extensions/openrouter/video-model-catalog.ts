import { normalizeOptionalTrimmedStringRecord } from "openclaw/plugin-sdk/collection-input-runtime";
import type {
  UnifiedModelCatalogEntry,
  UnifiedModelCatalogProviderContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { resolveApiKeyForProvider } from "openclaw/plugin-sdk/provider-auth-runtime";
import { getCachedLiveCatalogValue } from "openclaw/plugin-sdk/provider-catalog-shared";
import {
  assertOkOrThrowHttpError,
  readProviderJsonArrayFieldResponse,
  resolveProviderHttpRequestConfig,
  sanitizeConfiguredModelProviderRequest,
} from "openclaw/plugin-sdk/provider-http";
import {
  asOptionalRecord,
  isRecord,
  normalizeOptionalString,
  normalizeTrimmedStringList,
  normalizeUniqueTrimmedStringList,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import type {
  VideoGenerationModelCapabilitiesContext,
  VideoGenerationProviderCapabilities,
  VideoGenerationResolution,
} from "openclaw/plugin-sdk/video-generation";
import { OPENROUTER_BASE_URL } from "./provider-catalog.js";
import { fetchOpenRouterVideoGet } from "./video-http.js";

const DEFAULT_HTTP_TIMEOUT_MS = 60_000;

type OpenRouterVideoModelCatalogCapabilities = VideoGenerationProviderCapabilities & {
  allowedPassthroughParameters?: readonly string[];
  canonicalSlug?: string;
  created?: number;
  description?: string;
  pricingSkus?: Readonly<Record<string, string>>;
};

type OpenRouterVideoRequestConfig = Parameters<typeof sanitizeConfiguredModelProviderRequest>[0];

function normalizeNumberArray(value: unknown): number[] {
  // OpenRouter reports "any duration" as -1 for some models; the runtime resolver drops
  // non-positive values, so the catalog must not carry them either.
  return Array.isArray(value)
    ? value.filter(
        (entry): entry is number =>
          typeof entry === "number" && Number.isFinite(entry) && entry > 0,
      )
    : [];
}

function normalizeResolutionArray(value: unknown): VideoGenerationResolution[] {
  return normalizeTrimmedStringList(value).map(
    (entry) => entry.toUpperCase() as VideoGenerationResolution,
  );
}

function normalizeFrameImageRoles(value: unknown): Array<"first_frame" | "last_frame"> {
  return normalizeUniqueTrimmedStringList(value).filter(
    (entry) => entry === "first_frame" || entry === "last_frame",
  );
}

function buildOpenRouterVideoModelCapabilities(
  model: Record<string, unknown>,
  inputImageRoles: VideoGenerationModelCapabilitiesContext["inputImageRoles"] = [],
): OpenRouterVideoModelCatalogCapabilities {
  const aspectRatios = normalizeTrimmedStringList(model.supported_aspect_ratios);
  const durations = normalizeNumberArray(model.supported_durations);
  const frameImages = normalizeFrameImageRoles(model.supported_frame_images);
  const referencesOnly = inputImageRoles.every(
    (role) => normalizeOptionalString(role)?.toLowerCase() === "reference_image",
  );
  const maxInputImages = referencesOnly
    ? Math.max(frameImages.length, inputImageRoles.length)
    : frameImages.length;
  const resolutions = normalizeResolutionArray(model.supported_resolutions);
  const sizes = normalizeTrimmedStringList(model.supported_sizes);
  const allowedPassthroughParameters = normalizeTrimmedStringList(
    model.allowed_passthrough_parameters,
  );
  const supportsAudio =
    typeof model.generate_audio === "boolean" ? model.generate_audio : undefined;
  const modeCapabilities: NonNullable<VideoGenerationProviderCapabilities["generate"]> = {
    maxVideos: 1,
    ...(durations.length > 0 ? { supportedDurationSeconds: durations } : {}),
    ...(aspectRatios.length > 0
      ? {
          supportsAspectRatio: true,
          aspectRatios,
        }
      : {}),
    ...(resolutions.length > 0
      ? {
          supportsResolution: true,
          resolutions,
        }
      : {}),
    ...(sizes.length > 0
      ? {
          supportsSize: true,
          sizes,
        }
      : {}),
    ...(supportsAudio === undefined ? {} : { supportsAudio }),
  };
  const capabilities: OpenRouterVideoModelCatalogCapabilities = {
    providerOptions: {
      callback_url: "string",
      seed: "number",
    },
    generate: modeCapabilities,
    imageToVideo: {
      enabled:
        frameImages.length > 0 &&
        inputImageRoles.every((input) => {
          const role = normalizeOptionalString(input)?.toLowerCase();
          return !role || role === "reference_image" || frameImages.some((frame) => frame === role);
        }),
      ...modeCapabilities,
      ...(frameImages.length > 0 ? { maxInputImages } : {}),
    },
    videoToVideo: {
      enabled: false,
    },
  };
  const canonicalSlug = normalizeOptionalString(model.canonical_slug);
  if (canonicalSlug) {
    capabilities.canonicalSlug = canonicalSlug;
  }
  const description = normalizeOptionalString(model.description);
  if (description) {
    capabilities.description = description;
  }
  if (typeof model.created === "number" && Number.isFinite(model.created)) {
    capabilities.created = model.created;
  }
  const pricingRecord = asOptionalRecord(model.pricing_skus);
  const pricingSkus = pricingRecord
    ? normalizeOptionalTrimmedStringRecord(pricingRecord)
    : undefined;
  if (pricingSkus) {
    capabilities.pricingSkus = pricingSkus;
  }
  if (allowedPassthroughParameters.length > 0) {
    capabilities.allowedPassthroughParameters = allowedPassthroughParameters;
  }
  return capabilities;
}

async function fetchOpenRouterVideoModels(params: {
  baseUrl: string | undefined;
  apiKey: string;
  request: OpenRouterVideoRequestConfig;
  timeoutMs: number;
}): Promise<unknown[]> {
  const request = sanitizeConfiguredModelProviderRequest(params.request);
  const { baseUrl, allowPrivateNetwork, headers, dispatcherPolicy } =
    resolveProviderHttpRequestConfig({
      provider: "openrouter",
      capability: "video",
      baseUrl: params.baseUrl,
      defaultBaseUrl: OPENROUTER_BASE_URL,
      defaultHeaders: { Authorization: `Bearer ${params.apiKey}` },
      request,
    });
  return await getCachedLiveCatalogValue({
    // Reordered equivalent policies may refetch; distinct auth/network policies stay isolated.
    keyParts: ["openrouter", "video-models", baseUrl, params.apiKey, request ?? null],
    load: async () => {
      const { response, release } = await fetchOpenRouterVideoGet({
        url: "videos/models",
        baseUrl,
        headers,
        timeoutMs: params.timeoutMs,
        allowPrivateNetwork,
        dispatcherPolicy,
        auditContext: "openrouter-video-models",
      });
      try {
        await assertOkOrThrowHttpError(response, "OpenRouter video models request failed");
        return await readProviderJsonArrayFieldResponse(
          response,
          "OpenRouter video models request failed",
          "data",
        );
      } finally {
        await release();
      }
    },
  });
}

export async function listOpenRouterVideoModelCatalog(
  ctx: UnifiedModelCatalogProviderContext,
): Promise<Array<UnifiedModelCatalogEntry<OpenRouterVideoModelCatalogCapabilities>> | null> {
  const { discoveryApiKey: apiKey } = ctx.resolveProviderApiKey("openrouter");
  if (!apiKey) {
    return null;
  }
  const payload = await fetchOpenRouterVideoModels({
    baseUrl: ctx.config.models?.providers?.openrouter?.baseUrl,
    apiKey,
    request: ctx.config.models?.providers?.openrouter?.request,
    timeoutMs: ctx.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
  });
  const entries: Array<UnifiedModelCatalogEntry<OpenRouterVideoModelCatalogCapabilities>> = [];
  const seen = new Set<string>();
  for (const model of payload) {
    if (!isRecord(model)) {
      continue;
    }
    const id = normalizeOptionalString(model.id);
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const entry: UnifiedModelCatalogEntry<OpenRouterVideoModelCatalogCapabilities> = {
      kind: "video_generation",
      provider: "openrouter",
      model: id,
      source: "live",
      capabilities: buildOpenRouterVideoModelCapabilities(model),
    };
    const name = normalizeOptionalString(model.name);
    if (name) {
      entry.label = name;
    }
    entries.push(entry);
  }
  return entries;
}

export async function resolveOpenRouterVideoModelCapabilities(
  ctx: VideoGenerationModelCapabilitiesContext,
): Promise<VideoGenerationProviderCapabilities | undefined> {
  const auth = await resolveApiKeyForProvider({
    provider: "openrouter",
    cfg: ctx.cfg,
    agentDir: ctx.agentDir,
    store: ctx.authStore,
  });
  if (!auth.apiKey) {
    return undefined;
  }
  const payload = await fetchOpenRouterVideoModels({
    baseUrl: ctx.cfg?.models?.providers?.openrouter?.baseUrl,
    apiKey: auth.apiKey,
    request: ctx.cfg?.models?.providers?.openrouter?.request,
    timeoutMs: ctx.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
  });
  const model = payload.find(
    (row): row is Record<string, unknown> =>
      isRecord(row) && normalizeOptionalString(row.id) === ctx.model,
  );
  return model ? buildOpenRouterVideoModelCapabilities(model, ctx.inputImageRoles) : undefined;
}
