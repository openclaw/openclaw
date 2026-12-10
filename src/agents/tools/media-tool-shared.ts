import path from "node:path";
import { safeFileURLToPath } from "@openclaw/fs-safe/advanced";
import { normalizeInboundPathRoots } from "@openclaw/media-core/inbound-path-policy";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import {
  buildCapabilityProviderDefaultRefs,
  findCapabilityProviderById,
  resolveCapabilityModelRefForProviders,
} from "../../../packages/media-generation-core/src/capability-model-ref.js";
import { parseGenerationModelRef } from "../../../packages/media-generation-core/src/model-ref.js";
import type { AgentModelConfig } from "../../config/types.agents-shared.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { SsrFPolicy } from "../../infra/net/ssrf.js";
import { resolveChannelInboundAttachmentRootsForChannel } from "../../media/channel-inbound-roots.js";
import type { decodeDataUrl } from "../../media/image-data-url.js";
import { getDefaultLocalRootsCore } from "../../media/local-media-access.js";
import {
  classifyMediaReferenceSource,
  normalizeMediaReferenceSource,
} from "../../media/media-reference.js";
import { getMediaDir } from "../../media/store.js";
import type { WebMediaResult } from "../../media/web-media.js";
import { readSnakeCaseParamRaw } from "../../param-key.js";
import {
  listAvailableManifestContractValues,
  loadManifestContractSnapshot,
} from "../../plugins/manifest-contract-eligibility.js";
import { warnPluginSdkDeprecation } from "../../plugins/sdk-deprecation.js";
import { resolveUserPath } from "../../utils.js";
import { buildTimeoutAbortSignal } from "../../utils/fetch-timeout.js";
import type { AdmittedRunOperatorAuthority } from "../admitted-run-context.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  createSandboxBridgeReadFile,
  resolveSandboxedBridgeMediaPath,
  type SandboxedBridgeMediaPathConfig,
} from "../sandbox-media-paths.js";
import type { ToolFsPolicy } from "../tool-fs-policy.js";
import { normalizeWorkspaceDir } from "../workspace-dir.js";
import type { AgentWorkspaceReadiness } from "../workspace-readiness.js";
import {
  ToolInputError,
  readFiniteNumberParam,
  readNumberParam,
  readPositiveIntegerParam,
  readStringArrayParam,
  readToolStringParam,
} from "./common.js";
import {
  capabilityAuthOperation,
  getCurrentCapabilityMetadataSnapshot,
  hasSnapshotCapabilityAvailability,
} from "./manifest-capability-availability.js";
import {
  buildToolModelConfigFromCandidates,
  coerceToolModelConfig,
  hasProviderAuthForTool,
  hasToolModelConfig,
  resolveDefaultModelRef,
  type ToolModelConfig,
} from "./model-config.helpers.js";

type TextToolResult = {
  text: string;
  provider: string;
  model: string;
  attempts: {
    provider: string;
    model: string;
    error: string;
  }[];
};

export const REMOTE_MEDIA_READ_IDLE_TIMEOUT_MS = 120_000;

export const MEDIA_GENERATE_DESCRIPTIONS = {
  action: '"generate" default, "status" active task, "list" providers/models.',
  filename: "Output filename hint; basename preserved in managed media dir.",
} as const;

export function readGenerationDurationSeconds(args: Record<string, unknown>): number | undefined {
  const value = readNumberParam(args, "durationSeconds", {
    positiveInteger: true,
    strict: true,
  });
  if (value === undefined && readSnakeCaseParamRaw(args, "durationSeconds") !== undefined) {
    throw new ToolInputError("durationSeconds must be a positive integer");
  }
  return value;
}

export function readGenerationTimeoutMs(args: Record<string, unknown>): number | undefined {
  return readPositiveIntegerParam(args, "timeoutMs", {
    message: "timeoutMs must be a positive integer in milliseconds.",
  });
}

type CapabilityProvider = {
  id: string;
  aliases?: string[];
  defaultModel?: string;
  models?: readonly string[];
  isConfigured?: (ctx: { cfg?: OpenClawConfig; agentDir?: string }) => boolean;
  isConfiguredAsync?: (ctx: { cfg?: OpenClawConfig; agentDir?: string }) => Promise<boolean>;
};

