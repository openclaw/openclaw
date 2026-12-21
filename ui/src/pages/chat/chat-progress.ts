import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { t } from "../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../i18n/locales/en-chat-composer.ts";
import { registerChatMessageMetadataEnglish } from "../../i18n/locales/en-chat-message-metadata.ts";
import type { ChatGuardianNotice, ChatItem, ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { userTurnRunId } from "../../lib/chat/history-message-identity.ts";
import { getSessionCacheValue, setSessionCacheValue } from "./session-cache.ts";
import { readNoticeContent } from "./system-notice-kinds.ts";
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

const workingProgressBySession = new Map<
  string,
  WorkingProgress & { timerRunId?: string; admittedAt?: number }
>();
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
      kind: "notice",
      key: notice.key,
      timestamp: notice.timestamp,
      ...readNoticeContent().liveNotice(notice.message ?? ""),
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

function queuedSendStarted(item: ChatQueueItem): boolean {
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
  session?: { soleActiveRunId?: string; activeRunStartedAt?: number; messages?: unknown[] },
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
  const submittedRunId =
    queuedProgress?.sendState === "submitting" || queuedProgress?.sendState === "sending"
      ? queuedRunId
      : undefined;
  const explicitRunId = runId ?? submittedRunId ?? segmentRunId ?? toolRunId ?? queuedRunId;
  const cached = workingProgressBySession.get(sessionKey);
  const timerRunId = explicitRunId ?? session?.soleActiveRunId ?? cached?.timerRunId;
  const compatibleCached = !cached?.timerRunId || cached.timerRunId === timerRunId ? cached : null;
  const candidates = [
    cached?.timerRunId === timerRunId ? cached?.startedAt : undefined,
    runId || !timerRunId || placementTurnId === queuedProgress?.id ? streamStartedAt : undefined,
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
      .filter((segment) => !timerRunId || segment.runId === timerRunId)
      .map((segment) => segment.ts),
    ...toolProgress
      .filter((message) => !timerRunId || message?.runId === timerRunId)
      .map((message) => message?.["__openclawToolStreamReceivedAt"]),
  ].filter((value): value is number => typeof value === "number" && value >= 0);
  const startedAt = Math.min(Date.now(), ...candidates);
  const key =
    compatibleCached?.key ??
    `stream-working:${JSON.stringify([
      sessionKey,
      explicitRunId ?? `anonymous-${++anonymousWorkingProgressId}`,
    ])}`;
  const progress = { key, runId: explicitRunId ?? compatibleCached?.runId ?? null, startedAt };
  let admittedAt = compatibleCached?.admittedAt;
  if (!timerRunId && idleObservedAt !== undefined) {
    admittedAt = startedAt;
  } else if (
    admittedAt !== undefined &&
    (queuedProgress ||
      session?.soleActiveRunId ||
      session?.messages?.some((message) => userTurnRunId(message) === timerRunId))
  ) {
    admittedAt = undefined;
  }
  setSessionCacheValue(workingProgressBySession, sessionKey, {
    ...progress,
    timerRunId,
    admittedAt,
  });
  const recovered = session?.activeRunStartedAt;
  if (recovered != null && recovered > 0 && timerRunId && timerRunId === session?.soleActiveRunId) {
    progress.startedAt = Math.min(startedAt, recovered);
  } else if (admittedAt !== undefined) {
    progress.startedAt = Math.min(startedAt, admittedAt);
  }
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
