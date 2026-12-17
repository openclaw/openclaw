import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { MediaImageLayout } from "../../agents/embedded-agent-runner/run/prompt-image-metadata.js";
import type { EmbeddedFullAccessBlockedReason } from "../../agents/embedded-agent-runner/types.js";
import { getRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { updateAmbientTranscriptWatermark } from "../../config/sessions/ambient-transcript-watermark.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isImageMediaFact, type MediaFact } from "../../media/media-facts.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import type { CommandAuthorization } from "../command-auth.js";
import type { MsgContext, TemplateContext } from "../templating.js";
import type { ElevatedLevel } from "../thinking.js";
import type { ReplyPayload } from "../types.js";
import type { ReplyExecOverrides } from "./get-reply-exec-overrides.js";
import type { TypingController } from "./typing.js";

export function resolveProviderFailureAudience(
  command: Pick<CommandAuthorization, "ownerList" | "senderId" | "senderIsOwner">,
  channel: string | undefined,
): "owner" | "member" | undefined {
  if (!channel || isInternalMessageChannel(channel) || !command.ownerList.length) {
    return undefined;
  }
  return command.senderIsOwner ? "owner" : command.senderId ? "member" : undefined;
}

export function buildPersistedMediaImageLayout(params: {
  ctx: MsgContext;
  media: readonly MediaFact[];
  ctxMediaCount: number;
  imageOrder?: readonly ("inline" | "offloaded")[];
  imageSourceIndexes?: readonly (number | undefined)[];
}): MediaImageLayout | undefined {
  const describedAttachmentIndexes = new Set(
    params.ctx.MediaUnderstanding?.flatMap((output) =>
      output.kind === "image.description" ? [output.attachmentIndex] : [],
    ) ?? [],
  );
  const suppressedFactIndexes: number[] = [];
  const availableFactIndexes = new Set<number>();
  for (const [factIndex, fact] of params.media.entries()) {
    if (!isImageMediaFact(fact)) {
      continue;
    }
    if (
      (factIndex < params.ctxMediaCount && describedAttachmentIndexes.has(factIndex)) ||
      fact.hydrationSuppressed === true
    ) {
      suppressedFactIndexes.push(factIndex);
    } else {
      availableFactIndexes.add(factIndex);
    }
  }
  if (availableFactIndexes.size === 0 && suppressedFactIndexes.length === 0) {
    return undefined;
  }
  const canInferByPosition = availableFactIndexes.size === (params.imageOrder?.length ?? 0);
  const slots = (params.imageOrder ?? []).map((kind, slotIndex) => {
    const sourceIndex = params.imageSourceIndexes?.[slotIndex];
    const factIndex =
      sourceIndex === undefined && canInferByPosition
        ? availableFactIndexes.values().next().value
        : sourceIndex;
    return factIndex !== undefined && availableFactIndexes.delete(factIndex)
      ? { kind, factIndex }
      : { kind };
  });
  for (const factIndex of availableFactIndexes) {
    slots.push({ kind: "offloaded", factIndex });
  }
  return {
    slots,
    ...(suppressedFactIndexes.length > 0 ? { suppressedFactIndexes } : {}),
  };
}

export function suppressUnresolvedPromptMedia(params: {
  promptMedia: MediaFact[];
  inboundMediaIndexes: readonly number[];
  unresolvedSourceIndexes: ReadonlySet<number>;
}): MediaFact[] {
  if (params.unresolvedSourceIndexes.size === 0) {
    return params.promptMedia;
  }
  return params.promptMedia.map((fact, promptIndex) =>
    params.inboundMediaIndexes[promptIndex] !== undefined &&
    params.unresolvedSourceIndexes.has(params.inboundMediaIndexes[promptIndex])
      ? { ...fact, hydrationSuppressed: true, unresolvedThisTurn: true }
      : fact,
  );
}

export function routeThreadIdsMatch(
  activeThreadId: string | number | undefined,
  currentThreadId: string | number | undefined,
): boolean {
  if (activeThreadId === undefined || currentThreadId === undefined) {
    return true;
  }
  return String(activeThreadId) === String(currentThreadId);
}

export async function updateRoomEventAmbientTranscriptWatermark(params: {
  expectedSessionId: string;
  sessionCtx: TemplateContext;
  storePath?: string;
  sessionKey?: string;
}): Promise<void> {
  const key = normalizeOptionalString(params.sessionCtx.AmbientTranscriptWatermarkKey);
  const messageId = normalizeOptionalString(params.sessionCtx.AmbientTranscriptMessageId);
  if (!params.storePath || !params.sessionKey || !key || !messageId) {
    return;
  }
  await updateAmbientTranscriptWatermark({
    storePath: params.storePath,
    sessionKey: params.sessionKey,
    key,
    messageId,
    timestampMs: params.sessionCtx.AmbientTranscriptTimestampMs,
    expectedSessionId: params.expectedSessionId,
  });
}

export function buildExecOverridePromptHint(params: {
  execOverrides?: ReplyExecOverrides;
  elevatedLevel: ElevatedLevel;
  fullAccessAvailable?: boolean;
  fullAccessBlockedReason?: EmbeddedFullAccessBlockedReason;
}): string | undefined {
  const exec = params.execOverrides;
  if (!exec && params.elevatedLevel === "off") {
    return undefined;
  }
  const parts = [
    exec?.host ? `host=${exec.host}` : undefined,
    exec?.security ? `security=${exec.security}` : undefined,
    exec?.ask ? `ask=${exec.ask}` : undefined,
    exec?.node ? `node=${exec.node}` : undefined,
  ].filter(Boolean);
  const execLine =
    parts.length > 0
      ? `Current session exec defaults: ${parts.join(" ")}.`
      : "Current session exec defaults: inherited from configured agent/global defaults.";
  const elevatedLine = `Current elevated level: ${params.elevatedLevel}.`;
  const fullAccessLine =
    params.fullAccessAvailable === false
      ? `Auto-approved /elevated full is unavailable here (${params.fullAccessBlockedReason ?? "runtime"}). Do not ask the user to switch to /elevated full.`
      : undefined;
  return [
    "## Current Exec Session State",
    execLine,
    elevatedLine,
    fullAccessLine,
    "If the user asks to run a command, use the current exec state above. Do not assume a prior denial still applies after `/exec` or `/elevated` changed.",
  ]
    .filter(Boolean)
    .join("\n");
}

const MEDIA_UNDERSTANDING_PREWARM_TIMEOUT_MS = 30_000;

const embeddedAgentRuntimeLoader = createLazyImportLoader(
  () => import("../../agents/embedded-agent.runtime.js"),
);
const agentRunnerRuntimeLoader = createLazyImportLoader(() => import("./agent-runner-run.js"));
const sessionUpdatesRuntimeLoader = createLazyImportLoader(() => import("./session-updates.js"));
const mediaUnderstandingApplyRuntimeLoader = createLazyImportLoader(
  () => import("../../media-understanding/apply.runtime.js"),
);
const mediaUnderstandingProviderRegistryLoader = createLazyImportLoader(
  () => import("../../media-understanding/provider-registry.js"),
);

async function settleWithPrewarmTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export async function prewarmMediaUnderstandingRuntime(options?: {
  timeoutMs?: number;
  loadApplyRuntime?: () => Promise<unknown>;
  loadProviderRegistry?: () => Promise<{
    buildMediaUnderstandingRegistry?: (overrides?: undefined, cfg?: OpenClawConfig) => unknown;
  }>;
  getConfig?: () => OpenClawConfig | null | undefined;
}): Promise<void> {
  const timeoutMs = options?.timeoutMs ?? MEDIA_UNDERSTANDING_PREWARM_TIMEOUT_MS;
  const loadApply = options?.loadApplyRuntime ?? mediaUnderstandingApplyRuntimeLoader.load;
  const loadRegistry =
    options?.loadProviderRegistry ?? mediaUnderstandingProviderRegistryLoader.load;
  const getConfig = options?.getConfig ?? getRuntimeConfigSnapshot;
  try {
    const [, registryModule] = await Promise.all([
      settleWithPrewarmTimeout(
        loadApply().catch(() => undefined),
        timeoutMs,
      ),
      settleWithPrewarmTimeout(
        loadRegistry().catch(() => undefined),
        timeoutMs,
      ),
    ]);
    registryModule?.buildMediaUnderstandingRegistry?.(undefined, getConfig() ?? undefined);
  } catch {
    // Best-effort warmup; the first media turn still loads lazily if prewarm fails.
  }
}

export async function prewarmReplyRunRuntimes(): Promise<void> {
  await Promise.all([
    sessionUpdatesRuntimeLoader.load(),
    embeddedAgentRuntimeLoader.load(),
    agentRunnerRuntimeLoader.load(),
  ]);
  await prewarmMediaUnderstandingRuntime();
}

export const loadEmbeddedAgentRuntime = embeddedAgentRuntimeLoader.load;
export const loadAgentRunnerRuntime = agentRunnerRuntimeLoader.load;
export const loadSessionUpdatesRuntime = sessionUpdatesRuntimeLoader.load;
export const loadMediaUnderstandingApplyRuntime = mediaUnderstandingApplyRuntimeLoader.load;

export function formatRoomEventLine(context: TemplateContext, body: string): string {
  const messageId =
    normalizeOptionalString(context.MessageSid) ?? normalizeOptionalString(context.MessageSidFull);
  const sender =
    normalizeOptionalString(context.SenderName) ??
    normalizeOptionalString(context.SenderUsername) ??
    normalizeOptionalString(context.SenderId);
  const prefix = [messageId ? `#${messageId}` : undefined, sender].filter(Boolean).join(" ");
  return prefix ? `${prefix}: ${body}` : body;
}

export function hasInboundHistoryBody(ctx: TemplateContext): boolean {
  return (
    ctx.InboundHistory?.some((entry) => entry.body.replaceAll("\u0000", "").trim().length > 0) ??
    false
  );
}

export function hasReplyTargetContext(ctx: MsgContext | TemplateContext): boolean {
  if (normalizeOptionalString(ctx.ReplyToBody)) {
    return true;
  }
  return (ctx.ReplyChain?.length ?? 0) > 0;
}

export function finishReplyPreparation(typing: TypingController, createReply?: () => ReplyPayload) {
  typing.cleanup();
  return { kind: "reply", reply: createReply?.() } as const;
}
