import { createHash } from "node:crypto";
import { extnameFromAnyPath } from "@openclaw/media-core/file-name";
import { extensionForMime } from "@openclaw/media-core/mime";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { Type } from "typebox";
import { readOperatorToolRunAuthority } from "../../gateway/operator-invocation-authority.js";
import type { ImageGenerationSourceImage } from "../../image-generation/asset-types.js";
import { sniffImageMimeType } from "../../image-generation/image-assets.js";
import { normalizeImageGenerationResolution } from "../../image-generation/resolution.js";
import {
  generateImage,
  resolveImageGenerationModelCapabilities,
} from "../../image-generation/runtime.js";
import type {
  ImageGenerationOpenAIOptions,
  ImageGenerationProviderOptions,
  ImageGenerationResolution,
} from "../../image-generation/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { parseImageGenerationModelRef } from "../../media-generation/model-ref.js";
import { withImageGenerationProviders } from "../../media-generation/registry.js";
import { resolveReferenceImageCapabilityError } from "../../media-generation/runtime-shared.js";
import { resolveGeneratedMediaMaxBytes } from "../../media/configured-max-bytes.js";
import { readImageMetadataFromHeader } from "../../media/image-header-metadata.js";
import { encodeImageWithinBytes, getImageMetadata } from "../../media/media-services.js";
import { formatMediaSize } from "../../media/store.shared.js";
import { readSnakeCaseParamRaw } from "../../param-key.js";
import { createEnumOptionParser } from "../../shared/enum-option.js";
import { buildMediaGenerationRequestKey } from "../media-generation-task-status-shared.js";
import { optionalStringEnum } from "../schema/string-enum.js";
import {
  asToolParamsRecord,
  ToolInputError,
  readNonNegativeIntegerParam,
  readPositiveIntegerParam,
  readToolStringParam,
  type AnyAgentTool,
} from "./common.js";
import { persistGeneratedMediaBuffers } from "./generated-media-batch-persistence.js";
import { createImageGenerateReviewActionResult } from "./image-generate-review-actions.js";
import {
  createImageGenerateDuplicateGuardResult,
  createImageGenerateListActionResult,
  createImageGenerateStatusActionResult,
} from "./image-generate-tool.actions.js";
import type { MediaGenerationTaskHandle } from "./media-generate-background-shared.js";
import {
  imageGenerationTaskLifecycle,
  prepareMediaGenerationTask,
  resolveMediaGenerateToolContext,
  type MediaGenerateToolOptions,
} from "./media-generate-background.js";
import {
  buildMediaGenerateToolExecutionResult,
  buildSavedMediaAttachment,
} from "./media-generate-result-shared.js";
import {
  createMediaGenerateExecute,
  MEDIA_GENERATE_MODEL_CHOICE_GUIDANCE,
} from "./media-generate-tool-actions-shared.js";
import { acquireMediaGenerationToolProviders } from "./media-generation-tool-providers.js";
import {
  buildMediaReferenceDetails,
  createCapabilityProviderRuntimeDeps,
  MEDIA_GENERATE_DESCRIPTIONS,
  loadMediaToolReferences,
  normalizeMediaReferenceInputs,
  readGenerationTimeoutMs,
  resolveSelectedCapabilityProvider,
} from "./media-tool-shared.js";

const DEFAULT_COUNT = 1;
const MAX_COUNT = 4;
const MAX_REFERENCE_IMAGE_INPUTS = 16;
const DEFAULT_RESOLUTION: ImageGenerationResolution = "1K";
const GENERATED_IMAGE_MEDIA_SUBDIR = "tool-image-generation";
const SUPPORTED_QUALITIES = ["low", "medium", "high", "xhigh", "max", "auto"] as const;
const SUPPORTED_OUTPUT_FORMATS = ["png", "jpeg", "webp"] as const;
const SUPPORTED_BACKGROUNDS = ["transparent", "opaque", "auto"] as const;
const SUPPORTED_OPENAI_MODERATIONS = ["low", "auto"] as const;
const SUPPORTED_FAL_CREATIVITY = ["raw", "low", "medium", "high"] as const;
const SUPPORTED_ASPECT_RATIOS = [
  "1:1",
  "2:1",
  "20:9",
  "19.5:9",
  "2:3",
  "3:2",
  "2.35:1",
  "3:4",
  "4:3",
  "4:5",
  "5:4",
  "9:16",
  "9:19.5",
  "9:20",
  "16:9",
  "21:9",
  "1:2",
  "4:1",
  "1:4",
  "8:1",
  "1:8",
] as const;

