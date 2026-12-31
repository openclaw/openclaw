import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { t } from "../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../i18n/locales/en-chat-composer.ts";
import { registerChatMessageMetadataEnglish } from "../../i18n/locales/en-chat-message-metadata.ts";
import type { ChatItem, ChatQueueItem } from "../../lib/chat/chat-types.ts";
import type { ChatRunStart } from "../../lib/session-run-state.ts";
import { getSessionCacheValue, setSessionCacheValue } from "./session-cache.ts";
import type { CompactionStatus, RunOutputUsage } from "./tool-stream-contract.ts";

registerChatMessageMetadataEnglish();

registerChatComposerEnglish();

type WorkingProgress = {
  key: string;
  runId: string | null;
  commentaryRunId?: string;
  startedAt: number;
};

const CONTEXT_COMPACTION_CUSTOM_TYPE = "openclaw.context-compaction";

export function isContextCompactionMessage(message: unknown): boolean {
  const record = asRecord(message);
  return (
    asRecord(record?.["__openclaw"])?.kind === "compaction" ||
    (record?.role === "custom" && record.customType === CONTEXT_COMPACTION_CUSTOM_TYPE)
  );
}

export function matchesCompactionOperation(message: unknown, status: CompactionStatus): boolean {
  const marker = asRecord(asRecord(message)?.["__openclaw"]);
  return Boolean(
    status.runId &&
    marker?.runId === status.runId &&
    (!status.itemId || marker.itemId === status.itemId) &&
    isContextCompactionMessage(message),
  );
}

export function resolveLegacyCompactionMatch(
  history: readonly unknown[],
  status: CompactionStatus | null | undefined,
) {
  const candidates =
    status?.runId && !status.itemId
      ? history.filter((message) => matchesCompactionOperation(message, status))
      : [];
  return {
    manualMarker: status?.manualOperation && candidates.length === 1 ? candidates[0] : undefined,
    hasSameRunMarker: candidates.length > 0,
  };
}

const workingProgressBySession = new Map<string, WorkingProgress & { gatewayStartedAt?: number }>();
const idleObservedAtBySession = new Map<string, number>();
let anonymousWorkingProgressId = 0;

function compactionOperationKey(runId: unknown, itemId: unknown): string | undefined {
  return typeof runId === "string" && runId && typeof itemId === "string" && itemId
    ? `compaction:operation:${JSON.stringify([runId, itemId])}`
    : undefined;
}

export function buildCompactionActivityItem(
  marker: Record<string, unknown>,
  timestamp: number,
  index: number,
  phase: "active" | "complete" = "complete",
): Extract<ChatItem, { kind: "compaction" }> {
  return {
    kind: "compaction",
    key:
      compactionOperationKey(marker.runId, marker.itemId) ??
      (typeof marker.id === "string"
        ? `compaction:${marker.id}`
        : `compaction:${timestamp}:${index}`),
    label: t(phase === "active" ? "chat.compaction.running" : "chat.compaction.completed"),
    phase,
    tokensBefore: typeof marker.tokensBefore === "number" ? marker.tokensBefore : undefined,
    tokensAfter: typeof marker.tokensAfter === "number" ? marker.tokensAfter : undefined,
    timestamp,
  };
}

export function buildLiveCompactionActivity(
  status: CompactionStatus,
): Extract<ChatItem, { kind: "compaction" }> {
  return {
    ...buildCompactionActivityItem(
      {},
      status.startedAt ?? status.completedAt ?? Date.now(),
      0,
      status.phase === "complete" ? "complete" : "active",
    ),
    key:
      compactionOperationKey(status.runId, status.itemId) ??
      `compaction:live:${status.runId}:manual`,
    ...(status.completedAt != null && status.startedAt != null
      ? { durationMs: status.completedAt - status.startedAt }
      : {}),
  };
}

export function buildResetDividerItem(
  marker: Record<string, unknown>,
  timestamp: number,
  index: number,
): Extract<ChatItem, { kind: "divider" }> {
  return {
    kind: "divider",
    key:
      typeof marker.id === "string"
        ? `divider:reset:${marker.id}`
        : `divider:reset:${timestamp}:${index}`,
    label: t("chat.sessionReset.label"),
    icon: "rotateCcw",
    description: t("chat.sessionReset.description"),
    timestamp,
  };
}

function hasInlineSubmission(item: ChatQueueItem): boolean {
  return (
    (item.sendAttempts ?? 0) > 0 ||
    (item.sendState !== "waiting-reconnect" && typeof item.sendSubmittedAtMs === "number") ||
    (item.sendState === "failed" && item.attachments?.some((clip) => clip.recordedAudio) === true)
  );
}

export function isQueuedSendInlineState(item: ChatQueueItem): boolean {
  return (
    hasInlineSubmission(item) &&
    !item.localCommandName &&
    (item.sendState === "failed" ||
      item.sendState === "held" ||
      item.sendState === "waiting-reconnect" ||
      (item.sendState === "waiting-idle" && Boolean(item.sendError)))
  );
}

export function shouldRenderQueuedSendInThread(item: ChatQueueItem): boolean {
  return (
    !item.waitingForInjection &&
    hasInlineSubmission(item) &&
    (item.sendState === "waiting-model" ||
      item.sendState === "submitting" ||
      item.sendState === "sending" ||
      isQueuedSendInlineState(item))
  );
}

export function workingStartTime(sessionKey: string, start: ChatRunStart | undefined) {
  const cached = workingProgressBySession.get(sessionKey);
  return start?.gatewayStartedAt !== undefined &&
    cached?.runId === start.runId &&
    cached.gatewayStartedAt === start.gatewayStartedAt
    ? cached.startedAt
    : start?.startedAt;
}

