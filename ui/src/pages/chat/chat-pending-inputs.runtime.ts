import type {
  ChatInputReceipts,
  ChatPendingInputsPage,
  ChatPendingInputsDismissResult,
  ChatSteerNowResult,
} from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { t } from "../../i18n/index.ts";
import { registerChatMessageMetadataEnglish } from "../../i18n/locales/en-chat-message-metadata.ts";
import { registerChatSessionEnglish } from "../../i18n/locales/en-chat-session.ts";
import { outboxOwnerKey } from "../../lib/chat/outbox-owner-registry.ts";
import { writeClipboardText } from "../../lib/clipboard.ts";
import {
  resolveStoredUiConversationIdentity,
  resolveUiSelectedSessionAgentId,
} from "../../lib/sessions/session-key.ts";
import { showToast } from "../../lib/toast.ts";
import type { ChatHistoryResult, ChatHistoryDeltaResult } from "./chat-history-snapshot.ts";
import {
  cancelledInputFromReceipt,
  isReceiptOnlyCancellation,
} from "./chat-pending-input-display.ts";
import {
  applyChatPendingInputs,
  clearChatPendingInputs,
  confirmedInputReceipts,
  createPendingInputView,
  publishPendingInputs,
  getChatPendingInputs,
  isRevokedUserInput,
  readChatInputRunIds,
  reconcilePendingInputPage,
  reconcileQueuedInputs,
  recordPendingInputUpdate,
  requestPendingInputPage,
  setQueuedInputs,
  setSteerFeedback,
} from "./chat-pending-inputs.ts";
import type {
  ChatPendingInputAction,
  ChatPendingInputView,
  CommitOwnInputs,
  PendingInputHistory,
  PendingInputRequest,
} from "./chat-pending-inputs.types.ts";
import {
  readDeliveredQueuedChatSendForRun,
  removeDeliveredQueuedChatSendForRun,
} from "./chat-queue.ts";
import { surfaceChatDeliveryFailure } from "./chat-send-support.ts";
import type { ChatState } from "./chat-state-contract.ts";

registerChatMessageMetadataEnglish();
registerChatSessionEnglish();

