import fs from "node:fs/promises";
import { detectMime } from "@openclaw/media-core/mime";
import { findNormalizedProviderValue } from "@openclaw/model-catalog-core/provider-id";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import type { ActiveMediaModel } from "../../packages/media-understanding-common/src/active-model.js";
import { formatDecisionSummary } from "../../packages/media-understanding-common/src/format.js";
import {
  normalizeMediaExecutionProviderId,
  normalizeMediaProviderId,
} from "../../packages/media-understanding-common/src/provider-id.js";
import { providerSupportsCapability } from "../../packages/media-understanding-common/src/provider-supports.js";
import type {
  MediaAttachment,
  MediaAttachmentDisposition,
  MediaAttachmentProcessing,
  MediaUnderstandingCapability,
  MediaUnderstandingDecision,
  MediaUnderstandingOutput,
} from "../../packages/media-understanding-common/src/types.js";
import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import { isMinimaxVlmModel, isMinimaxVlmProvider } from "../agents/minimax-vlm.js";
import { configuredModelSupportsNativeVideo } from "../agents/model-input.js";
import type { ModelRef } from "../agents/model-selection.js";
import {
  buildModelAliasIndex,
  inferUniqueProviderFromConfiguredModels,
  resolveDefaultModelForAgent,
  resolveModelRefFromString,
} from "../agents/model-selection.js";
import type { MsgContext } from "../auto-reply/templating.js";
import {
  resolveAgentModelFallbackValues,
  resolveAgentModelPrimaryValue,
} from "../config/model-input.js";
import type { OpenClawConfig } from "../config/types.js";
import type {
  MediaUnderstandingConfig,
  MediaUnderstandingModelConfig,
} from "../config/types.tools.js";
import { logVerbose, shouldLogVerbose } from "../globals.js";
import { logWarn } from "../logger.js";
import { classifyMediaReferenceSource } from "../media/media-reference.js";
import { resolveBundledProviderPolicySurface } from "../plugins/provider-public-artifacts.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import { MediaAttachmentCache } from "./attachments.cache.js";
import { resolveAttachmentKind } from "./attachments.normalize.js";
import { createAttachmentDispositions, selectAttachments } from "./attachments.select.js";
import {
  matchesImageEntryCapability,
  resolveConfiguredMediaEntryCapabilities,
} from "./entry-capabilities.js";
import { inspectLocalAudioSelection } from "./local-audio.js";
import {
  hasProviderAuthAvailable,
  isMediaModelEntryAvailable,
  type ResolveModelBearerToken,
  type MediaExecutionContext,
} from "./provider-execution.js";
import {
  resolveAutoMediaKeyProvidersFromRegistry,
  resolveDefaultMediaModelFromRegistry,
} from "./provider-registry-metadata.js";
import {
  buildMediaUnderstandingRegistry,
  getMediaUnderstandingProvider,
} from "./provider-registry.js";
import type { MediaUnderstandingProvider } from "./provider-types.js";
import {
  resolveModelEntries,
  resolveScopeDecision,
  type ResolvedMediaModelEntry,
} from "./resolve.js";
import { runAttachmentEntries } from "./runner.attachment.js";
import type { MediaRequestOverrides } from "./runner.entries.js";

export {
  createMediaAttachmentCache,
  normalizeMediaAttachments,
  resolveMediaAttachmentLocalRoots,
} from "./runner.attachments.js";
export { buildMediaUnderstandingRegistry as buildProviderRegistry } from "./provider-registry.js";

type ProviderRegistry = Map<string, MediaUnderstandingProvider>;
type AutoModelSelectionParams = Parameters<typeof resolveAutoImageModel>[0] & {
  providerRegistry: ProviderRegistry;
  capability: MediaUnderstandingCapability;
};
type LazyProviderRegistry = ProviderRegistry | (() => ProviderRegistry);

function resolveProviderRegistry(registry: LazyProviderRegistry): ProviderRegistry {
  return typeof registry === "function" ? registry() : registry;
}
type RunCapabilityResult = {
  outputs: MediaUnderstandingOutput[];
  decision: MediaUnderstandingDecision;
};

