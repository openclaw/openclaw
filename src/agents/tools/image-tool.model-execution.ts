import { findCapabilityProviderById } from "../../../packages/media-generation-core/src/capability-model-ref.js";
import {
  normalizeMediaExecutionProviderId,
  normalizeMediaProviderId,
} from "../../../packages/media-understanding-common/src/provider-id.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { MEDIA_CAPABILITY_DEFAULTS } from "../../media-understanding/defaults.constants.js";
import { matchesImageEntryCapability } from "../../media-understanding/entry-capabilities.js";
import {
  describeImageWithModel,
  describeImagesWithModel,
} from "../../media-understanding/image-runtime.js";
import {
  buildMediaUnderstandingRegistry,
  getMediaUnderstandingProvider,
} from "../../media-understanding/provider-registry.js";
import {
  resolveImageRequestEndpoint,
  resolveModelEntries,
  resolveTimeoutMs,
} from "../../media-understanding/resolve.js";
import type { ImageCompressionPolicy } from "../../media/web-media.js";
import { resolvePluginCapabilityProvider } from "../../plugins/capability-provider-runtime.js";
import { runWithAsyncWorkResources } from "../../shared/async-work-resources.js";
import {
  bindOperatorModelExecution,
  type AdmittedRunOperatorAuthority,
} from "../admitted-run-context.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { resolveImageCompressionModelPolicy } from "../image-compression-policy.js";
import {
  resolveAllowedImageFallbackCandidates,
  runWithImageModelFallback,
} from "../model-fallback-image.js";
import type { PreparedModelRuntimeSnapshot } from "../prepared-model-runtime.js";
import {
  mergeProviderRequestHeaders,
  normalizeBaseUrl,
  resolveProviderRequestConfig,
  sanitizeConfiguredProviderRequest,
} from "../provider-request-config.js";
import { resolveConfiguredImageModelRefs, type ImageModelConfig } from "./image-tool.helpers.js";
import { applyAgentDefaultModelConfig } from "./model-config.helpers.js";

export function resolveImageModelConfigForOverride(params: {
  cfg?: OpenClawConfig;
  modelOverride?: string;
}): ImageModelConfig | null {
  const model = params.modelOverride?.trim();
  if (!model) {
    return null;
  }
  return resolveConfiguredImageModelRefs({
    cfg: params.cfg,
    imageModelConfig: { primary: model },
  });
}

export async function prepareImageCompressionPolicy(params: {
  abortSignal?: AbortSignal;
  cfg?: OpenClawConfig;
  imageModelConfig?: ImageModelConfig | null;
  modelOverride?: string;
  imageCount: number;
  agentDir?: string;
  workspaceDir?: string;
  preparedModelRuntime?: PreparedModelRuntimeSnapshot;
  operatorAuthority?: AdmittedRunOperatorAuthority;
}): Promise<ImageCompressionPolicy> {
  const effectiveImageModelConfig =
    params.imageModelConfig ?? resolveImageModelConfigForOverride(params);
  const effectiveCfg = effectiveImageModelConfig
    ? applyAgentDefaultModelConfig(params.cfg, "imageModel", effectiveImageModelConfig)
    : params.cfg;
  const modelCandidates = resolveAllowedImageFallbackCandidates({
    cfg: effectiveCfg,
    modelOverride: params.modelOverride,
    operatorAuthority: params.operatorAuthority,
    manifestPlugins: params.preparedModelRuntime?.metadataSnapshot,
  });
  const quality = params.cfg?.agents?.defaults?.imageQuality;
  const models = await Promise.all(
    modelCandidates.map((candidate) =>
      resolveImageCompressionModelPolicy({
        abortSignal: params.abortSignal,
        cfg: params.cfg,
        provider: candidate.provider,
        model: candidate.model,
        agentDir: params.agentDir,
        workspaceDir: params.workspaceDir,
        preparedModelRuntime: params.preparedModelRuntime,
      }),
    ),
  );
  return {
    imageCount: params.imageCount,
    ...(models.length > 0 ? { models } : {}),
    ...(quality ? { quality } : {}),
  };
}

