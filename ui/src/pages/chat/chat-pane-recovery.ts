import type { GatewaySessionRow } from "../../api/types.ts";
import { isChatQueuePaused } from "./chat-queue-pause.ts";
import { clearChatQueue, resumeChatQueue } from "./chat-send-actions.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import type { ChatProps } from "./chat-view-frame.ts";

/** Share the session pause between the composer queue controls and the exact Resume action. */
export function createChatPaneRecoveryActions(
  state: ChatPageHost,
  row: GatewaySessionRow | undefined,
  scope: {
    paused: boolean;
    participationBlocked: boolean;
    canResume: boolean;
    connectionGeneration: number;
    agentId: string;
    isCurrentAgent: () => boolean;
  },
): Pick<
  ChatProps,
  | "nativeRecovery"
  | "onQueueRemove"
  | "queuePaused"
  | "onQueueResume"
  | "onQueueClear"
  | "onQueueRetry"
  | "onQueueSteer"
  | "onQueueMove"
  | "onToggleRealtimeTalk"
> {
  const { paused, participationBlocked } = scope;
  const runId = row?.nativeRecoveryHeldRunId;
  const sessionId = row?.sessionId;
  const client = state.client;
  return {
    nativeRecovery:
      row && runId && sessionId && !row.archived
        ? {
            key: JSON.stringify([scope.connectionGeneration, sessionId, runId]),
            resume:
              state.connected && client && scope.canResume && !participationBlocked
                ? {
                    state,
                    client,
                    selectedKey: state.sessionKey,
                    isCurrentAgent: scope.isCurrentAgent,
                    target: {
                      sessionKey: row.key,
                      agentId: row.agentId ?? scope.agentId,
                      sessionId,
                      runId,
                    },
                  }
                : undefined,
          }
        : undefined,
    onToggleRealtimeTalk: () => (paused ? undefined : void state.toggleRealtimeTalk()),
    onQueueRemove: state.removeQueuedMessage,
    queuePaused: isChatQueuePaused(state),
    onQueueResume: paused ? undefined : () => resumeChatQueue(state),
    onQueueClear: () => clearChatQueue(state),
    onQueueRetry: paused ? undefined : (id) => void state.retryQueuedChatMessage(id),
    onQueueSteer:
      participationBlocked || paused ? undefined : (id) => void state.steerQueuedChatMessage(id),
    onQueueMove: participationBlocked ? undefined : state.moveQueuedChatMessage,
  };
}
