import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stripSystemPromptCacheBoundary } from "@openclaw/ai/internal/shared";
import { fileStore } from "@openclaw/fs-safe/store";
import { tempWorkspace } from "@openclaw/fs-safe/temp";
import { MAX_IMAGE_BYTES } from "@openclaw/media-core/constants";
import { extensionForMime } from "@openclaw/media-core/mime";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { isAcpRuntimeSpawnAvailable } from "../../acp/runtime/availability.js";
import type { SourceReplyDeliveryMode } from "../../auto-reply/get-reply-options.types.js";
import type { ChatType } from "../../channels/chat-type.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { resolveRuntimeOsLabel } from "../../infra/os-summary.js";
import { privateFileStore } from "../../infra/private-file-store.js";
import { resolvePreferredOpenClawTmpDir } from "../../infra/tmp-openclaw-dir.js";
import type { ImageContent } from "../../llm/types.js";
import { getAgentScopedMediaLocalRoots } from "../../media/local-roots.js";
import { isMeaningfulMediaFact, type MediaFact } from "../../media/media-facts.js";
import type { PromptImageOrderEntry } from "../../media/prompt-image-order.js";
import type { CliBackendConfig } from "../../plugins/cli-backend.types.js";
import { listRegisteredPluginAgentPromptGuidance } from "../../plugins/command-registry-state.js";
import { isSubagentSessionKey } from "../../routing/session-key.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import {
  prepareEffectiveExecPolicy,
  preparePromptExecPolicy,
} from "../agent-tools.execution-policy.js";
import type { BootstrapMode } from "../bootstrap-mode.js";
import { formatCliImageTurnContext } from "../cli-image-turn-correlation.js";
import type { EmbeddedContextFile } from "../embedded-agent-helpers/context-file.js";
import {
  buildPromptImageFailureNotice,
  detectAndLoadPromptImages,
  detectImageReferences,
  formatPromptImageHydrationError,
} from "../embedded-agent-runner/run/images.js";
import type { MediaImageLayout } from "../embedded-agent-runner/run/prompt-image-metadata.js";
import { resolveExecConfigState } from "../exec-defaults.js";
import { resolveImageSanitizationLimits } from "../image-sanitization.js";
import { resolveDefaultModelForAgent } from "../model-selection.js";
import type { ParticipationCeiling } from "../participation-ceiling.js";
import type { AgentTool } from "../runtime/index.js";
import { resolveRuntimeShell } from "../shell-utils.js";
import { buildConfiguredAgentSystemPrompt } from "../system-prompt-config.js";
import type { ProviderSystemPromptContribution } from "../system-prompt-contribution.js";
import { buildSystemPromptParams } from "../system-prompt-params.js";
import type { SilentReplyPromptMode } from "../system-prompt.types.js";
import {
  resolveEffectiveToolFsWorkspaceOnly,
  resolveStoredSessionPermissionPolicy,
} from "../tool-fs-policy.js";
import { canTransportSystemPrompt } from "./bootstrap-transport.js";
import { cliBackendLog } from "./log.js";
import { escapeCliFileReferences } from "./session-history.js";
import { formatTomlConfigOverride } from "./toml-inline.js";

const CLI_IMAGE_SWEEP_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const CLI_IMAGE_SWEEP_RECURRENCE_MS = 24 * 60 * 60 * 1_000;
const lastCliImageRootSweepMs = new Map<string, number>();

export function isClaudeCliBackendId(providerId: string): boolean {
  return normalizeOptionalLowercaseString(providerId) === "claude-cli";
}

export function isBundledClaudeCliBackend(backend: { id: string; pluginId?: string }): boolean {
  return backend.pluginId === "anthropic" && isClaudeCliBackendId(backend.id);
}

export function isBundledGeminiCliBackend(backend: { id: string; pluginId?: string }): boolean {
  return (
    backend.pluginId === "google" &&
    normalizeOptionalLowercaseString(backend.id) === "google-gemini-cli"
  );
}

