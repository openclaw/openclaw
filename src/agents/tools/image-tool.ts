import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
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
import {
  assertLocalMediaAllowed,
  LocalMediaAccessError,
  openLocalMediaFile,
} from "../../media/local-media-access.js";
import {
  classifyMediaReferenceSource,
  normalizeMediaReferenceSource,
} from "../../media/media-reference.js";
import type { ImageCompressionPolicy, WebMediaResult } from "../../media/web-media.js";
import { resolvePluginCapabilityProvider } from "../../plugins/capability-provider-runtime.js";
import {
  getCurrentPluginMetadataSnapshot,
  withPluginMetadataSnapshotScope,
} from "../../plugins/current-plugin-metadata-snapshot.js";
import { listAvailableManifestContractPlugins } from "../../plugins/manifest-contract-eligibility.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import { runWithAsyncWorkResources } from "../../shared/async-work-resources.js";
import { bindLocalImageCheck } from "../agent-tool-availability.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { resolveImageSanitizationLimits } from "../image-sanitization.js";
import { isMinimaxVlmProvider } from "../minimax-vlm.js";
import { resolveProviderEnvAuthLookupMaps } from "../model-auth-env-vars.js";
import type { PreparedModelRuntimeSnapshot } from "../prepared-model-runtime.js";
import { retryMissingFileAfterEarlierCalls } from "../retry-missing-file.js";
import type { AgentToolResult } from "../runtime/index.js";
import { createSandboxBridgeReadFile } from "../sandbox-media-paths.js";
import { optionalFiniteNumberSchema, optionalPositiveIntegerSchema } from "../schema/typebox.js";
import { selectReadPathVariant } from "../sessions/tools/path-utils.js";
import type { ToolFsPolicy } from "../tool-fs-policy.js";
import { sanitizeContentBlocksImages } from "../tool-images.js";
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
  hintMetadata?: PluginMetadataSnapshot | null;
}): ImageModelConfig | null {
  const explicit = coerceImageModelConfig(params.cfg);
  if (hasToolModelConfig(explicit)) {
    return resolveConfiguredImageModelRefs({
      cfg: params.cfg,
      imageModelConfig: explicit,
    });
  }

  if (params.hintMetadata === null && (params.authStore || !params.cfg?.models?.providers)) {
    return null;
  }
  const primary = resolveDefaultModelRef(
    params.cfg,
    params.hintMetadata === null ? [] : params.hintMetadata,
  );
  const authMaps = params.hintMetadata
    ? resolveProviderEnvAuthLookupMaps({
        config: params.cfg,
        workspaceDir: params.workspaceDir,
        metadataSnapshot: params.hintMetadata,
      })
    : undefined;
  const runtimeLookup =
    params.hintMetadata === undefined
      ? undefined
      : {
          envApiKey: {
            aliasMap: authMaps?.aliasMap ?? {},
            candidateMap: authMaps?.envCandidateMap ?? {},
            authEvidenceMap: authMaps?.authEvidenceMap ?? {},
            skipSetupProviderFallback: true,
          },
        };
  let verifiedSubstituteProvider: string | undefined;
  const resolveCodexMediaRoute = () => {
    const preparedProviders =
      params.preparedModelRuntime?.mediaCapabilityProviders?.mediaUnderstandingProviders;
    if (params.hintMetadata !== undefined && params.cfg?.plugins?.enabled === false) {
      return undefined;
    }
    if (params.hintMetadata !== undefined && !preparedProviders) {
      const snapshot = params.hintMetadata;
      if (!snapshot) {
        return undefined;
      }
      const eligible = listAvailableManifestContractPlugins({
        snapshot,
        config: params.cfg,
        contract: "mediaUnderstandingProviders",
        value: "codex",
      });
      if (!eligible.length) {
        return undefined;
      }
      const model = resolveDefaultMediaModel({
        metadataSnapshot: params.hintMetadata,
        cfg: params.cfg,
        workspaceDir: params.workspaceDir,
        providerId: "codex",
        capability: "image",
        includeConfiguredImageModels: false,
      });
      return model ? { model } : undefined;
    }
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
      metadataSnapshot: params.hintMetadata,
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
      allowExternalCli: params.hintMetadata === undefined,
      runtimeLookup,
      resolveCodexMediaRoute,
    });
    if (decision.kind === "substitute") {
      verifiedSubstituteProvider = decision.provider;
      return decision.ref;
    }
    return decision.kind === "keep" ? decision.ref : null;
  };

  const primaryVisionModelId =
    primary &&
    resolveCatalogVisionDefaultModel(params.cfg, params.preparedModelRuntime, primary)?.model;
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
          metadataSnapshot: params.hintMetadata,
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
    metadataSnapshot: params.hintMetadata,
    cfg: params.cfg,
    workspaceDir: params.workspaceDir,
    capability: "image",
  }).map((providerId) => {
    const modelId = resolveDefaultMediaModel({
      metadataSnapshot: params.hintMetadata,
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
    runtimeLookup,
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
  const hintMetadata =
    options?.preparedModelRuntime?.metadataSnapshot ??
    getCurrentPluginMetadataSnapshot({
      config: options?.config,
      workspaceDir: options?.workspaceDir,
      allowSynchronousPolicyRead: false,
    }) ??
    null;
  const remoteMediaSsrfPolicy = options?.config?.tools?.web?.fetch?.ssrfPolicy;

  const description = modelHasVision
    ? "Load image(s) into private model context for inspection: path accepts one local image path or permitted URL; paths accepts up to maxImages entries (20 by default). Does not display, attach, or send files to the user. Prompt images are already visible."
    : explicitImageModelConfig
      ? "Inspect image(s) in private model context with the configured model: path accepts one local image path or permitted URL; paths accepts up to maxImages entries (20 by default). Does not display, attach, or send files to the user."
      : "Inspect image(s) in private model context with available vision: path accepts one local image path or permitted URL; paths accepts up to maxImages entries (20 by default). Does not display, attach, or send files to the user.";

  const mediaMaxMb = asPositiveFiniteNumber(options?.config?.agents?.defaults?.mediaMaxMb);
  const inboundRoots = () =>
    resolveMediaToolInboundRoots({
      workspaceOnly: options?.fsPolicy?.workspaceOnly === true,
      cfg: options?.config,
      channelId: options?.agentChannel ?? options?.currentChannelId,
      accountId: options?.agentAccountId,
    });
  const byteLimit = (mb = mediaMaxMb) =>
    mb === undefined ? undefined : Math.floor(mb * 1024 * 1024);
  const captureOperator = async (
    onAcquired: (resources: { release: () => void }) => void,
    suppliedSignal?: AbortSignal,
  ) => {
    const capturedOperator = await captureAmbientGatewayOperatorAuthority({
      missingBindingError: () => new Error("Image analysis requires its current Gateway binding."),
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
    return { operatorAuthority, signal, assertCurrent };
  };
  const prepareRoute = async (
    { operatorAuthority, signal, assertCurrent }: Awaited<ReturnType<typeof captureOperator>>,
    imageCount: number,
    { modelOverride, localOnly }: { modelOverride?: string; localOnly?: boolean },
  ) => {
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
        const authStore = localOnly
          ? options?.authProfileStore
          : await prepareToolAuthProfileStore(options);
        assertCurrent();
        const select = () =>
          resolveImageModelConfigForTool({
            hintMetadata: localOnly ? hintMetadata : undefined,
            cfg: options?.config,
            workspaceDir: options?.workspaceDir,
            authStore,
            preparedModelRuntime: options?.preparedModelRuntime,
          });
        imageModelConfig =
          localOnly && hintMetadata
            ? withPluginMetadataSnapshotScope(hintMetadata, select, {
                config: options?.config,
                workspaceDir: options?.workspaceDir,
                trustConfigIdentity: true,
              })
            : select();
      }
      if (!imageModelConfig) {
        throw new Error(
          "No image model is configured. Set agents.defaults.imageModel or configure an image-capable provider.",
        );
      }
      const imageCompression = await prepareImageCompressionPolicy({
        hintMetadata: localOnly ? hintMetadata : undefined,
        abortSignal: signal,
        cfg: options?.config,
        imageModelConfig,
        modelOverride,
        imageCount,
        agentDir,
        workspaceDir: options?.workspaceDir,
        preparedModelRuntime: options?.preparedModelRuntime,
        operatorAuthority,
      });
      assertCurrent();
      imageRoute = { kind: "fallback", imageModelConfig, imageCompression };
    }
    return imageRoute;
  };
  const tool: AnyAgentTool = {
    label: "View Image",
    name: "view_image",
    description,
    ...(modelHasVision ? { catalogMode: "direct-only" as const } : {}),
    parameters: modelHasVision ? NativeVisionImageToolSchema : ImageToolSchema,
    execute: async (_toolCallId, args, suppliedSignal) =>
      runWithAsyncWorkResources(async (onAcquired) => {
        const record = asRecord(args);
        const context = await captureOperator(onAcquired, suppliedSignal);
        const { operatorAuthority, signal, assertCurrent } = context;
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
        const maxBytes = byteLimit(maxBytesMb);
        const imageRoute = await prepareRoute(context, pathInputs.length, { modelOverride });
        const imageCompression =
          imageRoute.kind === "fallback" ? imageRoute.imageCompression : undefined;
        const sandboxConfig = resolveMediaToolSandboxConfig(
          options?.sandbox,
          options?.fsPolicy?.workspaceOnly,
        );

        const loadedImages: LoadedImageForTool[] = [];

        for (const pathRawInput of pathInputs) {
          signal?.throwIfAborted();
          const imageRaw = pathRawInput.startsWith("@")
            ? pathRawInput.slice(1).trim()
            : pathRawInput;
          const normalizedRef = normalizeMediaReferenceSource(imageRaw);

          const refInfo = classifyMediaReferenceSource(normalizedRef);
          const { isDataUrl, isHttpUrl } = refInfo;
          if (refInfo.hasUnsupportedScheme) {
            return textResult(
              `Unsupported image reference: ${pathRawInput}. Use a file path, a file:// URL, a data: URL, or an http(s) URL.`,
              {
                error: "unsupported_image_reference",
                path: pathRawInput,
              },
            );
          }

          if (sandboxConfig && isHttpUrl) {
            throw new Error("Sandboxed view_image does not allow remote URLs.");
          }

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
          const mediaInboundRoots = inboundRoots();
          const imageWebMedia = await import("../../media/web-media.js");
          signal?.throwIfAborted();

          let media: WebMediaResult;
          if (isDataUrl) {
            const decoded = decodeDataUrl(resolvedImage, { maxBytes });
            media = await imageWebMedia.optimizeImageBufferForWebMedia({
              buffer: decoded.buffer,
              contentType: decoded.mimeType,
              maxBytes,
              imageCompression,
            });
          } else {
            const loadOptions = {
              maxBytes,
              imageCompression,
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
                    ...(signal ? { requestInit: { signal } } : {}),
                  }),
            };
            try {
              media = await retryMissingFileAfterEarlierCalls(
                () => imageWebMedia.loadWebMedia(resolvedImage, loadOptions),
                signal,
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
                  signal?.throwIfAborted();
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
              signal?.throwIfAborted();
              resolvedImage = selected.absolutePath;
              media = await imageWebMedia.loadWebMedia(resolvedImage, loadOptions);
            }
          }
          signal?.throwIfAborted();
          if (media.kind !== "image") {
            throw new Error(`Unsupported media type: ${media.kind}`);
          }

          const mimeType = media.contentType ?? "image/png";
          loadedImages.push({
            buffer: media.buffer,
            mimeType,
            resolvedInput: resolvedImage,
            ...(rewrittenFrom ? { rewrittenFrom } : {}),
          });
        }

        if (imageRoute.kind === "native") {
          const content = await sanitizeContentBlocksImages(
            loadedImages.map((image) => ({
              type: "image" as const,
              data: image.buffer.toString("base64"),
              mimeType: image.mimeType,
            })),
            "image:native",
            { ...resolveImageSanitizationLimits(options?.config), verifyDecodability: true },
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
  return bindLocalImageCheck(tool, {
    cwd: options?.cwd ?? options?.fsPolicy?.root ?? options?.workspaceDir,
    accepts: async (buffer, contentType, input) => {
      if (!options?.sandbox) {
        const { resolvedPath, localRoots } = await resolveMediaToolReferenceAccess({
          input,
          isDataUrl: false,
          workspaceDir: options?.workspaceDir,
          cwd: options?.cwd,
          fsPolicy: options?.fsPolicy,
          mediaHostReadAllowed: options?.mediaHostReadAllowed,
        });
        if (!resolvedPath) {
          return false;
        }
        await assertLocalMediaAllowed(resolvedPath, localRoots, { inboundRoots: inboundRoots() });
      }
      const media = await import("../../media/web-media.js");
      const maxBytes = byteLimit();
      if (buffer.length > media.resolveWebMediaSourceReadCap(maxBytes)) {
        return false;
      }
      return runWithAsyncWorkResources(async (onAcquired) => {
        const context = await captureOperator(onAcquired);
        const route = await prepareRoute(context, 1, { localOnly: true });
        const imageCompression = route.kind === "fallback" ? route.imageCompression : undefined;
        context.assertCurrent();
        return media.canSuggestLocalImage(buffer, contentType, maxBytes, imageCompression);
      });
    },
  });
}
