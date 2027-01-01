import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { readChatAppContext } from "../../../../packages/gateway-protocol/src/chat-app-context.js";
import type { ChatSteerResult } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { SessionsPatchParams } from "../../../../packages/gateway-protocol/src/schema/sessions-patch.js";
import { readChatWorkContext } from "../../../../src/chat/work-context.js";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { t } from "../../i18n/index.ts";
import { registerChatGoalsEnglish } from "../../i18n/locales/en-chat-goals.ts";
import {
  chatQueueMovableSegments,
  compareChatQueueOrder,
  isMovableChatQueueItem,
  reorderChatQueueItems,
} from "../../lib/chat/chat-queue-order.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { parseSlashCommand } from "../../lib/chat/commands.ts";
import { prepareChatMessageRender } from "../../lib/chat/message-display.ts";
import { isRealUserInput } from "../../lib/chat/message-normalizer.ts";
import {
  hasValidQueuedRoutingSessionKey,
  sameQueuedDeliveryVersion,
} from "../../lib/chat/outbox-store-codec.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { withdrawQueuedChatInput } from "./chat-history-actions.ts";
import {
  getAcceptedChatRetryTarget,
  getChatHistoryLoadState,
  isExpiredIncognitoSession,
  isInitialChatHistoryUnavailable,
  setChatError,
} from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { chatOutboxItemMatchesPane } from "./chat-outbox-owner.projection.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import type { ChatRetryIntent } from "./chat-outbox-readiness.ts";
import { flushChatQueueForEvent } from "./chat-outbox-resume.ts";
import { describeQueuedSteer } from "./chat-pending-input-display.ts";
import {
  describeFailedSteer,
  getChatPendingInputs,
  requestPendingInputPage,
  setSteerFeedback,
} from "./chat-pending-inputs.ts";
import type { ChatPendingInputView } from "./chat-pending-inputs.types.ts";
import { isQueuedSendInlineState } from "./chat-progress.ts";
import { chatProviderReviewRow } from "./chat-provider-review.ts";
import { parkedChatQueueRows, setChatQueuePaused } from "./chat-queue-pause.ts";
import {
  locateVisibleQueuedMessage,
  removeQueuedMessage,
  updateQueuedMessage,
} from "./chat-queue.ts";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { waitForQueuedChatHistory } from "./chat-send-queue-state.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { chatOfflineQueueStorageError, chatSendAdmissionHoldReason } from "./chat-send-support.ts";
import {
  activeQueuedMessageEdit,
  beginQueuedMessageEdit,
  cancelQueuedMessageEdit,
  isQueuedMessageBeingEdited,
  QUEUED_MESSAGE_EDIT_COMMAND_ERROR,
  QUEUED_MESSAGE_RETRY_CONFLICT_ERROR,
  QUEUED_MESSAGE_REORDER_CONFLICT_ERROR,
  QUEUED_MESSAGE_STEER_CONFLICT_ERROR,
  type QueuedMessageEdit,
} from "./queued-message-edit.ts";
import { isChatStopCommand } from "./run-lifecycle.ts";

export { flushChatQueueForEvent, resumeStoredChatOutboxes } from "./chat-outbox-resume.ts";

registerChatGoalsEnglish();

