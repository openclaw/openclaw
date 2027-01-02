import path from "node:path";
import { kindFromMime, mimeTypeFromFilePath } from "@openclaw/media-core/mime";
import type { ProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { hasHttpUrlPrefix } from "@openclaw/net-policy/url-protocol";
import { isMediaUnderstandingSkipError } from "../../packages/media-understanding-common/src/errors.js";
import {
  findDecisionReason,
  normalizeDecisionReason,
} from "../../packages/media-understanding-common/src/format.js";
import type { RunMediaUnderstandingFileResult } from "../../packages/media-understanding-common/src/types.js";
import { resolveAgentDir, resolveDefaultAgentDir } from "../agents/agent-scope.js";
import { resolveImageCompressionModelPolicy } from "../agents/image-compression-policy.js";
import type { OpenClawConfig } from "../config/types.js";
import { withGuardedFetchRequestAuthority } from "../infra/net/fetch-request-authority.js";
import { readImageMetadataFromHeader } from "../media/image-header-metadata.js";
import { getActivePluginRegistryVersion } from "../plugins/runtime.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { withCommandProcessScope } from "../process/exec-spawn.js";
import { maxBytesError } from "./attachments.cache.js";
import { MEDIA_CAPABILITY_DEFAULTS } from "./defaults.constants.js";
import {
  normalizeImageDescriptionInput,
  optimizeImageDescriptionInput,
} from "./image-input-normalize.js";
import { describeImageWithModel } from "./image-runtime.js";
import { assertMediaExecutionCurrent, type MediaExecutionContext } from "./provider-execution.js";
import {
  buildMediaUnderstandingRegistry,
  getMediaUnderstandingProvider,
  normalizeMediaProviderId,
} from "./provider-registry.js";
import {
  resolveEntryRunOptions,
  resolveImageRequestEndpoint,
  resolveMaxBytes,
  resolveMediaRuntimeTimeoutMs,
  resolveModelEntries,
  resolveScopeDecision,
} from "./resolve.js";
import { trimOutput, type MediaRequestOverrides } from "./runner.entries.js";
import {
  buildProviderRegistry,
  createMediaAttachmentCache,
  normalizeMediaAttachments,
  runCapability,
} from "./runner.js";
import type {
  DescribePreparedImageWithModelParams,
  DescribeImageFileParams,
  DescribeImageFileWithModelParams,
  PrepareImageDescriptionInputParams,
  DescribeVideoFileParams,
  ExtractStructuredWithModelParams,
  RunMediaUnderstandingFileParams,
  TranscribeAudioFileParams,
} from "./runtime-types.js";
export type { RunMediaUnderstandingFileResult } from "../../packages/media-understanding-common/src/types.js";
export type {
  DescribePreparedImageWithModelParams,
  DescribeImageFileParams,
  DescribeImageFileWithModelParams,
  PrepareImageDescriptionInputParams,
  DescribeVideoFileParams,
  ExtractStructuredWithModelParams,
  RunMediaUnderstandingFileParams,
  TranscribeAudioFileParams,
} from "./runtime-types.js";

function buildFileContext(
  params: Pick<
    RunMediaUnderstandingFileParams,
    "filePath" | "mediaUrl" | "mime" | "capability" | "scopeContext"
  >,
) {
  const scopeFields = {
    ...(params.scopeContext?.sessionKey ? { SessionKey: params.scopeContext.sessionKey } : {}),
    ...(params.scopeContext?.channel
      ? { Provider: params.scopeContext.channel, Surface: params.scopeContext.channel }
      : {}),
    ...(params.scopeContext?.chatType ? { ChatType: params.scopeContext.chatType } : {}),
  };
  const remoteRef =
    params.mediaUrl ??
    (isRemoteMediaReference(params.filePath) ? params.filePath.trim() : undefined);
  const extensionMime = remoteRef ? mimeTypeFromFilePath(remoteRef) : undefined;
  const extensionKind = kindFromMime(extensionMime);
  const mediaType =
    params.mime ??
    (remoteRef && extensionKind === params.capability ? `${params.capability}/*` : extensionMime) ??
    (remoteRef ? `${params.capability}/*` : undefined);
  return {
    media: [
      remoteRef
        ? { url: remoteRef, contentType: mediaType }
        : { path: params.filePath, contentType: mediaType },
    ],
    ...scopeFields,
  };
}

function isRemoteMediaReference(value: string): boolean {
  return hasHttpUrlPrefix(value.trim());
}

function concreteMime(mime: string | undefined): string | undefined {
  const normalized = mime?.trim();
  if (!normalized || normalized.endsWith("/*")) {
    return undefined;
  }
  return normalized;
}

function resolveFileLocalRoots(filePath: string): string[] | undefined {
  return isRemoteMediaReference(filePath) ? undefined : [path.dirname(filePath)];
}

export async function runMediaUnderstandingFile(
  params: RunMediaUnderstandingFileParams,
  execution?: MediaExecutionContext,
): Promise<RunMediaUnderstandingFileResult> {
  return runFile(params, { prompt: params.prompt?.trim() || undefined }, execution);
}

type FileExecutionContext = MediaExecutionContext & {
  providerRegistry?: ReturnType<typeof buildProviderRegistry>;
};

async function runFile(
  params: RunMediaUnderstandingFileParams,
  request: MediaRequestOverrides,
  execution?: FileExecutionContext,
): Promise<RunMediaUnderstandingFileResult> {
  const run = () => runFileInScope(params, request, execution);
  return execution
    ? withGuardedFetchRequestAuthority(
        () => assertMediaExecutionCurrent(execution),
        () => withCommandProcessScope(run, execution.signal),
      )
    : run();
}

async function runFileInScope(
  params: RunMediaUnderstandingFileParams,
  request: MediaRequestOverrides,
  execution?: FileExecutionContext,
): Promise<RunMediaUnderstandingFileResult> {
  const { cfg } = params;
  const ctx = buildFileContext(params);
  const attachments = normalizeMediaAttachments(ctx);
  const decisionBase = {
    capability: params.capability,
    attachments: [],
    attachmentProcessing: Object.fromEntries(
      attachments.map(({ index }) => [index, "omitted" as const]),
    ),
    ...(params.capability === "image" ? { nativeVisionActive: false } : {}),
  };
  if (attachments.length === 0) {
    return {
      text: undefined,
      decision: {
        ...decisionBase,
        outcome: "no-attachment",
        attachmentDispositions: {},
      },
    };
  }
  const config = {
    ...cfg.tools?.media?.[params.capability],
    ...(request.prompt ? { prompt: request.prompt } : {}),
    ...(request.language ? { language: request.language } : {}),
  };
  if (config?.enabled === false) {
    return {
      text: undefined,
      provider: undefined,
      model: undefined,
      output: undefined,
      decision: {
        ...decisionBase,
        outcome: "disabled",
        attachmentDispositions: Object.fromEntries(
          attachments.map((attachment) => [
            attachment.index,
            { kind: "capability-disabled" as const },
          ]),
        ),
      },
    };
  }
  let providerRegistry = execution?.providerRegistry;
  const resolveProviderRegistry = () =>
    (providerRegistry ??= buildProviderRegistry(undefined, cfg));
  const agentDir =
    params.agentDir ?? (params.agentId ? resolveAgentDir(cfg, params.agentId) : undefined);
  const cache = createMediaAttachmentCache(attachments, {
    localPathRoots: params.mediaUrl ? undefined : resolveFileLocalRoots(params.filePath),
    ssrfPolicy: cfg.tools?.web?.fetch?.ssrfPolicy,
  });

  try {
    const [attachment] = attachments;
    if (
      params.capability === "image" &&
      attachment?.path &&
      !attachment.mime &&
      !mimeTypeFromFilePath(attachment.path) &&
      resolveScopeDecision({ scope: config.scope, ctx }) !== "deny"
    ) {
      const entries = resolveModelEntries({
        cfg,
        capability: "image",
        config,
        providerRegistry: resolveProviderRegistry(),
      });
      const maxBytes = entries.length
        ? Math.max(
            ...entries.map(({ entry }) =>
              resolveMaxBytes({ cfg, capability: "image", config, entry }),
            ),
          )
        : resolveMaxBytes({ cfg, capability: "image", config, entry: {} });
      try {
        const media = await cache.getBuffer({
          attachmentIndex: attachment.index,
          maxBytes,
          timeoutMs: resolveMediaRuntimeTimeoutMs(params.timeoutMs),
          signal: execution?.signal,
        });
        if (
          media.classification.class === "image" &&
          ((media.mime !== "image/bmp" && media.mime !== "image/gif") ||
            readImageMetadataFromHeader(media.buffer))
        ) {
          attachment.mime = media.mime;
        }
      } catch (error) {
        execution?.signal.throwIfAborted();
        if (!isMediaUnderstandingSkipError(error)) {
          throw error;
        }
      }
    }
    const result = await runCapability({
      capability: params.capability,
      cfg,
      ctx,
      attachments: cache,
      media: attachments,
      ...(params.agentId ? { agentId: params.agentId } : {}),
      ...(agentDir ? { agentDir } : {}),
      ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
      providerRegistry: resolveProviderRegistry,
      config,
      activeModel: params.activeModel,
      request: { ...request, timeoutMs: params.timeoutMs },
      execution,
    });
    if (result.outputs.length === 0 && result.decision.outcome === "failed") {
      throw new Error(
        normalizeDecisionReason(findDecisionReason(result.decision, "failed")) ??
          `${params.capability} understanding failed`,
      );
    }
    const output = result.outputs.find(
      (entry) => entry.kind === MEDIA_CAPABILITY_DEFAULTS[params.capability].kind,
    );
    const text = output?.text?.trim();
    return {
      text: text || undefined,
      provider: output?.provider,
      model: output?.model,
      output,
      decision: result.decision,
    };
  } finally {
    await cache.cleanup();
  }
}

export async function describeImageFile(
  params: DescribeImageFileParams & Pick<MediaRequestOverrides, "resolveModelRequest">,
  execution?: MediaExecutionContext,
): Promise<RunMediaUnderstandingFileResult> {
  return await runFile(
    { ...params, capability: "image" },
    { prompt: params.prompt?.trim() || undefined, resolveModelRequest: params.resolveModelRequest },
    execution,
  );
}

function resolvePinnedImageEntry(
  cfg: OpenClawConfig,
  modelOverride: ProviderModelRef,
  providerRegistry = buildProviderRegistry(undefined, cfg),
) {
  const [selected] = resolveModelEntries({
    cfg,
    capability: "image",
    providerRegistry,
    modelOverride,
  });
  return selected?.configuredModelIndex === undefined
    ? selected?.entry
    : cfg.tools?.media?.models?.[selected.configuredModelIndex];
}

export async function prepareImageDescriptionInput(
  params: PrepareImageDescriptionInputParams,
  execution?: MediaExecutionContext,
) {
  assertMediaExecutionCurrent(execution);
  const timeoutMs = resolveMediaRuntimeTimeoutMs(params.timeoutMs);
  const input = { ...params, timeoutMs };
  const { cfg, modelCandidates } = params;
  let maxBytes = resolveMaxBytes({ cfg, capability: "image", entry: {} });
  if (modelCandidates?.length) {
    const providerRegistry = buildProviderRegistry(undefined, cfg);
    maxBytes = Math.max(
      ...modelCandidates.map((candidate) =>
        resolveMaxBytes({
          cfg,
          capability: "image",
          entry: resolvePinnedImageEntry(cfg, candidate, providerRegistry) ?? {},
        }),
      ),
    );
  }
  const attachments = normalizeMediaAttachments(
    buildFileContext({ ...input, capability: "image" }),
  );
  const cache = createMediaAttachmentCache(attachments, {
    localPathRoots: input.mediaUrl ? undefined : resolveFileLocalRoots(input.filePath),
    ssrfPolicy: input.cfg.tools?.web?.fetch?.ssrfPolicy,
  });
  let image: { buffer: Buffer; fileName: string; mime?: string };
  try {
    const media = await cache.getBuffer({
      attachmentIndex: 0,
      maxBytes,
      timeoutMs,
      signal: execution?.signal,
    });
    image = {
      buffer: media.buffer,
      fileName: media.fileName,
      mime: media.mime ?? concreteMime(input.mime),
    };
  } finally {
    await cache.cleanup();
  }
  const normalizedImage = await normalizeImageDescriptionInput({
    buffer: image.buffer,
    fileName: image.fileName,
    mime: image.mime,
    maxBytes,
  });
  return {
    buffer: normalizedImage.buffer,
    fileName: image.fileName,
    mime: normalizedImage.mime,
    originalByteLength: image.buffer.length,
  };
}

export async function describePreparedImageWithModel(
  params: DescribePreparedImageWithModelParams & Pick<MediaRequestOverrides, "resolveModelRequest">,
  execution?: MediaExecutionContext,
) {
  assertMediaExecutionCurrent(execution);
  const providerRegistry = buildProviderRegistry(undefined, params.cfg);
  const provider = providerRegistry.get(normalizeMediaProviderId(params.provider));
  const describeImage = provider?.describeImage ?? describeImageWithModel;
  const entry = resolvePinnedImageEntry(params.cfg, params, providerRegistry);
  const maxBytes = resolveMaxBytes({ cfg: params.cfg, capability: "image", entry: entry ?? {} });
  if ((params.image.originalByteLength ?? params.image.buffer.length) > maxBytes) {
    throw maxBytesError({ attachmentIndex: 0, maxBytes });
  }
  const { maxChars, timeoutMs, prompt } = resolveEntryRunOptions({
    capability: "image",
    cfg: params.cfg,
    entry: entry ?? {},
    request: params,
  });
  const agentDir =
    params.agentDir ??
    (params.agentId
      ? resolveAgentDir(params.cfg, params.agentId)
      : resolveDefaultAgentDir(params.cfg));
  const image = await optimizeImageDescriptionInput({
    ...params.image,
    maxBytes,
    modelPolicy: await resolveImageCompressionModelPolicy({
      cfg: params.cfg,
      provider: params.provider,
      model: params.model,
      agentDir,
      workspaceDir: params.workspaceDir,
    }),
  });
  const requestEndpoint = await resolveImageRequestEndpoint(
    params.cfg.tools?.media?.image,
    entry,
    params.resolveModelRequest,
  );
  assertMediaExecutionCurrent(execution);
  const result = await describeImage({
    requestEndpoint,
    profile: entry?.profile,
    preferredProfile: entry?.preferredProfile,
    buffer: image.buffer,
    fileName: image.fileName ?? params.image.fileName,
    mime: image.mime,
    provider: params.provider,
    model: params.model,
    prompt,
    maxTokens: params.maxTokens,
    timeoutMs,
    ...(execution ? { signal: execution.signal } : {}),
    cfg: params.cfg,
    ...(params.agentId ? { agentId: params.agentId } : {}),
    agentDir,
    ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
  });
  return { ...result, text: trimOutput(result.text, maxChars) };
}

export async function describeImageFileWithModel(params: DescribeImageFileWithModelParams) {
  const image = await prepareImageDescriptionInput({ ...params, modelCandidates: [params] });
  return await describePreparedImageWithModel({
    ...params,
    image,
  });
}

export async function extractStructuredWithModel(params: ExtractStructuredWithModelParams) {
  const timeoutMs = resolveMediaRuntimeTimeoutMs(params.timeoutMs);
  if (!params.input.some((entry) => entry.type === "image")) {
    throw new Error("Structured extraction requires at least one image input.");
  }
  const provider = getMediaUnderstandingProvider(
    params.provider,
    buildMediaUnderstandingRegistry(undefined, params.cfg),
  );
  if (!provider?.extractStructured) {
    throw new Error(`Provider does not support structured extraction: ${params.provider}`);
  }
  return await provider.extractStructured({
    input: params.input,
    instructions: params.instructions,
    schemaName: params.schemaName,
    jsonSchema: params.jsonSchema,
    jsonMode: params.jsonMode,
    provider: params.provider,
    model: params.model,
    profile: params.profile,
    preferredProfile: params.preferredProfile,
    authStore: params.authStore,
    timeoutMs,
    cfg: params.cfg,
    agentDir: params.agentDir ?? "",
  });
}

export async function describeVideoFile(
  params: DescribeVideoFileParams & Pick<MediaRequestOverrides, "resolveModelRequest">,
  execution?: MediaExecutionContext,
): Promise<RunMediaUnderstandingFileResult> {
  return await runFile(
    { ...params, capability: "video" },
    { resolveModelRequest: params.resolveModelRequest },
    execution,
  );
}

function selectAudioInputBudget(
  cfg: OpenClawConfig,
): { enabled: false } | { enabled: true; maxBytes: number } {
  const config = cfg.tools?.media?.audio;
  if (config?.enabled === false) {
    return { enabled: false };
  }
  const capability = "audio";
  const entries = resolveModelEntries({
    cfg,
    capability,
    config,
    providerRegistry: buildProviderRegistry(undefined, cfg),
  }).map(({ entry }) => entry);
  const candidates = entries.length > 0 ? entries : [{}];
  return {
    enabled: true,
    maxBytes: Math.max(
      ...candidates.map((entry) => resolveMaxBytes({ cfg, capability, config, entry })),
    ),
  };
}

export async function resolveAudioInputBudget(params: { cfg: OpenClawConfig }) {
  return selectAudioInputBudget(params.cfg);
}

function audioBudgetRegistryOwner() {
  return getPluginRuntimeGatewayRequestScope()?.pluginRegistry ?? getActivePluginRegistryVersion();
}

export function createAudioInputBudgetReader(readConfig: () => OpenClawConfig) {
  let cfg = readConfig();
  let budget = selectAudioInputBudget(cfg);
  let registry = audioBudgetRegistryOwner();
  return () => {
    const current = readConfig();
    const currentRegistry = audioBudgetRegistryOwner();
    if (cfg !== current || registry !== currentRegistry) {
      budget = selectAudioInputBudget(current);
      cfg = current;
      registry = audioBudgetRegistryOwner();
    }
    return budget;
  };
}

type AudioFileRequest = TranscribeAudioFileParams &
  Pick<MediaRequestOverrides, "resolveModelBearerToken" | "resolveModelRequest">;

function audioRequest(params: AudioFileRequest): MediaRequestOverrides {
  return {
    prompt: params.prompt?.trim() || params.prompt || undefined,
    language: params.language || undefined,
    resolveModelBearerToken: params.resolveModelBearerToken,
    resolveModelRequest: params.resolveModelRequest,
  };
}

export async function transcribeAudioFile(
  params: AudioFileRequest,
  execution?: FileExecutionContext,
): Promise<RunMediaUnderstandingFileResult> {
  return await runFile({ ...params, capability: "audio" }, audioRequest(params), execution);
}

export async function runMediaFileWithModel(
  params: AudioFileRequest & {
    capability: "audio" | "video";
    modelOverride: ProviderModelRef;
  },
  execution?: MediaExecutionContext,
): Promise<RunMediaUnderstandingFileResult> {
  const request = { ...audioRequest(params), modelOverride: params.modelOverride };
  return await runFile(params, request, execution);
}
