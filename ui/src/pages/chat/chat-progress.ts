import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { t } from "../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../i18n/locales/en-chat-composer.ts";
import { registerChatMessageMetadataEnglish } from "../../i18n/locales/en-chat-message-metadata.ts";
import type { ChatGuardianNotice, ChatItem, ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { getSessionCacheValue, setSessionCacheValue } from "./session-cache.ts";
import type { CompactionStatus, RunOutputUsage } from "./tool-stream-contract.ts";

registerChatMessageMetadataEnglish();

registerChatComposerEnglish();

type WorkingProgress = {
  key: string;
  runId: string | null;
  startedAt: number;
};

const CONTEXT_COMPACTION_CUSTOM_TYPE = "openclaw.context-compaction";

export function isContextCompactionMessage(message: unknown): boolean {
  const record = asRecord(message);
  return record?.role === "custom" && record.customType === CONTEXT_COMPACTION_CUSTOM_TYPE;
}

export function matchesCompactionOperation(message: unknown, status: CompactionStatus): boolean {
  const marker = asRecord(asRecord(message)?.["__openclaw"]);
  return Boolean(
    status.runId &&
    marker?.runId === status.runId &&
    (!status.itemId || marker.itemId === status.itemId) &&
    (marker.kind === "compaction" || isContextCompactionMessage(message)),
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

// Retain presentation timing only within the transcript cache's session window.
// Evicted sessions reconstruct timing from available activity and observe idle anew.
const workingProgressBySession = new Map<string, WorkingProgress>();
const idleObservedAtBySession = new Map<string, number>();
let anonymousWorkingProgressId = 0;

export function buildGuardianNoticeItem(
  notice: ChatGuardianNotice,
): Extract<ChatItem, { kind: "notice" }> {
  const action = notice.command ?? t("chat.systemNotice.guardian.requestedAction");
  const item = {
    kind: "notice" as const,
    key: notice.key,
    icon: "shieldCheck" as const,
    timestamp: notice.timestamp,
  };
  if (notice.permissionMissing) {
    return { ...item, text: "", permissionMissing: notice.permissionMissing };
  }
  if (notice.source === "system") {
    return {
      ...item,
      icon: "cpu",
      label: t("common.system"),
      text: notice.message ?? "",
    };
  }
  if (notice.kind === "approved") {
    return {
      ...item,
      label: t("chat.systemNotice.guardian.approvedSummary", { action }),
      text: "",
    };
  }
  if (notice.kind === "warning") {
    return {
      ...item,
      label: t("chat.systemNotice.guardian.warningLabel"),
      text: notice.message ?? t("chat.systemNotice.guardian.warningFallback"),
      tone: "danger",
    };
  }
  if (notice.kind === "reviewing" || notice.kind === "strict-review-required") {
    return {
      ...item,
      label: t("chat.systemNotice.guardian.strictReviewRequiredLabel"),
      text: t("chat.systemNotice.guardian.strictReviewRequiredSummary"),
      tone: "danger",
    };
  }
  return {
    ...item,
    label: t("chat.systemNotice.guardian.deniedLabel"),
    text: t("chat.systemNotice.guardian.deniedSummary", {
      action,
      risk: notice.riskLevel ?? t("chat.systemNotice.guardian.unknownRisk"),
      rationale: notice.rationale ?? t("chat.systemNotice.guardian.noRationale"),
    }),
    tone: "danger",
  };
}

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

export function currentResetBoundaryId(messages: readonly unknown[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const marker = asRecord(asRecord(messages[index])?.["__openclaw"]);
    if (marker?.kind === "reset") {
      return typeof marker.boundaryId === "string" && marker.boundaryId.trim()
        ? marker.boundaryId
        : undefined;
    }
  }
  return undefined;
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
    ...(typeof marker.boundaryId === "string" && marker.boundaryId.trim()
      ? { boundaryId: marker.boundaryId }
      : {}),
    label: t("chat.sessionReset.label"),
    icon: "rotateCcw",
    description: t("chat.sessionReset.description"),
    timestamp,
  };
}

function queuedSendStarted(item: ChatQueueItem): boolean {
  // Submitting offline records timing without attempting delivery.
  return (
    (item.sendAttempts ?? 0) > 0 ||
    (item.sendState !== "waiting-reconnect" && typeof item.sendSubmittedAtMs === "number")
  );
}

export function isQueuedSendInlineState(item: ChatQueueItem): boolean {
  return (
    queuedSendStarted(item) &&
    !item.localCommandName &&
    (item.sendState === "failed" ||
      item.sendState === "held" ||
      item.sendState === "waiting-reconnect" ||
      (item.sendState === "waiting-idle" && Boolean(item.sendError)))
  );
}

export function shouldRenderQueuedSendInThread(item: ChatQueueItem): boolean {
  // Page-local submit timing is not persisted; durable attempts keep restored prompts visible.
  return (
    queuedSendStarted(item) &&
    (item.sendState === "waiting-model" ||
      item.sendState === "submitting" ||
      item.sendState === "sending" ||
      isQueuedSendInlineState(item))
  );
}

export function resolveWorkingProgress(
  sessionKey: string,
  runId: string | null,
  streamStartedAt: number | null,
  queue: ChatQueueItem[],
  streamSegments: Array<{ ts: number; runId?: string }>,
  toolMessages: unknown[],
  placementTurnId: string | null = null,
): WorkingProgress {
  const visibleSends = queue.filter(shouldRenderQueuedSendInThread);
  const pendingSends = visibleSends.filter((item) => !isQueuedSendInlineState(item));
  const queuedProgress =
    pendingSends.find((item) => item.sendState === "submitting" || item.sendState === "sending") ??
    pendingSends[0];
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
  // A submitted send owns the acknowledgment gap; delayed activity from an
  // earlier run must not claim it. Future queued sends remain a fallback.
  const submittedRunId =
    queuedProgress?.sendState === "submitting" || queuedProgress?.sendState === "sending"
      ? queuedRunId
      : undefined;
  const explicitRunId = runId ?? submittedRunId ?? segmentRunId ?? toolRunId ?? queuedRunId;
  const cached = workingProgressBySession.get(sessionKey);
  const compatibleCached =
    cached && (!explicitRunId || !cached.runId || cached.runId === explicitRunId) ? cached : null;
  const candidates = [
    compatibleCached?.startedAt,
    streamStartedAt,
    // Recovery rows cannot identify work, but matching durable timing survives reconnects.
    ...visibleSends
      // The startup owner supplies attempt timing separately from the original prompt time.
      .filter(
        (item) =>
          item.id !== placementTurnId || streamStartedAt === null || isQueuedSendInlineState(item),
      )
      .filter((item) =>
        explicitRunId
          ? (item.sendRunId ?? item.pendingRunId) === explicitRunId
          : item === queuedProgress,
      )
      // Send performance fields use performance.now(); the elapsed timer renders against Date.now().
      .map((item) => item.createdAt),
    ...currentSegments
      .filter((segment) => !explicitRunId || segment.runId === explicitRunId)
      .map((segment) => segment.ts),
    ...toolProgress
      .filter((message) => !explicitRunId || message?.runId === explicitRunId)
      .map((message) => message?.["__openclawToolStreamReceivedAt"]),
  ].filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const startedAt = candidates.length > 0 ? Math.min(...candidates) : Date.now();
  const key =
    compatibleCached?.key ??
    `stream-working:${JSON.stringify([
      sessionKey,
      explicitRunId ?? `anonymous-${++anonymousWorkingProgressId}`,
    ])}`;
  setSessionCacheValue(workingProgressBySession, sessionKey, {
    key,
    runId: explicitRunId ?? compatibleCached?.runId ?? null,
    startedAt,
  });
  return { key, runId: explicitRunId ?? compatibleCached?.runId ?? null, startedAt };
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

/** Output tokens across the runs of one answer; null unless every run has reported. */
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
