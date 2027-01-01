import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  findCapabilityProviderById,
  type CapabilityModelRef,
} from "../../packages/media-generation-core/src/capability-model-ref.js";
import { parseGenerationModelRef } from "../../packages/media-generation-core/src/model-ref.js";
import {
  buildMediaGenerationNormalizationMetadata,
  resolveMediaGeometryOverrides,
} from "../../packages/media-generation-core/src/normalization.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { resolveNativeModelPrimary } from "../agents/agent-scope-config.js";
import { resolveDefaultModelForAgent } from "../agents/model-selection-config.js";
import { resolveConfiguredModelFallbacks } from "../agents/model-selection-resolve.js";
import { resolveAgentModelTimeoutMsValue } from "../config/model-input.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  getImageGenerationProvider,
  listImageGenerationProviders,
  withImageGenerationProviders,
} from "../media-generation/registry.js";
import {
  resolveCapabilityModelCandidatesAsync,
  resolveMediaProviderRequestTimeoutMs,
  resolveReferenceImageCapabilityError,
  runMediaGenerationCandidates,
} from "../media-generation/runtime-shared.js";
import { createCapabilityProviderLookup } from "../plugins/provider-registry-shared.js";
import { getProviderEnvVarsCore } from "../secrets/provider-env-vars.js";
import type { ImageGenerationProvider } from "./provider-types.js";
import type { GenerateImageParams, GenerateImageRuntimeResult } from "./runtime-types.js";
import type { ImageGenerationIgnoredOverride, ImageGenerationResult } from "./types.js";

const log = createSubsystemLogger("image-generation");

function getOwnModelEntry<T>(
  model: string | undefined,
  record?: Readonly<Record<string, T>>,
): T | undefined {
  const key = model?.trim();
  return key && record && Object.hasOwn(record, key) ? record[key] : undefined;
}

export function resolveImageGenerationModelCapabilities(
  provider: ImageGenerationProvider,
  model?: string,
) {
  return getOwnModelEntry(model, provider.capabilitiesByModel) ?? provider.capabilities;
}

function resolveImageGenerationReferenceImageError(
  candidate: CapabilityModelRef,
  capabilities: ImageGenerationProvider["capabilities"],
  inputImageCount: number,
) {
  const key = candidate.model.trim();
  let prefixLimit: number | undefined;
  let prefixLength = -1;
  if (key) {
    for (const [prefix, limit] of Object.entries(
      capabilities.edit.maxInputImagesByModelPrefix ?? {},
    )) {
      if (prefix.length > prefixLength && key.startsWith(prefix)) {
        prefixLimit = limit;
        prefixLength = prefix.length;
      }
    }
  }
  const maxInputImages =
    getOwnModelEntry(key, capabilities.edit.maxInputImagesByModel) ??
    prefixLimit ??
    capabilities.edit.maxInputImages;
  return resolveReferenceImageCapabilityError({
    candidateRef: `${candidate.provider}/${candidate.model}`,
    inputImageCount,
    edit: { enabled: capabilities.edit.enabled, maxInputImages },
  });
}

function resolveImageGenerationModelResolutionSupport(params: {
  capabilities: ImageGenerationProvider["capabilities"] | undefined;
  model?: string;
  inputImageCount: number;
}) {
  const mode =
    params.inputImageCount > 0 ? params.capabilities?.edit : params.capabilities?.generate;
  const supportsGeometry = getOwnModelEntry(params.model, mode?.supportsGeometryByModel);
  const modelResolutions = getOwnModelEntry(
    params.model,
    params.capabilities?.geometry?.resolutionsByModel,
  );
  const resolutions = modelResolutions ?? params.capabilities?.geometry?.resolutions;
  const supportsResolution =
    supportsGeometry !== false &&
    (params.capabilities === undefined || mode?.supportsResolution === true) &&
    resolutions?.length !== 0;
  return { supportsGeometry, resolutions, supportsResolution };
}

