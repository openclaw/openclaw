import { findCapabilityProviderById } from "../../../packages/media-generation-core/src/capability-model-ref.js";
import {
  normalizeMediaExecutionProviderId,
  normalizeMediaProviderId,
} from "../../../packages/media-understanding-common/src/provider-id.js";
import { findConfiguredProviderModel } from "../../config/model-provider-config.js";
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
import { listAvailableManifestContractPlugins } from "../../plugins/manifest-contract-eligibility.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import { runWithAsyncWorkResources } from "../../shared/async-work-resources.js";
import {
  bindOperatorModelExecution,
  type AdmittedRunOperatorAuthority,
} from "../admitted-run-context.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { mergeModelMediaInput } from "../embedded-agent-runner/model.compat.js";
import { resolveProviderModelInput } from "../embedded-agent-runner/model.inline-provider.js";
import { resolveBundledStaticCatalogModel } from "../embedded-agent-runner/model.static-catalog.js";
import { resolveImageCompressionModelPolicy } from "../image-compression-policy.js";
import { findModelInCatalog } from "../model-catalog-lookup.js";
import {
  resolveAllowedImageFallbackCandidates,
  runWithImageModelFallback,
} from "../model-fallback-image.js";
import { findNormalizedProviderValue } from "../model-selection.js";
import { readCapturedPreparedModelRuntimeCatalog } from "../prepared-model-runtime.capture.js";
import type { PreparedModelRuntimeSnapshot } from "../prepared-model-runtime.js";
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

function hasLocalImageProvider(
  provider: string,
  cfg?: OpenClawConfig,
  snapshot?: PluginMetadataSnapshot,
  runtime?: PreparedModelRuntimeSnapshot,
): boolean {
  if (cfg?.plugins?.enabled === false) {
    return false;
  }
  const providers = runtime?.mediaCapabilityProviders?.mediaUnderstandingProviders;
  if (providers) {
    const selected = findCapabilityProviderById({
      providers,
      providerId: provider,
      normalizeProviderId: normalizeMediaProviderId,
    });
    return Boolean(selected?.describeImage);
  }
  if (!snapshot) {
    return false;
  }
  const id = normalizeMediaProviderId(provider);
  return listAvailableManifestContractPlugins({
    snapshot,
    config: cfg,
    contract: "mediaUnderstandingProviders",
    value: id,
  }).some((plugin) =>
    plugin.mediaUnderstandingProviderMetadata?.[id]?.capabilities?.includes("image"),
  );
}

export async function prepareImageCompressionPolicy(params: {
  hintMetadata?: PluginMetadataSnapshot | null;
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
  const snapshot =
    params.preparedModelRuntime?.metadataSnapshot ?? params.hintMetadata ?? undefined;
  const modelCandidates = resolveAllowedImageFallbackCandidates({
    cfg: effectiveCfg,
    modelOverride: params.modelOverride,
    operatorAuthority: params.operatorAuthority,
    manifestPlugins: params.hintMetadata === null ? [] : snapshot,
  });
  const quality = params.cfg?.agents?.defaults?.imageQuality;
  if (params.hintMetadata !== undefined) {
    const runtime = params.preparedModelRuntime;
    const catalog =
      runtime && (readCapturedPreparedModelRuntimeCatalog(runtime) ?? runtime.modelCatalog);
    let canView = false;
    const models = modelCandidates.map(({ provider, model }) => {
      const providerConfig = findNormalizedProviderValue(params.cfg?.models?.providers, provider);
      const configured = findConfiguredProviderModel(providerConfig, provider, model);
      const prepared = catalog && findModelInCatalog(catalog.entries, provider, model);
      const bundled =
        snapshot &&
        resolveBundledStaticCatalogModel({
          provider,
          modelId: model,
          cfg: params.cfg,
          workspaceDir: params.workspaceDir,
          includeRuntimeDiscovery: true,
          allowTransportDonors: false,
          metadataSnapshot: snapshot,
        });
      if (
        !configured &&
        !prepared &&
        !bundled &&
        (!snapshot || (providerConfig?.api && providerConfig.baseUrl))
      ) {
        throw new Error("Image model limits are unavailable without provider discovery");
      }
      const input = resolveProviderModelInput({
        provider,
        modelId: model,
        modelName: configured?.name ?? prepared?.name ?? bundled?.name,
        input: configured?.input,
        fallbackInput: prepared?.input ?? bundled?.input,
      });
      canView ||=
        input.includes("image") || hasLocalImageProvider(provider, params.cfg, snapshot, runtime);
      const defaults = mergeModelMediaInput(bundled?.mediaInput, prepared?.mediaInput);
      return mergeModelMediaInput(defaults, configured?.mediaInput)?.image ?? {};
    });
    if (!canView) {
      throw new Error("No image-capable model available");
    }
    return { imageCount: params.imageCount, models, ...(quality ? { quality } : {}) };
  }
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
        const endpointEntry =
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
        const request = {
          provider,
          model: modelId,
          prompt: params.prompt,
          maxTokens: 4096,
          timeoutMs,
          requestEndpoint: await resolveImageRequestEndpoint(media?.image, endpointEntry),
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
        if (
          params.images.length > 1 &&
          (imageProvider?.describeImages || !imageProvider?.describeImage)
        ) {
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
