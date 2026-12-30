import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import {
  buildMediaGenerationNormalizationMetadata,
  resolveMediaGeometryOverrides,
} from "../../packages/media-generation-core/src/normalization.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { resolveAgentModelTimeoutMsValue } from "../config/model-input.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  getVideoGenerationProvider,
  listVideoGenerationProviders,
} from "../media-generation/registry.js";
import {
  resolveMediaProviderRequestTimeoutMs,
  runMediaGenerationCandidates,
} from "../media-generation/runtime-shared.js";
import { decodeInlineVideoUrl, isHostedVideoUrl } from "../media-generation/video-url.js";
import { resolveGeneratedMediaMaxBytes } from "../media/configured-max-bytes.js";
import { withAcquiredPluginCapabilityProviders } from "../plugins/capability-provider-acquisition.js";
import { createCapabilityProviderLookup } from "../plugins/provider-registry-shared.js";
import { getProviderEnvVarsCore } from "../secrets/provider-env-vars.js";
import {
  formatUnsupportedVideoReferenceInputError,
  resolveVideoGenerationModeCapabilities,
} from "./capabilities.js";
import {
  normalizeVideoGenerationDuration,
  resolveVideoGenerationSupportedDurations,
  selectSupportedVideoDuration,
} from "./duration-support.js";
import type { GenerateVideoParams, GenerateVideoRuntimeResult } from "./runtime-types.js";
import type {
  VideoGenerationIgnoredOverride,
  VideoGenerationModeCapabilities,
  VideoGenerationNormalization,
  VideoGenerationProviderCapabilities,
  VideoGenerationResult,
  VideoGenerationTransformCapabilities,
} from "./types.js";

const log = createSubsystemLogger("video-generation");
const MODEL_CAPABILITY_LOOKUP_TIMEOUT_MS = 5_000;
const SUPPORTED_DURATIONS_HINT = Symbol.for("openclaw.videoGeneration.supportedDurations");

type VideoGenerationRuntimeDeps = {
  getProvider?: typeof getVideoGenerationProvider;
  listProviders?: typeof listVideoGenerationProviders;
  getProviderEnvVars?: typeof getProviderEnvVarsCore;
  log?: Pick<typeof log, "debug" | "warn">;
  operatorAuthority?: AdmittedRunOperatorAuthority;
};

export type { GenerateVideoParams, GenerateVideoRuntimeResult } from "./runtime-types.js";

function mergeVideoGenerationCapabilities<T extends VideoGenerationModeCapabilities>(
  base: T,
  overlay: T,
): T {
  const overlayOptions = overlay.providerOptions;
  const mergedProviderOptions =
    Object.hasOwn(overlay, "providerOptions") &&
    overlayOptions &&
    Object.keys(overlayOptions).length === 0
      ? overlayOptions
      : base.providerOptions || overlayOptions
        ? {
            ...base.providerOptions,
            ...overlayOptions,
          }
        : undefined;
  return {
    ...base,
    ...overlay,
    ...(mergedProviderOptions ? { providerOptions: mergedProviderOptions } : {}),
  };
}

function mergeVideoGenerationModeCapabilities<
  T extends VideoGenerationModeCapabilities | VideoGenerationTransformCapabilities | undefined,
>(base: T, overlay: T): T {
  if (!overlay) {
    return base;
  }
  if (!base) {
    return overlay;
  }
  return mergeVideoGenerationCapabilities(base, overlay);
}

function mergeVideoGenerationProviderCapabilities(
  base: VideoGenerationProviderCapabilities,
  overlay: VideoGenerationProviderCapabilities,
): VideoGenerationProviderCapabilities {
  return {
    ...mergeVideoGenerationCapabilities(base, overlay),
    generate: mergeVideoGenerationModeCapabilities(base.generate, overlay.generate),
    imageToVideo: mergeVideoGenerationModeCapabilities(base.imageToVideo, overlay.imageToVideo),
    videoToVideo: mergeVideoGenerationModeCapabilities(base.videoToVideo, overlay.videoToVideo),
  };
}

export function listRuntimeVideoGenerationProviders(
  params?: { config?: OpenClawConfig },
  deps: VideoGenerationRuntimeDeps = {},
) {
  return (deps.listProviders ?? listVideoGenerationProviders)(params?.config);
}

