import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import pMap from "p-map";
import { Type } from "typebox";
import { findCapabilityProviderById } from "../../../packages/media-generation-core/src/capability-model-ref.js";
import { normalizeMediaProviderId } from "../../../packages/media-understanding-common/src/provider-id.js";
import { resolveAgentModelPrimaryValue } from "../../config/model-input.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { captureAmbientGatewayOperatorAuthority } from "../../gateway/operator-invocation-authority.js";
import { isMissingPathError } from "../../infra/errno.js";
import {
  resolveAutoMediaKeyProviders,
  resolveDefaultMediaModel,
} from "../../media-understanding/defaults.js";
import { DEFAULT_MEDIA_TOTAL_TIMEOUT_MS } from "../../media/fetch.js";
import { decodeDataUrl } from "../../media/image-data-url.js";
import { MAX_IMAGE_DOWNSCALE_SOURCE_PIXELS } from "../../media/image-processor-config.js";
import { LocalMediaAccessError, openLocalMediaFile } from "../../media/local-media-access.js";
import {
  classifyMediaReferenceSource,
  normalizeMediaReferenceSource,
} from "../../media/media-reference.js";
import type { ImageCompressionPolicy, WebMediaResult } from "../../media/web-media.js";
import { resolvePluginCapabilityProvider } from "../../plugins/capability-provider-runtime.js";
import { runWithAsyncWorkResources } from "../../shared/async-work-resources.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  DEFAULT_IMAGE_MAX_DIMENSION_PX,
  resolveImageSanitizationLimits,
} from "../image-sanitization.js";
import { isMinimaxVlmProvider } from "../minimax-vlm.js";
import type { PreparedModelRuntimeSnapshot } from "../prepared-model-runtime.js";
import { retryMissingFileAfterEarlierCalls } from "../retry-missing-file.js";
import type { AgentToolResult } from "../runtime/index.js";
import { createSandboxBridgeReadFile } from "../sandbox-media-paths.js";
import { optionalFiniteNumberSchema, optionalPositiveIntegerSchema } from "../schema/typebox.js";
import { selectReadPathVariant } from "../sessions/tools/path-utils.js";
import type { ToolFsPolicy } from "../tool-fs-policy.js";
import { MAX_IMAGE_INPUT_BYTES, sanitizeContentBlocksImages } from "../tool-images.js";
import { readPositiveIntegerParam, type AnyAgentTool } from "./common.js";
import {
  coerceImageModelConfig,
  type ImageModelConfig,
  resolveCatalogVisionDefaultModel,
  resolveConfiguredImageModelRefs,
  resolveProviderVisionModelFromConfig,
} from "./image-tool.helpers.js";
import {
  prepareImageCompressionPolicy,
  resolveImageModelConfigForOverride,
  runImagePrompt,
} from "./image-tool.model-execution.js";
import {
  buildMediaReferenceDetails,
  buildTextToolResult,
  normalizeMediaReferenceList,
  REMOTE_MEDIA_READ_IDLE_TIMEOUT_MS,
  resolveMediaToolSandboxConfig,
  resolveMediaToolInboundRoots,
  resolveMediaToolReferenceAccess,
  resolveMediaAnalysisParams,
  type MediaToolSandbox,
} from "./media-tool-shared.js";
import {
  buildToolModelConfigFromCandidates,
  hasToolModelConfig,
  prepareToolAuthProfileStore,
  resolveDefaultModelRef,
  resolveOpenAiImageMediaCandidate,
} from "./model-config.helpers.js";
import { textResult } from "./tool-results.js";

const DEFAULT_PROMPT = "Describe the image.";
const DEFAULT_MAX_IMAGES = 20;

const ImageToolSchema = Type.Object({
  prompt: Type.Optional(Type.String()),
  path: Type.Optional(Type.String({ description: "One local image path or permitted URL." })),
  paths: Type.Optional(
    Type.Array(Type.String(), {
      description: "Local image paths or permitted URLs; maxImages default 20.",
    }),
  ),
  model: Type.Optional(Type.String()),
  maxBytesMb: optionalFiniteNumberSchema({ exclusiveMinimum: 0 }),
  maxImages: optionalPositiveIntegerSchema(),
});
const NativeVisionImageToolSchema = Type.Omit(ImageToolSchema, ["model"]);