const loadPreparedModelCatalogApi = createLazyRuntimeModule(async () => ({
  ...(await import("../agents/model-catalog-lookup.js")),
  ...(await import("../agents/prepared-model-catalog.js")),
}));

function resolveConfiguredKeyProviderOrder(params: {
  cfg: OpenClawConfig;
  providerRegistry: ProviderRegistry;
  capability: MediaUnderstandingCapability;
  fallbackProviders: readonly string[];
}): string[] {
  const configuredProviders = Object.keys(params.cfg.models?.providers ?? {})
    .map((providerId) => normalizeMediaExecutionProviderId(providerId))
    .filter(Boolean);
  const supportedProviders = uniqueStrings(configuredProviders).filter((providerId) =>
    providerSupportsCapability(
      params.providerRegistry.get(normalizeMediaProviderId(providerId)),
      params.capability,
    ),
  );
  return uniqueStrings([...supportedProviders, ...params.fallbackProviders]);
}

function resolveConfiguredImageModelId(params: {
  cfg: OpenClawConfig;
  providerId: string;
}): string | undefined {
  const providerCfg = findNormalizedProviderValue(params.cfg.models?.providers, params.providerId);
  return providerCfg?.models
    ?.find((entry) => entry?.id?.trim() && entry.input?.includes("image"))
    ?.id.trim();
}

async function explicitImageModelVisionStatus(
  params: Pick<AutoModelSelectionParams, "cfg" | "agentId" | "agentDir" | "workspaceDir"> & {
    providerId: string;
    model: string;
  },
): Promise<"supported" | "unsupported" | "unknown"> {
  if (
    isMinimaxVlmProvider(params.providerId) &&
    !isMinimaxVlmModel(params.providerId, params.model)
  ) {
    return "unsupported";
  }
  if (resolveConfiguredImageModelId(params) === params.model) {
    return "supported";
  }
  const { findModelInCatalog, readPreparedModelCatalog, modelSupportsVision } =
    await loadPreparedModelCatalogApi();
  const catalog = await readPreparedModelCatalog({
    config: params.cfg,
    ...(params.agentId ? { agentId: params.agentId } : {}),
    ...(params.agentDir ? { agentDir: params.agentDir } : {}),
    ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
  });
  const entry = findModelInCatalog(catalog, params.providerId, params.model);
  if (!entry) {
    return "unknown";
  }
  return modelSupportsVision(entry) ? "supported" : "unsupported";
}

async function resolveAutoImageModelId(
  params: Omit<AutoModelSelectionParams, "capability" | "activeModel"> & {
    providerId: string;
    explicitModel?: string;
  },
): Promise<string | undefined> {
  const explicit = normalizeOptionalString(params.explicitModel);
  if (explicit) {
    const explicitStatus = await explicitImageModelVisionStatus({
      cfg: params.cfg,
      agentId: params.agentId,
      providerId: params.providerId,
      model: explicit,
      agentDir: params.agentDir,
      workspaceDir: params.workspaceDir,
    });
    if (explicitStatus !== "unsupported") {
      return explicit;
    }
  }
  if (isMinimaxVlmProvider(params.providerId)) {
    return "MiniMax-VL-01";
  }
  const configuredModel = resolveConfiguredImageModelId(params);
  if (configuredModel) {
    return configuredModel;
  }
  const defaultModel = resolveDefaultMediaModelFromRegistry({
    providerId: params.providerId,
    capability: "image",
    providerRegistry: params.providerRegistry,
  });
  if (defaultModel) {
    return defaultModel;
  }
  const { resolveDefaultMediaModel } = await import("./defaults.js");
  const bundledDefaultModel = resolveDefaultMediaModel({
    cfg: params.cfg,
    providerId: params.providerId,
    capability: "image",
    workspaceDir: params.workspaceDir,
  });
  if (bundledDefaultModel) {
    return bundledDefaultModel;
  }
  const { readPreparedModelCatalog, modelSupportsVision } = await loadPreparedModelCatalogApi();
  const catalog = await readPreparedModelCatalog({
    config: params.cfg,
    ...(params.agentId ? { agentId: params.agentId } : {}),
    ...(params.agentDir ? { agentDir: params.agentDir } : {}),
    ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
  });
  const providerId = params.providerId;
  const matches = catalog.filter(
    (entry) =>
      normalizeMediaProviderId(entry.provider) === normalizeMediaProviderId(providerId) &&
      modelSupportsVision(entry),
  );
  const autoEntry = matches.find((entry) => normalizeLowercaseStringOrEmpty(entry.id) === "auto");
  return normalizeOptionalString((autoEntry ?? matches[0])?.id);
}

