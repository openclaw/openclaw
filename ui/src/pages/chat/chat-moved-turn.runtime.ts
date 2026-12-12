import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { userTurnRunId } from "../../lib/chat/history-message-identity.ts";
import { sessionContextReportsForGateway } from "../../lib/session-context-report.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import {
  isHistoryCursor,
  type ChatHistoryResponse,
  type ChatHistoryResult,
} from "./chat-history-snapshot.ts";
import { readLiveAgentEvent } from "./chat-live-events.runtime.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { persistedSteerTargetRunId } from "./stream-causal-boundary.ts";
import { prunePersistedToolStreamMessages } from "./stream-segment-pruning.ts";
import type { ToolStreamHost } from "./tool-stream-contract.ts";
import { persistedCurrentToolStreamIds } from "./tool-stream-identity.ts";
import { resetToolStream } from "./tool-stream-state.ts";
import { handleAgentEvent } from "./tool-stream.ts";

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
  let timer: ReturnType<typeof setTimeout> | undefined;
  let messages: unknown[] = [];
  let opening: Promise<unknown> | undefined;
  let toolMessages: Record<string, unknown>[] = [];
  let usage: ToolStreamHost["chatRunUsageById"];
  const refreshCost = () => {
    if (currentPane()) {
      sessionContextReportsForGateway(context.gateway).invalidateMovedUsage(
        { sessionKey, sessionId, runId: movedRunId },
        agentId,
      );
    }
  };
  const publish = () => {
    if (!currentPane()) {
      return;
    }
    const moved = messages;
    const start = Number(asRecord(moved[0])?.timestamp ?? 0);
    state.followedTurn = {
      movedRunId,
      runId: holder.chatRunId,
      toolMessages,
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
    get chatRunUsageById() {
      return usage;
    },
    set chatRunUsageById(next) {
      usage = next;
      refreshCost();
    },
    get chatToolMessages() {
      return toolMessages;
    },
    set chatToolMessages(next) {
      toolMessages = next;
      publish();
    },
    sessions: state.sessions,
  };
  const readPage = async (selector?: { cursor: string } | { offset: number }) => {
    const page = await client
      ?.request<ChatHistoryResponse>("chat.history", {
        sessionKey,
        agentId,
        limit: 100,
        ...selector,
      })
      .catch(() => null);
    return page &&
      !isHistoryCursor(page) &&
      page.sessionId === sessionId &&
      (!page.inFlightRun || page.inFlightRun.runId === movedRunId)
      ? page
      : null;
  };
  const startsTurn = (message: unknown) =>
    asRecord(message)?.role === "user" && !persistedSteerTargetRunId(message);
  const findOpening = async (page: ChatHistoryResult) => {
    const subscription = stopEvents;
    const seen = new Set<string | number>();
    let before = page.olderCursor || page.nextOffset;
    while (before && !seen.has(before)) {
      if (!subscription || stopEvents !== subscription || !currentPane()) {
        break;
      }
      seen.add(before);
      const older = await readPage(
        typeof before === "string" ? { cursor: before } : { offset: before },
      );
      if (!older) {
        break;
      }
      const request = older.messages?.findLast(startsTurn);
      if (request) {
        return (userTurnRunId(request) ?? movedRunId) === movedRunId ? request : undefined;
      }
      before = older.olderCursor || older.nextOffset;
    }
    return undefined;
  };
  const load = async () => {
    timer = undefined;
    if (!client || !currentPane()) {
      return;
    }
    const current = ++sequence;
    const history = await readPage();
    if (current !== sequence || !currentPane() || !history?.inFlightRun) {
      return;
    }
    const run = history.inFlightRun;
    const all = history.messages ?? [];
    const start = all.findLastIndex(startsTurn);
    if (start >= 0 && (userTurnRunId(all[start]) ?? movedRunId) !== movedRunId) {
      return;
    }
    const tail = all.slice(Math.max(start, 0));
    if (start >= 0) {
      opening = Promise.resolve(all[start]);
    } else {
      const request = await (opening ??= findOpening(history));
      if (current !== sequence || !currentPane()) {
        return;
      }
      if (request) {
        tail.unshift(request);
      } else {
        opening = undefined;
      }
    }
    messages = tail.filter(
      (message) =>
        asRecord(message)?.role !== "assistant" || asRecord(message)?.stopReason === "toolUse",
    );
    holder.chatRunId = movedRunId;
    for (const event of run.events ?? []) {
      if (event.runId === movedRunId) {
        handleAgentEvent(holder, event, "history");
      }
    }
    prunePersistedToolStreamMessages(holder, persistedCurrentToolStreamIds(messages, holder));
    publish();
  };
  const read = () => {
    timer ??= setTimeout(() => void load(), 500);
  };
  const stop = () => {
    sequence += 1;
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
      !areUiSessionKeysEquivalent(row.key, sessionKey) ||
      !isSessionRunStateActive(row) ||
      !row.activeRunIds?.includes(movedRunId)
    ) {
      if (stopEvents) {
        stop();
        refreshCost();
      }
      return;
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
    void load();
    stopEvents = () => {
      unsubscribe();
      void subscription
        .then((active) => context.sessions.unsubscribeMessages(active))
        .catch(() => undefined);
    };
  };
  refresh();
  return { refresh, stop };
}