type LoadedImageForTool = {
  buffer: Buffer;
  mimeType: string;
  resolvedInput: string;
  rewrittenFrom?: string;
};

function modelRefProvider(candidate: string | null | undefined): string | undefined {
  const trimmed = candidate?.trim();
  if (!trimmed?.includes("/")) {
    return undefined;
  }
  return trimmed.slice(0, trimmed.indexOf("/")).trim();
}

function isExecutionAliasCandidateForProvider(
  candidate: string | null | undefined,
  provider: string,
): boolean {
  const candidateProvider = modelRefProvider(candidate);
  return Boolean(
    candidateProvider &&
    candidateProvider !== normalizeMediaProviderId(candidateProvider) &&
    normalizeMediaProviderId(candidateProvider) === normalizeMediaProviderId(provider),
  );
}

function resolveImageModelConfigForTool(params: {
  cfg?: OpenClawConfig;
  workspaceDir?: string;
  authStore?: AuthProfileStore;
  preparedModelRuntime?: PreparedModelRuntimeSnapshot;
}): ImageModelConfig | null {
  const explicit = coerceImageModelConfig(params.cfg);
  if (hasToolModelConfig(explicit)) {
    return resolveConfiguredImageModelRefs({
      cfg: params.cfg,
      imageModelConfig: explicit,
    });
  }

  const primary = resolveDefaultModelRef(params.cfg);
  let verifiedSubstituteProvider: string | undefined;
  const resolveCodexMediaRoute = () => {
    const preparedProviders =
      params.preparedModelRuntime?.mediaCapabilityProviders?.mediaUnderstandingProviders;
    const provider = preparedProviders
      ? findCapabilityProviderById({
          providers: preparedProviders,
          providerId: "codex",
          normalizeProviderId: normalizeMediaProviderId,
        })
      : resolvePluginCapabilityProvider({
          key: "mediaUnderstandingProviders",
          providerId: "codex",
          cfg: params.cfg,
        });
    if (!provider?.capabilities?.includes("image")) {
      return undefined;
    }
    const model = resolveDefaultMediaModel({
      cfg: params.cfg,
      workspaceDir: params.workspaceDir,
      providerId: "codex",
      capability: "image",
      providerRegistry: new Map([[provider.id, provider]]),
      includeConfiguredImageModels: false,
    });
    return model ? { model } : undefined;
  };
  const resolveImplicitOpenAiImageCandidate = (openAiModel: string): string | null => {
    const decision = resolveOpenAiImageMediaCandidate({
      cfg: params.cfg,
      workspaceDir: params.workspaceDir,
      authStore: params.authStore,
      openAiModel,
      resolveCodexMediaRoute,
    });
    if (decision.kind === "substitute") {
      verifiedSubstituteProvider = decision.provider;
      return decision.ref;
    }
    return decision.kind === "keep" ? decision.ref : null;
  };

  const primaryVisionModelId = resolveCatalogVisionDefaultModel(
    params.cfg,
    params.preparedModelRuntime,
  )?.model;
  const providerVisionFromConfig =
    primary &&
    resolveProviderVisionModelFromConfig({
      cfg: params.cfg,
      provider: primary.provider,
    });
  const primaryModelId = !primary
    ? undefined
    : providerVisionFromConfig
      ? providerVisionFromConfig.slice(providerVisionFromConfig.indexOf("/") + 1)
      : resolveDefaultMediaModel({
          cfg: params.cfg,
          workspaceDir: params.workspaceDir,
          providerId: primary.provider,
          capability: "image",
          includeConfiguredImageModels: !isMinimaxVlmProvider(primary.provider),
        });
  const resolvePrimaryCandidate = (modelId: string, configuredRef?: string | null) =>
    primary?.provider === "openai"
      ? resolveImplicitOpenAiImageCandidate(modelId)
      : (configuredRef ?? `${primary?.provider}/${modelId}`);
  const primaryCandidates = !primary
    ? []
    : [
        ...(primaryVisionModelId ? [resolvePrimaryCandidate(primaryVisionModelId)] : []),
        ...(providerVisionFromConfig || primaryModelId
          ? [resolvePrimaryCandidate(primaryModelId ?? "", providerVisionFromConfig)]
          : isMinimaxVlmProvider(primary.provider)
            ? [`${primary.provider}/MiniMax-VL-01`]
            : []),
      ];

  const rawAutoCandidates = resolveAutoMediaKeyProviders({
    cfg: params.cfg,
    workspaceDir: params.workspaceDir,
    capability: "image",
  }).map((providerId) => {
    const modelId = resolveDefaultMediaModel({
      cfg: params.cfg,
      workspaceDir: params.workspaceDir,
      providerId,
      capability: "image",
      includeConfiguredImageModels: !isMinimaxVlmProvider(providerId),
    });
    if (!modelId) {
      return null;
    }
    return providerId === "openai"
      ? resolveImplicitOpenAiImageCandidate(modelId)
      : `${providerId}/${modelId}`;
  });
  const allCandidates = [...primaryCandidates, ...rawAutoCandidates];
  const autoCandidates = rawAutoCandidates.filter((candidate) => {
    const provider = modelRefProvider(candidate);
    return (
      !provider ||
      provider !== normalizeMediaProviderId(provider) ||
      !isMinimaxVlmProvider(provider) ||
      !allCandidates.some((other) => isExecutionAliasCandidateForProvider(other, provider))
    );
  });
  const defaultPrimaryIsImplicit = !resolveAgentModelPrimaryValue(
    params.cfg?.agents?.defaults?.model,
  );
  const primaryAliasCandidates =
    defaultPrimaryIsImplicit && primary
      ? autoCandidates.filter((candidate) =>
          isExecutionAliasCandidateForProvider(candidate, primary.provider),
        )
      : [];
  const remainingAutoCandidates =
    primaryAliasCandidates.length === 0
      ? autoCandidates
      : autoCandidates.filter((candidate) => !primaryAliasCandidates.includes(candidate));

  return buildToolModelConfigFromCandidates({
    explicit,
    cfg: params.cfg,
    workspaceDir: params.workspaceDir,
    authStore: params.authStore,
    candidates: [...primaryAliasCandidates, ...primaryCandidates, ...remainingAutoCandidates],
    isProviderConfigured: (provider) =>
      verifiedSubstituteProvider && provider === verifiedSubstituteProvider ? true : undefined,
  });
}