export function resolveCliRunQueueKey(params: {
  backendId: string;
  liveSession?: CliBackendConfig["liveSession"];
  serialize?: boolean;
  runId: string;
  workspaceDir: string;
  cliSessionId?: string;
  ownerKey?: string;
}): string {
  const requiresLiveSessionSerialization = params.liveSession !== undefined;
  if (params.serialize === false && !requiresLiveSessionSerialization) {
    return `${params.backendId}:${params.runId}`;
  }
  const ownerKey = params.ownerKey?.trim();
  if (requiresLiveSessionSerialization && ownerKey) {
    return `${params.backendId}:owner:${ownerKey}`;
  }
  if (isClaudeCliBackendId(params.backendId)) {
    const sessionId = params.cliSessionId?.trim();
    if (sessionId) {
      return `${params.backendId}:session:${sessionId}`;
    }
    if (ownerKey) {
      return `${params.backendId}:owner:${ownerKey}`;
    }
    const workspaceDir = params.workspaceDir.trim();
    if (workspaceDir) {
      return `${params.backendId}:workspace:${workspaceDir}`;
    }
  }
  return params.backendId;
}

export async function buildCliAgentSystemPrompt(params: {
  promptContribution?: ProviderSystemPromptContribution;
  preparedTtsPreferences?: import("../../tts/tts-preferences.js").PreparedTtsPreferences;
  requesterProfileId?: string;
  prepareSessionProjectGuidance?: (canCreateSessions: boolean) => Promise<string | undefined>;
  workspaceDir: string;
  cwd?: string;
  config?: OpenClawConfig;
  preparedModelRuntime?: Parameters<
    typeof buildConfiguredAgentSystemPrompt
  >[0]["preparedModelRuntime"];
  preparedRepoRoot?: string | null;
  activeProjectKeys?: readonly string[];
  projectKey?: string;
  preparedGitCoauthorPrompt?: string;
  preparedSessionEntry?: Parameters<typeof buildSystemPromptParams>[0]["preparedSessionEntry"];
  extraSystemPrompt?: string;
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  requireExplicitMessageTarget?: boolean;
  silentReplyPromptMode?: SilentReplyPromptMode;
  runtimeChannel?: string;
  runtimeChatType?: ChatType;
  runtimeCapabilities?: string[];
  customInlineButtonHint?: boolean;
  messageToolHints?: string[];
  ownerNumbers?: string[];
  docsPath?: string;
  docsPathCandidates?: readonly string[];
  sourcePath?: string;
  tools: AgentTool[];
  capabilityToolNames?: string[];
  nativeWebSearchAvailable?: boolean;
  contextFiles?: EmbeddedContextFile[];
  bootstrap?: { bootstrapMode: BootstrapMode; bootstrapCompleted: boolean };
  bootstrapTruncationNotice?: string;
  skillsPrompt?: string;
  modelDisplay: string;
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  participationCeiling?: ParticipationCeiling;
  scheduledExecTarget?: Parameters<typeof prepareEffectiveExecPolicy>[0]["scheduledExecTarget"];
  execOverrides?: Parameters<typeof prepareEffectiveExecPolicy>[0]["execOverrides"];
  provider?: string;
  modelId?: string;
}) {
  const runtimeCwd = params.cwd?.trim() || params.workspaceDir;
  const defaultModelRef = resolveDefaultModelForAgent({
    cfg: params.config ?? {},
    agentId: params.agentId,
  });
  const defaultModelLabel =
    defaultModelRef && `${defaultModelRef.provider}/${defaultModelRef.model}`;
  const { runtimeInfo } = buildSystemPromptParams({
    config: params.config,
    agentId: params.agentId,
    workspaceDir: runtimeCwd,
    cwd: runtimeCwd,
    preparedRepoRoot: params.preparedRepoRoot,
    preparedGitCoauthorPrompt: params.preparedGitCoauthorPrompt,
    preparedSessionEntry: params.preparedSessionEntry,
    requesterProfileId: params.requesterProfileId,
    runtime: {
      sessionKey: params.sessionKey,
      sessionId: params.sessionId,
      host: "openclaw",
      os: resolveRuntimeOsLabel(),
      arch: os.arch(),
      node: process.version,
      model: params.modelDisplay,
      defaultModel: defaultModelLabel,
      shell: await resolveRuntimeShell({
        execHost: resolveExecConfigState({
          cfg: params.config,
          agentId: params.agentId,
          sessionKey: params.sessionKey,
          sessionEntry: params.preparedSessionEntry,
        }).host,
      }),
      channel: params.runtimeChannel,
      chatType: params.runtimeChatType,
      capabilities: params.runtimeCapabilities,
      customInlineButtonHint: params.customInlineButtonHint,
      blind: params.preparedSessionEntry?.blindPrompt,
    },
  });
  const sessionPermissionPolicy = resolveStoredSessionPermissionPolicy(
    params.preparedSessionEntry,
    params.workspaceDir,
  );
  return buildConfiguredAgentSystemPrompt({
    promptContribution: params.promptContribution,
    config: params.config,
    prepareSessionProjectGuidance: params.prepareSessionProjectGuidance,
    preparedModelRuntime: params.preparedModelRuntime,
    preparedTtsPreferences: params.preparedTtsPreferences,
    agentId: params.agentId,
    sessionPermissionPolicy,
    participationCeiling: params.participationCeiling,
    workspaceDir: params.workspaceDir,
    runtimeCwd,
    extraSystemPrompt: params.extraSystemPrompt,
    sourceReplyDeliveryMode: params.sourceReplyDeliveryMode,
    requireExplicitMessageTarget: params.requireExplicitMessageTarget,
    silentReplyPromptMode: params.silentReplyPromptMode,
    ownerNumbers: params.ownerNumbers,
    reasoningTagHint: false,
    docsPath: params.docsPath,
    docsPathCandidates: params.docsPathCandidates,
    nativeWebSearchAvailable: params.nativeWebSearchAvailable,
    ...preparePromptExecPolicy({
      config: params.config,
      agentId: params.agentId,
      model: { provider: params.provider, id: params.modelId },
      execOverrides: params.execOverrides,
      sessionPermissionPolicy,
      participationCeiling: params.participationCeiling,
      scheduledExecTarget: params.scheduledExecTarget,
      sessionId: params.sessionId,
    }),
    sourcePath: params.sourcePath,
    acpEnabled: isAcpRuntimeSpawnAvailable({ config: params.config }),
    promptSurface: "cli_backend",
    promptMode: isSubagentSessionKey(params.sessionKey) ? "minimal" : undefined,
    nativeCommandGuidanceLines: listRegisteredPluginAgentPromptGuidance({
      surface: "cli_backend",
    }),
    runtimeInfo,
    messageToolHints: params.messageToolHints,
    toolNames: params.tools.map((tool) => tool.name),
    capabilityToolNames: params.capabilityToolNames,
    messageTool: params.tools.find((tool) => tool.name.trim().toLowerCase() === "message"),
    skillsPrompt: params.skillsPrompt,
    contextFiles: params.contextFiles,
    activeProjectKeys: params.activeProjectKeys,
    projectKey: params.projectKey,
    bootstrapMode: params.bootstrap?.bootstrapMode,
    bootstrapCompleted: params.bootstrap?.bootstrapCompleted,
    bootstrapTruncationNotice: params.bootstrapTruncationNotice,
  });
}

