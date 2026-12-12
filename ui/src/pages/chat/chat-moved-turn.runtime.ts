import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import { isHistoryCursor, type ChatHistoryResponse } from "./chat-history-snapshot.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { prunePersistedToolStreamMessages } from "./stream-segment-pruning.ts";
import type { AgentEventPayload, ToolStreamHost } from "./tool-stream-contract.ts";
import { persistedCurrentToolStreamIds } from "./tool-stream-identity.ts";
import { resetToolStream } from "./tool-stream-state.ts";
import { handleAgentEvent } from "./tool-stream.ts";

export function observeMovedTurn(
  context: ApplicationContext,
  state: ChatPageHost,
  sessionKey: string,
  agentId: string,
  currentPane: () => boolean,
  parent: () => GatewaySessionRow | null,
) {
  const client = state.client;
  let stopEvents: (() => void) | undefined;
  let sequence = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let messages: unknown[] = [];
  let toolMessages: Record<string, unknown>[] = [];
  const publish = () => {
    if (!currentPane()) {
      return;
    }
    const moved = messages;
    const start = Number(asRecord(moved[0])?.timestamp ?? 0);
    state.followedTurn = {
      sessionKey,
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
    get chatToolMessages() {
      return toolMessages;
    },
    set chatToolMessages(next) {
      toolMessages = next;
      publish();
    },
    sessions: state.sessions,
  };
  const load = async () => {
    timer = undefined;
    if (!client || !currentPane()) {
      return;
    }
    const current = ++sequence;
    const history = await client
      .request<ChatHistoryResponse>("chat.history", { sessionKey, agentId, limit: 100 })
      .catch(() => null);
    if (current !== sequence || !currentPane() || !history || isHistoryCursor(history)) {
      return;
    }
    const all = history.messages ?? [];
    const start = all.findLastIndex((message) => asRecord(message)?.role === "user");
    messages = all
      .slice(Math.max(start, 0))
      .filter(
        (message) =>
          asRecord(message)?.role !== "assistant" || asRecord(message)?.stopReason === "toolUse",
      );
    const run = history.inFlightRun;
    holder.chatRunId = run?.runId ?? null;
    for (const event of run?.events ?? []) {
      handleAgentEvent(holder, event, "history");
    }
    if (run) {
      prunePersistedToolStreamMessages(holder, persistedCurrentToolStreamIds(messages, holder));
    } else {
      resetToolStream(holder);
    }
    publish();
  };
  const read = () => {
    timer ??= setTimeout(() => void load(), 500);
  };
  const stop = () => {
    stopEvents?.();
    stopEvents = undefined;
    clearTimeout(timer);
    timer = undefined;
  };
  const refresh = () => {
    const row = parent();
    if (!client || !row || !isSessionRunStateActive(row) || (row.snoozedUntil ?? 0) <= Date.now()) {
      if (stopEvents) {
        stop();
        void load();
      }
      return;
    }
    if (stopEvents) {
      read();
      return;
    }
    const subscription = context.sessions.subscribeMessages(sessionKey, { agentId });
    const unsubscribe = context.gateway.subscribeEvents((event) => {
      const key = asRecord(event.payload)?.sessionKey;
      if (typeof key !== "string" || !areUiSessionKeysEquivalent(key, sessionKey)) {
        return;
      }
      if (event.event === "agent" || event.event === "session.tool") {
        handleAgentEvent(holder, event.payload as AgentEventPayload);
      }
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
