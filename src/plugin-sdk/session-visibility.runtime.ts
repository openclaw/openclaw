import { normalizeLowercaseStringOrEmpty } from "../../packages/normalization-core/src/string-coerce.js";
import { getSessionReadInvocationPolicy } from "../agents/session-read-invocation-policy.js";
import { callAgentToolGatewayRequest } from "../agents/tools/in-process-gateway.js";
import {
  formatSessionToolAccessDenial,
  resolveSessionVisibilityAccess,
} from "../agents/tools/sessions-access.js";
import { resolveSessionReadToolContext } from "../agents/tools/sessions-helpers.js";
import { sessionEntryMatchesScopedAccess } from "../config/sessions/session-entry-view.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import type { createSessionHistoryVisibilityGuard } from "./session-visibility.js";

export async function createSessionHistoryVisibilityGuardRuntime(
  params: Parameters<typeof createSessionHistoryVisibilityGuard>[0],
): ReturnType<typeof createSessionHistoryVisibilityGuard> {
  const invocation = getSessionReadInvocationPolicy();
  const sessionReadScopeKey = invocation?.sessionReadScopeKey;
  const context = await resolveSessionReadToolContext({
    config: params.config,
    agentId: params.requesterAgentId,
    agentSessionKey: params.requesterSessionKey,
    sessionReadScopeKey,
    sandboxed: params.sandboxed,
  });
  const policy = {
    action: "history" as const,
    requesterAgentId: params.requesterAgentId,
    requesterSessionKey: context.effectiveRequesterKey,
    sessionReadScopeKey: sessionReadScopeKey ? context.effectiveRequesterKey : undefined,
    sessionReadAgentOnly: invocation?.sessionReadAgentOnly,
    mainSessionKey: context.mainSessionKey,
    visibility: context.sessionVisibility,
    a2aPolicy: context.a2aPolicy,
  };
  return {
    checkRow: async (row) => {
      const targetAgentId =
        normalizeLowercaseStringOrEmpty(row.agentId) ||
        resolveAgentIdFromSessionKey(row.key, params.requesterAgentId);
      const access = await resolveSessionVisibilityAccess({
        ...policy,
        allowCurrentAlias: false,
        targetAgentId,
        targetSessionKey: row.key,
        requesterOwned: false,
        creatorReads: context.creatorReads,
        callGateway: callAgentToolGatewayRequest,
      });
      if (!access.allowed) {
        return {
          allowed: false,
          status: "forbidden",
          error: formatSessionToolAccessDenial(access, {
            action: "history",
            targetSessionKey: row.key,
          }),
        };
      }
      return sessionEntryMatchesScopedAccess(row, access)
        ? { allowed: true }
        : {
            allowed: false,
            status: "forbidden",
            error: "Session is outside the granted transcript scope.",
          };
    },
  };
}
