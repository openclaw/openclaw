import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { t } from "../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../i18n/locales/en-chat-composer.ts";
import { registerChatMessageMetadataEnglish } from "../../i18n/locales/en-chat-message-metadata.ts";
import type { ChatGuardianNotice, ChatItem, ChatQueueItem } from "../../lib/chat/chat-types.ts";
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

const workingProgressBySession = new Map<string, WorkingProgress & { provisional: boolean }>();
const rosterStarts = new Map<string, true>();

export function queuedRunStart(item?: ChatQueueItem) {
  if (item?.sendRequestStartedAtMs !== undefined) {
    return Math.floor(performance.timeOrigin + item.sendRequestStartedAtMs);
  }
  return item?.sendState === "waiting-model" || item?.sendState === "submitting"
    ? undefined
    : item?.createdAt;
}

export function rosterStart(sessionKey: string, runId: string | null, start?: number) {
  if (!start || start <= 0 || start > Date.now()) {
    return null;
  }
  setSessionCacheValue(rosterStarts, JSON.stringify([sessionKey, runId, start]), true);
  return start;
}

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

export function isSubmitting(item: ChatQueueItem) {
  return item.sendState === "submitting" || item.sendState === "sending";
}

export function shouldRenderQueuedSendInThread(item: ChatQueueItem): boolean {
  return (
    hasInlineSubmission(item) &&
    (item.sendState === "waiting-model" || isSubmitting(item) || isQueuedSendInlineState(item))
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
  const submitted = visibleSends.find(isSubmitting);
  const queuedProgress = submitted ?? visibleSends.find((item) => !isQueuedSendInlineState(item));
  const queuedRunId = queuedProgress?.sendRunId ?? queuedProgress?.pendingRunId;
  const idleObservedAt = runId
    ? undefined
    : getSessionCacheValue(idleObservedAtBySession, sessionKey);
  const activity = [
    ...toolMessages.map((message) => {
      const tool = asRecord(message);
      return { runId: tool?.runId, ts: tool?.["__openclawToolStreamReceivedAt"], receipt: true };
    }),
    ...streamSegments,
  ].filter(
    ({ ts }) => idleObservedAt === undefined || (typeof ts === "number" && ts > idleObservedAt),
  );
  const last = activity.findLast((item) => typeof item.runId === "string" && item.runId)?.runId;
  const submittedRunId = submitted && queuedRunId;
  const explicitRunId = runId ?? submittedRunId ?? (typeof last === "string" ? last : queuedRunId);
  const cached = workingProgressBySession.get(sessionKey);
  const compatibleCached =
    cached && (!explicitRunId || !cached.runId || cached.runId === explicitRunId) ? cached : null;
  const now = Date.now();
  const provisional =
    streamStartedAt && rosterStarts.has(JSON.stringify([sessionKey, runId, streamStartedAt]));
  const previous = cached?.runId === (explicitRunId ?? null) ? cached : null;
  const valid = (v: unknown): v is number => typeof v === "number" && v > 0 && v <= now;
  const candidates = [
    previous?.provisional ? null : previous?.startedAt,
    provisional || (!runId && submittedRunId && placementTurnId !== queuedProgress?.id)
      ? null
      : streamStartedAt,
    ...visibleSends
      .filter(
        (item) => item.id !== placementTurnId || !streamStartedAt || isQueuedSendInlineState(item),
      )
      .filter((item) =>
        explicitRunId
          ? (item.sendRunId ?? item.pendingRunId) === explicitRunId
          : item === queuedProgress,
      )
      .map(queuedRunStart),
  ].filter(valid);
  let observed = previous?.startedAt ?? now;
  for (const item of activity) {
    if ((explicitRunId && item.runId !== explicitRunId) || !valid(item.ts)) {
      continue;
    }
    if ("receipt" in item || "toolCallId" in item || "itemId" in item || "persisted" in item) {
      observed = Math.min(observed, item.ts);
    } else {
      candidates.push(item.ts);
    }
  }
  const startedAt = candidates.length ? Math.min(...candidates) : observed;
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
    provisional: !candidates.length,
  });
  return {
    key,
    runId: explicitRunId ?? compatibleCached?.runId ?? null,
    startedAt: !candidates.length && provisional ? streamStartedAt : startedAt,
  };
}

export function clearWorkingProgress(sessionKey: string): void {
  workingProgressBySession.delete(sessionKey);
  setSessionCacheValue(idleObservedAtBySession, sessionKey, Date.now());
}

export function resetWorkingProgress(): void {
  rosterStarts.clear();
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