function ownModelAlias(aliases: Record<string, string> | undefined, key: string) {
  return aliases && Object.hasOwn(aliases, key) ? aliases[key] : undefined;
}

export function findCliModelAlias(modelId: string, backend: CliBackendConfig): string | undefined {
  const aliases = backend.modelAliases;
  return ownModelAlias(aliases, modelId) || ownModelAlias(aliases, modelId.toLowerCase());
}

export function normalizeCliModel(modelId: string, backend: CliBackendConfig): string {
  const trimmed = modelId.trim();
  return (trimmed && findCliModelAlias(trimmed, backend)) || trimmed;
}

export function resolveSystemPromptUsage(params: {
  backend: CliBackendConfig;
  isNewSession: boolean;
  systemPrompt?: string;
}): string | null {
  const systemPrompt = params.systemPrompt?.trim();
  const when = params.backend.systemPromptWhen ?? "first";
  if (
    !systemPrompt ||
    (when === "first" && !params.isNewSession) ||
    !canTransportSystemPrompt(params.backend)
  ) {
    return null;
  }
  return systemPrompt;
}

export function resolveSessionIdToSend(params: {
  backend: CliBackendConfig;
  cliSessionId?: string;
}): { sessionId?: string; isNew: boolean } {
  const mode = params.backend.sessionMode ?? "always";
  const existing = params.cliSessionId?.trim();
  const sessionId =
    mode === "none" ? undefined : mode === "existing" || existing ? existing : crypto.randomUUID();
  return { sessionId, isNew: !existing };
}