export async function executePendingInputAction(
  {
    state,
    view,
    client,
    sessionId,
    current,
    connectionIsCurrent,
  }: {
    state: ChatState;
    view: ChatPendingInputView;
    client: GatewayBrowserClient;
    sessionId: string;
    current: () => boolean;
    connectionIsCurrent: () => boolean;
  },
  action: ChatPendingInputAction,
): Promise<void> {
  const scope = { sessionKey: view.sessionKey, agentId: view.agentId };
  if (action.kind === "copy") {
    const result = await client.request<{ text: string | null }>("chat.pendingInputs.own", {
      ...scope,
      inputId: action.inputId,
    });
    if (!current()) {
      return;
    }
    if (result.text === null) {
      showToast({ severity: "error", message: t("chat.messages.replyOriginalUnavailable") });
    } else if (result.text === "") {
      showToast({ severity: "info", message: t("chat.pendingInputs.untitledInput") });
    } else if (!(await writeClipboardText(result.text, current)) && current()) {
      showToast({ severity: "error", message: t("common.copyFailed") });
    }
    return;
  }
  if (action.kind === "steer") {
    const { status } = await client.request<ChatSteerNowResult>("chat.steerNow", {
      ...scope,
      sessionId,
      runId: action.runId,
    });
    if (current()) {
      if (status === "blocked" || status === "unavailable") {
        setSteerFeedback(view, action.runId, t("chat.pendingInputs.steerQueued"));
      }
      await requestPendingInputPage(state, view.before, "after-steer");
    }
    return;
  }
  if (view.page.items.some((input) => input.id === action.inputId && isRevokedUserInput(input))) {
    const result = await client.request<{ pendingInputs: ChatPendingInputsPage }>(
      "chat.pendingInputs.own",
      { ...scope, inputIds: [action.inputId] },
    );
    if (current()) {
      view.dismissed = new Set([...(view.dismissed ?? []), action.inputId]);
      view.page = {
        ...view.page,
        items: view.page.items.filter((input) => input.id !== action.inputId),
      };
      if (view.ownOnly) {
        view.page = result.pendingInputs;
      }
    }
    return;
  }
  // The RPC keeps the live route; cleanup keeps its captured durable address across navigation.
  const storedScope = resolveStoredUiConversationIdentity(state, scope.sessionKey, scope.agentId);
  const ownerKey = outboxOwnerKey(state);
  const result = await client.request<ChatPendingInputsDismissResult>(
    "chat.pendingInputs.dismiss",
    { ...scope, sessionId, inputIds: [action.inputId] },
  );
  if (connectionIsCurrent() && outboxOwnerKey(state) === ownerKey) {
    for (const runId of result.runIds) {
      const copy = readDeliveredQueuedChatSendForRun(state, runId, storedScope);
      const outcome =
        copy === "storage-failed"
          ? copy
          : copy && (!copy.sessionId || copy.sessionId === sessionId)
            ? removeDeliveredQueuedChatSendForRun(state, runId, storedScope)
            : "retired";
      if (outcome === "storage-failed") {
        surfaceChatDeliveryFailure(
          state,
          storedScope.sessionKey,
          storedScope.agentId,
          t("chat.pendingInputs.dismissStorageFailed"),
          { routingSessionKey: scope.sessionKey },
        );
      }
    }
  }
  if (current()) {
    view.dismissed = new Set([
      ...(view.dismissed ?? []),
      ...result.dismissedIds,
      ...result.missingIds,
    ]);
    void requestPendingInputPage(state, view.before, "refresh");
  }
}

function awaitsCancellationRow(item: ChatPendingInputsPage["items"][number]) {
  return item.state === "queued" || isReceiptOnlyCancellation(item);
}

export function preparePartialInputs<Response extends ChatHistoryResult | ChatHistoryDeltaResult>(
  state: ChatState,
  {
    view,
    request,
    issued,
    current: sameSelection,
  }: {
    current: () => boolean;
    view: ChatPendingInputView | undefined;
    request: PendingInputRequest | undefined;
    issued: (input?: ChatPendingInputView["queuedInputs"][number]) => boolean;
  },
  result: Response,
  ids: readonly string[],
) {
  const owned = () => view === getChatPendingInputs(state) && !view?.ownOnly;
  const confirmed = owned() ? confirmedInputReceipts(result.inputReceipts, ids) : undefined;
  const receipts = confirmed?.filter((input) => input.state === "consumed");
  return {
    get response() {
      return {
        ...result,
        pendingInputs: undefined,
        inputReceipts: receipts,
        stateRevision: result.stateRevision && {
          ...result.stateRevision,
          pendingInputs: undefined,
        },
      };
    },
    apply(this: void, commit?: "foreground" | "recovered") {
      if (!owned()) {
        return;
      }
      const current = issued();
      let page = result.pendingInputs;
      if (page) {
        const observed = observePendingInputs({ receipts: confirmed });
        observeRevokedInputs(view, observed);
        page = settlePendingPage(observed, page, undefined).pending;
      }
      const reader = current ? view?.request : undefined;
      const settleHeld = reader || (!current && sameSelection());
      const additions = current && (reader?.kind !== "refresh" || reader === request);
      const retained = (key: "id" | "runId", value: string) => {
        if (current || !view) {
          return false;
        }
        const chip = view.queuedInputs.find((item) => item[key] === value);
        return chip
          ? chip.queued && issued(chip)
          : view.page.items.some(
              (item) =>
                awaitsCancellationRow(item) && !item.queued && item[key] === value && issued(item),
            );
      };
      const pending = (
        key: "id" | "runId",
        value: string,
        includeQueue = view?.before === undefined,
      ) =>
        view?.page.items.some((row) => awaitsCancellationRow(row) && row[key] === value) ||
        (includeQueue && view?.queuedInputs.some((row) => row[key] === value));
      const accepted = page?.items.filter((input) =>
        input.queued
          ? additions
          : input.state === "cancelled" &&
            ((input.runId && ids.includes(input.runId)) ||
              (settleHeld ? pending("id", input.id, true) : retained("id", input.id))),
      );
      if (
        view &&
        (!reader || reader.kind === "discovery") &&
        (commit || current) &&
        ((commit === "foreground" && view.before !== undefined) ||
          result.pendingInputs?.items.some(
            (row) => row.state === "cancelled" && pending("id", row.id),
          ) ||
          confirmed?.some(
            (receipt) => receipt.state === "pending" && pending("runId", receipt.runId),
          ))
      ) {
        void requestPendingInputPage(
          state,
          view.before,
          "refresh",
          current && sameSelection() ? { page, receipts: confirmed } : undefined,
        );
      }
      if (accepted?.length || confirmed?.length) {
        reconcilePendingInputPage(
          state,
          accepted?.length ? { items: accepted, total: accepted.length } : undefined,
          confirmed,
        );
      }
      const items = settleHeld
        ? accepted
        : accepted?.filter((row) => row.queued || retained("id", row.id));
      mergePendingInputs(
        state,
        view,
        page && items?.length
          ? { ...(additions ? page : { total: items.length }), items }
          : undefined,
        settleHeld
          ? confirmed
          : current
            ? receipts
            : confirmed?.filter(
                (input) => input.state === "consumed" || retained("runId", input.runId),
              ),
      );
    },
  };
}

