import { callAgentToolGatewayRequest } from "../agents/tools/in-process-gateway.js";
import { resolveSessionReadToolContext } from "../agents/tools/sessions-helpers.js";
import { sessionEntryMatchesSelectedTranscript } from "../config/sessions/session-entry-view.js";
import { createSessionVisibilityDecisionChecker } from "./session-visibility-internal.js";
import {
  createSessionVisibilityGuard,
  type createSessionHistoryVisibilityGuard,
} from "./session-visibility.js";

export async function createSessionHistoryVisibilityGuardRuntime(
  params: Parameters<typeof createSessionHistoryVisibilityGuard>[0],
): ReturnType<typeof createSessionHistoryVisibilityGuard> {
  const context = await resolveSessionReadToolContext({
    config: params.config,
    agentId: params.requesterAgentId,
    agentSessionKey: params.requesterSessionKey,
    sandboxed: params.sandboxed,
  });
  const policy = {
    action: "history" as const,
    defaultAgentId: params.requesterAgentId,
    requesterAgentId: params.requesterAgentId,
    requesterSessionKey: context.effectiveRequesterKey,
    mainSessionKey: context.mainSessionKey,
    visibility: context.sessionVisibility,
    a2aPolicy: context.a2aPolicy,
  };
  const guard = await createSessionVisibilityGuard({
    ...policy,
    callGateway: callAgentToolGatewayRequest,
  });
  if (!context.creatorReads) {
    return guard;
  }
  const creator = createSessionVisibilityDecisionChecker({
    ...policy,
    creatorReads: context.creatorReads,
    allowCurrentAlias: false,
  });
  return {
    ...guard,
    checkRow: async (row) => {
      const access = await guard.checkRow(row);
      if (
        access.allowed ||
        row.archived !== false ||
        !creator.check({ ...row, requesterCreated: true }).allowed
      ) {
        return access;
      }
      const described = await callAgentToolGatewayRequest<{
        session?: {
          key?: string;
          agentId?: string;
          sessionId?: string;
          sharingRole?: string;
          chatType?: string;
        };
      }>({
        method: "sessions.describe",
        params: { key: row.key, agentId: row.agentId },
      }).catch(() => undefined);
      const session = described?.session;
      return session?.key === row.key &&
        session.agentId === row.agentId &&
        sessionEntryMatchesSelectedTranscript(row, session) &&
        session.sharingRole === "owner" &&
        creator.check({ ...row, requesterCreated: true, chatType: session.chatType }).allowed
        ? { allowed: true }
        : access;
    },
  };
}