const log = createSubsystemLogger("agents/tools/image-generate");

const ImageGenerateToolSchema = Type.Object({
  action: Type.Optional(
    Type.String({
      description:
        "generate (default), list, status, review (list held candidates), deliver (approve exact taskId), supersede (suppress exact taskId).",
    }),
  ),
  prompt: Type.Optional(Type.String({ description: "Image prompt." })),
  deliveryMode: optionalStringEnum(["review"], {
    description:
      "Opt in to agent review before visible delivery. Saved candidates remain held until action=deliver for their exact taskId; default sends automatically.",
  }),
  taskId: Type.Optional(
    Type.String({
      description:
        "Exact task for action=review|deliver|supersede. Supersede preserves accepted paid generation and suppresses only that task delivery.",
    }),
  ),
  cursor: Type.Optional(
    Type.String({
      description:
        "For action=review without taskId: pass nextCursor from the previous candidate page.",
    }),
  ),
  image: Type.Optional(
    Type.String({
      description: "Reference image path/URL for edit.",
    }),
  ),
  images: Type.Optional(
    Type.Array(Type.String(), {
      description: `Reference images for edit or style reference; max ${MAX_REFERENCE_IMAGE_INPUTS}.`,
    }),
  ),
  model: Type.Optional(
    Type.String({
      description:
        "Provider/model override, e.g. openai/gpt-image-2; transparent OpenAI: openai/gpt-image-1.5.",
    }),
  ),
  filename: Type.Optional(Type.String({ description: MEDIA_GENERATE_DESCRIPTIONS.filename })),
  size: Type.Optional(
    Type.String({
      description: "Size hint: 1024x1024, 1536x1024, 1024x1536, 2048x2048, 3840x2160.",
    }),
  ),
  aspectRatio: Type.Optional(
    Type.String({
      description:
        "Aspect ratio: 1:1, 2:1, 20:9, 19.5:9, 2:3, 3:2, 2.35:1, 3:4, 4:3, 4:5, 5:4, 9:16, 9:19.5, 9:20, 16:9, 21:9, 1:2, 4:1, 1:4, 8:1, 1:8.",
    }),
  ),
  resolution: Type.Optional(
    Type.String({
      description: "Resolution: 1K, 2K, 4K; useful for Google.",
    }),
  ),
  quality: optionalStringEnum(SUPPORTED_QUALITIES, {
    description: "Quality: low, medium, high, xhigh, max, auto; model-specific.",
  }),
  outputFormat: optionalStringEnum(SUPPORTED_OUTPUT_FORMATS, {
    description: "Output format: png, jpeg, webp.",
  }),
  background: optionalStringEnum(SUPPORTED_BACKGROUNDS, {
    description: "Background: transparent, opaque, auto. Transparent needs png/webp output.",
  }),
  openai: Type.Optional(
    Type.Object({
      background: optionalStringEnum(SUPPORTED_BACKGROUNDS, {
        description:
          "OpenAI background: transparent, opaque, auto. Transparent needs png/webp; default model routes to gpt-image-1.5.",
      }),
      moderation: optionalStringEnum(SUPPORTED_OPENAI_MODERATIONS, {
        description: "OpenAI moderation: low, auto.",
      }),
      outputCompression: Type.Optional(
        Type.Integer({
          description: "OpenAI jpeg/webp compression 0-100.",
          minimum: 0,
          maximum: 100,
        }),
      ),
      user: Type.Optional(
        Type.String({
          description: "OpenAI stable end-user id.",
        }),
      ),
    }),
  ),
  fal: Type.Optional(
    Type.Object({
      creativity: optionalStringEnum(SUPPORTED_FAL_CREATIVITY, {
        description: "fal Krea creativity: raw, low, medium, high.",
      }),
    }),
  ),
  count: Type.Optional(
    Type.Integer({
      description: `Image count 1-${MAX_COUNT}.`,
      minimum: 1,
      maximum: MAX_COUNT,
    }),
  ),
  timeoutMs: Type.Optional(
    Type.Integer({
      description: "Provider timeout ms (300000 tends to be a safe amount).",
      minimum: 1,
    }),
  ),
});