export async function steerQueuedChatMessage(host: ChatHost, id: string): Promise<void> {
  if (chatProviderReviewRow(host)?.providerReview || isInitialChatHistoryUnavailable(host)) {
    return;
  }
  if (id.startsWith("pending-input:")) {
    const view = getChatPendingInputs(host);
    const inputId = id.slice("pending-input:".length);
    const input = view?.queuedInputs.find(
      (item) => item.id === inputId && item.queued && !item.steerNow && item.state === "queued",
    );
    if (
      !host.connected ||
      !host.client ||
      !view?.sessionId ||
      !input?.runId ||
      view.cancelling?.has(inputId)
    ) {
      return;
    }
    const { runId } = input;
    setSteerFeedback(view, runId);
    const client = host.client;
    const current = () => host.client === client && getChatPendingInputs(host) === view;
    const steering: typeof input = {
      ...input,
      queued: undefined,
      steerOutcome: undefined,
      steerNow: { status: "blocked", tools: [] },
    };
    const show = (previous: typeof input, next: typeof input) => {
      view.queuedInputs = view.queuedInputs.map((item) => (item === previous ? next : item));
      chatRunPresentation(host).publish();
    };
    show(input, steering);
    let result: ChatSteerResult | undefined;
    let requestError: unknown;
    let sent = false;
    try {
      result = await client.request<ChatSteerResult>(
        "chat.steerNow",
        {
          sessionKey: view.sessionKey,
          agentId: view.agentId,
          sessionId: view.sessionId,
          runId,
          retryQueued: true,
        },
        {
          onSent: () => {
            sent = true;
          },
        },
      );
    } catch (error) {
      requestError = error;
    }
    if (!current()) {
      return;
    }
    if (!result) {
      const note = describeFailedSteer(requestError, sent, input.steerOutcome);
      setSteerFeedback(view, runId, note);
      if (note.kind === "refused") {
        show(steering, input);
      }
    } else if (result.status === "queued") {
      setSteerFeedback(view, runId, {
        kind: "queued",
        ...describeQueuedSteer(result.reason, t),
        outcome: result,
        previousOutcome: input.steerOutcome,
      });
      show(steering, { ...steering, steerOutcome: result });
    }
    chatRunPresentation(host).publish();
    await requestPendingInputPage(host, view.before, "after-steer");
    return;
  }
  const source = locateVisibleQueuedMessage(host, id);
  if (!source || !hasValidQueuedRoutingSessionKey(source.item, source.scope)) {
    return;
  }
  if (source.item.intent) {
    setChatError(host, t("chat.goals.admissionImmutable"));
    return;
  }
  if (isQueuedMessageBeingEdited(host, id)) {
    setChatError(host, QUEUED_MESSAGE_STEER_CONFLICT_ERROR);
    return;
  }
  const item = updateQueuedMessage(host, id, (entry) => ({ ...entry, queueMode: "steer" }));
  if (!item) {
    setChatError(host, chatOfflineQueueStorageError());
    return;
  }
  await retryQueuedChatMessage(host, id, { source: "user" });
}

type ChatQueueMoveResult = "moved" | "rejected" | "noop";

async function patchGatewayQueue(
  host: ChatHost,
  view: ChatPendingInputView,
  patch: Pick<SessionsPatchParams, "queuePausedAt" | "queueOrder">,
): Promise<void> {
  const { client } = host;
  if (!client || !host.connected) {
    return;
  }
  const current = captureChatConnectionOwner(host, false);
  setChatError(host, null);
  try {
    await client.request("sessions.patch", {
      key: view.sessionKey,
      ...(view.agentId ? { agentId: view.agentId } : {}),
      ...(view.sessionId ? { expectedSessionId: view.sessionId } : {}),
      ...patch,
    });
  } catch (error) {
    if (current() && host.sessionKey === view.sessionKey) {
      setChatError(host, formatUiError(error));
    }
  }
  if (current() && getChatPendingInputs(host) === view) {
    await requestPendingInputPage(host, view.before, "refresh");
  }
}

export async function resumeChatQueue(host: ChatHost): Promise<void> {
  setChatQueuePaused(host, false);
  void flushChatQueueForEvent(host);
  const view = getChatPendingInputs(host);
  const current = captureChatConnectionOwner(host, false);
  if (!view?.queuedInputs.some((input) => input.paused)) {
    return;
  }
  const cleared = view.clearing ? await view.clearing : true;
  if (cleared && current() && getChatPendingInputs(host) === view) {
    void patchGatewayQueue(host, view, { queuePausedAt: null });
  }
}