type CapabilityProviderSource =
  | readonly CapabilityProvider[]
  | (() => readonly CapabilityProvider[]);

/** @deprecated Only synchronous tool-constructor compatibility uses this path. */
function isCapabilityProviderConfigured<T extends CapabilityProvider>(params: {
  providers: readonly T[];
  provider?: T;
  providerId?: string;
  cfg?: OpenClawConfig;
  workspaceDir?: string;
  agentDir?: string;
  authStore?: AuthProfileStore;
}): boolean {
  const provider =
    params.provider ??
    findCapabilityProviderById({
      providers: params.providers,
      providerId: params.providerId,
      normalizeProviderId,
    });
  const providerId = provider ? provider.id : params.providerId;
  if (providerId === undefined || (!provider && !providerId)) {
    return false;
  }
  if (provider?.isConfigured) {
    warnPluginSdkDeprecation({
      family: "provider-sync-configuration",
      method: "media provider isConfigured",
      replacement: "isConfiguredAsync",
    });
    return provider.isConfigured({
      cfg: params.cfg,
      agentDir: params.agentDir,
    });
  }
  return hasProviderAuthForTool({
    provider: providerId,
    cfg: params.cfg,
    workspaceDir: params.workspaceDir,
    authStore: params.authStore,
  });
}

export async function isCapabilityProviderConfiguredAsync<T extends CapabilityProvider>(
  params: Parameters<typeof isCapabilityProviderConfigured<T>>[0],
): Promise<boolean> {
  const provider =
    params.provider ??
    findCapabilityProviderById({
      providers: params.providers,
      providerId: params.providerId,
      normalizeProviderId,
    });
  return provider?.isConfiguredAsync
    ? await provider.isConfiguredAsync({ cfg: params.cfg, agentDir: params.agentDir })
    : isCapabilityProviderConfigured({ ...params, provider });
}

/** Runtime deps for generation: the prepared providers and the requester's admitted authority. */
export function createCapabilityProviderRuntimeDeps<T extends CapabilityProvider>(
  providers: readonly T[] | undefined,
  operatorAuthority: AdmittedRunOperatorAuthority | undefined,
) {
  const prepared = providers ? [...providers] : undefined;
  return {
    ...(prepared && {
      getProvider: (providerId?: string) =>
        findCapabilityProviderById({ providers: prepared, providerId, normalizeProviderId }),
      listProviders: () => prepared,
    }),
    operatorAuthority,
  };
}

export function resolveSelectedCapabilityProvider<T extends CapabilityProvider>(params: {
  providers: readonly T[];
  modelConfig: ToolModelConfig;
  modelOverride?: string;
}): T | undefined {
  for (const raw of [params.modelOverride, params.modelConfig.primary]) {
    const selectedRef = resolveCapabilityModelRefForProviders({
      providers: params.providers,
      raw,
      parseModelRef: parseGenerationModelRef,
      normalizeProviderId,
    });
    if (selectedRef) {
      return findCapabilityProviderById({
        providers: params.providers,
        providerId: selectedRef.provider,
        normalizeProviderId,
      });
    }
  }
  return undefined;
}

async function resolveCapabilityModelCandidatesForTool(params: {
  cfg?: OpenClawConfig;
  workspaceDir?: string;
  agentDir?: string;
  authStore?: AuthProfileStore;
  providers: readonly CapabilityProvider[];
}): Promise<string[]> {
  const configuredProviders = new Map<string, CapabilityProvider>();
  for (const provider of params.providers) {
    const providerId = provider.id.trim();
    const modelId = provider.defaultModel?.trim();
    if (
      !providerId ||
      !modelId ||
      configuredProviders.has(providerId) ||
      !(await isCapabilityProviderConfiguredAsync({
        ...params,
        provider,
      }))
    ) {
      continue;
    }
    configuredProviders.set(providerId, provider);
  }

  return uniqueStrings(
    buildCapabilityProviderDefaultRefs({
      providers: [...configuredProviders.values()],
      preferredProvider: resolveDefaultModelRef(params.cfg)?.provider,
      normalizeProviderId,
    }),
  );
}

/**
 * Builds the model config for a generation tool from explicit config first, then configured
 * provider defaults ordered around the agent's primary provider.
 */
