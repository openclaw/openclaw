import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import type { SessionRowObservation } from "../../lib/sessions/session-capability.ts";
import { requestChatAbort } from "./chat-abort-request.ts";
import { retryChatHistoryRead } from "./chat-history-retry.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { createSessionObservationRefresh } from "./chat-pane-state.ts";
import { readChatSessionActionAccess } from "./chat-session-action-access.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { userInput } from "./input-history.ts";

type WatchedSource = {
  observation?: SessionRowObservation;
  request?: string;
  retry?: () => void;
};

type Source = NonNullable<GatewaySessionRow["forkSource"]>;

export function observeMovedTurns(
  context: ApplicationContext,
  state: ChatPageHost,
  source: Source,
  agentId: string,
  current: () => boolean,
  copy: () => GatewaySessionRow | null,
  parent: () => GatewaySessionRow | null,
) {
  const client = state.client!;
  const controller = new AbortController();
  const sessions = context.sessions;
  const sources = new Map<string, WatchedSource>();
  const active = () => !controller.signal.aborted && current();

  const watch = ({ sessionKey, sessionId }: Source) => {
    const entry: WatchedSource = {};
    sources.set(sessionId, entry);
    const owns = () => active() && sources.get(sessionId) === entry;
    if (sessionId !== source.sessionId) {
      const target = { key: sessionKey, agentId };
      const read = createSessionObservationRefresh(
        sessions,
        target,
        client,
        owns,
        () => entry.observation ?? null,
        true,
      );
      entry.observation = sessions.observeRow(
        target,
        () => {
          if (entry.observation && owns()) {
            refresh();
          }
        },
        { onInvalidate: read.refresh },
      );
      entry.retry = read.retryFailedRead;
      read.refresh();
    }
    void retryChatHistoryRead({
      method: "chat.history",
      controller: new AbortController(),
      signal: controller.signal,
      isCurrent: owns,
      request: (signal) =>
        client.request<ChatHistoryResult>(
          "chat.history",
          { sessionKey, agentId, limit: 32, maxChars: 512, toolResultMaxChars: 1 },
          { signal },
        ),
    })
      .then((history) => {
        if (!owns() || history.sessionId !== sessionId) {
          return;
        }
        const request = history.messages?.map(userInput).findLast((item) => item !== undefined);
        if (typeof request === "string") {
          entry.request = request;
          refresh();
        }
      })
      .catch(() => undefined);
    return entry;
  };

  const refresh = () => {
    if (!active()) {
      return;
    }
    const seen = new Set<string>();
    const workflows: NonNullable<ChatPageHost["backgroundWorkflows"]> = [];
    let child = copy();
    while (child?.workflowContinuation && child.forkSource) {
      const link = child.forkSource;
      const { sessionId, sessionKey } = link;
      if (seen.has(sessionId)) {
        break;
      }
      seen.add(sessionId);
      const entry = sources.get(sessionId) ?? watch(link);
      entry.retry?.();
      const read = () =>
        sessionId === source.sessionId
          ? parent()
          : entry.observation?.isCurrent()
            ? entry.observation.row
            : null;
      const row = read();
      if (!row || row.sessionId !== sessionId || row.key !== sessionKey) {
        break;
      }
      const runId = child.movedRunId;
      const canStop = (session: GatewaySessionRow | null) =>
        session?.sessionId === sessionId &&
        session.key === sessionKey &&
        isSessionRunStateActive(session) &&
        runId !== undefined &&
        (!session.activeRunIds || session.activeRunIds.includes(runId)) &&
        readChatSessionActionAccess(context.gateway.snapshot, true, {
          session,
          runId,
          sessionAbortable: true,
        }).abort.allowed;
      const stop = async () => {
        if (!active() || sources.get(sessionId) !== entry || !runId || !canStop(read())) {
          return;
        }
        const result = await requestChatAbort(client, {
          sessionKey,
          agentId,
          runId,
          sessionAbortable: true,
        });
        if (!result.ok && active() && canStop(read())) {
          state.setRecoverableChatError(formatUiError(result.error), result.error);
        }
      };
      workflows.push({
        sessionKey,
        sessionId,
        agentId,
        request: entry.request,
        status: row.status,
        stop: canStop(row) ? stop : undefined,
      });
      child = row;
    }
    for (const [id, entry] of sources) {
      if (!seen.has(id)) {
        sources.delete(id);
        entry.observation?.dispose();
      }
    }
    state.backgroundWorkflows = workflows;
  };
  refresh();
  return {
    refresh,
    stop() {
      controller.abort();
      for (const entry of sources.values()) {
        entry.observation?.dispose();
      }
      state.backgroundWorkflows = undefined;
    },
  };
}
