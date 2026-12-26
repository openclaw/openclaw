import { operatorScopeSatisfied } from "../../../../src/shared/operator-scope-compat.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import {
  type ChatHistoryResponse,
  type ChatHistoryResult,
  historySessionId,
  isHistoryCursor,
} from "./chat-history-snapshot.ts";
import type { InitialChatHistoryReceipt } from "./chat-history-state.ts";
import type { ChatHistorySessions } from "./chat-state-contract.ts";

export type OpeningRecovery = {
  opening: ChatHistoryResult;
  client: GatewayBrowserClient;
  auth: GatewayBrowserClient["auth"];
  authSnapshot: string | undefined;
  initialHistory: InitialChatHistoryReceipt | undefined;
  consumer: { owner: object; isCurrent: () => boolean };
  sessions: ChatHistorySessions | null;
};

export function recoverOpeningMetadata<Response extends ChatHistoryResponse>(
  response: Response,
  { opening, client, auth, authSnapshot, initialHistory, consumer, sessions }: OpeningRecovery,
): Response {
  if (
    !opening.metadata ||
    opening.windowReset ||
    isHistoryCursor(response) ||
    response.windowReset ||
    response.metadata !== undefined ||
    response.stateRevision?.commands !== undefined ||
    initialHistory?.owner !== consumer.owner ||
    initialHistory.observation.owner !== sessions ||
    !initialHistory.isCurrent() ||
    !consumer.isCurrent()
  ) {
    return response;
  }
  const sessionId = historySessionId(opening);
  if (!sessionId || sessionId !== historySessionId(response)) {
    return response;
  }
  const scopes = auth?.scopes ?? [];
  const canReuseCommands =
    auth?.role === "operator" &&
    operatorScopeSatisfied("operator.sessions.read", scopes) &&
    !operatorScopeSatisfied("operator.read", scopes) &&
    client.auth === auth &&
    JSON.stringify([auth.role, auth.scopes, auth.sessionCap, auth.recoveryScope]) === authSnapshot;
  if (
    !canReuseCommands &&
    (opening.metadata.commands !== undefined ||
      opening.metadata.revision !== undefined ||
      opening.stateRevision?.commands !== undefined)
  ) {
    return response;
  }
  return {
    ...response,
    metadata: opening.metadata,
    ...(canReuseCommands && opening.stateRevision?.commands !== undefined
      ? {
          stateRevision: {
            ...response.stateRevision,
            commands: opening.stateRevision.commands,
          },
        }
      : {}),
  };
}