function resolveImageModelFromAgentDefaults(params: {
  cfg: OpenClawConfig;
  agentId?: string;
}): MediaUnderstandingModelConfig[] {
  const refs = [
    resolveAgentModelPrimaryValue(params.cfg.agents?.defaults?.imageModel),
    ...resolveAgentModelFallbackValues(params.cfg.agents?.defaults?.imageModel),
  ]
    .map((ref) => ref?.trim())
    .filter((ref): ref is string => Boolean(ref));
  if (refs.length === 0) {
    return [];
  }
  const defaultProvider =
    resolveDefaultModelForAgent({ cfg: params.cfg, agentId: params.agentId })?.provider ??
    DEFAULT_PROVIDER;
  const entries: MediaUnderstandingModelConfig[] = [];
  for (const ref of refs) {
    const effectiveDefaultProvider = ref.includes("/")
      ? defaultProvider
      : (inferUniqueProviderFromConfiguredModels({
          cfg: params.cfg,
          model: ref,
          agentId: params.agentId,
        }) ?? defaultProvider);
    const aliasIndex = buildModelAliasIndex({
      cfg: params.cfg,
      defaultProvider: effectiveDefaultProvider,
      agentId: params.agentId,
    });
    const resolved = resolveModelRefFromString({
      cfg: params.cfg,
      agentId: params.agentId,
      raw: ref,
      defaultProvider: effectiveDefaultProvider,
      aliasIndex,
    });
    if (!resolved) {
      continue;
    }
    entries.push({
      type: "provider",
      provider: resolved.ref.provider,
      model: resolved.ref.model,
    });
  }
  return entries;
}

function hasExplicitImageUnderstandingConfig(params: {
  cfg: OpenClawConfig;
  providerRegistry: LazyProviderRegistry;
}): boolean {
  return (params.cfg.tools?.media?.models ?? []).some((entry) => {
    const configured = resolveConfiguredMediaEntryCapabilities(entry);
    if (configured) {
      return configured.includes("image");
    }
    return matchesImageEntryCapability({
      entry,
      providerRegistry: resolveProviderRegistry(params.providerRegistry),
    });
  });
}

async function activeModelSupportsNativeVision(
  params: Omit<AutoModelSelectionParams, "capability" | "providerRegistry">,
): Promise<boolean> {
  const activeProvider = params.activeModel?.provider?.trim();
  if (!activeProvider) {
    return false;
  }
  if (
    isMinimaxVlmProvider(activeProvider) &&
    !/^MiniMax-M3(\b|[-.])/i.test(params.activeModel?.model?.trim() ?? "")
  ) {
    return false;
  }
  const { findModelInCatalog, readPreparedModelCatalog, modelSupportsVision } =
    await loadPreparedModelCatalogApi();
  const catalog = await readPreparedModelCatalog({
    config: params.cfg,
    ...(params.agentId ? { agentId: params.agentId } : {}),
    ...(params.agentDir ? { agentDir: params.agentDir } : {}),
    ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
  });
  const entry = findModelInCatalog(catalog, activeProvider, params.activeModel?.model ?? "");
  return modelSupportsVision(entry);
}

const NATIVE_VIDEO_ONLY_BYTES = 12 * 1024 * 1024;

/** Detects the format from the file content, as the reply path does when it attaches the video. */
async function inspectLocalVideo(filePath: string, headerMime: string | undefined) {
  const file = await fs.open(filePath, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile()) {
      return undefined;
    }
    const { buffer, bytesRead } = await file.read(Buffer.alloc(4100), 0, 4100, 0);
    const mimeType = await detectMime({
      buffer: buffer.subarray(0, bytesRead),
      headerMime,
      filePath,
    });
    return { size: stat.size, mimeType };
  } finally {
    await file.close();
  }
}

