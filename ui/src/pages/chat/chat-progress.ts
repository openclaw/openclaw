import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { t } from "../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../i18n/locales/en-chat-composer.ts";
import { registerChatMessageMetadataEnglish } from "../../i18n/locales/en-chat-message-metadata.ts";
import type {
  ChatGuardianNotice,
  ChatItem,
  ChatQueueItem,
  ChatStreamSegment,
} from "../../lib/chat/chat-types.ts";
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
  WorkingProgress & { rowRunId: string | null; observed: boolean }
>();
const clocks = new Map<string, {runId: string; startedAt: number; provisional: boolean}>();

function validRunStart(...values: unknown[]) {
  const now = Date.now();
  const times = values.filter((v): v is number => typeof v === "number" && v > 0 && v <= now);
  return times.length ? Math.min(...times) : null;
}

export function bindWorkingStart(
  host: { sessionKey: string; chatQueue?: readonly ChatQueueItem[] },
  runId: string, start?: number, roster?: number | null,
) {
  const { sessionKey } = host;
  const cached = clocks.get(sessionKey);
  const prior = cached?.runId === runId ? cached : undefined;
  const send = host.chatQueue?.find(item => (item.sendRunId ?? item.pendingRunId) === runId);
  const owned = validRunStart(start, send?.createdAt, prior?.provisional ? null : prior?.startedAt);
  const startedAt = owned ?? validRunStart(roster === undefined ? prior?.startedAt : roster);
  if (startedAt) {
    setSessionCacheValue(clocks, sessionKey, { runId, startedAt, provisional: !owned });
  } else {
    clocks.delete(sessionKey);
  }
  return startedAt;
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
  streamSegments: Omit<ChatStreamSegment, "text">[],
  toolMessages: unknown[],
  placementTurnId: string | null = null,
): WorkingProgress {
  const visibleSends = queue.filter(shouldRenderQueuedSendInThread);
  const submitted = visibleSends.find(isSubmitting);
  const queued = submitted ?? visibleSends.find((item) => !isQueuedSendInlineState(item));
  const queuedId = queued?.sendRunId ?? queued?.pendingRunId;
  const idle = runId ? undefined : getSessionCacheValue(idleObservedAtBySession, sessionKey);
  const activity = [
    ...toolMessages.map((message) => {
      const tool = asRecord(message);
      return { runId: tool?.runId, ts: tool?.["__openclawToolStreamReceivedAt"], receipt: true };
    }),
    ...streamSegments,
  ].filter(({ ts }) => idle === undefined || (typeof ts === "number" && ts > idle));
  const last = activity.findLast((item) => typeof item.runId === "string" && item.runId)?.runId;
  const id =
    runId ?? (submitted && queuedId) ?? (typeof last === "string" ? last : queuedId) ?? null;
  const cached = workingProgressBySession.get(sessionKey);
  const rowRunId = id ?? cached?.rowRunId ?? null;
  const key =
    (!cached?.rowRunId || cached.rowRunId === rowRunId ? cached?.key : undefined) ??
    `stream-working:${JSON.stringify([
      sessionKey,
      id ?? `anonymous-${++anonymousWorkingProgressId}`,
    ])}`;
  const clock = clocks.get(sessionKey);
  const provisional = clock?.runId === id && clock.provisional && clock.startedAt === streamStartedAt;
  const previous = cached?.runId === id ? cached : undefined;
  const stream =
    runId || !id || placementTurnId === queued?.id ? validRunStart(streamStartedAt) : null;
  const authoritativeStream = provisional ? null : stream;
  let start = validRunStart(previous?.observed ? null : previous?.startedAt, authoritativeStream);
  for (const item of visibleSends) {
    if (item.id === placementTurnId && authoritativeStream && !isQueuedSendInlineState(item)) {
      continue;
    }
    if (id ? (item.sendRunId ?? item.pendingRunId) === id : item === queued) {
      start = validRunStart(start, item.createdAt);
    }
  }
  let observedAt = previous?.startedAt ?? Date.now();
  for (const item of activity) {
    if (id && item.runId !== id) {
      continue;
    }
    if ("receipt" in item || item.toolCallId || item.itemId || item.persisted) {
      observedAt = Math.min(observedAt, validRunStart(item.ts) ?? observedAt);
    } else {
      start = validRunStart(start, item.ts);
    }
  }
  const progress = { key, runId: id, startedAt: start ?? observedAt };
  const entry = { ...progress, rowRunId, observed: !start };
  setSessionCacheValue(workingProgressBySession, sessionKey, entry);
  return { key, runId: id, startedAt: start ?? stream ?? observedAt };
}

export function isSubmitting(item: ChatQueueItem) {
  return item.sendState === "submitting" || item.sendState === "sending";
}

export function clearWorkingProgress(sessionKey: string): void {
  workingProgressBySession.delete(sessionKey);
  setSessionCacheValue(idleObservedAtBySession, sessionKey, Date.now());
}

export function resetWorkingProgress(): void {
  clocks.clear();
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