const parseImageOption = createEnumOptionParser(ToolInputError);

async function fitGeneratedImagesToMaxBytes<
  T extends { buffer: Buffer; mimeType: string; fileName?: string },
>(images: readonly T[], maxBytes: number): Promise<{ images: T[]; messages: string[] }> {
  const fitted: T[] = [];
  const messages: string[] = [];
  const limit = formatMediaSize(maxBytes);
  for (const [index, image] of images.entries()) {
    if (image.buffer.byteLength <= maxBytes) {
      fitted.push(image);
      continue;
    }
    const label = `Generated image ${index + 1} (${image.mimeType}, ${formatMediaSize(image.buffer.byteLength)})`;
    let encoded: Awaited<ReturnType<typeof encodeImageWithinBytes>>;
    try {
      encoded = await encodeImageWithinBytes(image.buffer, maxBytes);
    } catch (error) {
      throw new Error(`${label} exceeds the ${limit} media limit and could not be re-encoded`, {
        cause: error,
      });
    }
    if (encoded.bytes > maxBytes) {
      throw new Error(
        `${label} exceeds the ${limit} media limit; the smallest re-encoding is ${formatMediaSize(encoded.bytes)} (${encoded.mimeType}, ${encoded.width}x${encoded.height})`,
      );
    }
    const fileName =
      image.fileName &&
      `${image.fileName.slice(0, image.fileName.length - extnameFromAnyPath(image.fileName).length)}${extensionForMime(encoded.mimeType) ?? ""}`;
    fitted.push({
      ...image,
      buffer: encoded.data,
      mimeType: encoded.mimeType,
      ...(fileName ? { fileName } : {}),
    });
    messages.push(
      `${label} exceeded the ${limit} media limit; saved as ${encoded.mimeType}, ${formatMediaSize(encoded.bytes)}, ${encoded.width}x${encoded.height}.`,
    );
  }
  return { images: fitted, messages };
}

async function inferImageGenerationResolution(
  images: ImageGenerationSourceImage[],
  signal?: AbortSignal,
): Promise<ImageGenerationResolution> {
  let maxDimension = 0;
  for (const image of images) {
    signal?.throwIfAborted();
    const meta = await getImageMetadata(image.buffer);
    signal?.throwIfAborted();
    const dimension = Math.max(meta?.width ?? 0, meta?.height ?? 0);
    maxDimension = Math.max(maxDimension, dimension);
  }
  if (maxDimension >= 3000) {
    return "4K";
  }
  if (maxDimension >= 1500) {
    return "2K";
  }
  return DEFAULT_RESOLUTION;
}

function normalizeOpenAIOptions(args: Record<string, unknown>): ImageGenerationOpenAIOptions {
  const raw = asToolParamsRecord(args.openai);
  const background = parseImageOption(
    readToolStringParam(raw, "background"),
    SUPPORTED_BACKGROUNDS,
    "openai.background",
  );
  const moderation = parseImageOption(
    readToolStringParam(raw, "moderation"),
    SUPPORTED_OPENAI_MODERATIONS,
    "openai.moderation",
  );
  if (readSnakeCaseParamRaw(raw, "outputCompression") === null) {
    throw new ToolInputError("openai.outputCompression must be between 0 and 100");
  }
  const outputCompression = readNonNegativeIntegerParam(raw, "outputCompression", {
    message: "openai.outputCompression must be between 0 and 100",
    max: 100,
  });
  const user = readToolStringParam(raw, "user");
  return {
    ...(background ? { background } : {}),
    ...(moderation ? { moderation } : {}),
    ...(outputCompression !== undefined ? { outputCompression } : {}),
    ...(user ? { user } : {}),
  };
}