async function clearGatewayQueue(host: ChatHost, view: ChatPendingInputView): Promise<boolean> {
  const { client } = host;
  if (!client || !host.connected) {
    return false;
  }
  const connected = captureChatConnectionOwner(host, false);
  const current = () => connected() && getChatPendingInputs(host) === view;
  const beingEdited = (input: { id: string }) =>
    isQueuedMessageBeingEdited(host, `pending-input:${input.id}`);
  const editedAtStart = new Set(view.queuedInputs.filter(beingEdited).map((input) => input.id));
  const waiting: ChatPendingInputView["queuedInputs"] = [];
  let pendingBefore: number | undefined;
  try {
    do {
      const { sessionId, pendingInputs } = await client.request<{
        sessionId?: string;
        pendingInputs?: ChatPendingInputView["page"];
      }>("chat.history", {
        sessionKey: view.sessionKey,
        agentId: view.agentId,
        limit: 20,
        maxBytes: 8 * 1024,
        toolResultMaxChars: 2_000,
        ...(pendingBefore === undefined ? {} : { pendingBefore }),
      });
      if (!current() || sessionId !== view.sessionId || !pendingInputs) {
        return false;
      }
      waiting.push(...pendingInputs.items.filter((input) => input.queued));
      pendingBefore = pendingInputs.nextBefore;
    } while (pendingBefore !== undefined);
  } catch (error) {
    if (current()) {
      setChatError(host, formatUiError(error));
    }
    return false;
  }
  const withdrawn = await Promise.all(
    waiting
      .filter(
        (input) =>
          input.paused &&
          isRealUserInput(input.message) &&
          !editedAtStart.has(input.id) &&
          !beingEdited(input),
      )
      .map((input) => withdrawQueuedChatInput(host, view, input, false)),
  );
  if (current()) {
    void loadChatHistory(host, { supersedeInFlight: true });
  }
  return withdrawn.every(Boolean);
}

export function clearChatQueue(host: ChatHost): void {
  const view = getChatPendingInputs(host);
  if (view && !view.clearing) {
    view.clearing = clearGatewayQueue(host, view).finally(() => {
      view.clearing = undefined;
    });
  }
  const parked = parkedChatQueueRows(host);
  for (const item of host.chatQueue) {
    if (
      parked?.has(item.id) &&
      !isQueuedSendInlineState(item) &&
      !isQueuedMessageBeingEdited(host, item.id) &&
      removeQueuedMessage(host, item.id, { discard: true }) === "rejected"
    ) {
      setChatError(host, chatOfflineQueueStorageError());
    }
  }
}

const QUEUE_ORDER_MAX = 100;

const hasWholeGatewayQueue = (view: ChatPendingInputView) =>
  view.queueBefore === undefined || view.queuedInputs.length >= view.queuedCount;

function movableGatewayInputs(view: ChatPendingInputView) {
  return view.queuedInputs
    .filter((input) => input.queued && input.runId && input.order !== undefined)
    .toSorted((left, right) => left.order! - right.order!);
}

function moveGatewayQueuedMessage(
  host: ChatHost,
  id: string,
  targetId: string,
): ChatQueueMoveResult {
  const view = getChatPendingInputs(host);
  const rows = view && hasWholeGatewayQueue(view) ? movableGatewayInputs(view) : [];
  const from = rows.findIndex((input) => `pending-input:${input.id}` === id);
  const to = rows.findIndex((input) => `pending-input:${input.id}` === targetId);
  const count = Math.max(from, to) + 1;
  if (
    !view ||
    !host.client ||
    !host.connected ||
    from < 0 ||
    to < 0 ||
    from === to ||
    count > QUEUE_ORDER_MAX
  ) {
    return "noop";
  }
  const orders = rows.map((input) => input.order);
  rows.splice(to, 0, ...rows.splice(from, 1));
  const moved = new Map(rows.map((input, index) => [input.id, orders[index]]));
  view.queuedInputs = view.queuedInputs.map((input) =>
    moved.has(input.id) ? { ...input, order: moved.get(input.id) } : input,
  );
  chatRunPresentation(host).publish();
  void patchGatewayQueue(host, view, {
    queueOrder: rows.slice(0, count).flatMap((input) => input.runId ?? []),
  });
  return "moved";
}

export function editGatewayQueuedMessage(host: ChatHost, id: string) {
  const input = getChatPendingInputs(host)?.queuedInputs.find(
    (item) => `pending-input:${item.id}` === id && item.queued && item.runId,
  );
  if (!input) {
    return "unavailable";
  }
  const { displayMarkdown, humanMentions, normalizedMessage } = prepareChatMessageRender(
    input.message,
  );
  const metadata = asNullableRecord(asNullableRecord(input.message)?.["__openclaw"]);
  const replyTarget = normalizedMessage.replyTarget;
  return beginQueuedMessageEdit(host, id, {
    replyToId: replyTarget?.kind === "id" ? replyTarget.id : undefined,
    workContext: readChatWorkContext(asNullableRecord(metadata?.workContext)?.snapshot),
    appContext: readChatAppContext(metadata?.appContext),
    id,
    text: displayMarkdown ?? "",
    mentions: humanMentions,
    createdAt: input.acceptedAt,
    orderKey: input.order,
    pendingRunId: input.runId,
  });
}