function mergePendingInputs(
  state: ChatState,
  view: ChatPendingInputView | undefined,
  page: ChatPendingInputsPage | undefined,
  receipts?: ChatInputReceipts,
) {
  if (!page && !receipts?.length) {
    return;
  }
  const displayPage = page ?? { items: [], total: 0 };
  const previous = view?.queuedInputs ?? [];
  const queuedInputs = reconcileQueuedInputs(
    state,
    previous,
    displayPage,
    receipts,
    undefined,
    "delta",
  );
  const unchanged = !page && queuedInputs.length === previous.length;
  const selected = view?.page;
  if (view && receipts?.length) {
    const items = view.page.items.filter(
      (row) =>
        row.endCause !== "revoked" ||
        !receipts.some((receipt) => receipt.state === "consumed" && receipt.runId === row.runId),
    );
    if (items.length !== view.page.items.length) {
      view.page = { ...view.page, items };
    }
  }
  if (view?.request?.observeHistory) {
    view.request.observeHistory(
      displayPage,
      { receipts, merge: true },
      unchanged ? previous : queuedInputs,
    );
  } else if (view) {
    settleSelectedCancellations(view, observePendingInputs({ page, receipts }));
  }
  if (unchanged && view?.page === selected) {
    return;
  }
  if (view && !unchanged) {
    view.queuedCount = Math.max(
      queuedInputs.length,
      page?.queuedCount ?? view.queuedCount - view.queuedInputs.length + queuedInputs.length,
    );
    view.queueBefore = page?.nextBefore ?? view.queueBefore;
    setQueuedInputs(view, queuedInputs, page, "delta");
  }
  publishPendingInputs(state, view ?? createPendingInputView(state, displayPage, queuedInputs));
}

type ObservedPendingInputs = {
  consumed?: Set<string>;
  cancelledRows?: Map<string, ChatPendingInputsPage["items"][number]>;
  cancelledRuns?: Set<string>;
};