export function resolvePromptInput(params: { backend: CliBackendConfig; prompt: string }): {
  argsPrompt?: string;
  stdin?: string;
} {
  if (
    params.backend.input === "stdin" ||
    (params.backend.maxPromptArgChars && params.prompt.length > params.backend.maxPromptArgChars)
  ) {
    return { stdin: params.prompt };
  }
  return { argsPrompt: params.prompt };
}

function resolveCliImageFileName(image: ImageContent): string {
  const ext = extensionForMime(image.mimeType) ?? ".bin";
  return `${sha256Hex(`${image.mimeType}\0${image.data}`)}${ext}`;
}

async function sweepCliImageRoot(imageRoot: string): Promise<void> {
  const nowMs = Date.now();
  const lastSweep = lastCliImageRootSweepMs.get(imageRoot);
  if (lastSweep !== undefined && nowMs - lastSweep < CLI_IMAGE_SWEEP_RECURRENCE_MS) {
    return;
  }
  lastCliImageRootSweepMs.set(imageRoot, nowMs);
  try {
    await fileStore({ rootDir: imageRoot }).pruneExpired({ ttlMs: CLI_IMAGE_SWEEP_TTL_MS });
  } catch (error) {
    lastCliImageRootSweepMs.delete(imageRoot);
    cliBackendLog.debug(`cli image cache sweep failed: ${String(error)}`);
  }
}