async function replyModelsReceiveVideo(params: RunCapabilityParams): Promise<boolean> {
  if (!params.replyModels?.length) {
    return false;
  }
  const { findModelInCatalog, readPreparedModelCatalog } = await loadPreparedModelCatalogApi();
  const catalog = await readPreparedModelCatalog({
    config: params.cfg,
    ...(params.agentId ? { agentId: params.agentId } : {}),
    ...(params.agentDir ? { agentDir: params.agentDir } : {}),
    ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
  });
  let total = 0;
  const mimeTypes = new Set<string>();
  for (const attachment of params.media) {
    const kind = resolveAttachmentKind(attachment);
    if (kind === "audio" || kind === "image") {
      // These can share the request with the video.
      const stat = attachment.path
        ? await fs.stat(attachment.path).catch(() => undefined)
        : undefined;
      total += stat?.size ?? 0;
    }
    if (kind !== "video") {
      continue;
    }
    const video = attachment.path
      ? await inspectLocalVideo(attachment.path, attachment.mime).catch(() => undefined)
      : undefined;
    if (!video?.mimeType) {
      return false;
    }
    total += video.size;
    mimeTypes.add(video.mimeType);
  }
  if (total > NATIVE_VIDEO_ONLY_BYTES) {
    return false;
  }
  return params.replyModels.every(({ provider, model }) => {
    const entry = findModelInCatalog(catalog, provider, model);
    const api = entry?.api;
    if (!entry || api === undefined) {
      return false;
    }
    const supports = resolveBundledProviderPolicySurface(entry.provider)?.supportsNativeVideoInput;
    return [...mimeTypes].every(
      (mimeType) =>
        supports?.({
          provider: entry.provider,
          modelId: entry.id,
          api,
          baseUrl: entry.baseUrl,
          mimeType,
        }) === true,
    );
  });
}

async function* resolveAutoMediaProviderEntries(
  params: AutoModelSelectionParams,
): AsyncGenerator<MediaUnderstandingModelConfig> {
  const activeProvider = normalizeMediaExecutionProviderId(
    params.activeModel?.provider?.trim() ?? "",
  );
  const providers = uniqueStrings([
    ...(activeProvider ? [activeProvider] : []),
    ...resolveConfiguredKeyProviderOrder({
      ...params,
      fallbackProviders: resolveAutoMediaKeyProvidersFromRegistry(params),
    }),
  ]);
  for (const providerId of providers) {
    const entry = await resolveAutoProviderModelEntry(
      params,
      providerId,
      providerId === activeProvider ? params.activeModel?.model : undefined,
    );
    if (entry) {
      yield entry;
    }
  }
}

async function* resolveAutoAudioEntries(
  params: AutoModelSelectionParams & { language?: string },
): AsyncGenerator<ResolvedMediaModelEntry> {
  for await (const entry of resolveAutoMediaProviderEntries(params)) {
    yield { entry };
  }
  const localAudio = await inspectLocalAudioSelection(params.language);
  for (const entry of localAudio.entries) {
    yield { entry };
  }
}

async function resolveAutoEntries(
  params: Omit<AutoModelSelectionParams, "providerRegistry"> & {
    providerRegistry?: ProviderRegistry;
    nativeVisionActive: boolean;
  },
): Promise<ResolvedMediaModelEntry[]> {
  if (params.capability === "image" && !params.nativeVisionActive) {
    const imageModelEntries = resolveImageModelFromAgentDefaults(params);
    if (imageModelEntries.length > 0) {
      return imageModelEntries.map((entry) => ({ entry }));
    }
  }
  const prepared = {
    ...params,
    providerRegistry:
      params.providerRegistry ?? buildMediaUnderstandingRegistry(undefined, params.cfg),
  };
  const first = await resolveAutoMediaProviderEntries(prepared).next();
  return first.done ? [] : [{ entry: first.value }];
}