export async function resolveCapabilityModelConfigForTool(params: {
  cfg?: OpenClawConfig;
  workspaceDir?: string;
  agentDir?: string;
  authStore?: AuthProfileStore;
  modelConfig?: AgentModelConfig;
  modelOverride?: string;
  providers: CapabilityProviderSource;
}): Promise<ToolModelConfig | null> {
  const configured = coerceToolModelConfig(params.modelConfig);
  const modelOverride = normalizeOptionalString(params.modelOverride);
  const explicit = modelOverride ? { ...configured, primary: modelOverride } : configured;
  if (hasToolModelConfig(explicit)) {
    return explicit;
  }
  const providers = typeof params.providers === "function" ? params.providers() : params.providers;
  return buildToolModelConfigFromCandidates({
    cfg: params.cfg,
    workspaceDir: params.workspaceDir,
    authStore: params.authStore,
    explicit,
    candidates: await resolveCapabilityModelCandidatesForTool({ ...params, providers }),
    // Candidate selection already checked each provider against its current auth owner.
    isProviderConfigured: () => true,
  });
}

/** @deprecated Only synchronous tool-constructor compatibility uses this path. */
export function hasGenerationToolAvailability(params: {
  cfg?: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
  authStore?: AuthProfileStore;
  modelConfig?: AgentModelConfig;
  providers?: CapabilityProviderSource;
  providerKey: "imageGenerationProviders" | "videoGenerationProviders" | "musicGenerationProviders";
}): boolean {
  if (params.cfg?.plugins?.enabled === false) {
    return false;
  }
  if (hasToolModelConfig(coerceToolModelConfig(params.modelConfig))) {
    return true;
  }
  const providers = typeof params.providers === "function" ? params.providers() : params.providers;
  if (providers) {
    return providers.some((provider) =>
      isCapabilityProviderConfigured({ ...params, providers, provider }),
    );
  }
  const snapshot =
    getCurrentCapabilityMetadataSnapshot({
      config: params.cfg,
      workspaceDir: params.workspaceDir,
    }) ??
    loadManifestContractSnapshot({
      config: params.cfg,
      ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
    });
  if (
    hasSnapshotCapabilityAvailability({
      snapshot,
      key: params.providerKey,
      config: params.cfg,
      authStore: params.authStore,
    })
  ) {
    return true;
  }
  return listAvailableManifestContractValues({
    snapshot,
    contract: params.providerKey,
    config: params.cfg,
  }).some((providerId) =>
    hasProviderAuthForTool({
      provider: providerId,
      cfg: params.cfg,
      workspaceDir: params.workspaceDir,
      authStore: params.authStore,
      capability: capabilityAuthOperation(params.providerKey),
    }),
  );
}

export async function hasGenerationToolAvailabilityAsync(
  params: Parameters<typeof hasGenerationToolAvailability>[0],
): Promise<boolean> {
  if (params.cfg?.plugins?.enabled === false) {
    return false;
  }
  if (hasToolModelConfig(coerceToolModelConfig(params.modelConfig))) {
    return true;
  }
  const providers = typeof params.providers === "function" ? params.providers() : params.providers;
  if (providers) {
    for (const provider of providers) {
      if (await isCapabilityProviderConfiguredAsync({ ...params, providers, provider })) {
        return true;
      }
    }
    return false;
  }
  return hasGenerationToolAvailability({ ...params, providers: undefined });
}

export function resolveGenerateAction(
  args: Record<string, unknown>,
): "generate" | "status" | "list" {
  const action = readToolStringParam(args, "action")?.toLowerCase() ?? "generate";
  if (action === "generate" || action === "status" || action === "list") {
    return action;
  }
  throw new ToolInputError('action must be "generate", "status", or "list"');
}

/**
 * Normalizes singular/plural media references, preserving positions when requested.
 */
export function normalizeMediaReferenceInputs(params: {
  args: Record<string, unknown>;
  singularKey: string;
  pluralKey: string;
  maxCount: number;
  label: string;
  dedupe?: boolean;
}): string[] {
  const single = readToolStringParam(params.args, params.singularKey);
  const multiple = readStringArrayParam(params.args, params.pluralKey);
  const deduped = normalizeMediaReferenceList(
    [...(single ? [single] : []), ...(multiple ?? [])],
    params.dedupe,
  );
  if (deduped.length > params.maxCount) {
    throw new ToolInputError(
      `Too many ${params.label}: ${deduped.length} provided, maximum is ${params.maxCount}.`,
    );
  }
  return deduped;
}