function observePendingInputs(
  { page, receipts }: PendingInputHistory,
  observed: ObservedPendingInputs = {},
  queriedRunIds?: readonly string[],
) {
  for (const receipt of receipts ?? []) {
    if (queriedRunIds && !queriedRunIds.includes(receipt.runId)) {
      continue;
    }
    if (receipt.state === "consumed") {
      (observed.consumed ??= new Set()).add(receipt.runId);
    } else if (receipt.cancelled) {
      (observed.cancelledRuns ??= new Set()).add(receipt.runId);
    }
  }
  for (const row of page?.items ?? []) {
    if (row.state === "cancelled") {
      if (!isReceiptOnlyCancellation(row)) {
        (observed.cancelledRows ??= new Map()).set(row.id, row);
      }
      if (row.runId) {
        (observed.cancelledRuns ??= new Set()).add(row.runId);
      }
    }
  }
  return observed;
}

function settlePendingPage(
  { consumed, cancelledRows, cancelledRuns }: ObservedPendingInputs,
  pending: ChatPendingInputsPage | undefined,
  receipts: ChatInputReceipts | undefined,
) {
  if (!pending || (!consumed && !cancelledRows && !cancelledRuns)) {
    return { pending, receipts };
  }
  const staleRuns = new Set<string>();
  let staleWithoutRun = 0;
  const items: ChatPendingInputsPage["items"] = [];
  for (const item of pending.items) {
    const runId = item.state === "queued" && item.runId;
    const removed =
      item.runId &&
      (awaitsCancellationRow(item) || item.endCause === "revoked") &&
      consumed?.has(item.runId);
    const row = awaitsCancellationRow(item) && cancelledRows?.get(item.id);
    if (!removed && !row && !(runId && cancelledRuns?.has(runId))) {
      items.push(item);
      continue;
    }
    if (item.queued) {
      if (item.runId) {
        staleRuns.add(item.runId);
      } else {
        staleWithoutRun++;
      }
    }
    if (removed) {
      continue;
    }
    items.push(row || cancelledInputFromReceipt(item));
  }
  const confirmed = cancelledRuns
    ? receipts?.map<ChatInputReceipts[number]>((receipt) => {
        if (receipt.state !== "pending" || !receipt.queued || !cancelledRuns.has(receipt.runId)) {
          return receipt;
        }
        staleRuns.add(receipt.runId);
        return { runId: receipt.runId, state: "pending", cancelled: true };
      })
    : receipts;
  const removed = pending.items.length - items.length;
  const count = pending.queuedCount;
  return {
    pending: {
      ...pending,
      items,
      total: pending.total - removed,
      queuedCount:
        count === undefined ? count : Math.max(0, count - staleRuns.size - staleWithoutRun),
    },
    receipts: confirmed,
  };
}

function settleSelectedCancellations(
  view: ChatPendingInputView,
  { cancelledRows, cancelledRuns }: ObservedPendingInputs,
) {
  if (!cancelledRows && !cancelledRuns) {
    return;
  }
  const { pending } = settlePendingPage({ cancelledRows, cancelledRuns }, view.page, undefined);
  if (pending && pending.items.some((item, index) => item !== view.page.items[index])) {
    view.page = pending;
  }
}

function settleCancelledChips(
  view: ChatPendingInputView,
  { cancelledRows, cancelledRuns }: ObservedPendingInputs,
) {
  const kept = view.queuedInputs.filter(
    (item) => !cancelledRows?.has(item.id) && !(item.runId && cancelledRuns?.has(item.runId)),
  );
  const removed = view.queuedInputs.length - kept.length;
  if (removed) {
    setQueuedInputs(view, kept);
    view.queuedCount = Math.max(kept.length, view.queuedCount - removed);
  }
}

function observeRevokedInputs(
  view: ChatPendingInputView | undefined,
  observed: ObservedPendingInputs,
) {
  const items =
    view?.page.items.filter((row) => isRevokedUserInput(row) && !view.dismissed?.has(row.id)) ?? [];
  if (items.length) {
    observePendingInputs({ page: { items, total: items.length } }, observed);
  }
  return items;
}

