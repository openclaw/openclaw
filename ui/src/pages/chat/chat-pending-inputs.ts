import {
  CHAT_INPUT_RECEIPT_MAX_RUN_IDS,
  CHAT_INPUT_RUN_ID_MAX_CHARS,
} from "../../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import type {
  ChatInputReceipts,
  ChatPendingInputsPage,
} from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { hasOperatorAdminAccess } from "../../app/operator-access.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { findChatSubmissionMessage } from "../../lib/chat/history-message-identity.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { isGatewayMethodAdvertised } from "../../lib/gateway-methods.ts";
import { resolveUiSelectedSessionAgentId } from "../../lib/sessions/session-key.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import type {
  ChatPendingInputAction,
  ChatPendingInputView,
  PendingInputRequest,
} from "./chat-pending-inputs.types.ts";
import { removeQueuedMessage } from "./chat-queue.ts";
import { retainReconnectReply, settleStoppedReconnectReply } from "./chat-reconnect-reply.ts";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import type { ChatState } from "./chat-state-contract.ts";
import {
  getChatSessionProjection,
  readChatSessionProjectionScope,
  reconcileChatInputCustody,
} from "./history-merge.ts";
import { reconcileChatRunLifecycle } from "./run-lifecycle.ts";

export type { PendingSteer } from "./chat-pending-input-display.ts";
export { buildPendingInputQueueItems } from "./chat-pending-input-presentation.ts";

export function isPendingInputDismissHidden(view: ChatPendingInputView, id: string): boolean {
  return Boolean(view.dismissing?.has(id) || view.dismissed?.has(id));
}

export function reconcileQueuedInputs(
  state: ChatState,
  queued: ChatPendingInputView["queuedInputs"],
  page: ChatPendingInputsPage,
  receipts?: ChatInputReceipts,
  queriedRunIds: readonly string[] = [],
  merge = false,
): ChatPendingInputView["queuedInputs"] {
  if (!merge && page.queuedCount === 0) {
    return [];
  }
  const completePage = !merge && page.nextBefore === undefined && page.items.length === page.total;
  const observed = new Map(receipts?.map((receipt) => [receipt.runId, receipt]));
  const queried = new Set(receipts === undefined ? [] : queriedRunIds);
  const current = new Map((completePage ? [] : queued).map((input) => [input.id, input]));
  for (const input of page.items) {
    if (input.queued) {
      current.set(input.id, input);
    } else {
      current.delete(input.id);
    }
  }
  const retained: ChatPendingInputView["queuedInputs"] = [];
  for (const input of current.values()) {
    const receipt = input.runId ? observed.get(input.runId) : undefined;
    if (
      receipt
        ? receipt.state !== "pending" || !receipt.queued
        : input.runId && queried.has(input.runId)
    ) {
      continue;
    }
    retained.push(
      (merge && !page.items.length) || input.waitingFor === page.waitingFor
        ? input
        : { ...input, waitingFor: page.waitingFor },
    );
  }
  const localRunId = state.chatRunId;
  if (
    localRunId &&
    !state.chatStream &&
    page.waitingFor &&
    retained.some((input) => input.runId === localRunId)
  ) {
    reconcileChatRunLifecycle(state, { runId: localRunId, clearLocalRun: true });
  }
  return retained;
}

export function getChatPendingInputs(state: ChatState): ChatPendingInputView | undefined {
  const view = state.chatPendingInputs;
  return view?.sessionKey === state.sessionKey &&
    view.sessionId === (state.currentSessionId ?? null) &&
    view.agentId === resolveUiSelectedSessionAgentId(state)
    ? view
    : undefined;
}

export function clearChatPendingInputs(state: ChatState): void {
  state.chatPendingInputs = undefined;
}

function collectChatInputRunIds(state: ChatState): string[] {
  const projection = getChatSessionProjection(
    state,
    readChatSessionProjectionScope(state, { agentId: resolveUiSelectedSessionAgentId(state) }),
  );
  const runIds = [
    ...(getChatPendingInputs(state)?.queuedInputs.map((input) => input.runId) ?? []),
    ...projection.entries
      .filter((entry) => entry.pending && entry.identity?.role === "user")
      .map((entry) => entry.pendingRunId),
    ...state.chatQueue.filter((item) => (item.sendAttempts ?? 0) > 0).map((item) => item.sendRunId),
  ];
  const current = new Set(
    runIds.filter((id): id is string => Boolean(id && id.length <= CHAT_INPUT_RUN_ID_MAX_CHARS)),
  );
  const retained = getChatPendingInputs(state)?.receiptRunIds.filter((id) => current.delete(id));
  return [...(retained ?? []), ...current];
}

export function readChatInputRunIds(state: ChatState): string[] {
  return collectChatInputRunIds(state).slice(0, CHAT_INPUT_RECEIPT_MAX_RUN_IDS).toSorted();
}