// Keep the first spelling, but treat optional @ prefixes as the same reference.
export function normalizeMediaReferenceList(candidates: string[], dedupe = true): string[] {
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    const key = trimmed.startsWith("@") ? trimmed.slice(1).trim() : trimmed;
    if (!key || (dedupe && seen.has(key))) {
      continue;
    }
    seen.add(key);
    deduped.push(trimmed);
  }
  return deduped;
}

export function buildMediaReferenceDetails(
  entries: readonly { resolvedInput: string; rewrittenFrom?: string }[],
  kind: "image" | "video" | "pdf",
  options?: { includeEmpty?: boolean; singleRewriteKey?: string },
): Record<string, unknown> {
  // Inline payloads are provider inputs, not printable receipt metadata.
  const describeInput = (input: string) => (/^data:/i.test(input) ? "[inline image]" : input);
  const single = entries.length === 1 ? entries[0] : undefined;
  if (single) {
    const rewriteKey = options?.singleRewriteKey ?? "rewrittenFrom";
    return {
      [kind]: describeInput(single.resolvedInput),
      ...(single.rewrittenFrom ? { [rewriteKey]: single.rewrittenFrom } : {}),
    };
  }
  if (entries.length > 1 || options?.includeEmpty) {
    return {
      [`${kind}s`]: entries.map((entry) => ({
        [kind]: describeInput(entry.resolvedInput),
        ...(entry.rewrittenFrom ? { rewrittenFrom: entry.rewrittenFrom } : {}),
      })),
    };
  }
  return {};
}

export async function resolveMediaToolReferenceAccess(params: {
  input: string;
  isDataUrl: boolean;
  workspaceDir?: string;
  /** The agent's own workspace; a session workspace or cwd may replace `workspaceDir`. */
  agentWorkspaceDir?: string;
  cwd?: string;
  fsPolicy?: ToolFsPolicy;
  mediaHostReadAllowed?: boolean;
  sandbox?: SandboxedBridgeMediaPathConfig | null;
}): Promise<{ resolvedPath: string | null; localRoots: string[]; rewrittenFrom?: string }> {
  const root = normalizeWorkspaceDir(
    params.sandbox?.root ?? params.fsPolicy?.root ?? params.cwd ?? params.workspaceDir,
  );
  const cwd = normalizeWorkspaceDir(params.cwd) ?? root;
  const hostRoots = [getMediaDir(), ...(root ? [root] : [])];
  const workspaceOnly = params.fsPolicy?.workspaceOnly ?? params.sandbox?.workspaceOnly === true;
  // Unconfined host reads keep the agent workspace next to a session root; confined and
  // sandboxed reads stay limited to the session root.
  const agentWorkspaceDir =
    workspaceOnly || params.sandbox ? undefined : normalizeWorkspaceDir(params.agentWorkspaceDir);
  const reference = classifyMediaReferenceSource(params.input);
  const resolveHostPath = () => {
    if (reference.isFileUrl) {
      return safeFileURLToPath(params.input);
    }
    if (reference.isHttpUrl || reference.isMediaStoreUrl || reference.looksLikeWindowsDrivePath) {
      return params.input;
    }
    const input = params.input.startsWith("~") ? resolveUserPath(params.input) : params.input;
    return cwd ? path.resolve(cwd, input) : input;
  };
  const pathInfo: { resolved: string; rewrittenFrom?: string } = params.isDataUrl
    ? { resolved: "" }
    : params.sandbox
      ? await resolveSandboxedBridgeMediaPath({
          sandbox: params.sandbox,
          mediaPath: params.input,
          inboundFallbackDir: "media/inbound",
        })
      : { resolved: resolveHostPath() };
  // A policy that lets read open host files lets media tools load the same file.
  // Ordinary turns supply their admitted read decision. Older explicit-policy
  // factory callers retain the shipped ToolFsPolicy contract.
  const hostReadRoot =
    params.fsPolicy?.workspaceOnly === false &&
    params.mediaHostReadAllowed !== false &&
    !params.sandbox &&
    !params.isDataUrl &&
    path.isAbsolute(pathInfo.resolved)
      ? [path.dirname(pathInfo.resolved)]
      : [];
  return {
    resolvedPath: params.isDataUrl ? null : pathInfo.resolved,
    localRoots: uniqueStrings([
      ...(workspaceOnly ? hostRoots : [...getDefaultLocalRootsCore(), ...hostRoots]),
      ...(agentWorkspaceDir ? [agentWorkspaceDir] : []),
      ...(params.fsPolicy?.readOnlyRoots ?? []),
      ...hostReadRoot,
    ]),
    ...(pathInfo.rewrittenFrom ? { rewrittenFrom: pathInfo.rewrittenFrom } : {}),
  };
}