export async function listMediaUnderstandingAttempts(
  params: AutoModelSelectionParams & { resolveModelBearerToken?: ResolveModelBearerToken },
): Promise<Array<{ entry: MediaUnderstandingModelConfig; available: boolean }>> {
  if (params.capability === "audio" && params.cfg.tools?.media?.audio?.enabled === false) {
    return [];
  }
  const entries = resolveModelEntries({
    cfg: params.cfg,
    capability: params.capability,
    config: params.cfg.tools?.media?.[params.capability],
    providerRegistry: params.providerRegistry,
  });
  if (entries.length === 0) {
    for await (const resolved of params.capability === "audio"
      ? resolveAutoAudioEntries(params)
      : resolveAutoMediaProviderEntries(params)) {
      entries.push("entry" in resolved ? resolved : { entry: resolved });
    }
  }
  const attempts: Array<{ entry: MediaUnderstandingModelConfig; available: boolean }> = [];
  for (const { entry, configuredModelIndex, secretOwnerId } of entries) {
    attempts.push({
      entry,
      available: await isMediaModelEntryAvailable({
        capability: params.capability,
        cfg: params.cfg,
        agentDir: params.agentDir,
        workspaceDir: params.workspaceDir,
        entry,
        configuredModelIndex,
        resolveModelBearerToken: params.resolveModelBearerToken,
        secretOwnerId,
        providerRegistry: params.providerRegistry,
      }),
    });
  }
  return attempts;
}

export async function resolveAutoImageModel(params: {
  cfg: OpenClawConfig;
  agentId?: string;
  agentDir?: string;
  workspaceDir?: string;
  activeModel?: ActiveMediaModel;
}): Promise<ActiveMediaModel | null> {
  const entries = await resolveAutoEntries({
    ...params,
    capability: "image",
    nativeVisionActive: false,
  });
  for (const { entry } of entries) {
    if (entry.type === "cli") {
      continue;
    }
    const provider = entry.provider;
    const model = entry.model?.trim();
    if (provider && model) {
      return { provider, model };
    }
  }
  return null;
}

async function resolveAutoProviderModelEntry(
  params: AutoModelSelectionParams,
  providerId: string,
  selectedModel?: string,
): Promise<MediaUnderstandingModelConfig | null> {
  const provider = getMediaUnderstandingProvider(providerId, params.providerRegistry);
  const autoSelect = provider?.autoSelect;
  const autoSelectDisabled =
    autoSelect === false ||
    (typeof autoSelect === "object" && autoSelect?.[params.capability] === false);
  if (!providerSupportsCapability(provider, params.capability) || autoSelectDisabled) {
    return null;
  }
  if (
    !(params.capability === "audio" && provider?.transcribeAudioWithContext) &&
    !(await hasProviderAuthAvailable({
      ...params,
      provider: providerId,
    }))
  ) {
    return null;
  }
  let model: string | undefined;
  if (params.capability === "image") {
    model = await resolveAutoImageModelId({
      ...params,
      providerId,
      explicitModel: selectedModel,
    });
  } else if (params.capability === "audio") {
    model = resolveDefaultMediaModelFromRegistry({
      ...params,
      providerId,
    });
  } else {
    model =
      selectedModel ??
      resolveDefaultMediaModelFromRegistry({
        ...params,
        providerId,
      });
  }
  if (params.capability === "image" && !model) {
    return null;
  }
  return {
    type: "provider",
    provider: providerId,
    model,
  };
}

type RunCapabilityParams = Omit<AutoModelSelectionParams, "providerRegistry"> & {
  ctx: MsgContext;
  attachments: MediaAttachmentCache;
  media: MediaAttachment[];
  providerRegistry: LazyProviderRegistry;
  assertCurrent?: () => void;
  execution?: MediaExecutionContext;
  config?: MediaUnderstandingConfig;
  request?: MediaRequestOverrides;
  replyModels?: readonly ModelRef[];
};

export async function runCapability(params: RunCapabilityParams): Promise<RunCapabilityResult> {
  return runCapabilityForAttachments(params, false);
}

export async function runNativeAudioCaptions(
  params: RunCapabilityParams,
): Promise<RunCapabilityResult> {
  return runCapabilityForAttachments(params, true);
}