export async function runImagePrompt(params: {
  cfg?: OpenClawConfig;
  agentId?: string;
  agentDir: string;
  authStore?: AuthProfileStore;
  imageModelConfig: ImageModelConfig;
  modelOverride?: string;
  prompt: string;
  images: Array<{ buffer: Buffer; mimeType: string }>;
  workspaceDir?: string;
  preparedModelRuntime?: PreparedModelRuntimeSnapshot;
  signal?: AbortSignal;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  assertCurrent?: () => void;
}) {
  const effectiveCfg = applyAgentDefaultModelConfig(
    params.cfg,
    "imageModel",
    params.imageModelConfig,
  );
  const providerCfg: OpenClawConfig = effectiveCfg ?? {};
  const preparedProviders =
    params.preparedModelRuntime?.mediaCapabilityProviders?.mediaUnderstandingProviders;

  const result = await runWithImageModelFallback({
    cfg: effectiveCfg,
    manifestPlugins: params.preparedModelRuntime?.metadataSnapshot,
    modelOverride: params.modelOverride,
    operatorAuthority: params.operatorAuthority,
    abortSignal: params.signal,
    run: (provider, modelId, configuredDefault) =>
      runWithAsyncWorkResources(async (onAcquired) => {
        const execution = bindOperatorModelExecution(params.operatorAuthority, {
          provider,
          model: modelId,
          configuredDefault,
        });
        if (execution) {
          onAcquired({ release: execution.release });
        }
        const signal = execution
          ? params.signal
            ? AbortSignal.any([params.signal, execution.signal])
            : execution.signal
          : params.signal;
        const assertCurrent = () => {
          params.assertCurrent?.();
          signal?.throwIfAborted();
          execution?.assertCurrent();
        };
        assertCurrent();
        const selectedProvider = preparedProviders
          ? findCapabilityProviderById({
              providers: preparedProviders,
              providerId: provider,
              normalizeProviderId: normalizeMediaProviderId,
            })
          : resolvePluginCapabilityProvider({
              key: "mediaUnderstandingProviders",
              providerId: provider,
              cfg: providerCfg,
            });
        const providerRegistry = buildMediaUnderstandingRegistry(
          selectedProvider ? { [provider]: selectedProvider } : undefined,
          providerCfg,
          preparedProviders ?? [],
        );
        const media = providerCfg.tools?.media;
        const [selected] = resolveModelEntries({
          cfg: providerCfg,
          capability: "image",
          providerRegistry,
          modelOverride: { provider, model: modelId },
        });
        const exact = selected?.configuredModelIndex !== undefined ? selected.entry : undefined;
        const providerId = normalizeMediaExecutionProviderId(provider);
        const providerEntry = media?.models?.find(
          (entry) =>
            !entry.model?.trim() &&
            normalizeMediaExecutionProviderId(entry.provider ?? "") === providerId &&
            matchesImageEntryCapability({ entry, providerRegistry }),
        );
        const transportEntry =
          exact?.baseUrl?.trim() ||
          (media?.image?.baseUrl?.trim() &&
            (exact?.headers ||
              exact?.request?.headers ||
              exact?.request?.auth?.mode === "authorization-bearer"))
            ? exact
            : providerEntry;
        const timeoutMs = resolveTimeoutMs(
          exact?.timeoutSeconds ?? providerEntry?.timeoutSeconds ?? media?.image?.timeoutSeconds,
          MEDIA_CAPABILITY_DEFAULTS.image.timeoutSeconds,
        );
        const imageProvider = getMediaUnderstandingProvider(provider, providerRegistry);
        const useMultipleImages =
          params.images.length > 1 &&
          Boolean(imageProvider?.describeImages || !imageProvider?.describeImage);
        const providerMethod = useMultipleImages
          ? imageProvider?.describeImages
          : imageProvider?.describeImage;
        let endpointPromise: ReturnType<typeof resolveImageRequestEndpoint> | undefined;
        const request = {
          provider,
          model: modelId,
          prompt: params.prompt,
          maxTokens: 4096,
          timeoutMs,
          ...(providerMethod
            ? {
                requestEndpoint: await resolveImageRequestEndpoint(
                  media?.image,
                  transportEntry,
                  undefined,
                  false,
                ),
              }
            : {
                resolveRequestEndpoint: () => {
                  assertCurrent();
                  if (endpointPromise) {
                    return endpointPromise;
                  }
                  let endpointEntry = transportEntry;
                  if (exact?.request?.auth?.mode === "header" && transportEntry !== exact) {
                    const imageBaseUrl = normalizeBaseUrl(media?.image?.baseUrl);
                    const baseUrl = normalizeBaseUrl(transportEntry?.baseUrl, imageBaseUrl);
                    const inheritedAuth =
                      transportEntry?.request?.auth ??
                      (baseUrl === imageBaseUrl &&
                      ![transportEntry?.headers, transportEntry?.request?.headers].some((headers) =>
                        Object.keys(headers ?? {}).some(
                          (name) => name.trim().toLowerCase() === "authorization",
                        ),
                      )
                        ? media?.image?.request?.auth
                        : undefined);
                    const preserveBearer =
                      baseUrl &&
                      exact.request.auth.headerName.trim().toLowerCase() !== "authorization" &&
                      ![exact.headers, exact.request.headers].some((headers) =>
                        Object.keys(headers ?? {}).some(
                          (name) => name.trim().toLowerCase() === "authorization",
                        ),
                      ) &&
                      inheritedAuth?.mode === "authorization-bearer";
                    const bearer = preserveBearer
                      ? resolveProviderRequestConfig({
                          provider,
                          request: sanitizeConfiguredProviderRequest({
                            auth: inheritedAuth,
                          }),
                        }).headers?.Authorization
                      : undefined;
                    endpointEntry = {
                      ...transportEntry,
                      request: {
                        ...transportEntry?.request,
                        headers: mergeProviderRequestHeaders(
                          transportEntry?.request?.headers,
                          bearer ? { Authorization: bearer } : undefined,
                          exact.headers,
                          exact.request.headers,
                        ),
                        auth: exact.request.auth,
                      },
                    };
                  }
                  return (endpointPromise ??= resolveImageRequestEndpoint(
                    media?.image,
                    endpointEntry,
                  ));
                },
              }),
          profile: selected?.entry.profile,
          preferredProfile: selected?.entry.preferredProfile,
          ...(signal ? { signal } : {}),
          cfg: providerCfg,
          ...(params.agentId ? { agentId: params.agentId } : {}),
          agentDir: params.agentDir,
          authStore: params.authStore,
          ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
          ...(params.preparedModelRuntime
            ? { preparedModelRuntime: params.preparedModelRuntime }
            : {}),
        };
        if (useMultipleImages) {
          const describeImages = imageProvider?.describeImages ?? describeImagesWithModel;
          assertCurrent();
          const described = await describeImages({
            images: params.images.map((image, index) => ({
              buffer: image.buffer,
              fileName: `image-${index + 1}`,
              mime: image.mimeType,
            })),
            ...request,
          });
          assertCurrent();
          return { text: described.text, provider, model: described.model ?? modelId };
        }
        const describeImage = imageProvider?.describeImage ?? describeImageWithModel;
        const parts: string[] = [];
        for (const [index, image] of params.images.entries()) {
          assertCurrent();
          const described = await describeImage({
            buffer: image.buffer,
            fileName: `image-${index + 1}`,
            mime: image.mimeType,
            ...request,
            prompt:
              params.images.length === 1
                ? params.prompt
                : `${params.prompt}\n\nDescribe image ${index + 1} of ${params.images.length}.`,
          });
          assertCurrent();
          if (params.images.length === 1) {
            return { text: described.text, provider, model: described.model ?? modelId };
          }
          parts.push(`Image ${index + 1}:\n${described.text.trim()}`);
        }
        return {
          text: parts.join("\n\n").trim(),
          provider,
          model: modelId,
        };
      }),
  });

  return {
    ...result.result,
    attempts: result.attempts.map((attempt) => ({
      provider: attempt.provider,
      model: attempt.model,
      error: attempt.error,
    })),
  };
}