function formatGeminiAtPathReference(filePath: string): string {
  if (process.platform === "win32") {
    return /[\s&()[\]{}^=;!'+,`~%$@#]/.test(filePath) ? `@"${filePath}"` : `@${filePath}`;
  }
  return `@${filePath.replace(/([ \t,()[\]{};|*?$`'"#&<>!~\\])/g, "\\$1")}`;
}

function appendImagePathsToPrompt(
  prompt: string,
  paths: string[],
  reference: "plain" | "at" | "gemini-at",
): string {
  if (!paths.length) {
    return prompt;
  }
  const trimmed = prompt.trimEnd();
  const separator = trimmed ? "\n\n" : "";
  const lines = paths.map((entry) =>
    reference === "gemini-at"
      ? formatGeminiAtPathReference(entry)
      : reference === "at"
        ? `@${entry}`
        : entry,
  );
  return `${trimmed}${separator}${lines.join("\n")}`;
}

async function writeCliImages(params: {
  backend: CliBackendConfig;
  workspaceDir: string;
  images: ImageContent[];
}): Promise<string[]> {
  const imageRoot =
    params.backend.imagePathScope === "workspace"
      ? path.join(params.workspaceDir, ".openclaw-cli-images")
      : path.join(resolvePreferredOpenClawTmpDir(), "openclaw-cli-images");
  await fs.mkdir(imageRoot, { recursive: true, mode: 0o700 });
  await sweepCliImageRoot(imageRoot);
  const store = privateFileStore(imageRoot);
  const paths: string[] = [];
  for (const image of params.images) {
    const fileName = resolveCliImageFileName(image);
    const buffer = Buffer.from(image.data, "base64");
    await store.writeText(fileName, buffer, { durable: false });
    paths.push(store.path(fileName));
  }
  return paths;
}

export async function writeCliSystemPromptFile(params: {
  backend: CliBackendConfig;
  systemPrompt: string;
}): Promise<{ filePath?: string; cleanup: () => Promise<void> }> {
  if (
    !params.backend.systemPromptFileArg?.trim() &&
    !params.backend.systemPromptFileConfigKey?.trim()
  ) {
    return { cleanup: async () => {} };
  }
  const workspace = await tempWorkspace({
    rootDir: resolvePreferredOpenClawTmpDir(),
    prefix: "openclaw-cli-system-prompt-",
  });
  const filePath = await workspace.store.write(
    "system-prompt.md",
    stripSystemPromptCacheBoundary(params.systemPrompt),
    { durable: false },
  );
  return {
    filePath,
    cleanup: () => workspace.cleanup().then(() => undefined),
  };
}

type CliPromptImageInput = {
  prompt: string;
  imagePrompt?: string;
  workspaceDir: string;
  agentId?: string;
  config?: OpenClawConfig;
  images?: ImageContent[];
  imageOrder?: PromptImageOrderEntry[];
  mediaImageLayout?: MediaImageLayout;
  media?: MediaFact[];
  userTurnTranscriptRecorder?: Pick<UserTurnTranscriptRecorder, "resolveMessage">;
};

async function hydrateCliPromptImages(params: CliPromptImageInput) {
  const imagePrompt = params.imagePrompt ?? params.prompt;
  const workspaceOnly = resolveEffectiveToolFsWorkspaceOnly({
    cfg: params.config,
    agentId: params.agentId,
  });
  const needsHydration =
    params.imagePrompt !== undefined ||
    params.userTurnTranscriptRecorder !== undefined ||
    Boolean(params.media?.length) ||
    Boolean(params.mediaImageLayout) ||
    (!params.images?.length && detectImageReferences(imagePrompt).length > 0);
  const imageResult = needsHydration
    ? await detectAndLoadPromptImages({
        prompt: imagePrompt,
        media: params.media,
        workspaceDir: params.workspaceDir,
        model: { input: ["text", "image"] },
        existingImages: params.images,
        imageOrder: params.imageOrder,
        mediaImageLayout: params.mediaImageLayout,
        userTurnTranscriptRecorder: params.userTurnTranscriptRecorder,
        maxBytes: MAX_IMAGE_BYTES,
        maxDimensionPx: resolveImageSanitizationLimits(params.config).maxDimensionPx,
        workspaceOnly,
        localRoots: workspaceOnly
          ? undefined
          : getAgentScopedMediaLocalRoots(params.config ?? {}, params.agentId),
      })
    : undefined;
  return {
    images: imageResult?.images ?? params.images ?? [],
    failedMediaCount: imageResult?.failedMediaCount ?? 0,
    failureDescription: imageResult?.failedMediaCount
      ? formatPromptImageHydrationError(imageResult, "CLI")
      : undefined,
  };
}

export async function loadCliPromptImages(params: CliPromptImageInput): Promise<ImageContent[]> {
  const loaded = await hydrateCliPromptImages(params);
  if (loaded.failureDescription) {
    throw new Error(loaded.failureDescription);
  }
  return loaded.images;
}

export async function loadCliPromptImagesOrDegrade(params: CliPromptImageInput) {
  const loaded = await hydrateCliPromptImages(params);
  if (loaded.failureDescription) {
    cliBackendLog.warn(`${loaded.failureDescription}; continuing the turn without them`);
  }
  return { images: loaded.images, failedMediaCount: loaded.failedMediaCount };
}

export function selectCliForkImages(
  prompt: string,
  current: ImageContent[],
  requester: ImageContent[],
) {
  let remaining = 6 * 1024 * 1024 - JSON.stringify(prompt).length;
  for (const image of current) {
    remaining -= image.data.length + 128;
  }
  return requester.filter(({ data }) => {
    const chars = data.length + 128;
    if (chars > remaining) {
      return false;
    }
    remaining -= chars;
    return true;
  });
}

export async function prepareCliPromptImagePayload(
  params: CliPromptImageInput & {
    backend: CliBackendConfig;
    imageTurnKey?: string;
    preparedImages?: ImageContent[];
    structuredImages?: boolean;
    escapeFileReferences?: boolean;
    geminiImageReferences?: boolean;
  },
): Promise<{
  prompt: string;
  imagePaths?: string[];
  images?: ImageContent[];
}> {
  let prompt = params.escapeFileReferences ? escapeCliFileReferences(params.prompt) : params.prompt;
  const hydrated = params.preparedImages ? undefined : await hydrateCliPromptImages(params);
  const resolvedImages = params.preparedImages ?? hydrated?.images ?? [];
  if (hydrated?.failureDescription) {
    cliBackendLog.warn(`${hydrated.failureDescription}; continuing the turn without them`);
    prompt = `${prompt.trimEnd()}

${buildPromptImageFailureNotice(hydrated.failedMediaCount)}`;
  }
  const inlinePaths =
    !params.backend.imageArg || params.backend.input === "stdin" || params.backend.imageArg === "@";
  if (
    params.imageTurnKey &&
    (params.media?.some(isMeaningfulMediaFact) || (resolvedImages.length && inlinePaths))
  ) {
    prompt = `${prompt.trimEnd()}\n\n${formatCliImageTurnContext(params.imageTurnKey)}`;
  }
  if (resolvedImages.length === 0) {
    return { prompt };
  }
  if (params.structuredImages) {
    return { prompt, images: resolvedImages };
  }
  const imagePaths = await writeCliImages({
    backend: params.backend,
    workspaceDir: params.workspaceDir,
    images: resolvedImages,
  });
  if (inlinePaths) {
    prompt = appendImagePathsToPrompt(
      prompt,
      imagePaths,
      params.backend.imageArg !== "@" ? "plain" : params.geminiImageReferences ? "gemini-at" : "at",
    );
  }
  return {
    prompt,
    imagePaths,
  };
}

export function buildCliArgs(params: {
  backend: CliBackendConfig;
  baseArgs: string[];
  modelId: string;
  sessionId?: string;
  systemPrompt?: string | null;
  systemPromptFilePath?: string;
  imagePaths?: string[];
  promptArg?: string;
  useResume: boolean;
  forkResume?: boolean;
  resumeAt?: string;
  sendSystemPromptOnResume?: boolean;
}): string[] {
  const args: string[] = [...params.baseArgs];
  const shouldSendSystemPrompt =
    !params.useResume ||
    params.backend.systemPromptWhen === "always" ||
    params.sendSystemPromptOnResume;
  if (params.backend.modelArg && params.modelId) {
    args.push(params.backend.modelArg, params.modelId);
  }
  if (shouldSendSystemPrompt && params.systemPrompt) {
    if (params.systemPromptFilePath && params.backend.systemPromptFileArg) {
      args.push(params.backend.systemPromptFileArg, params.systemPromptFilePath);
    } else if (params.systemPromptFilePath && params.backend.systemPromptFileConfigKey) {
      args.push(
        params.backend.systemPromptFileConfigArg ?? "-c",
        formatTomlConfigOverride(
          params.backend.systemPromptFileConfigKey,
          params.systemPromptFilePath,
        ),
      );
    } else if (params.backend.systemPromptArg) {
      args.push(
        params.backend.systemPromptArg,
        stripSystemPromptCacheBoundary(params.systemPrompt),
      );
    }
  }
  if (!params.useResume && params.sessionId) {
    for (const entry of params.backend.sessionArgs ?? []) {
      args.push(entry.replaceAll("{sessionId}", params.sessionId));
    }
  }
  if (params.useResume && params.forkResume) {
    if (!params.backend.forkArg) {
      throw new Error("CLI backend does not support forked session resume");
    }
    args.push(params.backend.forkArg);
  }
  if (params.resumeAt) {
    if (!params.useResume || !params.backend.resumeAtArg) {
      throw new Error("CLI backend does not support checkpointed session resume");
    }
    args.push(params.backend.resumeAtArg, params.resumeAt);
  }
  const promptArg = params.promptArg ?? (args.includes("{prompt}") ? "" : undefined);
  if (promptArg !== undefined) {
    let replacedPromptPlaceholder = false;
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === "{prompt}") {
        args[i] = promptArg;
        replacedPromptPlaceholder = true;
      }
    }
    if (!replacedPromptPlaceholder) {
      args.push(promptArg);
    }
  }
  const imageArg = params.backend.imageArg;
  if (params.imagePaths?.length && imageArg && imageArg !== "@") {
    if (params.backend.imageMode === "list") {
      args.push(imageArg, params.imagePaths.join(","));
    } else {
      for (const imagePath of params.imagePaths) {
        args.push(imageArg, imagePath);
      }
    }
  }
  return args;
}
