import { ErrorCodes, GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import { lazyModule } from "solid-js";
import {
  isGatewayRestartUnavailableError,
  isGatewaySuspendUnavailableError,
} from "../../../../packages/gateway-protocol/src/restart-unavailable.ts";
import {
  CHAT_INPUT_RECEIPT_MAX_RUN_IDS,
  CHAT_INPUT_RUN_ID_MAX_CHARS,
} from "../../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import type {
  ChatInputReceipts,
  ChatPendingInputsPage,
} from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { hasOperatorAdminAccess } from "../../app/operator-access.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { t } from "../../i18n/index.ts";
import { registerChatSystemNoticeEnglish } from "../../i18n/locales/en-chat-system-notice.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { findChatSubmissionMessage } from "../../lib/chat/history-message-identity.ts";
import { isRealUserInput } from "../../lib/chat/message-normalizer.ts";
import { beginClipboardCopy } from "../../lib/clipboard.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { isGatewayMethodAdvertised } from "../../lib/gateway-methods.ts";
import { resolveUiSelectedSessionAgentId } from "../../lib/sessions/session-key.ts";
import { showToast } from "../../lib/toast.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import type {
  ChatPendingInputAction,
  ChatPendingInputView,
  ChatSteerNote,
  CommitOwnInputs,
  PendingInputHistory,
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
import { buildLocalUserMessage } from "./user-message-content.ts";

export { buildPendingInputQueueItems } from "./chat-pending-input-presentation.ts";

registerChatSystemNoticeEnglish();

function importPendingInputRuntime() {
  return import("./chat-pending-inputs.runtime.ts");
}

export const loadPendingInputRuntime = lazyModule(importPendingInputRuntime);

let pendingInputRevision = 0;

export function currentPendingInputRevision(): number {
  return pendingInputRevision;
}

export function isPendingInputDismissHidden(view: ChatPendingInputView, id: string): boolean {
  return Boolean(view.dismissing?.has(id) || view.dismissed?.has(id));
}

function isCompletePendingInputPage(page: ChatPendingInputsPage) {
  return page.nextBefore === undefined && page.items.length === page.total;
}