export async function submitGatewayQueuedMessageEdit(
  host: ChatHost,
  edit: QueuedMessageEdit,
): Promise<void> {
  if (parseSlashCommand(edit.draftText) || isChatStopCommand(edit.draftText)) {
    setChatError(host, QUEUED_MESSAGE_EDIT_COMMAND_ERROR);
    return;
  }
  const view = getChatPendingInputs(host);
  const { replyToId, workContext, appContext, pendingRunId } = edit.source;
  if (
    !view ||
    !pendingRunId ||
    !host.connected ||
    !edit.draftText.trim() ||
    chatSendAdmissionHoldReason(host, view.sessionKey, view.agentId)
  ) {
    return;
  }
  setChatError(host, null);
  const sent = await handleSendChat(host, edit.draftText, {
    attachmentsOverride: [],
    mentionsOverride: edit.mentions,
    replyTargetOverride: replyToId
      ? { messageId: replyToId, sourceMessageId: replyToId, text: "" }
      : null,
    contextOverride: { workContext, appContext },
    followUpMode: "queue",
    replacesQueued: pendingRunId,
    onOutboxAdmitted: () => {
      if (activeQueuedMessageEdit(host)?.id === edit.id) {
        cancelQueuedMessageEdit(host);
      }
    },
  });
  if (!sent) {
    await requestPendingInputPage(host, view.before, "refresh");
  }
}

export function moveQueuedChatMessage(
  host: ChatHost,
  id: string,
  targetId: string,
): ChatQueueMoveResult {
  if (id.startsWith("pending-input:")) {
    return moveGatewayQueuedMessage(host, id, targetId);
  }
  const owner = chatOutboxOwner(host);
  const located = owner.locate(host, id);
  if (!located || !isMovableChatQueueItem(located.item)) {
    return "noop";
  }
  if (isQueuedMessageBeingEdited(host, id)) {
    setChatError(host, QUEUED_MESSAGE_REORDER_CONFLICT_ERROR);
    return "rejected";
  }
  const snapshot = owner.snapshot(host, located.scope);
  // Foreground reorder uses its rendered membership; inactive captured scopes retain their own queue.
  const scope = chatOutboxItemMatchesPane(host, located.scope, located.item)
    ? snapshot.filter((item) => chatOutboxItemMatchesPane(host, located.scope, item))
    : snapshot;
  const offeredSegment = chatQueueMovableSegments(scope).find((rows) =>
    rows.some((row) => row.id === id),
  );
  const fromIndex = offeredSegment?.findIndex((row) => row.id === id) ?? -1;
  const requestedIndex = offeredSegment?.findIndex((row) => row.id === targetId) ?? -1;
  if (fromIndex < 0 || requestedIndex < 0 || fromIndex === requestedIndex) {
    return "noop";
  }
  const crossedPeerEdit = offeredSegment!
    .slice(Math.min(fromIndex, requestedIndex), Math.max(fromIndex, requestedIndex) + 1)
    .some((row) => isQueuedMessageBeingEdited(host, row.id));
  if (crossedPeerEdit) {
    setChatError(host, QUEUED_MESSAGE_REORDER_CONFLICT_ERROR);
    return "rejected";
  }
  const segment = chatQueueMovableSegments(
    offeredSegment!,
    (row) => !isQueuedMessageBeingEdited(host, row.id),
  ).find((rows) => rows.some((row) => row.id === id));
  const segmentTargetIndex = segment?.findIndex((row) => row.id === targetId) ?? -1;
  const moves = reorderChatQueueItems(segment ?? [], id, segmentTargetIndex);
  if (moves.length === 0) {
    return "noop";
  }
  const movedById = new Map(moves.map((item) => [item.id, item]));
  const segmentIds = new Set(segment!.map((item) => item.id));
  const reordered = scope
    .map((item) => movedById.get(item.id) ?? item)
    .toSorted(compareChatQueueOrder);
  if (reordered.some((item, index) => !segmentIds.has(item.id) && scope[index]?.id !== item.id)) {
    return "noop";
  }
  const applied = chatOutboxOwner(host).update(
    host,
    moves.map((moved) => ({
      id: moved.id,
      update: (entry: ChatQueueItem) => ({ ...entry, orderKey: moved.orderKey }),
    })),
  );
  if (applied === null) {
    setChatError(host, chatOfflineQueueStorageError());
    return "rejected";
  }
  for (const key of ["lastError", "chatError"] as const) {
    if (host[key] === QUEUED_MESSAGE_REORDER_CONFLICT_ERROR) {
      host[key] = null;
    }
  }
  return "moved";
}