type LoadedToolReferenceMedia = WebMediaResult | ReturnType<typeof decodeDataUrl>;

export type LoadedMediaToolReference<T> = {
  source: T;
  resolvedInput: string;
  rewrittenFrom?: string;
};

export type MediaToolSandbox = Pick<
  SandboxedBridgeMediaPathConfig,
  "root" | "bridge" | "stagedMediaPaths" | "readOnlyResourceMounts"
>;

export function resolveMediaToolSandboxConfig(
  sandbox: MediaToolSandbox | null | undefined,
  workspaceOnly: boolean | undefined,
): SandboxedBridgeMediaPathConfig | null {
  if (!sandbox) {
    return null;
  }
  const root = sandbox.root.trim();
  return root ? { ...sandbox, root, workspaceOnly: workspaceOnly === true } : null;
}

/** Loads generation references while retaining each tool's distinct transport and sandbox policy. */
export async function loadMediaToolReferences<T>(params: {
  inputs: string[];
  toolName: "image_generate" | "video_generate" | "music_generate";
  expectedKind: "image" | "video" | "audio";
  sandbox: SandboxedBridgeMediaPathConfig | null;
  workspaceDir?: string;
  cwd?: string;
  fsPolicy?: ToolFsPolicy;
  mediaHostReadAllowed?: boolean;
  maxBytes: number;
  ssrfPolicy?: SsrFPolicy;
  signal?: AbortSignal;
  workspaceReadiness?: AgentWorkspaceReadiness;
  mapMedia: (media: LoadedToolReferenceMedia) => T;
  mapRemote?: (url: string) => T;
}): Promise<LoadedMediaToolReference<T>[]> {
  const loaded: LoadedMediaToolReference<T>[] = [];
  for (const rawInput of params.inputs) {
    params.signal?.throwIfAborted();
    const input = normalizeMediaReferenceSource(rawInput.trim().replace(/^@\s*/, ""));
    if (!input) {
      throw new ToolInputError(`${params.expectedKind} required (empty string in array)`);
    }
    const reference = classifyMediaReferenceSource(input);
    if (reference.hasUnsupportedScheme) {
      throw new ToolInputError(
        `Unsupported ${params.expectedKind} reference: ${rawInput}. Use a file path, a file:// URL, a data: URL, or an http(s) URL.`,
      );
    }
    if (params.sandbox && reference.isHttpUrl) {
      const label = params.toolName === "image_generate" ? "" : `${params.expectedKind} `;
      throw new ToolInputError(`Sandboxed ${params.toolName} does not allow remote ${label}URLs.`);
    }
    const workspaceReadiness =
      !reference.isHttpUrl && !reference.isDataUrl && !reference.isMediaStoreUrl
        ? params.workspaceReadiness
        : undefined;
    if (workspaceReadiness) {
      workspaceReadiness.assertCurrent();
      await workspaceReadiness.waitUntilReady();
      params.signal?.throwIfAborted();
      workspaceReadiness.assertCurrent();
    }
    const resolvedInput = !params.sandbox && input.startsWith("~") ? resolveUserPath(input) : input;
    if (reference.isHttpUrl && params.mapRemote) {
      loaded.push({ source: params.mapRemote(resolvedInput), resolvedInput });
      continue;
    }
    const { resolvedPath, localRoots, rewrittenFrom } = await resolveMediaToolReferenceAccess({
      input: resolvedInput,
      isDataUrl: reference.isDataUrl,
      workspaceDir: params.workspaceDir,
      cwd: params.cwd,
      fsPolicy: params.fsPolicy,
      mediaHostReadAllowed: params.mediaHostReadAllowed,
      sandbox: params.sandbox,
    });
    params.signal?.throwIfAborted();
    if (reference.isDataUrl && params.expectedKind !== "image") {
      throw new ToolInputError(
        `${params.expectedKind} data: URLs are not supported for ${params.toolName}.`,
      );
    }
    let media: LoadedToolReferenceMedia;
    try {
      if (reference.isDataUrl) {
        const { decodeDataUrl } = await import("../../media/image-data-url.js");
        params.signal?.throwIfAborted();
        media = decodeDataUrl(resolvedInput, { maxBytes: params.maxBytes });
      } else {
        const { loadWebMedia } = await import("../../media/web-media.js");
        params.signal?.throwIfAborted();
        workspaceReadiness?.assertCurrent();
        const timeout =
          params.toolName === "music_generate" && !params.sandbox
            ? buildTimeoutAbortSignal({
                timeoutMs: 30_000,
                operation: "music-generate.reference-fetch",
                ...(params.signal ? { signal: params.signal } : {}),
                ...(reference.isHttpUrl ? { url: resolvedPath ?? resolvedInput } : {}),
              })
            : undefined;
        try {
          media = await loadWebMedia(resolvedPath ?? resolvedInput, {
            maxBytes: params.maxBytes,
            ...(params.sandbox
              ? {
                  sandboxValidated: true,
                  readFile: createSandboxBridgeReadFile({ sandbox: params.sandbox }),
                }
              : { localRoots, ssrfPolicy: params.ssrfPolicy }),
            ...(params.toolName === "image_generate" && reference.isHttpUrl
              ? { readIdleTimeoutMs: REMOTE_MEDIA_READ_IDLE_TIMEOUT_MS }
              : {}),
            ...(timeout?.signal || params.signal
              ? { requestInit: { signal: timeout?.signal ?? params.signal } }
              : {}),
          });
        } finally {
          timeout?.cleanup();
        }
      }
    } catch (error) {
      params.signal?.throwIfAborted();
      // Generated outputs share this cap, so name the input that failed.
      const message = `${params.expectedKind} reference ${loaded.length + 1} could not be loaded: ${error instanceof Error ? error.message : String(error)}`;
      throw error instanceof ToolInputError
        ? new ToolInputError(message)
        : new Error(message, { cause: error });
    }
    params.signal?.throwIfAborted();
    if (media.kind !== params.expectedKind) {
      const kind = params.toolName === "image_generate" ? media.kind : (media.kind ?? "unknown");
      throw new ToolInputError(`Unsupported media type: ${kind}`);
    }
    const loadedReference = { source: params.mapMedia(media), resolvedInput };
    loaded.push(rewrittenFrom ? { ...loadedReference, rewrittenFrom } : loadedReference);
  }
  return loaded;
}