export function preparePendingInputPage(
  state: ChatState,
  view: ChatPendingInputView,
  { page, receipts }: PendingInputHistory,
  inputRunIds: readonly string[],
  request?: PendingInputRequest,
  observed: ObservedPendingInputs = {},
) {
  const revoked = observeRevokedInputs(view, observed);
  const confirmed = confirmedInputReceipts(receipts, inputRunIds);
  if (!page || revoked.length || view.ownCancellationRuns) {
    observePendingInputs({ receipts: confirmed }, observed);
  }
  const held = revoked.filter((row) => !row.runId || !observed.consumed?.has(row.runId));
  if (!page) {
    if (request?.kind === "navigation" && request.before !== view.before) {
      view.page = { items: held, total: view.page.total };
      view.before = request.before;
    }
    if (confirmed?.length) {
      reconcilePendingInputPage(state, undefined, confirmed);
      mergePendingInputs(state, view, undefined, confirmed);
    }
    return undefined;
  }
  const settled = settlePendingPage(observed, page, receipts);
  return {
    page: keepRevokedInputs(settled.pending ?? page, held),
    receipts: settled.receipts,
  };
}

export async function fetchPendingInputPage(
  state: ChatState,
  view: ChatPendingInputView,
  request: PendingInputRequest,
  current: () => boolean,
  history?: PendingInputHistory,
): Promise<void> {
  if (view.ownOnly) {
    const result = await request.client.request<{ pendingInputs: ChatPendingInputsPage }>(
      "chat.pendingInputs.own",
      { sessionKey: view.sessionKey, agentId: view.agentId, before: request.before },
    );
    if (current()) {
      view.page = result.pendingInputs;
      view.before = request.before;
    }
    return;
  }
  const observed = observePendingInputs({ page: view.page });
  let queuedAtRequest = view.queuedInputs;
  request.observeHistory = (displayPage, options, queued) => {
    const { receipts, merge } = options;
    observePendingInputs(
      { page: displayPage, receipts },
      observed,
      merge ? undefined : (options.queriedRunIds ?? []),
    );
    if (current()) {
      settleSelectedCancellations(view, observed);
    }
    if (
      merge &&
      view.queuedInputs === queuedAtRequest &&
      displayPage.items.every((item) => !item.queued || holdsQueuedInput(queuedAtRequest, item))
    ) {
      queuedAtRequest = queued;
    }
  };
  if (history) {
    observePendingInputs(history, observed);
  }
  while (current()) {
    const inputRunIds = readChatInputRunIds(state);
    if (history && request.kind === "refresh") {
      settleSelectedCancellations(view, observed);
      settleCancelledChips(view, observed);
      publishPendingInputs(state, view);
    }
    queuedAtRequest = view.queuedInputs;
    const result = await request.client.request<{
      sessionId?: string;
      pendingInputs?: ChatPendingInputsPage;
      inputReceipts?: ChatInputReceipts;
    }>("chat.history", {
      sessionKey: view.sessionKey,
      toolResultMaxChars: 2_000,
      agentId: view.agentId,
      limit: 20,
      maxBytes: 8 * 1024,
      ...(inputRunIds.length ? { inputRunIds } : {}),
      ...(request.before === undefined ? {} : { pendingBefore: request.before }),
    });
    if (!current() || result.sessionId !== view.sessionId) {
      return;
    }
    const update = preparePendingInputPage(
      state,
      view,
      { page: result.pendingInputs, receipts: result.inputReceipts },
      inputRunIds,
      request,
      observed,
    );
    if (!update) {
      return;
    }
    const { receipts } = update;
    const page = reconcilePendingInputPage(state, update.page, receipts, inputRunIds);
    if (view.queuedInputs === queuedAtRequest) {
      const queuedInputs = reconcileQueuedInputs(
        state,
        view.queuedInputs,
        page,
        receipts,
        inputRunIds,
      );
      setQueuedInputs(view, queuedInputs, page, request.before);
      view.queuedCount = page.queuedCount ?? view.queuedCount;
      recordPendingInputUpdate(state, view, inputRunIds);
      if (request.kind === "discovery" || request.before === undefined) {
        view.queueBefore = page.nextBefore;
      }
      if (request.kind === "refresh" && request.before === undefined) {
        request.accepted = { page, queuedInputs: view.queuedInputs };
      }
    }
    if (request.kind !== "discovery") {
      view.page = page;
      view.before = request.before;
    }
    if (view.queuedInputs.length < view.queuedCount && view.queueBefore !== undefined) {
      request.kind = "discovery";
      request.before = view.queueBefore;
      continue;
    }
    return;
  }
}