export function resolveWorkingProgress(
  sessionKey: string,
  runId: string | null,
  streamStartedAt: number | null,
  queue: ChatQueueItem[],
  streamSegments: Array<{ ts: number; runId?: string }>,
  toolMessages: unknown[],
  placementTurnId: string | null = null,
  gatewayStart?: ChatRunStart,
  soleActiveRunId?: string,
): WorkingProgress {
  const visibleSends = queue.filter(shouldRenderQueuedSendInThread);
  const queuedProgress = visibleSends.find(
    (item) => item.sendState === "submitting" || item.sendState === "sending",
  );
  const queuedRunId = queuedProgress?.sendRunId ?? queuedProgress?.pendingRunId;
  const idleObservedAt = runId
    ? undefined
    : getSessionCacheValue(idleObservedAtBySession, sessionKey);
  const observedSinceIdle = (at: unknown) =>
    idleObservedAt === undefined || (typeof at === "number" && at > idleObservedAt);
  const currentSegments = streamSegments.filter((segment) => observedSinceIdle(segment.ts));
  const toolProgress = toolMessages
    .map(asRecord)
    .filter((message) => observedSinceIdle(message?.["__openclawToolStreamReceivedAt"]));
  const segmentRunId = currentSegments
    .map((segment) => segment.runId)
    .findLast(
      (candidate): candidate is string => typeof candidate === "string" && candidate.length > 0,
    );
  const toolRunId = toolProgress
    .map((message) => message?.runId)
    .findLast(
      (candidate): candidate is string => typeof candidate === "string" && candidate.length > 0,
    );
  const pending = queuedProgress && (!runId || queuedProgress.queueMode === "interrupt");
  const explicitRunId = pending
    ? queuedRunId
    : (runId ?? soleActiveRunId ?? segmentRunId ?? toolRunId ?? gatewayStart?.runId);
  const start = gatewayStart?.runId === explicitRunId ? gatewayStart : undefined;
  const localSend =
    pending || (queuedRunId && queuedRunId === explicitRunId)
      ? queuedProgress
      : explicitRunId
        ? visibleSends.find(
            (item) =>
              item.sendState === "waiting-reconnect" &&
              item.id !== placementTurnId &&
              item.sendRunId === explicitRunId,
          )
        : undefined;
  const cached = workingProgressBySession.get(sessionKey);
  const compatibleCached =
    cached &&
    ((!cached.runId && (!pending || cached.startedAt === queuedProgress.createdAt)) ||
      cached.runId === explicitRunId ||
      (!explicitRunId && !queuedProgress))
      ? cached
      : null;
  const candidates = [
    compatibleCached?.startedAt,
    streamStartedAt,
    ...visibleSends
      .filter(
        (item) =>
          item.id !== placementTurnId || streamStartedAt === null || isQueuedSendInlineState(item),
      )
      .filter((item) =>
        explicitRunId
          ? (item.sendRunId ?? item.pendingRunId) === explicitRunId
          : item === queuedProgress,
      )
      .map((item) => item.createdAt),
    ...currentSegments
      .filter((segment) => !explicitRunId || segment.runId === explicitRunId)
      .map((segment) => segment.ts),
    ...toolProgress
      .filter((message) => !explicitRunId || message?.runId === explicitRunId)
      .map((message) => message?.["__openclawToolStreamReceivedAt"]),
  ].filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const submittedAt =
    localSend?.id === placementTurnId && localSend.queueMode !== "interrupt"
      ? streamStartedAt
      : localSend?.createdAt;
  const displayedRunId = explicitRunId ?? compatibleCached?.runId ?? null;
  const previous =
    displayedRunId && compatibleCached?.runId === displayedRunId ? compatibleCached : null;
  const startedAt =
    (start?.source === "local" ? start.startedAt : undefined) ??
    submittedAt ??
    workingStartTime(sessionKey, start) ??
    (previous?.gatewayStartedAt !== undefined ? previous.startedAt : undefined) ??
    (candidates.length > 0 ? Math.min(...candidates) : Date.now());
  const key =
    compatibleCached?.key ??
    `stream-working:${JSON.stringify([
      sessionKey,
      explicitRunId ?? `anonymous-${++anonymousWorkingProgressId}`,
    ])}`;
  const progress: WorkingProgress = { key, runId: displayedRunId, startedAt };
  if (queuedProgress?.queueMode === "interrupt") {
    const owner =
      runId ??
      soleActiveRunId ??
      segmentRunId ??
      toolRunId ??
      cached?.commentaryRunId ??
      cached?.runId;
    if (owner && owner !== queuedRunId) {
      progress.commentaryRunId = owner;
    }
  }
  setSessionCacheValue(workingProgressBySession, sessionKey, {
    ...progress,
    gatewayStartedAt:
      submittedAt == null && start?.source !== "local"
        ? (start?.gatewayStartedAt ?? previous?.gatewayStartedAt)
        : undefined,
  });
  return progress;
}

export function clearWorkingProgress(sessionKey: string): void {
  workingProgressBySession.delete(sessionKey);
  setSessionCacheValue(idleObservedAtBySession, sessionKey, Date.now());
}

export function resetWorkingProgress(): void {
  workingProgressBySession.clear();
  idleObservedAtBySession.clear();
  anonymousWorkingProgressId = 0;
}

export function sumRunOutputTokens(
  usageByRun: ReadonlyMap<string, RunOutputUsage> | undefined,
  runIds: readonly string[],
): number | null {
  let total = 0;
  for (const runId of runIds) {
    const usage = usageByRun?.get(runId);
    if (!usage || usage.outputTokens === null) {
      return null;
    }
    total += usage.outputTokens;
  }
  return runIds.length > 0 ? total : null;
}