/**
 * Resolves channel-scoped inbound attachment roots separately from host-local roots.
 */
export function resolveMediaToolInboundRoots(options?: {
  workspaceOnly?: boolean;
  cfg?: OpenClawConfig;
  channelId?: string | null;
  accountId?: string | null;
}): string[] {
  if (options?.workspaceOnly || !options?.cfg || !options.channelId) {
    return [];
  }
  return normalizeInboundPathRoots(
    resolveChannelInboundAttachmentRootsForChannel({
      cfg: options.cfg,
      channelId: options.channelId,
      accountId: options.accountId,
    }),
  );
}

export function resolveMediaAnalysisParams(
  args: Record<string, unknown>,
  defaultPrompt: string,
): {
  prompt: string;
  modelOverride?: string;
  maxBytesMb?: number;
} {
  const prompt = normalizeOptionalString(args.prompt) ?? defaultPrompt;
  const modelOverride = normalizeOptionalString(args.model);
  const maxBytesMb = readFiniteNumberParam(args, "maxBytesMb", {
    min: 0,
    minExclusive: true,
    message: "maxBytesMb must be greater than 0",
  });
  return { prompt, modelOverride, maxBytesMb };
}

export function buildTextToolResult(
  result: TextToolResult,
  extraDetails: Record<string, unknown>,
): {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
} {
  return {
    content: [{ type: "text", text: result.text }],
    details: {
      model: `${result.provider}/${result.model}`,
      ...extraDetails,
      // Code Mode and Tool Search read details instead of rendered content.
      text: result.text,
      attempts: result.attempts,
    },
  };
}
