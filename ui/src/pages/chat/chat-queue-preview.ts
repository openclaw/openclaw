import type { ChatPendingInputsPage } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { hasOperatorSelfReadAccess } from "../../app/operator-access.ts";
import { findChatSubmissionMessage } from "../../lib/chat/history-message-identity.ts";
import type { GatewayConnectionScope } from "../../lib/gateway-connection-lifecycle.ts";
import { createUiSessionRowMatcher } from "../../lib/sessions/session-key.ts";
import {
  buildPendingInputQueueItems,
  getChatPendingInputs,
  requestPendingInputPage,
} from "./chat-pending-inputs.ts";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import type { ChatQueuePreview, ChatState } from "./chat-state-contract.ts";
import { selectChatInputDisplay } from "./history-merge.ts";
import type { ChatSessionSnapshot } from "./session-message-cache.ts";
import { resolveChatSnapshotKey } from "./session-snapshot-key.ts";

type SavedInputs = ChatPendingInputsPage["items"];
type PreviewHost = Parameters<typeof resolveChatSnapshotKey>[0] & {
  sessionKey: string;
  sessions?: { captureConnectionScope?: () => GatewayConnectionScope | null };
  chatPendingInputs?: object;
  chatQueuePreview?: object;
};

export function openChatQueuePreview(
  host: PreviewHost,
  snapshot: ChatSessionSnapshot,
  opening: object,
): void {
  if (host.chatQueuePreview === opening) {
    host.chatQueuePreview = host.chatPendingInputs ? undefined : createPreview(host, snapshot);
  }
}

function createPreview(
  host: PreviewHost,
  snapshot: ChatSessionSnapshot,
): ChatQueuePreview | undefined {
  const { pendingInputs, sessionInfo } = snapshot.historyState ?? {};
  const { sessionId, displayedLeafEntryId: leaf } = snapshot;
  const connection = host.sessions?.captureConnectionScope?.();
  if (
    !connection ||
    !pendingInputs ||
    pendingInputs.queuedCount === 0 ||
    !sessionInfo ||
    !sessionId
  ) {
    return undefined;
  }
  const { key: sessionKey, agentId } = sessionInfo;
  const snapshotKey = resolveChatSnapshotKey(host, { sessionKey, agentId });
  if (
    sessionInfo.sessionId !== sessionId ||
    sessionInfo.activeLeafEntryId !== leaf ||
    snapshotKey !== resolveChatSnapshotKey(host, { sessionKey: host.sessionKey })
  ) {
    return undefined;
  }

  const isCurrent = (state: ChatState) => {
    const { client, hello, sessions } = state;
    if (
      !state.connected ||
      state.isRouteSessionPending?.() ||
      !hello?.auth ||
      !hasOperatorSelfReadAccess(hello.auth) ||
      client !== connection.client ||
      client.offlineRecoveryRetired ||
      !sessions?.isConnectionScopeCurrent?.(connection) ||
      sessions.state?.resultCached ||
      sessionId !== state.currentSessionId ||
      leaf !== state.chatDisplayedLeafEntryId ||
      snapshotKey !== resolveChatSnapshotKey(state, { sessionKey: state.sessionKey })
    ) {
      return false;
    }
    const matches = createUiSessionRowMatcher(state, state.sessionKey);
    const row = sessions.state?.result?.sessions.find((entry) => matches(entry.key, entry.agentId));
    return (
      row?.sessionId === sessionId &&
      (row.activeLeafEntryId === undefined || row.activeLeafEntryId === leaf) &&
      !sessions.deletionState?.(row.key, row.agentId, row.sessionId)
    );
  };

  const withItems = (items: SavedInputs): ChatQueuePreview | undefined => {
    if (!items.length) {
      return undefined;
    }
    return {
      show(state, { messages, queue: local }, { queuedInputs: inputs }, queue, historyFailed) {
        if (!isCurrent(state)) {
          return;
        }
        const view = getChatPendingInputs(state);
        const known = new Set([
          ...local.map((item) => item.sendRunId),
          ...(view?.page.items ?? []).map((input) => input.runId),
          ...inputs.map((input) => input.runId),
        ]);
        const saved = selectChatInputDisplay(messages, [], items).queuedInputs.filter(
          ({ runId }) =>
            runId && !known.has(runId) && !findChatSubmissionMessage(messages, runId, true),
        );
        inputs.push(...saved);
        const rows = buildPendingInputQueueItems(saved);
        for (const row of rows) {
          row.preview = historyFailed || view?.error ? "unconfirmed" : "updating";
        }
        if (
          rows[0] &&
          view?.error &&
          view.queueBefore !== undefined &&
          view.queuedInputs.length < view.queuedCount
        ) {
          rows[0].retryPreview = () => {
            if (view === getChatPendingInputs(state) && view.error && isCurrent(state)) {
              void requestPendingInputPage(state, view.queueBefore, "discovery");
              chatRunPresentation(state).publish();
            }
          };
        }
        const server = [...queue.filter((item) => item.serverQueued), ...rows].toSorted(
          (left, right) => left.createdAt - right.createdAt,
        );
        queue.splice(0, server.length - rows.length, ...server);
      },
      advance(state, view, page, receipts = []) {
        if (!page) {
          return;
        }
        if (
          (page.queuedCount !== undefined && view.queuedInputs.length >= page.queuedCount) ||
          (page.nextBefore === undefined && page.items.length === page.total)
        ) {
          state.chatQueuePreview = undefined;
          return;
        }
        const ids = new Set(page.items.map((item) => item.id));
        const runs = new Set(
          [
            ...page.items,
            ...receipts.filter((receipt) => receipt.state !== "pending" || !receipt.queued),
          ].map((item) => item.runId),
        );
        state.chatQueuePreview = withItems(
          items.filter((item) => !ids.has(item.id) && !runs.has(item.runId)),
        );
      },
    };
  };
  return withItems(
    pendingInputs.items.filter((item) => item.queued && !item.steerNow && item.state === "queued"),
  );
}
