import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { readNonBlankString as normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { readChatAppContext } from "../../../../packages/gateway-protocol/src/chat-app-context.js";
import { normalizeQueueMode } from "../../../../src/auto-reply/reply/queue/normalize.js";
import { readChatWorkContext } from "../../../../src/chat/work-context.js";
import { t } from "../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../i18n/locales/en-chat-composer.ts";
import { registerChatMessageMetadataEnglish } from "../../i18n/locales/en-chat-message-metadata.ts";
import {
  areStoredUiSessionKeysEquivalent,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../sessions/session-key.ts";
import type { ChatAttachment, ChatReplyTarget, ChatQueueItem, HumanMention } from "./chat-types.ts";
import { isChatGoalDraftMode, readPreviousInput, type StoredGoalDraft } from "./goal-draft.ts";
import { readHumanMentions } from "./human-mentions.ts";
import { isChatReplyTarget } from "./reply-target.ts";
import { readChatSelectionAnnotation } from "./selection-annotation.ts";
import { normalizeSenderIdentity } from "./sender-label.ts";

registerChatComposerEnglish();

registerChatMessageMetadataEnglish();

export const MAX_STORED_SESSIONS = 20;
export const MAX_STORED_QUEUE_ITEMS = 50;
const MAX_RETAINED_QUEUE_ITEMS = MAX_STORED_SESSIONS * MAX_STORED_QUEUE_ITEMS;
export const INTERRUPTED_SETTINGS_WAIT_ERROR =
  "Couldn’t update session settings. The update was interrupted. Review the settings before trying again.";

export type StoredFailureRetirement = string | { runId: string; inline: true };

export type StoredComposerState = {
  version: 4;
  gatewayOwner: string;
  sessions: Record<string, StoredComposerSession>;
  recovery: Record<string, StoredComposerRecovery>;
  legacyReceipts?: Partial<Record<"1" | "2" | "3", string>>;
  recoveryBlocked?: true;
  retiredFailureRuns?: Record<string, StoredFailureRetirement[]>;
};

export type StoredComposerRecovery = {
  sourceVersion: 1 | 2 | 3 | 4;
  sourceScopeKey: string;
  session: StoredComposerSession;
};

export type StoredComposerSession = StoredGoalDraft & {
  awaitingDefaults?: true;
  draft?: string;
  draftMentions?: readonly HumanMention[];
  replyTarget?: ChatReplyTarget;
  draftRevision?: number;
  draftAttachmentVersion?: string;
  queue?: ChatQueueItem[];
  updatedAt: number;
};

export function isBranchBoundInput(item: ChatQueueItem): boolean {
  return Boolean(
    item.sessionId &&
    item.expectedLeafEntryId &&
    item.sendRunId &&
    !item.offlineTarget &&
    !item.localCommandName &&
    !item.intent &&
    !item.queueMode,
  );
}

export function recordedClip(item: Pick<ChatQueueItem, "attachments">) {
  return item.attachments?.find((clip) => clip.recordedAudio);
}

export function needsDeliveryCheck(item: ChatQueueItem): boolean {
  if (recordedClip(item)) {
    return false;
  }
  return item.sendState === "held" && Boolean(item.sendAttempts) && isBranchBoundInput(item);
}

export function sameQueuedDeliveryDestination(left: ChatQueueItem, right: ChatQueueItem): boolean {
  return (
    left.agentId === right.agentId &&
    left.sessionKey === right.sessionKey &&
    left.routingSessionKey === right.routingSessionKey &&
    left.sessionId === right.sessionId &&
    left.retryLifecycleRevision === right.retryLifecycleRevision
  );
}

export function sameQueuedDeliveryVersion(left: ChatQueueItem, right: ChatQueueItem): boolean {
  return (
    left.id === right.id &&
    left.storageScope === right.storageScope &&
    left.asyncQuestionItemId === right.asyncQuestionItemId &&
    left.text === right.text &&
    left.workContextUnavailable === right.workContextUnavailable &&
    JSON.stringify(left.workContext) === JSON.stringify(right.workContext) &&
    stableStringify(left.appContext) === stableStringify(right.appContext) &&
    JSON.stringify(left.mentions ?? []) === JSON.stringify(right.mentions ?? []) &&
    left.sendRunId === right.sendRunId &&
    left.recordingResult === right.recordingResult &&
    left.retryAbortedAttempt === right.retryAbortedAttempt &&
    left.supersededFailureRunId === right.supersededFailureRunId &&
    left.expectedLeafEntryId === right.expectedLeafEntryId &&
    left.offlineTarget === right.offlineTarget &&
    (!left.offlineTarget ||
      (left.sessionId === right.sessionId && left.queueMode === right.queueMode)) &&
    left.sendAttempts === right.sendAttempts &&
    left.sendState === right.sendState &&
    sameQueuedDeliveryDestination(left, right) &&
    left.orderKey === right.orderKey &&
    left.widgetPrompt === right.widgetPrompt &&
    left.attachmentPayload?.key === right.attachmentPayload?.key
  );
}

export function hasValidQueuedRoutingSessionKey(
  item: ChatQueueItem,
  scope: Pick<ChatQueueItem, "sessionKey" | "agentId"> = item,
): boolean {
  if (item.routingSessionKey === undefined) {
    return true;
  }
  const agentId = parseAgentSessionKey(item.routingSessionKey)?.agentId;
  const scopedAgent = scope.agentId ?? parseAgentSessionKey(scope.sessionKey)?.agentId;
  return (
    areStoredUiSessionKeysEquivalent(item.routingSessionKey, scope.sessionKey) &&
    (!item.agentId ||
      !scopedAgent ||
      normalizeAgentId(item.agentId) === normalizeAgentId(scopedAgent)) &&
    (!agentId || !scopedAgent || normalizeAgentId(agentId) === normalizeAgentId(scopedAgent))
  );
}

function normalizeChatAttachment(entry: unknown): ChatAttachment | null {
  if (!isRecord(entry)) {
    return null;
  }
  const id = normalizeOptionalString(entry.id);
  const mimeType = normalizeOptionalString(entry.mimeType);
  if (!id || !mimeType) {
    return null;
  }
  const restored: ChatAttachment = { id, mimeType };
  if (entry.origin === "paste" || entry.origin === "file") {
    restored.origin = entry.origin;
  }
  if (entry.recordedAudio === true) {
    restored.recordedAudio = true;
    if (typeof entry.recordingRevision === "string") {
      restored.recordingRevision = entry.recordingRevision;
      const b = entry.recordingBinding;
      if (
        isRecord(b) &&
        typeof b.sessionKey === "string" &&
        typeof b.agentId === "string" &&
        typeof b.sessionId === "string" &&
        typeof b.profileId === "string" &&
        typeof b.originalId === "string" &&
        typeof b.destination === "string" &&
        (b.cursor === null || typeof b.cursor === "string") &&
        (b.lifecycleRevision === null || typeof b.lifecycleRevision === "string") &&
        (b.expectedLeafEntryId === null || typeof b.expectedLeafEntryId === "string")
      ) {
        restored.recordingBinding = {
          sessionKey: b.sessionKey,
          agentId: b.agentId,
          sessionId: b.sessionId,
          profileId: b.profileId,
          originalId: b.originalId,
          destination: b.destination,
          cursor: b.cursor,
          lifecycleRevision: b.lifecycleRevision,
          expectedLeafEntryId: b.expectedLeafEntryId,
        };
      }
    }
  }
  const selectionAnnotation = readChatSelectionAnnotation(entry.selectionAnnotation);
  if (selectionAnnotation) {
    restored.selectionAnnotation = selectionAnnotation;
  }
  const fileName = normalizeOptionalString(entry.fileName);
  if (fileName) {
    restored.fileName = fileName;
  }
  if (typeof entry.sizeBytes === "number" && Number.isFinite(entry.sizeBytes)) {
    restored.sizeBytes = entry.sizeBytes;
  }
  const dataUrl = normalizeOptionalString(entry.dataUrl);
  if (dataUrl) {
    restored.dataUrl = dataUrl;
  }
  return restored;
}

export function normalizeStoredQueueItem(
  entry: unknown,
  scope?: Pick<ChatQueueItem, "sessionKey" | "agentId">,
): ChatQueueItem | null {
  if (!isRecord(entry)) {
    return null;
  }
  const id = normalizeOptionalString(entry.id);
  const text = typeof entry.text === "string" ? entry.text : "";
  const createdAt = asFiniteNumber(entry.createdAt) ?? Date.now();
  if (
    !id ||
    (!text.trim() &&
      !Array.isArray(entry.attachments) &&
      entry.attachmentPayload === undefined &&
      entry.attachmentStorageError === undefined)
  ) {
    return null;
  }
  const attachments = Array.isArray(entry.attachments)
    ? entry.attachments
        .map(normalizeChatAttachment)
        .filter((item): item is ChatAttachment => item !== null)
    : [];
  const item: ChatQueueItem = { id, text, createdAt };
  const storageScope = normalizeOptionalString(entry.storageScope);
  if (storageScope) {
    item.storageScope = storageScope;
  }
  const asyncQuestionItemId = normalizeOptionalString(entry.asyncQuestionItemId);
  if (asyncQuestionItemId && asyncQuestionItemId.length <= 256) {
    item.asyncQuestionItemId = asyncQuestionItemId;
  }
  if (entry.workContext !== undefined) {
    item.workContext = readChatWorkContext(entry.workContext);
    if (!item.workContext) {
      item.workContextUnavailable = true;
    }
  }
  const appContext = readChatAppContext(entry.appContext);
  if (appContext) {
    item.appContext = appContext;
  }
  const mentions = readHumanMentions(text, entry.mentions);
  if (mentions) {
    item.mentions = mentions;
  }
  if (entry.attachmentPayload !== undefined) {
    const payload = entry.attachmentPayload;
    if (
      isRecord(payload) &&
      typeof payload.key === "string" &&
      typeof payload.recoveryScope === "string" &&
      typeof payload.tabId === "string"
    ) {
      item.attachmentPayload = {
        key: payload.key,
        recoveryScope: payload.recoveryScope,
        tabId: payload.tabId,
      };
    } else {
      item.attachmentStorageError = "missing";
    }
  }
  if (
    entry.attachmentStorageError === "missing" ||
    entry.attachmentStorageError === "unavailable" ||
    entry.attachmentStorageError === "capacity"
  ) {
    item.attachmentStorageError = entry.attachmentStorageError;
  }
  if (Array.isArray(entry.attachments) && attachments.length !== entry.attachments.length) {
    item.attachmentStorageError = "missing";
  }
  if (item.attachmentPayload && !attachments.length) {
    item.attachmentStorageError = "missing";
  }

  if (entry.intent !== undefined) {
    const intent = entry.intent;
    const expected = isRecord(intent) ? intent.expectedCompletedGoal : undefined;
    if (
      !isRecord(intent) ||
      Object.keys(intent).length !== (expected === undefined ? 3 : 4) ||
      intent.kind !== "session-goal-start" ||
      intent.version !== 1 ||
      typeof intent.issuedAtMs !== "number" ||
      !Number.isSafeInteger(intent.issuedAtMs) ||
      intent.issuedAtMs <= 0
    ) {
      return null;
    }
    item.intent = { kind: intent.kind, version: intent.version, issuedAtMs: intent.issuedAtMs };
    if (expected !== undefined) {
      if (
        !isRecord(expected) ||
        Object.keys(expected).length !== 2 ||
        typeof expected.id !== "string" ||
        expected.id.length === 0 ||
        typeof expected.updatedAt !== "number" ||
        !Number.isFinite(expected.updatedAt)
      ) {
        return null;
      }
      item.intent.expectedCompletedGoal = { id: expected.id, updatedAt: expected.updatedAt };
    }
  }
  const sessionId = normalizeOptionalString(entry.sessionId);
  if (
    entry.retryLifecycleRevision === null ||
    (sessionId && typeof entry.retryLifecycleRevision === "string")
  ) {
    item.retryLifecycleRevision = entry.retryLifecycleRevision;
  }
  if (sessionId) {
    item.sessionId = sessionId;
    if (entry.offlineTarget === "captured" || entry.offlineTarget === "guarded") {
      item.offlineTarget = entry.offlineTarget;
    }
  }
  if (
    (item.intent || item.sessionId) &&
    (entry.expectedLeafEntryId === null || typeof entry.expectedLeafEntryId === "string")
  ) {
    item.expectedLeafEntryId = entry.expectedLeafEntryId;
  }
  if (typeof entry.orderKey === "number" && Number.isFinite(entry.orderKey)) {
    item.orderKey = entry.orderKey;
  }
  const sender = normalizeSenderIdentity(entry.sender as Record<string, unknown> | undefined);
  if (sender) {
    item.sender = sender;
  }
  const legacySteer =
    entry.kind === "steered" ||
    normalizeOptionalString(entry.steerTargetRunId) !== undefined ||
    entry.sendState === "steering";
  const queueMode = legacySteer
    ? "steer"
    : normalizeQueueMode(typeof entry.queueMode === "string" ? entry.queueMode : undefined);
  if (queueMode) {
    item.queueMode = queueMode;
  }
  if (attachments.length) {
    item.attachments = attachments;
  }
  if (typeof entry.refreshSessions === "boolean") {
    item.refreshSessions = entry.refreshSessions;
  }
  const replyToId = normalizeOptionalString(entry.replyToId);
  if (replyToId) {
    item.replyToId = replyToId;
  }
  if (entry.widgetPrompt === true) {
    item.widgetPrompt = true;
  }
  if (
    entry.sendState === "executing-command" ||
    (entry.sendState === "unconfirmed" && normalizeOptionalString(entry.localCommandName))
  ) {
    item.sendState = "failed";
    item.sendError = "Command was interrupted. Review the conversation before retrying.";
  } else if (entry.sendState === "steering") {
    item.sendState = "waiting-reconnect";
  } else if (entry.sendState === "submitting") {
    item.sendState = "waiting-idle";
  } else if (entry.sendState === "sending") {
    item.sendState = "waiting-reconnect";
  } else if (
    entry.sendState === "failed" ||
    entry.sendState === "held" ||
    entry.sendState === "waiting-idle" ||
    entry.sendState === "waiting-reconnect"
  ) {
    item.sendState = entry.sendState;
  } else if (entry.sendState === "waiting-model") {
    item.sendState = "failed";
    item.sendError = INTERRUPTED_SETTINGS_WAIT_ERROR;
  }
  for (const key of ["sendError", "sendRunId", "supersededFailureRunId"] as const) {
    const fieldValue = normalizeOptionalString(entry[key]);
    if (fieldValue) {
      item[key] = fieldValue;
    }
  }
  if (entry.waitingForInjection === true) {
    item.waitingForInjection = true;
  }
  if (typeof entry.sendAttempts === "number" && Number.isFinite(entry.sendAttempts)) {
    item.sendAttempts = entry.sendAttempts;
  }
  if (
    item.sendState === "failed" &&
    typeof entry.sendSubmittedAtMs === "number" &&
    Number.isFinite(entry.sendSubmittedAtMs)
  ) {
    item.sendSubmittedAtMs = entry.sendSubmittedAtMs;
  }
  for (const key of ["localCommandArgs", "localCommandName", "sessionKey"] as const) {
    const fieldValue = normalizeOptionalString(entry[key]);
    if (fieldValue) {
      item[key] = fieldValue;
    }
  }
  if (entry.routingSessionKey !== undefined) {
    // A malformed recorded target stays distinguishable from a legacy missing target.
    item.routingSessionKey = normalizeOptionalString(entry.routingSessionKey) ?? "";
  }
  const agentId = normalizeOptionalString(entry.agentId);
  if (agentId) {
    item.agentId = normalizeAgentId(agentId);
  }
  const attempted =
    item.sendRunId && ((item.sendAttempts ?? 0) > 0 || entry.sendRequestStartedAtMs !== undefined);
  if (
    attempted &&
    item.offlineTarget === "guarded" &&
    (entry.sendState === "held" || entry.sendState === "sending")
  ) {
    const stopped = normalizeOptionalString(entry.retryAbortedAttempt);
    if (stopped) {
      item.retryAbortedAttempt = stopped;
      item.sendState = "held";
    }
  }
  if (
    attempted &&
    item.sendState !== "failed" &&
    !(entry.sendState === "waiting-idle" && item.retryLifecycleRevision === null) &&
    !item.sessionId &&
    !item.localCommandName &&
    !item.intent
  ) {
    item.sendState = "held";
  }
  if (
    entry.mentions !== undefined &&
    (!Array.isArray(entry.mentions) || entry.mentions.length !== (mentions?.length ?? 0))
  ) {
    item.sendState = item.sendState === "held" ? "held" : "failed";
    item.sendError = t("chat.mentions.restoreFailed");
  }
  if (entry.workContextUnavailable === true || item.workContextUnavailable) {
    item.workContextUnavailable = true;
    item.sendState = item.sendState === "held" ? "held" : "failed";
    item.sendError = t("chat.messages.attachedContext.restoreFailed");
  }
  if (
    attempted &&
    item.offlineTarget === "guarded" &&
    entry.sendState !== "failed" &&
    item.sendState === "failed"
  ) {
    item.sendState = "held";
  }
  if (attempted && item.sendState === "waiting-reconnect" && isBranchBoundInput(item)) {
    item.sendState = "held";
  }
  const clip = recordedClip(item);
  if (
    clip &&
    (entry.recordingResult || item.sendState === "failed" || item.sendState === "held" || attempted)
  ) {
    if (
      !clip.recordingBinding ||
      entry.recordingResult === "local" ||
      entry.recordingResult === "refused"
    ) {
      item.recordingResult =
        !clip.recordingBinding && entry.recordingResult === "rejected"
          ? "rejected"
          : clip.recordingBinding && entry.recordingResult === "refused"
            ? "refused"
            : "local";
      item.sendState = "failed";
    } else {
      item.sendState = "held";
    }
    delete item.sendError;
    delete item.offlineTarget;
    delete item.retryAbortedAttempt;
    delete item.waitingForInjection;
  }
  if (!hasValidQueuedRoutingSessionKey(item, scope)) {
    item.sendState = "held";
    item.sendError = t("chat.queue.destinationMismatch");
  }
  return item;
}

export function normalizeStoredSession(
  entry: unknown,
  scope?: Pick<ChatQueueItem, "sessionKey" | "agentId">,
): StoredComposerSession | null {
  if (!isRecord(entry)) {
    return null;
  }
  const draft = typeof entry.draft === "string" ? entry.draft : undefined;
  const draftMentions = draft ? readHumanMentions(draft, entry.draftMentions) : undefined;
  if (entry.goalMode !== undefined && !isChatGoalDraftMode(entry.goalMode)) {
    return null;
  }
  const goalMode = entry.goalMode;
  const previousInput = readPreviousInput(goalMode, entry.previousInput);
  if (entry.replyTarget !== undefined && !isChatReplyTarget(entry.replyTarget)) {
    return null;
  }
  const replyTarget = entry.replyTarget;
  if (Array.isArray(entry.queue) && entry.queue.length > MAX_RETAINED_QUEUE_ITEMS) {
    return null;
  }
  const normalizedQueue = Array.isArray(entry.queue)
    ? entry.queue
        .map((item) => normalizeStoredQueueItem(item, scope))
        .filter((item): item is ChatQueueItem => item !== null)
    : undefined;
  const removedQueueItemIds = Array.isArray(entry.removedQueueItemIds)
    ? entry.removedQueueItemIds
        .map(normalizeOptionalString)
        .filter((id): id is string => id !== undefined)
    : undefined;
  const removedIds = new Set(removedQueueItemIds ?? []);
  const queue = normalizedQueue?.filter((item) => !removedIds.has(item.id));
  const updatedAt = asFiniteNumber(entry.updatedAt) ?? Date.now();
  const storedDraftRevision =
    typeof entry.draftRevision === "number" && Number.isSafeInteger(entry.draftRevision)
      ? entry.draftRevision
      : undefined;
  const draftRevision = storedDraftRevision ?? (draft ? updatedAt : undefined);
  if (
    !draft &&
    !goalMode &&
    !replyTarget &&
    draftRevision === undefined &&
    (!queue || queue.length === 0)
  ) {
    return null;
  }
  return {
    ...(entry.awaitingDefaults === true ? { awaitingDefaults: true } : {}),
    draft: draft || undefined,
    draftMentions,
    goalMode,
    previousInput,
    replyTarget,
    draftRevision,
    draftAttachmentVersion:
      typeof entry.draftAttachmentVersion === "string"
        ? entry.draftAttachmentVersion || undefined
        : undefined,
    ...(queue && queue.length > 0 ? { queue } : {}),
    updatedAt,
  };
}