export async function retryQueuedChatMessage(host: ChatHost, id: string, intent: ChatRetryIntent) {
  const userInitiated = intent.source === "user";
  const canDispatch = userInitiated ? undefined : intent.canDispatch;
  if (
    chatProviderReviewRow(host)?.providerReview ||
    isInitialChatHistoryUnavailable(host) ||
    (canDispatch && !canDispatch())
  ) {
    return;
  }
  const item = host.chatQueue.find((entry) => entry.id === id);
  if (isExpiredIncognitoSession(host, item?.sessionKey ?? host.sessionKey)) {
    return;
  }
  if (isQueuedMessageBeingEdited(host, id)) {
    setChatError(host, QUEUED_MESSAGE_RETRY_CONFLICT_ERROR);
    return;
  }
  if (
    !item ||
    item.pendingRunId ||
    (item.retryLifecycleRevision !== undefined &&
      item.sendState === "waiting-idle" &&
      !item.queueMode) ||
    item.sendState === "executing-command" ||
    item.sendState === "submitting" ||
    item.sendState === "sending" ||
    item.sendState === "waiting-model"
  ) {
    return;
  }
  if (item.offlineTarget === "guarded" && item.retryAbortedAttempt) {
    const owner = chatOutboxOwner(host);
    const located = owner.locate(host, id);
    if (
      !userInitiated ||
      !located?.durable ||
      !item.sendRunId ||
      item.sendState !== "held" ||
      item.queueMode
    ) {
      return;
    }
    const decision = owner.admissions.beginRequest(host, located.scope, item.sendRunId);
    const connected = captureChatConnectionOwner(host);
    const current = () =>
      connected() &&
      !decision.signal.aborted &&
      chatOutboxOwner(host) === owner &&
      host.currentSessionId === item.sessionId &&
      visibleSessionMatches(host, located.scope.sessionKey, located.scope.agentId);
    try {
      if (
        !current() ||
        (host.chatLoading && !(await waitForQueuedChatHistory(host, item, host.sessionKey)))
      ) {
        return;
      }
      const { scheduleStoredChatOutboxDrain, chatOutboxDrainDependencies } =
        await retryControlUiImport(() => import("./chat-send-delivery.runtime.ts"));
      const latest = owner.locate(host, id);
      if (!current() || !latest?.durable || !sameQueuedDeliveryVersion(latest.item, item)) {
        return;
      }
      await scheduleStoredChatOutboxDrain(host, located.scope, chatOutboxDrainDependencies, id, {
        routingSessionKey: host.sessionKey,
        userInitiated,
        canDispatch: current,
        retryAbortedAttempt: item.retryAbortedAttempt,
      });
    } finally {
      decision.release();
    }
    return;
  }
  const connectionIsCurrent = captureChatConnectionOwner(host);
  const { sessions, sessionKey } = host;
  const history = getChatHistoryLoadState(host);
  const review = {
    target: history.phase === "failed" ? undefined : getAcceptedChatRetryTarget(host),
    sessionId: host.currentSessionId,
    required:
      host.chatMessages.length > 0 || history.phase === "failed" || history.phase === "committed",
    loading: host.chatLoading,
  };
  const [{ retryChatDelivery }] = await retryControlUiImport(() =>
    Promise.all([import("./chat-outbox-readiness.ts"), import("./chat-send-delivery.runtime.ts")]),
  );
  if (connectionIsCurrent() && host.sessions === sessions && host.sessionKey === sessionKey) {
    await retryChatDelivery(host, item, review, intent);
  }
}
