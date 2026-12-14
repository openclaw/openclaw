import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import {
  readChatThreadMessageIdentity,
  userTurnRunId,
} from "../../lib/chat/history-message-identity.ts";
import { sessionContextReportsForGateway } from "../../lib/session-context-report.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import { retryChatHistoryRead } from "./chat-history-retry.ts";
import {
  isHistoryCursor,
  type ChatHistoryResponse,
  type ChatHistoryResult,
} from "./chat-history-snapshot.ts";
import { readLiveAgentEvent } from "./chat-live-events.runtime.ts";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { persistedSteerTargetRunId } from "./stream-causal-boundary.ts";
import { prunePersistedToolStreamMessages } from "./stream-segment-pruning.ts";
import type { ToolStreamHost } from "./tool-stream-contract.ts";
import { persistedCurrentToolStreamIds } from "./tool-stream-identity.ts";
import { resetToolStream } from "./tool-stream-state.ts";
import { handleAgentEvent } from "./tool-stream.ts";

function readOnlyProjection(message: unknown) {
  const row = asRecord(message);
  if (!row || !readChatThreadMessageIdentity(row)?.id) {
    return message;
  }
  const copy = { ...row };
  delete copy.id;
  delete copy.messageId;
  const metadata = asRecord(row["__openclaw"]);
  if (metadata) {
    const projected = { ...metadata };
    delete projected.id;
    delete projected.seq;
    delete projected.transcriptPosition;
    copy["__openclaw"] = projected;
  }
  return copy;
}