function keepRevokedInputs(page: ChatPendingInputsPage, revoked?: ChatPendingInputsPage["items"]) {
  const missing = revoked?.filter((row) => !page.items.some((item) => item.id === row.id));
  return missing?.length ? { ...page, items: [...page.items, ...missing] } : page;
}

function holdsQueuedInput(
  queued: ChatPendingInputView["queuedInputs"],
  row: ChatPendingInputsPage["items"][number],
  cancelled?: ReadonlyMap<string, { id: string }>,
) {
  if (!row.runId) {
    return false;
  }
  const item = queued.find((input) => input.id === row.id || input.runId === row.runId);
  return item
    ? item.id === row.id && item.runId === row.runId
    : cancelled?.get(row.runId)?.id === row.id;
}

function settleOwnRevocations(
  state: ChatState,
  queued: ReadonlyMap<string, { id: string }>,
  page: ChatPendingInputsPage,
) {
  const view = getChatPendingInputs(state);
  if (!view) {
    return;
  }
  const items = page.items.filter(
    (row) =>
      row.state === "cancelled" &&
      row.endCause === "revoked" &&
      !row.queued &&
      !view.dismissed?.has(row.id) &&
      row.runId &&
      queued.get(row.runId)?.id === row.id &&
      holdsQueuedInput(view.queuedInputs, row, view.ownCancellationRuns),
  );
  if (items.length) {
    view.page = keepRevokedInputs(view.page, items);
    mergePendingInputs(
      state,
      view,
      reconcilePendingInputPage(state, { items, total: items.length }),
    );
  }
}

export async function restoreOwnCancelledInputs(
  state: ChatState,
  ownsRequest: () => boolean,
  sessionKey: string,
  sessionId: ChatState["currentSessionId"],
  agentId: string | undefined,
  commit?: CommitOwnInputs,
  candidates?: ReadonlyMap<string, { id: string }>,
): Promise<void> {
  const current = () =>
    ownsRequest() &&
    state.sessionKey === sessionKey &&
    state.currentSessionId === sessionId &&
    resolveUiSelectedSessionAgentId(state) === agentId;
  if (!current() || !state.client) {
    return;
  }
  try {
    const result = await state.client.request<{
      sessionId?: string;
      pendingInputs: ChatPendingInputsPage;
    }>("chat.pendingInputs.own", { sessionKey, agentId });
    if (
      !current() ||
      (sessionId && result.sessionId && result.sessionId !== sessionId) ||
      (commit && result.pendingInputs.items.length === 0)
    ) {
      return;
    }
    const apply = () => {
      if (candidates) {
        if (sessionId && sessionId === result.sessionId) {
          settleOwnRevocations(state, candidates, result.pendingInputs);
        }
        return;
      }
      if (!sessionId && result.sessionId) {
        state.currentSessionId = result.sessionId;
      }
      clearChatPendingInputs(state);
      applyChatPendingInputs(state, { ...result.pendingInputs, queuedCount: 0 });
      const view = getChatPendingInputs(state);
      if (view) {
        view.ownOnly = true;
      }
    };
    if (commit) {
      commit(apply);
    } else {
      apply();
    }
  } catch {}
}
