import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import { requestChatAbort } from "./chat-abort-request.ts";
import { retryChatHistoryRead } from "./chat-history-retry.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { readLiveAgentEvent } from "./chat-live-events.runtime.ts";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import { readChatSessionActionAccess } from "./chat-session-action-access.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import type { ToolStreamHost } from "./tool-stream-contract.ts";
import { resetToolStream } from "./tool-stream-state.ts";
import { handleAgentEvent } from "./tool-stream.ts";

export function observeMovedTurn(
  context: ApplicationContext,
  state: ChatPageHost,
  source: NonNullable<GatewaySessionRow["forkSource"]>,
  runId: string,
  agentId: string,
  current: () => boolean,
  parent: () => GatewaySessionRow | null,
) {
  const { sessionKey, sessionId } = source;
  const client = state.client;
  let dispose: (() => void) | undefined;
  let retryHistory: (() => void) | undefined;
  let retrySubscription: (() => void) | undefined;
  let clearSubscriptionError: (() => void) | undefined;
  const active = () => {
    const row = current() && parent();
    return row &&
      row.sessionId === sessionId &&
      areUiSessionKeysEquivalent(row.key, sessionKey) &&
      isSessionRunStateActive(row) &&
      (!row.activeRunIds || row.activeRunIds.includes(runId))
      ? row
      : undefined;
  };
  const canStop = (session: GatewaySessionRow) =>
    readChatSessionActionAccess(context.gateway.snapshot, true, {
      session,
      runId,
      sessionAbortable: true,
    }).abort.allowed;
  const abort = async () => {
    const row = active();
    if (!client || !row || !canStop(row)) {
      return;
    }
    const result = await requestChatAbort(client, {
      sessionKey,
      agentId,
      runId,
      sessionAbortable: true,
    });
    if (!result.ok && active()) {
      state.setRecoverableChatError(formatUiError(result.error), result.error);
    }
  };
  const stopAction = () => void abort();
  const stop = () => {
    dispose?.();
    dispose = undefined;
    retryHistory = undefined;
    retrySubscription = undefined;
    clearSubscriptionError?.();
    clearSubscriptionError = undefined;
    if (state.backgroundWorkflow?.runId === runId) {
      state.backgroundWorkflow = undefined;
    }
  };
  const refresh = () => {
    const row = active();
    if (!client || !row) {
      stop();
      return;
    }
    if (dispose) {
      (retrySubscription ?? retryHistory)?.();
      const workflow = state.backgroundWorkflow;
      const action = canStop(row) ? stopAction : undefined;
      if (workflow?.runId === runId && workflow.stop !== action) {
        state.backgroundWorkflow = { ...workflow, stop: action };
      }
      return;
    }
    const controller = new AbortController();
    const host: ToolStreamHost = {
      sessionKey,
      sessions: state.sessions,
      agentsList: state.agentsList,
      hello: state.hello,
      chatRunId: runId,
      chatStream: null,
      chatStreamStartedAt: row.startedAt ?? Date.now(),
      chatStreamSegments: [],
      toolStreamById: new Map(),
      toolStreamOrder: [],
      chatToolMessages: [],
    };
    const publish = () => {
      const session = active();
      if (session && !controller.signal.aborted) {
        state.backgroundWorkflow = {
          runId,
          startedAt: host.chatStreamStartedAt ?? session.startedAt ?? Date.now(),
          tools: host.chatToolMessages,
          outputTokens: host.chatRunUsageById?.get(runId)?.outputTokens,
          stop: canStop(session) ? stopAction : undefined,
        };
      }
    };
    const unsubscribe = chatRunPresentation(host).subscribe(publish);
    let pendingHistory: AbortController | undefined;
    const loadHistory = () => {
      pendingHistory?.abort();
      const request = new AbortController();
      pendingHistory = request;
      retryHistory = undefined;
      void retryChatHistoryRead({
        method: "chat.history",
        controller: request,
        signal: controller.signal,
        isCurrent: () => Boolean(active()),
        request: (signal) =>
          client.request<ChatHistoryResult>(
            "chat.history",
            { sessionKey, agentId, limit: 1 },
            { signal },
          ),
      })
        .then((history) => {
          const run = history.inFlightRun;
          if (
            !active() ||
            request.signal.aborted ||
            controller.signal.aborted ||
            history.sessionId !== sessionId ||
            run?.runId !== runId
          ) {
            return;
          }
          host.chatStreamStartedAt = run.startedAt ?? host.chatStreamStartedAt;
          for (const event of run.events ?? []) {
            if (event.runId === runId) {
              handleAgentEvent(host, event, "history");
            }
          }
          publish();
        })
        .catch(() => {
          if (request === pendingHistory && !controller.signal.aborted && active()) {
            retryHistory = loadHistory;
          }
        });
    };
    const subscribe = async () => {
      retrySubscription = undefined;
      try {
        const handle = await context.sessions.subscribeMessages(sessionKey, {
          agentId,
          signal: controller.signal,
        });
        if (!controller.signal.aborted) {
          clearSubscriptionError?.();
          clearSubscriptionError = undefined;
        }
        return handle;
      } catch (error) {
        if (!controller.signal.aborted && active()) {
          clearSubscriptionError ??= state.setRecoverableChatError(formatUiError(error), error);
          retrySubscription = () => {
            subscription = subscribe();
          };
        }
        return undefined;
      } finally {
        if (!controller.signal.aborted && active()) {
          loadHistory();
        }
      }
    };
    let subscription = subscribe();
    const off = context.gateway.subscribeEvents((event) => {
      const payload = readLiveAgentEvent(event);
      if (
        payload?.runId === runId &&
        payload.sessionKey &&
        areUiSessionKeysEquivalent(payload.sessionKey, sessionKey) &&
        active()
      ) {
        handleAgentEvent(host, payload);
      }
    });
    dispose = () => {
      controller.abort();
      off();
      unsubscribe();
      resetToolStream(host);
      void subscription
        .then((key) => key && context.sessions.unsubscribeMessages(key))
        .catch(() => undefined);
    };
    publish();
  };
  refresh();
  return { refresh, stop };
}