function normalizeProviderOptions(
  args: Record<string, unknown>,
): ImageGenerationProviderOptions | undefined {
  const falRaw = asToolParamsRecord(args.fal);
  const falCreativity = parseImageOption(
    readToolStringParam(falRaw, "creativity"),
    SUPPORTED_FAL_CREATIVITY,
    "fal.creativity",
  );
  const openai = normalizeOpenAIOptions(args);
  const fal = falCreativity ? { creativity: falCreativity } : undefined;
  return fal || Object.keys(openai).length > 0
    ? { ...(fal ? { fal } : {}), ...(Object.keys(openai).length > 0 ? { openai } : {}) }
    : undefined;
}

export function createImageGenerateTool(
  options?: MediaGenerateToolOptions,
  preparedAvailability?: boolean,
): AnyAgentTool | null {
  const context = resolveMediaGenerateToolContext(
    "imageGenerationProviders",
    options,
    log,
    preparedAvailability,
  );
  if (!context) {
    return null;
  }
  const { cfg, sandboxConfig, taskOptions } = context;

  return {
    label: "Image Generation",
    name: "image_generate",
    description:
      'Create/edit images. Batch via count; aspectRatio and resolution up to 4K. Session chat runs in background: call once/request; the result returns as a later turn that sends the media. This turn: short ack at most, then end; no poll/yield. Transparent: outputFormat png|webp + background="transparent"; OpenAI also openai.background, default gpt-image-1.5. action=list providers/readiness/auth; status active task. ' +
      MEDIA_GENERATE_MODEL_CHOICE_GUIDANCE +
      ' Opt in with deliveryMode="review" to hold candidates privately; inspect using available image/file tools, then action=deliver + taskId. action=review lists held candidates; action=supersede + taskId suppresses only that task without cancelling accepted generation.',
    parameters: ImageGenerateToolSchema,
    execute: createMediaGenerateExecute({
      customAction: (args, signal) => {
        const action = readToolStringParam(args, "action")?.toLowerCase();
        if (action === "review" || action === "deliver" || action === "supersede") {
          signal?.throwIfAborted();
          return createImageGenerateReviewActionResult({
            action,
            taskId: readToolStringParam(args, "taskId"),
            cursor: readToolStringParam(args, "cursor"),
            sessionKey: options?.agentSessionKey,
            requesterRunSessionKey: options?.requesterRunSessionKey,
            agentId: options?.requesterAgentId,
          });
        }
        return undefined;
      },
      options,
      list: (auth) =>
        withImageGenerationProviders(cfg, (providers) =>
          createImageGenerateListActionResult({ cfg, providers, ...auth }),
        ),
      status: createImageGenerateStatusActionResult,
      generate: (params, signal) => {
        const model = readToolStringParam(params, "model");
        const operatorAuthority = readOperatorToolRunAuthority();
        const deliveryMode = readToolStringParam(params, "deliveryMode");
        if (deliveryMode !== undefined && deliveryMode !== "review") {
          throw new ToolInputError('deliveryMode must be "review" when provided.');
        }
        return prepareMediaGenerationTask({
          generationLabel: "image",
          cfg,
          args: params,
          model,
          options,
          signal,
          acquire: (config) =>
            acquireMediaGenerationToolProviders("imageGenerationProviders", {
              cfg: config,
              prepared: options?.preparedModelRuntime,
            }),
          resolveProviders: (acquired) => acquired.providers,
          prepare: async ({
            resources: acquired,
            modelConfig: imageGenerationModelConfig,
            effectiveCfg,
            prompt,
            explicitModelConfig,
          }) => {
            const imageGenerationProviders = acquired.providers;
            const remoteMediaSsrfPolicy = effectiveCfg.tools?.web?.fetch?.ssrfPolicy;

            const imageInputs = normalizeMediaReferenceInputs({
              args: params,
              singularKey: "image",
              pluralKey: "images",
              maxCount: MAX_REFERENCE_IMAGE_INPUTS,
              label: "reference images",
            });
            const filename = readToolStringParam(params, "filename");
            const size = readToolStringParam(params, "size");
            const aspectRatio = parseImageOption(
              readToolStringParam(params, "aspectRatio"),
              SUPPORTED_ASPECT_RATIOS,
              "aspectRatio",
            );
            const explicitResolution = normalizeImageGenerationResolution(
              readToolStringParam(params, "resolution"),
            );
            const timeoutMs =
              readGenerationTimeoutMs(params) ?? imageGenerationModelConfig.timeoutMs;
            const quality = parseImageOption(
              readToolStringParam(params, "quality"),
              SUPPORTED_QUALITIES,
              "quality",
            );
            const outputFormat = parseImageOption(
              readToolStringParam(params, "outputFormat"),
              SUPPORTED_OUTPUT_FORMATS,
              "outputFormat",
            );
            const background = parseImageOption(
              readToolStringParam(params, "background"),
              SUPPORTED_BACKGROUNDS,
              "background",
            );
            const providerOptions = normalizeProviderOptions(params);
            const selectedProvider = resolveSelectedCapabilityProvider({
              providers: imageGenerationProviders,
              modelConfig: imageGenerationModelConfig,
              modelOverride: model,
            });
            const explicitModelRef = parseImageGenerationModelRef(model);
            const primaryModelRef = parseImageGenerationModelRef(
              imageGenerationModelConfig.primary,
            );
            const selectedProviderId = selectedProvider
              ? normalizeProviderId(selectedProvider.id)
              : undefined;
            const selectedModelId =
              model !== undefined
                ? explicitModelRef &&
                  normalizeProviderId(explicitModelRef.provider) === selectedProviderId
                  ? explicitModelRef.model
                  : selectedProvider?.models?.includes(model)
                    ? model
                    : (explicitModelRef?.model ?? model)
                : primaryModelRef &&
                    normalizeProviderId(primaryModelRef.provider) === selectedProviderId
                  ? primaryModelRef.model
                  : (imageGenerationModelConfig.primary ?? selectedProvider?.defaultModel);
            if (readSnakeCaseParamRaw(params, "count") === null) {
              throw new ToolInputError(`count must be between 1 and ${MAX_COUNT}`);
            }
            const count =
              readPositiveIntegerParam(params, "count", {
                message: `count must be between 1 and ${MAX_COUNT}`,
                max: MAX_COUNT,
              }) ?? DEFAULT_COUNT;
            signal?.throwIfAborted();
            acquired.assertOpen();
            const selectedCapabilities =
              selectedProvider &&
              resolveImageGenerationModelCapabilities(selectedProvider, selectedModelId);
            if (selectedCapabilities) {
              const isEdit = imageInputs.length > 0;
              const modeCaps = isEdit ? selectedCapabilities.edit : selectedCapabilities.generate;
              const maxCount = modeCaps.maxCount ?? MAX_COUNT;
              if (count > maxCount) {
                throw new ToolInputError(
                  `${selectedProviderId} ${isEdit ? "edit" : "generate"} supports at most ${maxCount} output image${maxCount === 1 ? "" : "s"}.`,
                );
              }
            }
            const referenceMaxBytes = resolveGeneratedMediaMaxBytes(effectiveCfg, "image");
            const loadedReferenceImages = await loadMediaToolReferences({
              workspaceReadiness: context.workspaceReadiness,
              inputs: imageInputs,
              toolName: "image_generate",
              expectedKind: "image",
              maxBytes: referenceMaxBytes,
              workspaceDir: options?.workspaceDir,
              cwd: options?.cwd,
              fsPolicy: options?.fsPolicy,
              mediaHostReadAllowed: options?.mediaHostReadAllowed,
              sandbox: sandboxConfig,
              ssrfPolicy: remoteMediaSsrfPolicy,
              signal,
              mapMedia: (media) => ({
                buffer: media.buffer,
                mimeType:
                  ("contentType" in media && media.contentType) ||
                  ("mimeType" in media && media.mimeType) ||
                  "image/png",
              }),
            });
            const inputImages = loadedReferenceImages.map((entry) => entry.source);
            const referenceInputs = inputImages.map(({ buffer, mimeType }) => ({
              sha256: createHash("sha256").update(buffer).digest("hex"),
              bytes: buffer.byteLength,
              mimeType,
            }));
            const modeCaps =
              inputImages.length > 0 ? selectedCapabilities?.edit : selectedCapabilities?.generate;
            const inferredResolution =
              size || explicitResolution
                ? undefined
                : inputImages.length > 0
                  ? await inferImageGenerationResolution(inputImages, signal)
                  : undefined;
            const suppressInferredResolution =
              inferredResolution &&
              aspectRatio &&
              modeCaps?.supportsInferredResolutionWithAspectRatio === false &&
              selectedCapabilities &&
              resolveReferenceImageCapabilityError({
                candidateRef: `${selectedProviderId}/${selectedModelId}`,
                inputImageCount: inputImages.length,
                edit: selectedCapabilities.edit,
              }) === undefined;
            const resolution =
              explicitResolution ??
              (modeCaps?.supportsResolution === false ||
              suppressInferredResolution ||
              (selectedModelId &&
                selectedCapabilities?.geometry?.resolutionsByModel?.[selectedModelId]?.length === 0)
                ? undefined
                : inferredResolution);
            const fallbacks =
              model === undefined && imageGenerationModelConfig.fallbacks?.length
                ? imageGenerationModelConfig.fallbacks
                : undefined;
            const fallbackNeedsExplicitResolution =
              inferredResolution &&
              resolution &&
              aspectRatio &&
              fallbacks?.some((fallback) => {
                const provider = resolveSelectedCapabilityProvider({
                  providers: imageGenerationProviders,
                  modelConfig: imageGenerationModelConfig,
                  modelOverride: fallback,
                });
                const ref = parseImageGenerationModelRef(fallback);
                if (!provider) {
                  return false;
                }
                const fallbackModel = ref?.model ?? fallback;
                const fallbackCapabilities = resolveImageGenerationModelCapabilities(
                  provider,
                  fallbackModel,
                );
                return (
                  fallbackCapabilities.edit.supportsInferredResolutionWithAspectRatio === false &&
                  resolveReferenceImageCapabilityError({
                    candidateRef: `${provider.id}/${fallbackModel}`,
                    inputImageCount: inputImages.length,
                    edit: fallbackCapabilities.edit,
                  }) === undefined
                );
              });
            const requestKey = buildMediaGenerationRequestKey({
              tool: "image_generate",
              deliveryMode,
              prompt,
              provider:
                selectedProvider?.id ?? explicitModelRef?.provider ?? primaryModelRef?.provider,
              model:
                model !== undefined
                  ? (explicitModelRef?.model ?? model)
                  : (primaryModelRef?.model ??
                    imageGenerationModelConfig.primary ??
                    selectedProvider?.defaultModel),
              count,
              imageInputs,
              referenceInputs,
              timeoutMs,
              fallbacks,
              size,
              aspectRatio,
              resolution: fallbackNeedsExplicitResolution ? explicitResolution : resolution,
              quality,
              outputFormat,
              background,
              filename,
              providerOptions,
            });
            const duplicateGuardResult = await createImageGenerateDuplicateGuardResult(
              options?.agentSessionKey,
              { prompt, requestKey, agentId: options?.requesterAgentId },
            );
            if (duplicateGuardResult) {
              return {
                kind: "result" as const,
                result: {
                  ...duplicateGuardResult,
                  details: { ...duplicateGuardResult.details, referenceInputs },
                },
              };
            }
            signal?.throwIfAborted();
            acquired.assertOpen();
            return {
              kind: "task" as const,
              params: {
                lifecycle: imageGenerationTaskLifecycle,
                deliveryMode,
                ...taskOptions(),
                prompt,
                requestKey,
                providerId: selectedProvider?.id,

                detailExtras: {
                  ...buildMediaReferenceDetails(loadedReferenceImages, "image"),
                  referenceInputs,
                  ...(model ? { model } : {}),
                  ...(resolution ? { resolution } : {}),
                  ...(size ? { size } : {}),
                  ...(aspectRatio ? { aspectRatio } : {}),
                  ...(quality ? { quality } : {}),
                  ...(outputFormat ? { outputFormat } : {}),
                  ...(background ? { background } : {}),
                  ...(filename ? { filename } : {}),
                  ...(timeoutMs !== undefined ? { timeoutMs } : {}),
                },
                run: async (taskHandle: MediaGenerationTaskHandle | null) => {
                  imageGenerationTaskLifecycle.recordTaskProgress({
                    handle: taskHandle,
                    progressSummary: "Generating image",
                  });
                  const result = await generateImage(
                    {
                      cfg: effectiveCfg,
                      agentId: options?.requesterAgentId,
                      prompt,
                      agentDir: options?.agentDir,
                      modelOverride: model,
                      autoProviderFallback: explicitModelConfig ? false : undefined,
                      size,
                      aspectRatio,
                      resolution: explicitResolution,
                      inferredResolution,
                      quality,
                      outputFormat,
                      background,
                      count,
                      inputImages,
                      timeoutMs,
                      providerOptions,
                      ssrfPolicy: remoteMediaSsrfPolicy,
                    },
                    createCapabilityProviderRuntimeDeps(
                      imageGenerationProviders,
                      operatorAuthority,
                    ),
                  );
                  imageGenerationTaskLifecycle.recordTaskProgress({
                    handle: taskHandle,
                    progressSummary: "Saving generated image",
                    provider: result.provider,
                    model: result.model,
                  });
                  const requested = {
                    size,
                    aspectRatio,
                    resolution: explicitResolution,
                    quality,
                    outputFormat,
                    background,
                  };
                  const maxBytes = resolveGeneratedMediaMaxBytes(effectiveCfg, "image");
                  const fitted = await fitGeneratedImagesToMaxBytes(
                    result.images.map((image) => ({
                      ...image,
                      fileName: filename || image.fileName,
                    })),
                    maxBytes,
                  );
                  const savedImages = await persistGeneratedMediaBuffers({
                    assets: fitted.images,
                    subdir: GENERATED_IMAGE_MEDIA_SUBDIR,
                    maxBytes,
                  });
                  const revisedPrompts = result.images
                    .map((image) => image.revisedPrompt?.trim())
                    .filter((entry): entry is string => Boolean(entry));
                  const attachments = savedImages.map((image) =>
                    buildSavedMediaAttachment("image", image),
                  );
                  const outputs = fitted.images.map((image, index) => {
                    const dimensions = readImageMetadataFromHeader(image.buffer);
                    const format = sniffImageMimeType(image.buffer, "").mimeType.split("/")[1];
                    const returnedQuality = SUPPORTED_QUALITIES.find(
                      (value) => value !== "auto" && value === image.metadata?.quality,
                    );
                    return {
                      path: savedImages[index]?.path,
                      ...(dimensions ? { size: `${dimensions.width}x${dimensions.height}` } : {}),
                      ...(returnedQuality ? { quality: returnedQuality } : {}),
                      ...(format ? { outputFormat: format } : {}),
                    };
                  });
                  const execution = await buildMediaGenerateToolExecutionResult({
                    kind: "image",
                    result,
                    attachments,
                    mediaUrls: savedImages.map((media) => media.path),
                    sandbox: context.acquireOutputSandbox,
                    maxBytes,
                    messages: [
                      ...fitted.messages,
                      ...outputs.map(
                        (output, index) =>
                          `Output ${index + 1}: size=${output.size ?? "unknown"}; quality=${output.quality ?? "unknown"}; format=${output.outputFormat ?? "unknown"}.`,
                      ),
                    ],
                    taskHandle,
                    details: {
                      ...buildMediaReferenceDetails(loadedReferenceImages, "image"),
                      referenceInputs,
                      requested,
                      outputs,
                      ...(filename ? { filename } : {}),
                      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
                    },
                  });
                  if (revisedPrompts.length > 0) {
                    execution.details.revisedPrompts = revisedPrompts;
                  }
                  return execution;
                },
              },
            };
          },
        });
      },
    }),
  };
}