export function reconcileQueuedInputs(
  state: ChatState,
  queued: ChatPendingInputView["queuedInputs"],
  page: ChatPendingInputsPage,
  receipts?: ChatInputReceipts,
  queriedRunIds: readonly string[] = [],
  source: "page" | "delta" = "page",
): ChatPendingInputView["queuedInputs"] {
  const merge = source === "delta";
  if (!merge && page.queuedCount === 0) {
    return [];
  }
  const completePage = !merge && isCompletePendingInputPage(page);
  const inactive = new Set(receipts && queriedRunIds);
  for (const receipt of receipts ?? []) {
    if (receipt.state === "pending" && receipt.queued) {
      inactive.delete(receipt.runId);
    } else {
      inactive.add(receipt.runId);
    }
  }
  const current = new Map((completePage ? [] : queued).map((input) => [input.id, input]));
  let updateWaitingFor = !merge;
  for (const input of page.items) {
    for (const held of current.values()) {
      if (held.runId && held.runId === input.runId && held.id !== input.id) {
        current.delete(held.id);
      }
    }
    if (input.queued) {
      updateWaitingFor = true;
      current.set(input.id, input);
    } else {
      current.delete(input.id);
    }
  }
  const retained: ChatPendingInputView["queuedInputs"] = [];
  for (const input of current.values()) {
    if (input.runId && inactive.has(input.runId)) {
      continue;
    }
    retained.push(
      !updateWaitingFor || input.waitingFor === page.waitingFor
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

export function pageOrderedQueuedInputs(
  view: ChatPendingInputView,
): ChatPendingInputView["queuedInputs"] {
  if (!view.queuedInputPageBounds) {
    return view.queuedInputs;
  }
  const byId = new Map(view.queuedInputs.map((input) => [input.id, input]));
  return [...view.queuedInputPageBounds.keys()].flatMap((id) => byId.get(id) ?? []);
}

export function setQueuedInputs(
  view: ChatPendingInputView,
  queuedInputs: ChatPendingInputView["queuedInputs"],
  page?: ChatPendingInputsPage,
  before?: number | "delta",
) {
  const ids = new Set(queuedInputs.map((input) => input.id));
  const bounds = view.queuedInputPageBounds;
  let order = [...(bounds?.keys() ?? view.queuedInputs.map((input) => input.id))].filter((id) =>
    ids.has(id),
  );
  const pageIds = new Set(
    page?.items.filter((input) => input.queued && ids.has(input.id)).map((input) => input.id),
  );
  if (page) {
    if (before !== "delta" && isCompletePendingInputPage(page)) {
      order = [...ids];
    } else {
      const newer =
        typeof before === "number" ? order.findIndex((id) => (bounds?.get(id) ?? 0) >= before) : -1;
      let at = newer < 0 ? order.length : newer;
      for (const id of [...pageIds].toReversed()) {
        const anchor = order.indexOf(id);
        if (anchor < 0) {
          order.splice(at, 0, id);
        } else {
          at = anchor;
        }
      }
    }
  }
  view.queuedInputPageBounds = new Map(
    [...order, ...ids].map((id) => [
      id,
      Math.max(bounds?.get(id) ?? 0, pageIds.has(id) ? (page?.nextBefore ?? 0) : 0),
    ]),
  );
  view.queuedInputs = queuedInputs;
}

export function replaceQueuedInput(
  input: ChatPendingInputView["queuedInputs"][number],
  edit: ChatQueueItem,
) {
  const shown = { ...edit, queueMode: undefined, waitingForInjection: undefined };
  return {
    ...input,
    runId: edit.sendRunId,
    steerOutcome: undefined,
    message: buildLocalUserMessage({ ...shown, runId: edit.sendRunId }) ?? input.message,
  };
}

export function adoptQueuedEdit(state: ChatState, edit: ChatQueueItem): void {
  const view = getChatPendingInputs(state);
  if (view && edit.replacesQueued) {
    view.queuedInputs = view.queuedInputs.map((input) =>
      input.runId === edit.replacesQueued ? replaceQueuedInput(input, edit) : input,
    );
  }
}

export function getChatPendingInputs(state: ChatState): ChatPendingInputView | undefined {
  const view = state.chatPendingInputs;
  return view?.sessionKey === state.sessionKey &&
    view.sessionId === (state.currentSessionId ?? null) &&
    view.agentId === resolveUiSelectedSessionAgentId(state)
    ? view
    : undefined;
}

export function setSteerFeedback(
  view: ChatPendingInputView,
  runId: string,
  note?: ChatSteerNote,
): void {
  const next = new Map(view.steerFeedback);
  next.delete(runId);
  if (note) {
    next.set(runId, note);
    view.receiptRunIds = [runId, ...view.receiptRunIds.filter((id) => id !== runId)];
  }
  view.steerFeedback = next;
}

export function describeFailedSteer(
  error: unknown,
  sent: boolean,
  previousOutcome: ChatPendingInputView["queuedInputs"][number]["steerOutcome"],
): ChatSteerNote {
  const answered = error instanceof GatewayRequestError;
  if (!sent && !answered) {
    return {
      kind: "refused",
      label: t("chat.pendingInputs.steerLabel.refused"),
      text: t("chat.pendingInputs.steerNotSent"),
      previousOutcome,
    };
  }
  if (isGatewayRestartUnavailableError(error) || isGatewaySuspendUnavailableError(error)) {
    return {
      kind: "refused",
      label: t("chat.pendingInputs.steerLabel.refused"),
      text: t("chat.pendingInputs.steerUnavailable"),
      previousOutcome,
    };
  }
  const detail = answered ? formatUiError(error) : "";
  const refused =
    answered &&
    (error.gatewayCode === ErrorCodes.FORBIDDEN ||
      error.gatewayCode === ErrorCodes.INVALID_REQUEST);
  const connectionLost =
    error !== undefined && !answered && !(error instanceof GatewayProtocolRequestTimeoutError);
  const outcome = refused
    ? t("chat.pendingInputs.steerRefused")
    : t(`chat.pendingInputs.${connectionLost ? "steerConnectionLost" : "steerUnconfirmed"}`);
  return {
    kind: refused ? "refused" : "unconfirmed",
    label: t(`chat.pendingInputs.steerLabel.${refused ? "refused" : "unconfirmed"}`),
    text: [outcome, detail].filter(Boolean).join("\n"),
    previousOutcome,
  };
}

function settleSteerFeedback(
  view: ChatPendingInputView,
  page: ChatPendingInputsPage | undefined,
  receipts: ChatInputReceipts | undefined,
  queriedRunIds: readonly string[] | undefined,
): void {
  for (const [runId, note] of view.steerFeedback ?? []) {
    const receipt = receipts?.find((item) => item.runId === runId);
    const pending = page?.items.find((item) => item.runId === runId);
    const joined =
      pending &&
      !pending.queued &&
      (pending.steerNow?.status === "available" || Boolean(pending.steerNow?.tools.length));
    const newerOutcome =
      pending &&
      ((note.kind === "refused" && !pending.queued) ||
        (pending.steerOutcome &&
          (pending.steerOutcome.reason === note.outcome?.reason ||
            pending.steerOutcome.reason !== note.previousOutcome?.reason)));
    const ended = receipt?.state === "consumed" || receipt?.cancelled;
    if (!ended && newerOutcome && pending.paused && pending.steerOutcome) {
      if (note.kind !== "recorded") {
        setSteerFeedback(view, runId, { ...note, kind: "recorded", previousOutcome: undefined });
      }
      continue;
    }
    const absent =
      !receipt && page && isCompletePendingInputPage(page) && queriedRunIds?.includes(runId);
    if (ended || joined || newerOutcome || (pending ? pending.state !== "queued" : absent)) {
      setSteerFeedback(view, runId);
    }
  }
}

export function clearChatPendingInputs(state: ChatState): void {
  state.chatPendingInputs = undefined;
}

function collectChatInputRunIds(state: ChatState): string[] {
  const projection = getChatSessionProjection(
    state,
    readChatSessionProjectionScope(state, { agentId: resolveUiSelectedSessionAgentId(state) }),
  );
  const view = getChatPendingInputs(state);
  const current = new Set<string>();
  const add = (id: string | null | undefined) => {
    if (id && id.length <= CHAT_INPUT_RUN_ID_MAX_CHARS) {
      current.add(id);
    }
  };
  for (const runId of view?.steerFeedback?.keys() ?? []) {
    add(runId);
  }
  for (const input of view?.queuedInputs ?? []) {
    add(input.runId);
  }
  for (const entry of projection.entries) {
    if (entry.pending && entry.identity?.role === "user") {
      add(entry.pendingRunId);
    }
  }
  for (const item of state.chatQueue) {
    if ((item.sendAttempts ?? 0) > 0) {
      add(item.sendRunId);
    }
  }
  const retained = view?.receiptRunIds.filter((id) => current.delete(id));
  return [...(retained ?? []), ...current];
}

export function readChatInputRunIds(state: ChatState): string[] {
  return collectChatInputRunIds(state).slice(0, CHAT_INPUT_RECEIPT_MAX_RUN_IDS).toSorted();
}

export function recordPendingInputUpdate(
  state: ChatState,
  view: ChatPendingInputView,
  queriedRunIds: readonly string[] = [],
): void {
  view.revision = ++pendingInputRevision;
  const observed = new Set(queriedRunIds);
  view.receiptRunIds = collectChatInputRunIds(state).toSorted(
    (left, right) => Number(observed.has(left)) - Number(observed.has(right)),
  );
}

export function confirmedInputReceipts(
  receipts: ChatInputReceipts | undefined,
  ids: readonly string[],
) {
  return receipts?.filter(
    (input) => (input.state === "consumed" || input.cancelled) && ids.includes(input.runId),
  );
}

export function reconcilePendingInputPage(
  state: ChatState,
  page: ChatPendingInputsPage | undefined,
  receipts?: ChatInputReceipts,
  queriedRunIds?: readonly string[],
): ChatPendingInputsPage {
  const { page: displayPage, acceptedRunIds } = reconcileChatInputCustody(state, page, receipts);
  const view = getChatPendingInputs(state);
  if (view) {
    settleSteerFeedback(view, page, receipts, queriedRunIds);
  }
  const stopped = new Set<string>();
  for (const receipt of receipts ?? []) {
    if (receipt.state === "pending" && receipt.cancelled) {
      stopped.add(receipt.runId);
      if (view?.ownCancellationRuns && (!queriedRunIds || queriedRunIds.includes(receipt.runId))) {
        const queued =
          view.queuedInputs.find((input) => input.runId === receipt.runId) ??
          view.ownCancellationRuns.get(receipt.runId);
        if (queued && !view.dismissed?.has(queued.id)) {
          view.ownCancellationRuns.set(receipt.runId, { id: queued.id, confirmed: true });
        }
      }
    } else if (receipt.state === "consumed") {
      view?.ownCancellationRuns?.delete(receipt.runId);
    }
  }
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
    adoptQueuedEdit(state, item);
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

export function createPendingInputView(
  state: ChatState,
  displayPage: ChatPendingInputsPage,
  queuedInputs: ChatPendingInputView["queuedInputs"],
) {
  const view: ChatPendingInputView = {
    sessionKey: state.sessionKey,
    sessionId: state.currentSessionId ?? null,
    agentId: resolveUiSelectedSessionAgentId(state),
    page: displayPage,
    revision: pendingInputRevision,
    queuedInputs,
    queuedInputPageBounds: new Map(
      queuedInputs.map((input) => [input.id, displayPage.nextBefore ?? 0]),
    ),
    receiptRunIds: [],
    queuedCount: displayPage.queuedCount ?? 0,
    queueBefore: displayPage.nextBefore,
    get loading() {
      return this.request?.kind === "navigation";
    },
  };
  state.chatPendingInputs = view;
  return view;
}

export function isRevokedUserInput(input: ChatPendingInputsPage["items"][number]): boolean {
  return input.endCause === "revoked" && isRealUserInput(input.message);
}

export function applyChatPendingInputs(
  state: ChatState,
  page: ChatPendingInputsPage | undefined,
  options: {
    receipts?: ChatInputReceipts;
    queriedRunIds?: readonly string[];
  } = {},
): void {
  let view = getChatPendingInputs(state);
  const ids = options.queriedRunIds ?? [];
  const runtime = loadPendingInputRuntime.peek();
  const update =
    view && !view.ownOnly && runtime && view.page.items.some(isRevokedUserInput)
      ? runtime.preparePendingInputPage(state, view, { page, receipts: options.receipts }, ids)
      : { page, receipts: options.receipts };
  if (!update) {
    return;
  }
  const { receipts } = update;
  const displayPage = reconcilePendingInputPage(state, update.page, receipts, ids);
  if (view?.ownOnly) {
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
  );
  view?.request?.observeHistory?.(displayPage, { receipts, queriedRunIds: ids }, queuedInputs);
  if (!view) {
    view = createPendingInputView(state, displayPage, queuedInputs);
  } else {
    setQueuedInputs(view, queuedInputs, displayPage);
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
      void requestPendingInputPage(state, view.before, "refresh", {
        page: displayPage,
        receipts: confirmedInputReceipts(receipts, options.queriedRunIds ?? []),
      });
    }
  }
  publishPendingInputs(state, view, options.queriedRunIds);
}

export function publishPendingInputs(
  state: ChatState,
  view: ChatPendingInputView,
  queriedRunIds?: readonly string[],
) {
  recordPendingInputUpdate(state, view, queriedRunIds);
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
  history?: PendingInputHistory,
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
  view.revision = ++pendingInputRevision;
  view.error = undefined;
  if (kind === "navigation") {
    chatRunPresentation(state).publish();
  }
  const current = () => ownsPendingInputRequest(state, view, request);
  try {
    const { fetchPendingInputPage } = await loadPendingInputRuntime();
    await fetchPendingInputPage(state, view, request, current, history);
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
  const copyCurrent = action.kind === "copy" ? beginClipboardCopy() : undefined;
  const current = () =>
    connectionIsCurrent() && getChatPendingInputs(state) === view && (copyCurrent?.() ?? true);
  if (action.kind === "dismiss") {
    (view.dismissing ??= new Map()).set(action.inputId, current);
    view.error = undefined;
    chatRunPresentation(state).publish();
  }
  try {
    const { executePendingInputAction } = await retryControlUiImport(importPendingInputRuntime);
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
    if (action.kind === "copy") {
      showToast({ severity: "error", message: formatUiError(error) });
    } else if (action.kind === "steer") {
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

export function observeOwnCancellationRuns(view: ChatPendingInputView) {
  view.ownCancellationRuns ??= new Map();
  for (const { runId, id } of view.queuedInputs) {
    if (runId && !view.dismissed?.has(id) && view.ownCancellationRuns.get(runId)?.id !== id) {
      view.ownCancellationRuns.set(runId, { id });
    }
  }
  return view.ownCancellationRuns;
}

export async function loadOwnCancelledInputs(
  state: ChatState,
  ownsRequest = () => true,
  commit?: CommitOwnInputs,
  queued?: ChatPendingInputView["queuedInputs"],
): Promise<void> {
  if (!state.client || !state.connected) {
    return;
  }
  const connection = captureChatConnectionOwner(state);
  const { sessionKey, currentSessionId } = state;
  const agentId = resolveUiSelectedSessionAgentId(state);
  const view = queued && getChatPendingInputs(state);
  const observed = view && observeOwnCancellationRuns(view);
  const candidates = observed && new Map(observed);
  try {
    const { restoreOwnCancelledInputs } = await loadPendingInputRuntime();
    await restoreOwnCancelledInputs(
      state,
      () => ownsRequest() && connection(),
      sessionKey,
      currentSessionId,
      agentId,
      commit,
      candidates,
    );
  } catch {
  } finally {
    if (view && view.ownCancellationRuns === observed) {
      delete view.ownCancellationRuns;
    }
  }
}