export function createImageTool(options?: {
  config?: OpenClawConfig;
  agentId?: string;
  agentDir?: string;
  authProfileStore?: AuthProfileStore;
  workspaceDir?: string;
  preparedModelRuntime?: PreparedModelRuntimeSnapshot;
  sandbox?: MediaToolSandbox;
  cwd?: string;
  fsPolicy?: ToolFsPolicy;
  mediaHostReadAllowed?: boolean;
  agentChannel?: string | null;
  agentAccountId?: string | null;
  currentChannelId?: string | null;
  modelHasVision?: boolean;
}): AnyAgentTool | null {
  const agentDir = options?.agentDir?.trim();
  const modelHasVision = options?.modelHasVision === true;
  const explicit = coerceImageModelConfig(options?.config);
  if (!agentDir) {
    if (hasToolModelConfig(explicit)) {
      throw new Error("createImageTool requires agentDir when enabled");
    }
    return null;
  }
  const explicitImageModelConfig =
    !modelHasVision && hasToolModelConfig(explicit)
      ? resolveConfiguredImageModelRefs({
          cfg: options?.config,
          imageModelConfig: explicit,
        })
      : null;
  const remoteMediaSsrfPolicy = options?.config?.tools?.web?.fetch?.ssrfPolicy;

  const description = modelHasVision
    ? "Load image(s) into private model context for inspection: path accepts one local image path or permitted URL; paths accepts up to maxImages entries (20 by default). Does not display, attach, or send files to the user. Prompt images are already visible."
    : explicitImageModelConfig
      ? "Inspect image(s) in private model context with the configured model: path accepts one local image path or permitted URL; paths accepts up to maxImages entries (20 by default). Does not display, attach, or send files to the user."
      : "Inspect image(s) in private model context with available vision: path accepts one local image path or permitted URL; paths accepts up to maxImages entries (20 by default). Does not display, attach, or send files to the user.";

  return {
    label: "View Image",
    name: "view_image",
    description,
    ...(modelHasVision ? { catalogMode: "direct-only" as const } : {}),
    parameters: modelHasVision ? NativeVisionImageToolSchema : ImageToolSchema,
    execute: async (_toolCallId, args, suppliedSignal) =>
      runWithAsyncWorkResources(async (onAcquired) => {
        const record = asRecord(args);
        const capturedOperator = await captureAmbientGatewayOperatorAuthority({
          missingBindingError: () =>
            new Error("Image analysis requires its current Gateway binding."),
          retainInherited: true,
        });
        if (capturedOperator.release) {
          onAcquired({ release: capturedOperator.release });
        }
        const operatorAuthority = capturedOperator.authority;
        const signal = operatorAuthority?.signal
          ? suppliedSignal
            ? AbortSignal.any([suppliedSignal, operatorAuthority.signal])
            : operatorAuthority.signal
          : suppliedSignal;
        const assertCurrent = () => {
          capturedOperator.assertInvocationCurrent?.();
          signal?.throwIfAborted();
        };
        assertCurrent();
        const pathInputs = normalizeMediaReferenceList([
          ...(typeof record.path === "string" ? [record.path] : []),
          ...filterStringEntries(record.paths),
        ]);
        if (pathInputs.length === 0) {
          throw new Error("path required");
        }

        const maxImages = readPositiveIntegerParam(record, "maxImages") ?? DEFAULT_MAX_IMAGES;
        if (pathInputs.length > maxImages) {
          return textResult(
            `Too many images: ${pathInputs.length} provided, maximum is ${maxImages}. Please reduce the number of images.`,
            { error: "too_many_images", count: pathInputs.length, max: maxImages },
          );
        }

        const {
          prompt: promptRaw,
          modelOverride,
          maxBytesMb,
        } = resolveMediaAnalysisParams(record, DEFAULT_PROMPT);
        const maxBytesMbLimit =
          maxBytesMb ?? asPositiveFiniteNumber(options?.config?.agents?.defaults?.mediaMaxMb);
        const maxBytes =
          maxBytesMbLimit === undefined ? undefined : Math.floor(maxBytesMbLimit * 1024 * 1024);
        let imageRoute:
          | { kind: "native" }
          | {
              kind: "fallback";
              imageModelConfig: ImageModelConfig;
              imageCompression: ImageCompressionPolicy;
            };
        if (modelHasVision) {
          imageRoute = { kind: "native" };
        } else {
          let imageModelConfig =
            explicitImageModelConfig ??
            resolveImageModelConfigForOverride({
              cfg: options?.config,
              modelOverride,
            });
          if (!imageModelConfig) {
            const authStore = await prepareToolAuthProfileStore(options);
            assertCurrent();
            imageModelConfig = resolveImageModelConfigForTool({
              cfg: options?.config,
              workspaceDir: options?.workspaceDir,
              authStore,
              preparedModelRuntime: options?.preparedModelRuntime,
            });
          }
          if (!imageModelConfig) {
            throw new Error(
              "No image model is configured. Set agents.defaults.imageModel or configure an image-capable provider.",
            );
          }
          const imageCompression = await prepareImageCompressionPolicy({
            abortSignal: signal,
            cfg: options?.config,
            imageModelConfig,
            modelOverride,
            imageCount: pathInputs.length,
            agentDir,
            workspaceDir: options?.workspaceDir,
            preparedModelRuntime: options?.preparedModelRuntime,
            operatorAuthority,
          });
          assertCurrent();
          imageRoute = { kind: "fallback", imageModelConfig, imageCompression };
        }
        const imageCompression =
          imageRoute.kind === "fallback" ? imageRoute.imageCompression : undefined;
        const nativeSanitizationLimits =
          imageRoute.kind === "native"
            ? resolveImageSanitizationLimits(options?.config)
            : undefined;
        const nativeMaxDimensionPx =
          nativeSanitizationLimits?.maxDimensionPx ?? DEFAULT_IMAGE_MAX_DIMENSION_PX;
        const deferPreservableImageOptimization =
          imageRoute.kind === "native" && maxBytes === undefined && nativeMaxDimensionPx < 2048
            ? {
                maxInputBytes: MAX_IMAGE_INPUT_BYTES,
                maxInputPixels: MAX_IMAGE_DOWNSCALE_SOURCE_PIXELS,
                targetMaxDimensionPx: nativeMaxDimensionPx,
              }
            : undefined;
        const sandboxConfig = resolveMediaToolSandboxConfig(
          options?.sandbox,
          options?.fsPolicy?.workspaceOnly,
        );

        const preparedInputs: Array<{
          normalizedRef: string;
          refInfo: ReturnType<typeof classifyMediaReferenceSource>;
        }> = [];
        for (const pathRawInput of pathInputs) {
          signal?.throwIfAborted();
          const imageRaw = pathRawInput.startsWith("@")
            ? pathRawInput.slice(1).trim()
            : pathRawInput;
          const normalizedRef = normalizeMediaReferenceSource(imageRaw);
          const refInfo = classifyMediaReferenceSource(normalizedRef);
          if (refInfo.hasUnsupportedScheme) {
            return textResult(
              `Unsupported image reference: ${pathRawInput}. Use a file path, a file:// URL, a data: URL, or an http(s) URL.`,
              {
                error: "unsupported_image_reference",
                path: pathRawInput,
              },
            );
          }
          if (sandboxConfig && refInfo.isHttpUrl) {
            throw new Error("Sandboxed view_image does not allow remote URLs.");
          }
          preparedInputs.push({ normalizedRef, refInfo });
        }

        const mediaInboundRoots = resolveMediaToolInboundRoots({
          workspaceOnly: options?.fsPolicy?.workspaceOnly === true,
          cfg: options?.config,
          channelId: options?.agentChannel ?? options?.currentChannelId,
          accountId: options?.agentAccountId,
        });
        const imageWebMedia = await import("../../media/web-media.js");
        signal?.throwIfAborted();

        const loadPreparedImage = async (
          { normalizedRef, refInfo }: (typeof preparedInputs)[number],
          loadSignal: AbortSignal | undefined,
        ): Promise<LoadedImageForTool> => {
          loadSignal?.throwIfAborted();
          const { isDataUrl, isHttpUrl } = refInfo;
          const {
            resolvedPath,
            localRoots: mediaLocalRoots,
            rewrittenFrom,
          } = await resolveMediaToolReferenceAccess({
            input: normalizedRef,
            isDataUrl,
            workspaceDir: options?.workspaceDir,
            cwd: options?.cwd,
            fsPolicy: options?.fsPolicy,
            mediaHostReadAllowed: options?.mediaHostReadAllowed,
            sandbox: sandboxConfig,
          });
          let resolvedImage = resolvedPath ?? normalizedRef;
          loadSignal?.throwIfAborted();

          let media: WebMediaResult;
          if (isDataUrl) {
            const decoded = decodeDataUrl(resolvedImage, { maxBytes });
            media = await imageWebMedia.optimizeImageBufferForWebMedia({
              buffer: decoded.buffer,
              contentType: decoded.mimeType,
              maxBytes,
              imageCompression,
              deferPreservableImageOptimization,
            });
          } else {
            const loadOptions = {
              maxBytes,
              imageCompression,
              deferPreservableImageOptimization,
              ...(sandboxConfig
                ? {
                    sandboxValidated: true,
                    readFile: createSandboxBridgeReadFile({ sandbox: sandboxConfig }),
                  }
                : {
                    localRoots: mediaLocalRoots,
                    inboundRoots: mediaInboundRoots,
                    ssrfPolicy: remoteMediaSsrfPolicy,
                    ...(isHttpUrl
                      ? {
                          readIdleTimeoutMs: REMOTE_MEDIA_READ_IDLE_TIMEOUT_MS,
                          bodyTimeoutMs: DEFAULT_MEDIA_TOTAL_TIMEOUT_MS,
                        }
                      : {}),
                    ...(loadSignal ? { requestInit: { signal: loadSignal } } : {}),
                  }),
            };
            try {
              media = await retryMissingFileAfterEarlierCalls(
                () => imageWebMedia.loadWebMedia(resolvedImage, loadOptions),
                loadSignal,
              );
            } catch (error) {
              if (
                sandboxConfig ||
                isHttpUrl ||
                refInfo.isFileUrl ||
                refInfo.isMediaStoreUrl ||
                !(error instanceof LocalMediaAccessError) ||
                error.code !== "not-found"
              ) {
                throw error;
              }
              const sourceReadCap = imageWebMedia.resolveWebMediaSourceReadCap(maxBytes);
              const selected = await selectReadPathVariant(
                resolvedImage,
                error,
                async (candidate) => {
                  loadSignal?.throwIfAborted();
                  try {
                    await using probe = await openLocalMediaFile(candidate, mediaLocalRoots, {
                      inboundRoots: mediaInboundRoots,
                      maxBytes: sourceReadCap,
                    });
                    return probe.stat;
                  } catch (probeError) {
                    return imageWebMedia.rethrowLocalMediaReadError(
                      probeError,
                      candidate,
                      sourceReadCap,
                    );
                  }
                },
                isMissingPathError,
              );
              if (selected.kind === "missing") {
                throw error;
              }
              if (selected.kind === "ambiguous") {
                throw new Error(
                  `Image path is ambiguous: ${resolvedImage}. Use the exact filename.`,
                  { cause: error },
                );
              }
              loadSignal?.throwIfAborted();
              resolvedImage = selected.absolutePath;
              media = await imageWebMedia.loadWebMedia(resolvedImage, loadOptions);
            }
          }
          loadSignal?.throwIfAborted();
          if (media.kind !== "image") {
            throw new Error(`Unsupported media type: ${media.kind}`);
          }

          const mimeType = media.contentType ?? "image/png";
          return {
            buffer: media.buffer,
            mimeType,
            resolvedInput: resolvedImage,
            ...(rewrittenFrom ? { rewrittenFrom } : {}),
          };
        };

        const loadedImages: LoadedImageForTool[] = [];
        const hasRemoteUrl = preparedInputs.some((input) => input.refInfo.isHttpUrl);
        if (preparedInputs.length === 1 || hasRemoteUrl) {
          for (const input of preparedInputs) {
            loadedImages.push(await loadPreparedImage(input, signal));
          }
        } else {
          const batchAbort = new AbortController();
          const loadSignal = signal
            ? AbortSignal.any([signal, batchAbort.signal])
            : batchAbort.signal;
          const outcomes = await pMap(
            preparedInputs,
            async (input) => {
              try {
                return { ok: true as const, value: await loadPreparedImage(input, loadSignal) };
              } catch (error) {
                batchAbort.abort(error);
                return { ok: false as const, error };
              }
            },
            { concurrency: 4, stopOnError: false },
          );
          for (const outcome of outcomes) {
            if (!outcome.ok) {
              throw outcome.error;
            }
            loadedImages.push(outcome.value);
          }
        }

        if (imageRoute.kind === "native") {
          const content = await sanitizeContentBlocksImages(
            loadedImages.map((image) => ({
              type: "image" as const,
              data: image.buffer.toString("base64"),
              mimeType: image.mimeType,
            })),
            "image:native",
            { ...nativeSanitizationLimits, verifyDecodability: true },
          );
          const retainedImages = loadedImages.filter(
            (_, index) => content[index]?.type === "image",
          );
          const result: AgentToolResult<unknown> = {
            content: [
              {
                type: "text",
                text: `Loaded ${retainedImages.length} image${retainedImages.length === 1 ? "" : "s"} into private model context for inspection; not displayed, attached, or sent to the user.`,
              },
              ...content,
            ],
            details: {
              transport: "native",
              ...buildMediaReferenceDetails(retainedImages, "image", { includeEmpty: true }),
              media: { outbound: false },
            },
          };
          signal?.throwIfAborted();
          return result;
        }

        signal?.throwIfAborted();
        const result = await runImagePrompt({
          signal,
          operatorAuthority,
          assertCurrent,
          cfg: options?.config,
          agentId: options?.agentId,
          agentDir,
          authStore: options?.authProfileStore,
          imageModelConfig: imageRoute.imageModelConfig,
          modelOverride,
          prompt: promptRaw,
          images: loadedImages,
          workspaceDir: options?.workspaceDir,
          preparedModelRuntime: options?.preparedModelRuntime,
        });

        const output = buildTextToolResult(
          result,
          buildMediaReferenceDetails(loadedImages, "image"),
        );
        output.content.push({
          type: "text",
          text: `Image model: ${result.provider}/${result.model}`,
        });
        return output;
      }),
  };
}
