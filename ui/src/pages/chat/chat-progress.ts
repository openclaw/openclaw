import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { t } from "../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../i18n/locales/en-chat-composer.ts";
import { registerChatMessageMetadataEnglish } from "../../i18n/locales/en-chat-message-metadata.ts";
import type { ChatItem, ChatQueueItem } from "../../lib/chat/chat-types.ts";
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
const rosterStarts = new Map<string, "roster" | "prompt">();

export function queueItemRunId(item?: ChatQueueItem) {
  return item?.sendRunId ?? item?.pendingRunId;
}

export function queuedRunStart(item?: ChatQueueItem) {
  return (
    item?.sendRequestStartedAtMs ??
    ((item?.sendAttempts && item.displayTargetRunId === null) ||
    item?.sendState === "waiting-model" ||
    item?.sendState === "submitting"
      ? undefined
      : item?.createdAt)
  );
}

export function validRunStart(start: unknown, now = Date.now()): start is number {
  return typeof start === "number" && start > 0 && start <= now;
}

export function rosterStart(
  sessionKey: string,
  runId: string | null,
  start?: unknown,
  source: "roster" | "prompt" = "roster",
) {
  if (!validRunStart(start)) {
    return null;
  }
  setSessionCacheValue(rosterStarts, JSON.stringify([sessionKey, runId, start]), source);
  return start;
}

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
  const queuedProgress = visibleSends.find(isSubmitting);
  const queuedRunId = queueItemRunId(queuedProgress);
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
  const explicitRunId = runId ?? queuedRunId ?? (typeof last === "string" ? last : undefined);
  const cached = workingProgressBySession.get(sessionKey);
  const compatibleCached =
    cached && (!explicitRunId || !cached.runId || cached.runId === explicitRunId) ? cached : null;
  const now = Date.now();
  const provisional =
    streamStartedAt && rosterStarts.get(JSON.stringify([sessionKey, runId, streamStartedAt]));
  const previous = cached?.runId === (explicitRunId ?? null) ? cached : null;
  const valid = (v: unknown) => validRunStart(v, now);
  const candidates = [
    previous?.provisional ? null : previous?.startedAt,
    provisional || (!runId && queuedRunId && placementTurnId !== queuedProgress?.id)
      ? null
      : streamStartedAt,
    ...visibleSends
      .filter(
        (item) =>
          (item.id !== placementTurnId || !streamStartedAt || isQueuedSendInlineState(item)) &&
          (explicitRunId ? queueItemRunId(item) === explicitRunId : item === queuedProgress),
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
  const progress = {
    key,
    runId: explicitRunId ?? compatibleCached?.runId ?? null,
    startedAt: !candidates.length && provisional ? streamStartedAt : startedAt,
  };
  setSessionCacheValue(workingProgressBySession, sessionKey, {
    ...progress,
    startedAt: provisional === "roster" ? startedAt : progress.startedAt,
    provisional: !candidates.length,
  });
  return progress;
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