export function rotateInputReceipts(
  state: ChatState,
  view: ChatPendingInputView,
  queriedRunIds: readonly string[] = [],
): void {
  const observed = new Set(queriedRunIds);
  view.receiptRunIds = collectChatInputRunIds(state).toSorted(
    (left, right) => Number(observed.has(left)) - Number(observed.has(right)),
  );
}

export function reconcilePendingInputPage(
  state: ChatState,
  page: ChatPendingInputsPage | undefined,
  receipts?: ChatInputReceipts,
): ChatPendingInputsPage {
  const { page: displayPage, acceptedRunIds } = reconcileChatInputCustody(state, page, receipts);
  const stopped = new Set(
    receipts
      ?.filter((receipt) => receipt.state === "pending" && receipt.cancelled)
      .map((receipt) => receipt.runId),
  );
  for (const input of displayPage.items) {
    if (input.runId && input.state !== "queued") {
      stopped.add(input.runId);
    }
  }
  for (const item of state.chatQueue) {
    const runId = item.sendRunId;
    if (!runId || (item.sessionId && item.sessionId !== state.currentSessionId)) {
      continue;
    }
    const accepted = acceptedRunIds.has(runId);
    const canonical = accepted ? null : findChatSubmissionMessage(state.chatMessages, runId, true);
    if (!accepted && (!canonical || (canonical.id === null && canonical.sequence === null))) {
      continue;
    }
    if (accepted ? !stopped.has(runId) : canonical && !canonical.isImported) {
      const sessionKey = item.sessionKey ?? state.sessionKey;
      retainReconnectReply(
        state,
        runId,
        { sessionKey, agentId: item.agentId },
        item.routingSessionKey,
        item.sessionId,
      );
    }
    removeQueuedMessage(state, item.id);
  }
  if (stopped.size) {
    settleStoppedReconnectReply(state, stopped);
  }
  return displayPage;
}

function ownsPendingInputRequest(
  state: ChatState,
  view: ChatPendingInputView,
  request: PendingInputRequest,
): boolean {
  return (
    getChatPendingInputs(state) === view &&
    view.request === request &&
    state.client === request.client &&
    state.connected &&
    state.connectionEpoch === request.connectionEpoch
  );
}

export function applyChatPendingInputs(
  state: ChatState,
  page: ChatPendingInputsPage | undefined,
  options: {
    receipts?: ChatInputReceipts;
    queriedRunIds?: readonly string[];
    merge?: boolean;
  } = {},
): void {
  const { receipts, merge } = options;
  if (merge && !page && !receipts?.length) {
    return;
  }
  const displayPage = reconcilePendingInputPage(state, page, receipts);
  let view = getChatPendingInputs(state);
  if (view?.ownOnly && !merge) {
    view.ownOnly = undefined;
    view.request = undefined;
    view.before = undefined;
  }
  const queuedInputs = reconcileQueuedInputs(
    state,
    view?.queuedInputs ?? [],
    displayPage,
    receipts,
    options.queriedRunIds,
    merge,
  );
  const receiptOnly = merge && !page;
  const unchanged = receiptOnly && queuedInputs.length === (view?.queuedInputs.length ?? 0);
  if (view?.request && receipts?.length) {
    for (const receipt of receipts) {
      if (
        receipt.state === "consumed" &&
        (merge || options.queriedRunIds?.includes(receipt.runId))
      ) {
        (view.request.consumed ??= new Set()).add(receipt.runId);
      }
    }
    if (receiptOnly) {
      view.request.settledQueue = unchanged ? view.queuedInputs : queuedInputs;
    }
  }
  if (unchanged) {
    return;
  }
  if (!view) {
    view = {
      sessionKey: state.sessionKey,
      sessionId: state.currentSessionId ?? null,
      agentId: resolveUiSelectedSessionAgentId(state),
      page: displayPage,
      queuedInputs,
      receiptRunIds: [],
      queuedCount: displayPage.queuedCount ?? 0,
      queueBefore: displayPage.nextBefore,
      get loading() {
        return this.request?.kind === "navigation";
      },
    };
    state.chatPendingInputs = view;
  } else if (merge) {
    view.queuedCount = Math.max(
      queuedInputs.length,
      page?.queuedCount ?? view.queuedCount - view.queuedInputs.length + queuedInputs.length,
    );
    view.queueBefore = page?.nextBefore ?? view.queueBefore;
    view.queuedInputs = queuedInputs;
  } else {
    view.queuedInputs = queuedInputs;
    view.queuedCount = displayPage.queuedCount ?? 0;
    view.queueBefore = displayPage.nextBefore;
    if (view.request && !ownsPendingInputRequest(state, view, view.request)) {
      view.request = undefined;
    }
    if (view.before === undefined) {
      if (view.request?.kind === "refresh") {
        view.request = undefined;
      }
      view.page = displayPage;
      view.error = undefined;
    } else if (!view.request) {
      void requestPendingInputPage(state, view.before, "refresh");
    }
  }
  rotateInputReceipts(state, view, options.queriedRunIds);
  if (
    !view.request &&
    view.queuedInputs.length < view.queuedCount &&
    view.queueBefore !== undefined
  ) {
    void requestPendingInputPage(state, view.queueBefore, "discovery");
  }
  chatRunPresentation(state).publish();
}

