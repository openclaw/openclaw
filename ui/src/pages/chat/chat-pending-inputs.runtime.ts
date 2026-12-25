import type {
  ChatInputReceipts,
  ChatPendingInputsPage,
  ChatPendingInputsDismissResult,
} from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { t } from "../../i18n/index.ts";
import { registerChatSessionEnglish } from "../../i18n/locales/en-chat-session.ts";
import { outboxOwnerKey } from "../../lib/chat/outbox-owner-registry.ts";
import { copyToClipboard } from "../../lib/clipboard.ts";
import {
  resolveStoredUiConversationIdentity,
  resolveUiSelectedSessionAgentId,
} from "../../lib/sessions/session-key.ts";
import {
  applyChatPendingInputs,
  clearChatPendingInputs,
  getChatPendingInputs,
  readChatInputRunIds,
  reconcilePendingInputPage,
  reconcileQueuedInputs,
  requestPendingInputPage,
  rotateInputReceipts,
} from "./chat-pending-inputs.ts";
import type {
  ChatPendingInputAction,
  ChatPendingInputView,
  PendingInputRequest,
} from "./chat-pending-inputs.types.ts";
import {
  readDeliveredQueuedChatSendForRun,
  removeDeliveredQueuedChatSendForRun,
} from "./chat-queue.ts";
import { surfaceChatDeliveryFailure } from "./chat-send-support.ts";
import type { ChatState } from "./chat-state-contract.ts";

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
    if (current() && result.text !== null) {
      await copyToClipboard(result.text, current);
    }
    return;
  }
  if (action.kind === "steer") {
    await client.request("chat.steerNow", { ...scope, sessionId, runId: action.runId });
    if (current()) {
      await requestPendingInputPage(state, view.before, "after-steer");
    }
    return;
  }
  if (
    view.page.items.some((input) => input.id === action.inputId && input.endCause === "revoked")
  ) {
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

type ObservedPendingInputs = {
  consumed?: Set<string>;
  cancelledRows?: Map<string, ChatPendingInputsPage["items"][number]>;
  cancelledRuns?: Set<string>;
  settledQueue?: ChatPendingInputView["queuedInputs"];
};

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
    const removed = runId && consumed?.has(runId);
    const row = item.state === "queued" && cancelledRows?.get(item.id);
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
    if (row) {
      items.push(row);
    } else {
      const { id, acceptedAt, message } = item;
      items.push({ id, runId: item.runId, acceptedAt, message, state: "cancelled" });
    }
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

export async function fetchPendingInputPage(
  state: ChatState,
  view: ChatPendingInputView,
  request: PendingInputRequest,
  current: () => boolean,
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
  const observed: ObservedPendingInputs = {};
  request.observeHistory = (displayPage, options, queued) => {
    const { receipts, merge } = options;
    for (const receipt of receipts ?? []) {
      if (!merge && !options.queriedRunIds?.includes(receipt.runId)) {
        continue;
      }
      if (receipt.state === "consumed") {
        (observed.consumed ??= new Set()).add(receipt.runId);
      } else if (receipt.cancelled && request.kind === "navigation") {
        (observed.cancelledRuns ??= new Set()).add(receipt.runId);
      }
    }
    if (request.kind === "navigation") {
      for (const row of displayPage.items) {
        if (row.state === "cancelled") {
          (observed.cancelledRows ??= new Map()).set(row.id, row);
          if (row.runId) {
            (observed.cancelledRuns ??= new Set()).add(row.runId);
          }
        }
      }
    }
    if (merge && !displayPage.items.some((item) => item.queued)) {
      observed.settledQueue = queued;
    }
  };
  while (current()) {
    const queuedAtRequest = view.queuedInputs;
    const inputRunIds = readChatInputRunIds(state);
    const result = await request.client.request<{
      sessionId?: string;
      pendingInputs?: ChatPendingInputsPage;
      inputReceipts?: ChatInputReceipts;
    }>("chat.history", {
      sessionKey: view.sessionKey,
      toolResultMaxChars: 2_000,
      agentId: view.agentId,
      limit: 20,
      ...(inputRunIds.length ? { inputRunIds } : {}),
      ...(request.before === undefined ? {} : { pendingBefore: request.before }),
    });
    if (!current() || result.sessionId !== view.sessionId) {
      return;
    }
    const { pending, receipts } = settlePendingPage(
      observed,
      result.pendingInputs,
      result.inputReceipts,
    );
    const page = reconcilePendingInputPage(state, pending, receipts);
    if (view.queuedInputs === queuedAtRequest || view.queuedInputs === observed.settledQueue) {
      view.queuedInputs = reconcileQueuedInputs(
        state,
        view.queuedInputs,
        page,
        receipts,
        inputRunIds,
      );
      view.queuedCount = page.queuedCount ?? view.queuedCount;
      rotateInputReceipts(state, view, inputRunIds);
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

export async function restoreOwnCancelledInputs(
  state: ChatState,
  ownsRequest: () => boolean,
  sessionKey: string,
  sessionId: ChatState["currentSessionId"],
  agentId: string | undefined,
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
    if (!current()) {
      return;
    }
    if (result.sessionId) {
      state.currentSessionId = result.sessionId;
    }
    clearChatPendingInputs(state);
    applyChatPendingInputs(state, { ...result.pendingInputs, queuedCount: 0 });
    const view = getChatPendingInputs(state);
    if (view) {
      view.ownOnly = true;
    }
  } catch {}
}