export async function resolveImageGenerationInferredResolutionSupport(
  params: Pick<
    GenerateImageParams,
    "cfg" | "agentDir" | "modelOverride" | "autoProviderFallback"
  > & {
    providers: readonly ImageGenerationProvider[];
    operatorAuthority?: AdmittedRunOperatorAuthority;
    inputImageCount: number;
    aspectRatio?: string;
    fallbackCapabilities?: ImageGenerationProvider["capabilities"];
    fallbackModel?: string;
  },
): Promise<boolean> {
  const { cfg, agentDir, modelOverride, autoProviderFallback, providers, inputImageCount } = params;
  let candidates: CapabilityModelRef[];
  try {
    candidates = await resolveCapabilityModelCandidatesAsync({
      cfg,
      agentDir,
      modelOverride,
      autoProviderFallback,
      modelConfig: cfg.agents?.defaults?.mediaModels?.image,
      parseModelRef: parseGenerationModelRef,
      capability: "image",
      listProviders: () => [...providers],
    });
  } catch {
    candidates = [];
  }
  const policy = params.operatorAuthority?.modelPolicy;
  if (policy) {
    const configuredDefault = !normalizeOptionalString(modelOverride);
    candidates = candidates.filter((candidate) =>
      policy.allows({ ...candidate, configuredDefault }),
    );
  }
  for (const candidate of candidates) {
    const provider = findCapabilityProviderById({
      providers,
      providerId: candidate.provider,
      normalizeProviderId,
    });
    if (!provider) {
      continue;
    }
    const model = candidate.model.trim();
    const capabilities = resolveImageGenerationModelCapabilities(provider, model);
    if (resolveImageGenerationReferenceImageError(candidate, capabilities, inputImageCount)) {
      continue;
    }
    const support = resolveImageGenerationModelResolutionSupport({
      capabilities,
      model,
      inputImageCount,
    });
    if (support.supportsGeometry === false && params.aspectRatio !== undefined) {
      continue;
    }
    return support.supportsResolution;
  }
  return resolveImageGenerationModelResolutionSupport({
    capabilities: params.fallbackCapabilities,
    model: params.fallbackModel,
    inputImageCount,
  }).supportsResolution;
}

type ImageGenerationRuntimeDeps = {
  getProvider?: typeof getImageGenerationProvider;
  listProviders?: typeof listImageGenerationProviders;
  getProviderEnvVars?: typeof getProviderEnvVarsCore;
  log?: Pick<typeof log, "warn">;
  operatorAuthority?: AdmittedRunOperatorAuthority;
};

export type { GenerateImageParams, GenerateImageRuntimeResult } from "./runtime-types.js";

export function listRuntimeImageGenerationProviders(
  params?: { config?: OpenClawConfig },
  deps: ImageGenerationRuntimeDeps = {},
) {
  return (deps.listProviders ?? listImageGenerationProviders)(params?.config);
}

export async function generateImage(
  params: GenerateImageParams,
  deps: ImageGenerationRuntimeDeps = {},
): Promise<GenerateImageRuntimeResult> {
  if (deps.getProvider && deps.listProviders) {
    return runImageGeneration(params, deps);
  }
  return withImageGenerationProviders(params.cfg, (providers) => {
    const lookup = createCapabilityProviderLookup(providers);
    return runImageGeneration(params, {
      ...deps,
      getProvider: deps.getProvider ?? lookup.getProvider,
      listProviders: deps.listProviders ?? lookup.listProviders,
    });
  });
}