export function observeMovedTurn(
  context: ApplicationContext,
  state: ChatPageHost,
  source: NonNullable<GatewaySessionRow["forkSource"]>,
  movedRunId: string,
  agentId: string,
  currentPane: () => boolean,
  parent: () => GatewaySessionRow | null,
) {
  const { sessionKey, sessionId } = source;
  const client = state.client;
  let stopEvents: (() => void) | undefined;
  let sequence = 0;
  let pending: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let messages: unknown[] = [];
  let opening: Promise<unknown> | undefined;
  let usage: ToolStreamHost["chatRunUsageById"];
  const refreshCost = () => {
    if (currentPane()) {
      sessionContextReportsForGateway(context.gateway).invalidateMatching(
        ({ movedFrom, agentId: agent }) =>
          movedFrom?.runId === movedRunId &&
          movedFrom.sessionId === sessionId &&
          movedFrom.sessionKey === sessionKey &&
          (!agent || agent === agentId),
      );
    }
  };
  const publish = () => {
    if (!currentPane()) {
      return;
    }
    const moved = messages.map(readOnlyProjection);
    const start = Number(asRecord(moved[0])?.timestamp ?? 0);
    state.followedTurn = {
      movedRunId,
      runId: holder.chatRunId,
      toolMessages: holder.chatToolMessages,
      merge(own) {
        const index = own.findIndex((message) => Number(asRecord(message)?.timestamp ?? 0) > start);
        return own.toSpliced(index < 0 ? own.length : index, 0, ...moved);
      },
    };
  };
  const holder: ToolStreamHost = {
    sessionKey,
    agentsList: state.agentsList,
    hello: state.hello,
    chatRunId: null,
    chatStream: null,
    chatStreamStartedAt: null,
    chatStreamSegments: [],
    toolStreamById: new Map(),
    toolStreamOrder: [],
    chatToolMessages: [],
    sessions: state.sessions,
  };
  const stopPresentation = chatRunPresentation(holder).subscribe(() => {
    if (usage !== holder.chatRunUsageById) {
      usage = holder.chatRunUsageById;
      refreshCost();
    }
    if (holder.chatToolMessages !== state.followedTurn?.toolMessages) {
      publish();
    }
  });
  let reading: AbortController | undefined;
  const readPage = async (selector?: { cursor: string } | { offset: number }) => {
    if (!client) {
      return null;
    }
    reading = new AbortController();
    const page = await retryChatHistoryRead({
      method: "chat.history",
      controller: reading,
      isCurrent: currentPane,
      request: (signal) =>
        client.request<ChatHistoryResponse>(
          "chat.history",
          { sessionKey, agentId, limit: 100, ...selector },
          { signal },
        ),
    }).catch(() => null);
    return page && !isHistoryCursor(page) && page.sessionId === sessionId ? page : null;
  };
  const startsTurn = (message: unknown) =>
    asRecord(message)?.role === "user" && !persistedSteerTargetRunId(message);
  const matchesRequest = (message: unknown) =>
    startsTurn(message) && userTurnRunId(message) === movedRunId;
  const findOpening = async (page: ChatHistoryResult, live: boolean, current: () => boolean) => {
    const seen = new Set<string | number>();
    let before = page.olderCursor || page.nextOffset;
    while (before && !seen.has(before) && current()) {
      seen.add(before);
      const older = await readPage(
        typeof before === "string" ? { cursor: before } : { offset: before },
      );
      if (!older || (live && older.inFlightRun && older.inFlightRun.runId !== movedRunId)) {
        break;
      }
      const request = older.messages?.findLast(live ? startsTurn : matchesRequest);
      if (request) {
        return (userTurnRunId(request) ?? movedRunId) === movedRunId ? request : undefined;
      }
      before = older.olderCursor || older.nextOffset;
    }
    return undefined;
  };
  let settled = false;
  const load = async (live = true) => {
    timer = undefined;
    if (!client || !currentPane()) {
      return;
    }
    const current = ++sequence;
    const active = () => current === sequence && currentPane();
    const history = await readPage();
    if (!active() || !history || (live && history.inFlightRun?.runId !== movedRunId)) {
      return;
    }
    const all = history.messages ?? [];
    const start = all.findLastIndex(live ? startsTurn : matchesRequest);
    if (start >= 0 && (userTurnRunId(all[start]) ?? movedRunId) !== movedRunId) {
      return;
    }
    const subscription = stopEvents;
    const request =
      start >= 0
        ? all[start]
        : await (opening ??= findOpening(
            history,
            live,
            () => stopEvents === subscription && currentPane() && (live || active()),
          ));
    if (!active()) {
      return;
    }
    opening = request ? Promise.resolve(request) : undefined;
    messages = request ? [request] : [];
    if (!live) {
      publish();
      return;
    }
    messages.push(
      ...all
        .slice(start + 1)
        .filter(
          (message) =>
            asRecord(message)?.role !== "assistant" || asRecord(message)?.stopReason === "toolUse",
        ),
    );
    holder.chatRunId = movedRunId;
    for (const event of history.inFlightRun?.events ?? []) {
      if (event.runId === movedRunId) {
        handleAgentEvent(holder, event, "history");
      }
    }
    prunePersistedToolStreamMessages(holder, persistedCurrentToolStreamIds(messages, holder));
    publish();
  };
  const read = () => {
    timer ??= setTimeout(() => {
      const request = pending;
      void request?.then(() => {
        if (request === pending) {
          pending = load();
        }
      });
    }, 500);
  };
  const stop = () => {
    sequence += 1;
    reading?.abort();
    reading = undefined;
    pending = undefined;
    opening = undefined;
    stopEvents?.();
    stopEvents = undefined;
    clearTimeout(timer);
    timer = undefined;
    holder.chatRunId = null;
    resetToolStream(holder);
  };
  const refresh = () => {
    const row = parent();
    if (
      !client ||
      !row ||
      row.sessionId !== sessionId ||
      !areUiSessionKeysEquivalent(row.spawnedBy, state.sessionKey) ||
      !areUiSessionKeysEquivalent(row.key, sessionKey)
    ) {
      if (stopEvents || settled) {
        settled = false;
        messages = [];
        stop();
      }
      return;
    }
    if (!isSessionRunStateActive(row) || !row.activeRunIds?.includes(movedRunId)) {
      if (!settled) {
        settled = true;
        if (stopEvents) {
          messages = messages.filter(startsTurn).slice(0, 1);
          stop();
          refreshCost();
        }
        if (!messages.length) {
          void load(false);
        }
      }
      return;
    }
    if (settled) {
      settled = false;
      opening = undefined;
    }
    if (stopEvents) {
      read();
      return;
    }
    const subscription = context.sessions.subscribeMessages(sessionKey, { agentId });
    const unsubscribe = context.gateway.subscribeEvents((event) => {
      const payload = asRecord(event.payload);
      if (
        payload?.runId !== movedRunId ||
        typeof payload.sessionKey !== "string" ||
        !areUiSessionKeysEquivalent(payload.sessionKey, sessionKey)
      ) {
        return;
      }
      handleAgentEvent(holder, readLiveAgentEvent(event));
      read();
    });
    pending = load();
    stopEvents = () => {
      unsubscribe();
      void subscription
        .then((active) => context.sessions.unsubscribeMessages(active))
        .catch(() => undefined);
    };
  };
  refresh();
  return {
    refresh,
    stop() {
      stopPresentation();
      stop();
      state.followedTurn = null;
    },
  };
}