export async function requestPendingInputPage(
  state: ChatState,
  before: number | undefined,
  kind: PendingInputRequest["kind"] | "after-steer",
): Promise<void> {
  const view = getChatPendingInputs(state);
  const client = state.client;
  if (!view || !client || !state.connected) {
    return;
  }
  const active = view.request;
  const replacesBackground = kind === "navigation" || kind === "after-steer";
  if (
    active &&
    ownsPendingInputRequest(state, view, active) &&
    (active.kind === "navigation" || !replacesBackground)
  ) {
    if (kind === "after-steer" || (kind === "refresh" && active.kind === "discovery")) {
      active.refreshAfterRequest = true;
    }
    return;
  }
  const request: PendingInputRequest = {
    before,
    kind: kind === "after-steer" ? "refresh" : kind,
    client,
    connectionEpoch: state.connectionEpoch,
  };
  view.request = request;
  view.error = undefined;
  if (kind === "navigation") {
    chatRunPresentation(state).publish();
  }
  const current = () => ownsPendingInputRequest(state, view, request);
  try {
    const { fetchPendingInputPage } = await import("./chat-pending-inputs.runtime.ts");
    await fetchPendingInputPage(state, view, request, current);
  } catch (error) {
    if (current()) {
      view.error = formatUiError(error);
    }
  } finally {
    if (view.request === request) {
      const refresh = request.refreshAfterRequest && current();
      view.request = undefined;
      if (refresh) {
        void requestPendingInputPage(state, view.before, "refresh");
      }
      if (getChatPendingInputs(state) === view) {
        chatRunPresentation(state).publish();
      }
    }
  }
}

export function loadChatPendingInputs(state: ChatState, before?: number): Promise<void> {
  return requestPendingInputPage(state, before, "navigation");
}

export async function mutateChatPendingInput(
  state: ChatState,
  action: ChatPendingInputAction,
): Promise<void> {
  const view = getChatPendingInputs(state);
  const client = state.client;
  const sessionId = view?.sessionId;
  if (!view || !sessionId || !client || !state.connected) {
    return;
  }
  const connectionIsCurrent = captureChatConnectionOwner(state, false);
  const current = () => connectionIsCurrent() && getChatPendingInputs(state) === view;
  if (action.kind === "dismiss") {
    (view.dismissing ??= new Map()).set(action.inputId, current);
    view.error = undefined;
    chatRunPresentation(state).publish();
  }
  try {
    const { executePendingInputAction } = await retryControlUiImport(
      () => import("./chat-pending-inputs.runtime.ts"),
    );
    if (current()) {
      await executePendingInputAction(
        { state, view, client, sessionId, current, connectionIsCurrent },
        action,
      );
    }
  } catch (error) {
    if (!current()) {
      return;
    }
    if (action.kind === "steer") {
      void requestPendingInputPage(state, view.before, "refresh");
    } else {
      view.error = formatUiError(error);
    }
  } finally {
    if (getChatPendingInputs(state) === view) {
      if (action.kind === "dismiss" && view.dismissing?.get(action.inputId) === current) {
        view.dismissing.delete(action.inputId);
      }
      chatRunPresentation(state).publish();
    }
  }
}

export function mayRestoreOwnCancelledInputs(state: ChatState): boolean {
  return (
    !hasOperatorAdminAccess(state.hello?.auth ?? null) &&
    isGatewayMethodAdvertised(state, "chat.pendingInputs.own") === true
  );
}

export async function loadOwnCancelledInputs(
  state: ChatState,
  ownsRequest = () => true,
): Promise<void> {
  if (!state.client || !state.connected) {
    return;
  }
  const connectionIsCurrent = captureChatConnectionOwner(state);
  const sessionKey = state.sessionKey;
  const sessionId = state.currentSessionId;
  const agentId = resolveUiSelectedSessionAgentId(state);
  const current = () =>
    ownsRequest() &&
    connectionIsCurrent() &&
    state.sessionKey === sessionKey &&
    state.currentSessionId === sessionId &&
    resolveUiSelectedSessionAgentId(state) === agentId;
  try {
    const { restoreOwnCancelledInputs } = await import("./chat-pending-inputs.runtime.ts");
    if (current()) {
      await restoreOwnCancelledInputs(state, current);
    }
  } catch {}
}