async function runCapabilityForAttachments(
  params: RunCapabilityParams,
  deferOrdinaryAudio: boolean,
): Promise<RunCapabilityResult> {
  const { capability, cfg, ctx } = params;
  const config: MediaUnderstandingConfig = params.config ?? cfg.tools?.media?.[capability] ?? {};
  const selection = selectAttachments({
    capability,
    attachments: params.media,
    previousDecisions: ctx.MediaUnderstandingDecisions,
    policy: config.attachments,
  });
  if (deferOrdinaryAudio) {
    selection.selected = selection.selected.filter(({ index }) => ctx.media?.[index]?.nativeAudio);
  }
  const selectedAttachmentIndexes = selection.selected.map((attachment) => attachment.index);
  const attachmentProcessing: Record<number, MediaAttachmentProcessing> = Object.fromEntries(
    [...selectedAttachmentIndexes, ...selection.droppedAttachmentIndexes].map((index) => [
      index,
      "omitted",
    ]),
  );
  const activeProvider = params.activeModel?.provider?.trim();
  let nativeVisionProbe: Promise<boolean | undefined> | undefined;
  const resolveNativeVisionFlag = (): Promise<boolean | undefined> => {
    nativeVisionProbe ??= activeModelSupportsNativeVision(params).catch((err: unknown) => {
      if (shouldLogVerbose()) {
        logVerbose(`native vision support check failed: ${String(err)}`);
      }
      return undefined;
    });
    return nativeVisionProbe;
  };
  const buildDispositions = (
    selectedDisposition: MediaAttachmentDisposition,
    droppedDisposition = selectedDisposition,
  ) => ({
    ...createAttachmentDispositions(selectedAttachmentIndexes, selectedDisposition),
    ...createAttachmentDispositions(selection.droppedAttachmentIndexes, droppedDisposition),
  });
  const rendersMarker = (dispositions: Record<number, MediaAttachmentDisposition>) =>
    Object.values(dispositions).some(
      (d) => d.kind !== "handled" && d.kind !== "handed-to-native-vision",
    );
  const buildResult = async (
    outcome: MediaUnderstandingDecision["outcome"],
    attachments: MediaUnderstandingDecision["attachments"],
    attachmentDispositions: Record<number, MediaAttachmentDisposition>,
    outputs: MediaUnderstandingOutput[] = [],
  ): Promise<RunCapabilityResult> => {
    const nativeVisionActive =
      capability === "image" &&
      (nativeVisionProbe !== undefined || rendersMarker(attachmentDispositions))
        ? await resolveNativeVisionFlag()
        : undefined;
    return {
      outputs,
      decision: {
        capability,
        outcome,
        attachments,
        attachmentDispositions,
        attachmentProcessing,
        ...(nativeVisionActive !== undefined ? { nativeVisionActive } : {}),
      },
    };
  };
  const handOffToNativeModel = async (provider: string): Promise<RunCapabilityResult> => {
    const attempt = {
      type: "provider" as const,
      provider,
      model: params.activeModel?.model?.trim() || undefined,
      outcome: "skipped" as const,
      reason: "primary model supports vision natively",
    };
    const nativeDeliverable = (item: MediaAttachment) =>
      Boolean(item.path) ||
      (Boolean(item.url) && classifyMediaReferenceSource(item.url ?? "").isMediaStoreUrl);
    const attachmentDispositions = buildDispositions(
      { kind: "handed-to-native-vision" },
      capability === "video" ? { kind: "handed-to-native-vision" } : { kind: "not-selected" },
    );
    for (const item of params.media) {
      if (attachmentDispositions[item.index] && !nativeDeliverable(item)) {
        attachmentDispositions[item.index] = {
          kind: "failed",
          reason: `remote-url ${capability} is not natively deliverable`,
        };
      }
    }
    return await buildResult(
      "skipped",
      selection.selected.map((item) =>
        nativeDeliverable(item)
          ? { attachmentIndex: item.index, attempts: [attempt], chosen: attempt }
          : { attachmentIndex: item.index, attempts: [] },
      ),
      attachmentDispositions,
    );
  };
  if (config?.enabled === false) {
    return await buildResult("disabled", [], buildDispositions({ kind: "capability-disabled" }));
  }

  if (selection.selected.length === 0) {
    return await buildResult(
      "no-attachment",
      [],
      createAttachmentDispositions(selection.droppedAttachmentIndexes, { kind: "not-selected" }),
    );
  }

  if (resolveScopeDecision({ scope: config?.scope, ctx }) === "deny") {
    if (shouldLogVerbose()) {
      logVerbose(`${capability} understanding disabled by scope policy.`);
    }
    return await buildResult(
      "scope-deny",
      selection.selected.map((item) => ({
        attachmentIndex: item.index,
        attempts: [],
      })),
      buildDispositions({ kind: "scope-denied" }),
    );
  }

  if (
    capability === "image" &&
    activeProvider &&
    !hasExplicitImageUnderstandingConfig({ cfg, providerRegistry: params.providerRegistry }) &&
    (await resolveNativeVisionFlag()) === true
  ) {
    return await handOffToNativeModel(activeProvider);
  }

  const providerRegistry = resolveProviderRegistry(params.providerRegistry);
  let resolvedEntries = resolveModelEntries({
    cfg,
    capability,
    config,
    providerRegistry,
    modelOverride: params.request?.modelOverride,
    defaultModel:
      (capability === "audio" || capability === "video") && params.request?.modelOverride
        ? (await import("./defaults.js")).resolveDefaultMediaModel({
            cfg,
            capability,
            providerId: params.request.modelOverride.provider,
            workspaceDir: params.workspaceDir,
          })
        : undefined,
  });
  if (
    capability === "video" &&
    activeProvider &&
    resolvedEntries.length === 0 &&
    config.enabled === undefined &&
    !config.prompt?.trim() &&
    (await replyModelsReceiveVideo(params))
  ) {
    return await handOffToNativeModel(activeProvider);
  }
  const automaticAudio = capability === "audio" && resolvedEntries.length === 0;
  if (!automaticAudio && resolvedEntries.length === 0) {
    resolvedEntries = await resolveAutoEntries({
      ...params,
      providerRegistry,
      nativeVisionActive: capability === "image" && (await resolveNativeVisionFlag()) === true,
    });
  }
  if (!automaticAudio && resolvedEntries.length === 0) {
    if (
      capability === "video" &&
      activeProvider &&
      configuredModelSupportsNativeVideo({
        cfg,
        provider: activeProvider,
        modelId: params.activeModel?.model ?? "",
        api: params.activeModel?.api,
      })
    ) {
      return await handOffToNativeModel(activeProvider);
    }
    return await buildResult(
      "skipped",
      selection.selected.map((item) => ({
        attachmentIndex: item.index,
        attempts: [],
      })),
      buildDispositions({ kind: "no-model" }, { kind: "not-selected" }),
    );
  }

  const outputs: MediaUnderstandingOutput[] = [];
  const attachmentDecisions: MediaUnderstandingDecision["attachments"] = [];
  const attachmentDispositions = buildDispositions({ kind: "failed" }, { kind: "not-selected" });
  for (const attachment of selection.selected) {
    const { output, attempts, processing, failed } = await runAttachmentEntries({
      ...params,
      attachment,
      providerRegistry,
      cache: params.attachments,
      entries: automaticAudio
        ? resolveAutoAudioEntries({
            ...params,
            providerRegistry,
            language: params.request?.language ?? config.language,
          })
        : resolvedEntries,
      automaticAudio,
      assertCurrent: params.assertCurrent,
      config,
    });
    if (output) {
      outputs.push(output);
    }
    attachmentProcessing[attachment.index] = processing;
    attachmentDispositions[attachment.index] = output
      ? { kind: "handled" }
      : attempts.length > 0
        ? (failed ?? { kind: "failed" })
        : { kind: "no-model" };
    attachmentDecisions.push({
      attachmentIndex: attachment.index,
      attempts,
      chosen: attempts.find((attempt) => attempt.outcome === "success"),
    });
  }
  const result = await buildResult(
    outputs.length > 0
      ? "success"
      : attachmentDecisions.some((attachment) =>
            attachment.attempts.some((attempt) => attempt.outcome === "failed"),
          )
        ? "failed"
        : "skipped",
    attachmentDecisions,
    attachmentDispositions,
    outputs,
  );
  const { decision } = result;
  if (decision.outcome === "failed") {
    logWarn(`media-understanding: ${formatDecisionSummary(decision)}`);
  }
  return result;
}