export async function generateVideo(
  params: GenerateVideoParams,
  deps: VideoGenerationRuntimeDeps = {},
): Promise<GenerateVideoRuntimeResult> {
  if (deps.getProvider && deps.listProviders) {
    return runVideoGeneration(params, deps);
  }
  return withAcquiredPluginCapabilityProviders(
    { key: "videoGenerationProviders", cfg: params.cfg },
    (providers) => {
      const lookup = createCapabilityProviderLookup(providers);
      return runVideoGeneration(params, {
        ...deps,
        getProvider: deps.getProvider ?? lookup.getProvider,
        listProviders: deps.listProviders ?? lookup.listProviders,
      });
    },
  );
}

async function runVideoGeneration(
  params: GenerateVideoParams,
  deps: VideoGenerationRuntimeDeps,
): Promise<GenerateVideoRuntimeResult> {
  const getProvider = deps.getProvider ?? getVideoGenerationProvider;
  const listProviders = deps.listProviders ?? listVideoGenerationProviders;
  const logger = deps.log ?? log;
  const requestedTimeoutMs =
    params.timeoutMs ??
    resolveAgentModelTimeoutMsValue(params.cfg.agents?.defaults?.mediaModels?.video);

  let skipWarnEmitted = false;
  const warnOnFirstSkip = (reason: string) => {
    if (!skipWarnEmitted) {
      skipWarnEmitted = true;
      logger.warn(`video-generation candidate skipped: ${reason}`);
    }
  };

  return runMediaGenerationCandidates({
    request: params,
    listProviders,
    getProviderEnvVars: deps.getProviderEnvVars,
    capability: "video",
    getProvider: (providerId) => getProvider(providerId, params.cfg),
    operatorAuthority: deps.operatorAuthority,
    onFailure: (attempt) => {
      logger.warn(
        `video-generation candidate failed: ${attempt.provider}/${attempt.model}: ${attempt.error}`,
      );
    },
    async prepareCandidate(candidate, provider) {
      const timeoutMs = resolveMediaProviderRequestTimeoutMs({
        timeoutMs: requestedTimeoutMs,
        providerDefaultTimeoutMs: provider.defaultTimeoutMs,
      });
      const resolveActiveProvider = async () => {
        if (!provider.resolveModelCapabilities) {
          return provider;
        }
        try {
          const modelCapabilities = await provider.resolveModelCapabilities({
            provider: candidate.provider,
            model: candidate.model,
            cfg: params.cfg,
            agentDir: params.agentDir,
            authStore: params.authStore,
            timeoutMs: MODEL_CAPABILITY_LOOKUP_TIMEOUT_MS,
            inputImageRoles: params.inputImages?.map((image) => image.role),
            providerOptions: params.providerOptions,
          });
          if (!modelCapabilities) {
            return provider;
          }
          return {
            ...provider,
            capabilities: mergeVideoGenerationProviderCapabilities(
              provider.capabilities,
              modelCapabilities,
            ),
          };
        } catch (err) {
          logger.debug(
            `video-generation model capability lookup failed for ${candidate.provider}/${candidate.model}: ${err instanceof Error ? err.message : String(err)}`,
          );
          return provider;
        }
      };
      const activeProvider = await resolveActiveProvider();

      const inputImageCount = params.inputImages?.length ?? 0;
      const inputVideoCount = params.inputVideos?.length ?? 0;
      const inputAudioCount = params.inputAudios?.length ?? 0;
      const { mode, capabilities: modeCapabilities } = resolveVideoGenerationModeCapabilities({
        provider: activeProvider,
        model: candidate.model,
        inputImageCount,
        inputVideoCount,
      });
      const supportedImageRoles =
        modeCapabilities?.supportedImageRoles ?? activeProvider.capabilities.supportedImageRoles;
      const inputImages =
        supportedImageRoles === undefined
          ? params.inputImages
          : params.inputImages?.map((image) => {
              const role = image.role?.trim().toLowerCase();
              return role && ["first_frame", "last_frame", "reference_image"].includes(role)
                ? { ...image, role }
                : image;
            });
      const buildCapabilityFailure = (): string | undefined => {
        const label =
          activeProvider.catalogByModel?.[candidate.model]?.label ||
          `${candidate.provider}/${candidate.model}`;
        const catalogModes = activeProvider.catalogByModel?.[candidate.model]?.modes;
        if (mode && catalogModes && !catalogModes.includes(mode)) {
          const modeLabel =
            mode === "generate"
              ? "text-to-video generation"
              : mode === "imageToVideo"
                ? "image-to-video generation"
                : "video-to-video generation";
          return `${label} does not support ${modeLabel}; skipping`;
        }
        if (inputImageCount > 0 || inputVideoCount > 0) {
          if (!modeCapabilities || !("enabled" in modeCapabilities) || !modeCapabilities.enabled) {
            return formatUnsupportedVideoReferenceInputError({
              label,
              inputImageCount,
              inputVideoCount,
            });
          }
        }
        for (const [kind, count, limitKey] of [
          ["image", inputImageCount, "maxInputImages"],
          ["video", inputVideoCount, "maxInputVideos"],
          ["audio", inputAudioCount, "maxInputAudios"],
        ] as const) {
          const limit = modeCapabilities?.[limitKey] ?? activeProvider.capabilities[limitKey] ?? 0;
          if (count > 0 && count > limit) {
            return limit === 0
              ? `${label} does not support reference ${kind} inputs; skipping to avoid silent ${kind} drop`
              : `${label} supports at most ${limit} reference ${kind}(s), ${count} requested; skipping`;
          }
        }
        for (const image of inputImages ?? []) {
          const role = image.role;
          if (role?.trim() && supportedImageRoles && !supportedImageRoles.includes(role)) {
            return `${label} does not support image role ${role}. Choose a video model that supports this role.`;
          }
        }
        return undefined;
      };
      const capabilityMismatch = buildCapabilityFailure();
      if (capabilityMismatch) {
        warnOnFirstSkip(capabilityMismatch);
        return capabilityMismatch;
      }

      if (params.providerOptions) {
        const declaredOptions =
          modeCapabilities?.providerOptions ?? activeProvider.capabilities.providerOptions;
        const providerOptions = params.providerOptions;
        const validateProviderOptions = (): string | undefined => {
          const label = `${candidate.provider}/${candidate.model}`;
          const keys = Object.keys(providerOptions);
          if (keys.length === 0 || declaredOptions === undefined) {
            return undefined;
          }
          if (Object.keys(declaredOptions).length === 0) {
            return `${label} does not accept providerOptions (caller supplied: ${keys.join(", ")}); skipping`;
          }
          const unknown = keys.filter((key) => !Object.hasOwn(declaredOptions, key));
          if (unknown.length > 0) {
            const accepted = Object.keys(declaredOptions).join(", ");
            return `${label} does not accept providerOptions keys: ${unknown.join(", ")} (accepted: ${accepted}); skipping`;
          }
          for (const key of keys) {
            const expected = declaredOptions[key];
            const value = providerOptions[key];
            const actual = typeof value;
            if (expected === "number" && (typeof value !== "number" || !Number.isFinite(value))) {
              return `${label} expects providerOptions.${key} to be a finite number, got ${actual}; skipping`;
            }
            if (expected === "boolean" && actual !== "boolean") {
              return `${label} expects providerOptions.${key} to be a boolean, got ${actual}; skipping`;
            }
            if (expected === "string" && actual !== "string") {
              return `${label} expects providerOptions.${key} to be a string, got ${actual}; skipping`;
            }
          }
          return undefined;
        };
        const mismatch = validateProviderOptions();
        if (mismatch) {
          warnOnFirstSkip(mismatch);
          return mismatch;
        }
      }

      const supportedDurations = resolveVideoGenerationSupportedDurations({
        provider: activeProvider,
        model: candidate.model,
        inputImageCount,
        inputVideoCount,
      });
      const supportsDuration =
        modeCapabilities?.supportsDuration ?? activeProvider.capabilities.supportsDuration;
      const requestedDuration = params.durationSeconds;
      if (
        supportsDuration !== false &&
        typeof requestedDuration === "number" &&
        Number.isFinite(requestedDuration)
      ) {
        const maxDuration =
          modeCapabilities?.maxDurationSeconds ?? activeProvider.capabilities.maxDurationSeconds;
        if (
          !supportedDurations &&
          typeof maxDuration === "number" &&
          Math.round(requestedDuration) > maxDuration
        ) {
          const error = `${candidate.provider}/${candidate.model} supports at most ${maxDuration}s per video, ${requestedDuration}s requested; skipping`;
          warnOnFirstSkip(error);
          return error;
        }
      }

      return async (attempts): Promise<GenerateVideoRuntimeResult> => {
        const sanitized = resolveMediaGeometryOverrides({
          size: params.size,
          aspectRatio: params.aspectRatio,
          resolution: params.resolution,
          capabilities: modeCapabilities,
          reportUnrecognizedOverrides: true,
          useAspectRatioForRequestedSize: true,
        });
        const ignoredOverrides: VideoGenerationIgnoredOverride[] = sanitized.ignoredOverrides;
        const normalization: VideoGenerationNormalization = sanitized.normalization;
        let { audio, watermark } = params;
        if (modeCapabilities && typeof audio === "boolean" && !modeCapabilities.supportsAudio) {
          ignoredOverrides.push({ key: "audio", value: audio });
          audio = undefined;
        }
        if (
          modeCapabilities &&
          typeof watermark === "boolean" &&
          !modeCapabilities.supportsWatermark
        ) {
          ignoredOverrides.push({ key: "watermark", value: watermark });
          watermark = undefined;
        }
        const requestedDurationSeconds = params.durationSeconds;
        let durationSeconds = normalizeVideoGenerationDuration({
          durationSeconds: requestedDurationSeconds,
        });
        if (params.durationSeconds !== undefined && supportsDuration === false) {
          ignoredOverrides.push({ key: "durationSeconds", value: params.durationSeconds });
          durationSeconds = undefined;
        } else if (durationSeconds !== undefined && supportedDurations) {
          durationSeconds = selectSupportedVideoDuration(durationSeconds, supportedDurations);
        }
        const generationRequest: Parameters<typeof provider.generateVideo>[0] & {
          [SUPPORTED_DURATIONS_HINT]?: readonly number[];
        } = {
          provider: candidate.provider,
          model: candidate.model,
          prompt: params.prompt,
          cfg: params.cfg,
          agentDir: params.agentDir,
          authStore: params.authStore,
          size: sanitized.size,
          aspectRatio: sanitized.aspectRatio,
          resolution: sanitized.resolution,
          durationSeconds,
          audio,
          watermark,
          inputImages,
          inputVideos: params.inputVideos,
          inputAudios: params.inputAudios,
          providerOptions: params.providerOptions,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        };
        if (supportedDurations) {
          generationRequest[SUPPORTED_DURATIONS_HINT] = supportedDurations;
        }
        const result: VideoGenerationResult = await provider.generateVideo(generationRequest);
        const appliedSize = result.metadata?.normalizedSize;
        if (params.size && typeof appliedSize === "string") {
          normalization.size = { requested: params.size, applied: appliedSize };
        }
        const appliedDurationSeconds =
          asFiniteNumber(result.metadata?.normalizedDurationSeconds) ?? durationSeconds;
        if (
          typeof requestedDurationSeconds === "number" &&
          typeof appliedDurationSeconds === "number" &&
          requestedDurationSeconds !== appliedDurationSeconds
        ) {
          normalization.durationSeconds = {
            requested: requestedDurationSeconds,
            applied: appliedDurationSeconds,
            ...(supportedDurations?.length ? { supportedValues: supportedDurations } : {}),
          };
        }
        const appliedNormalization = Object.keys(normalization).length ? normalization : undefined;
        if (!Array.isArray(result.videos) || result.videos.length === 0) {
          throw new Error("Video generation provider returned no videos.");
        }
        const videos = result.videos.map((asset, index) => {
          const url = asset.url?.trim();
          const video = url === asset.url ? asset : { ...asset, url };
          if (video.url && !isHostedVideoUrl(video.url)) {
            const { url: reference, ...bytesOnly } = video;
            if (video.buffer?.byteLength) {
              return bytesOnly;
            }
            const inline = decodeInlineVideoUrl(
              reference,
              resolveGeneratedMediaMaxBytes(params.cfg, "video"),
            );
            if (!inline) {
              throw new Error(
                `Video generation provider returned an invalid hosted URL at index ${index}.`,
              );
            }
            return { ...bytesOnly, ...inline };
          }
          if (video.buffer?.byteLength === 0) {
            if (video.url) {
              const { buffer: _emptyBuffer, ...urlOnlyVideo } = video;
              return urlOnlyVideo;
            }
            throw new Error(
              `Video generation provider returned an empty video buffer at index ${index}.`,
            );
          }
          if (!video.buffer && !video.url) {
            throw new Error(
              `Video generation provider returned an undeliverable asset at index ${index}: neither buffer nor url is set.`,
            );
          }
          return video;
        });
        return {
          videos,
          provider: candidate.provider,
          model: result.model ?? candidate.model,
          attempts,
          normalization: appliedNormalization,
          ignoredOverrides,
          metadata: {
            ...result.metadata,
            ...buildMediaGenerationNormalizationMetadata({
              normalization: appliedNormalization,
              requestedSizeForDerivedAspectRatio: params.size,
              includeSupportedDurationSeconds: true,
            }),
          },
        };
      };
    },
  });
}