async function runImageGeneration(
  params: GenerateImageParams,
  deps: ImageGenerationRuntimeDeps,
): Promise<GenerateImageRuntimeResult> {
  const getProvider = deps.getProvider ?? getImageGenerationProvider;
  const listProviders = deps.listProviders ?? listImageGenerationProviders;
  const logger = deps.log ?? log;
  const requestedTimeoutMs =
    params.timeoutMs ??
    resolveAgentModelTimeoutMsValue(params.cfg.agents?.defaults?.mediaModels?.image);

  return runMediaGenerationCandidates({
    request: params,
    listProviders,
    getProviderEnvVars: deps.getProviderEnvVars,
    capability: "image",
    getProvider: (providerId) => getProvider(providerId, params.cfg),
    operatorAuthority: deps.operatorAuthority,
    onFailure: (attempt) => {
      logger.warn(
        `image-generation candidate failed: ${attempt.provider}/${attempt.model}: ${attempt.error}`,
      );
    },
    prepareCandidate(candidate, provider) {
      const inputImageCount = params.inputImages?.length ?? 0;
      const model = candidate.model.trim();
      const capabilities = resolveImageGenerationModelCapabilities(provider, model);
      const referenceImageError = resolveImageGenerationReferenceImageError(
        candidate,
        capabilities,
        inputImageCount,
      );
      if (referenceImageError) {
        logger.warn(`image-generation candidate skipped: ${referenceImageError}`);
        return referenceImageError;
      }

      return async (attempts): Promise<GenerateImageRuntimeResult> => {
        const timeoutMs = resolveMediaProviderRequestTimeoutMs({
          timeoutMs: requestedTimeoutMs,
          providerDefaultTimeoutMs: provider.defaultTimeoutMs,
        });
        const geometry = capabilities.geometry;
        const { supportsGeometry, resolutions, supportsResolution } =
          resolveImageGenerationModelResolutionSupport({ capabilities, model, inputImageCount });
        const modeCapabilities = params.inputImages?.length
          ? capabilities.edit
          : capabilities.generate;
        if (
          supportsGeometry === false &&
          (params.size !== undefined ||
            params.aspectRatio !== undefined ||
            params.resolution !== undefined)
        ) {
          throw new Error(
            `${candidate.model} does not support size, aspectRatio, or resolution overrides.`,
          );
        }
        const inferredResolution = supportsResolution ? params.inferredResolution : undefined;
        const sanitized = resolveMediaGeometryOverrides({
          size: params.size,
          aspectRatio: params.aspectRatio,
          resolution: params.resolution ?? inferredResolution,
          capabilities: {
            ...modeCapabilities,
            supportsResolution: modeCapabilities.supportsResolution && supportsResolution,
            sizes: getOwnModelEntry(model, geometry?.sizesByModel) ?? geometry?.sizes,
            aspectRatios:
              getOwnModelEntry(model, geometry?.aspectRatiosByModel) ?? geometry?.aspectRatios,
            resolutions,
          },
          fallbackSizes: geometry?.sizes,
        });
        const ignoredOverrides: ImageGenerationIgnoredOverride[] = sanitized.ignoredOverrides;
        let { quality, outputFormat, background } = params;
        const output = capabilities.output;
        const qualities = getOwnModelEntry(model, output?.qualitiesByModel) ?? output?.qualities;
        const formats = getOwnModelEntry(model, output?.formatsByModel) ?? output?.formats;
        const backgrounds =
          getOwnModelEntry(model, output?.backgroundsByModel) ?? output?.backgrounds;
        if (quality && !(qualities ?? []).includes(quality)) {
          ignoredOverrides.push({ key: "quality", value: quality });
          quality = undefined;
        }
        if (outputFormat && !(formats ?? []).includes(outputFormat)) {
          ignoredOverrides.push({ key: "outputFormat", value: outputFormat });
          outputFormat = undefined;
        }
        if (background && !(backgrounds ?? []).includes(background)) {
          ignoredOverrides.push({ key: "background", value: background });
          background = undefined;
        }
        const primary = params.agentId
          ? resolveNativeModelPrimary(params.cfg, params.agentId)
          : undefined;
        const defaultModel =
          params.agentId && !primary ? resolveDefaultModelForAgent(params) : undefined;
        const result: ImageGenerationResult = await provider.generateImage({
          provider: candidate.provider,
          model: candidate.model,
          prompt: params.prompt,
          cfg: params.cfg,
          agent: params.agentId
            ? {
                id: params.agentId,
                primary:
                  primary ??
                  (defaultModel ? `${defaultModel.provider}/${defaultModel.model}` : undefined),
                fallbacks: resolveConfiguredModelFallbacks(params),
              }
            : undefined,
          agentDir: params.agentDir,
          authStore: params.authStore,
          signal: params.signal,
          count: params.count,
          size: sanitized.size,
          aspectRatio: sanitized.aspectRatio,
          resolution: sanitized.resolution,
          quality,
          outputFormat,
          background,
          inputImages: params.inputImages,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          providerOptions: params.providerOptions,
          ssrfPolicy: params.ssrfPolicy,
        });
        if (!Array.isArray(result.images) || result.images.length === 0) {
          throw new Error("Image generation provider returned no images.");
        }
        const emptyImageIndex = result.images.findIndex((image) => image.buffer.byteLength === 0);
        if (emptyImageIndex >= 0) {
          throw new Error(
            `Image generation provider returned an empty image buffer at index ${emptyImageIndex}.`,
          );
        }
        const providerAspectRatio = result.metadata?.normalizedAspectRatio;
        if (
          sanitized.size &&
          result.metadata?.requestedSize === sanitized.size &&
          typeof providerAspectRatio === "string" &&
          (result.metadata?.aspectRatioDerivedFromSize === true ||
            providerAspectRatio === sanitized.aspectRatio)
        ) {
          if (!sanitized.aspectRatio) {
            sanitized.normalization.aspectRatio = {
              applied: providerAspectRatio,
              derivedFrom: "size",
            };
          }
          delete sanitized.normalization.size;
          sanitized.size = undefined;
        }
        const providerSize = result.metadata?.normalizedSize;
        if (
          sanitized.size &&
          result.metadata?.requestedSize === sanitized.size &&
          typeof providerSize === "string"
        ) {
          sanitized.normalization.size = {
            ...(sanitized.normalization.size ?? { requested: sanitized.size }),
            applied: providerSize,
          };
        }
        const normalization = Object.keys(sanitized.normalization).length
          ? sanitized.normalization
          : undefined;
        const sentSize = normalization?.size?.applied ?? sanitized.size;
        if (params.size && sentSize && /^\d+x\d+$/.test(sentSize)) {
          const { getImageMetadata } = await import("../media/media-services.js");
          for (const image of result.images) {
            const dimensions = await getImageMetadata(image.buffer).catch(() => null);
            if (dimensions && `${dimensions.width}x${dimensions.height}` !== sentSize) {
              ignoredOverrides.push({ key: "size", value: params.size });
              break;
            }
          }
        }
        return {
          images: result.images,
          provider: candidate.provider,
          model: result.model ?? candidate.model,
          attempts,
          ...(sanitized.resolution ? { appliedResolution: sanitized.resolution } : {}),
          normalization,
          metadata: {
            ...result.metadata,
            ...buildMediaGenerationNormalizationMetadata({
              normalization,
              requestedSizeForDerivedAspectRatio: params.size,
            }),
          },
          ignoredOverrides,
        };
      };
    },
  });
}
