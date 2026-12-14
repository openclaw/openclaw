import { normalizeLowercaseStringOrEmpty } from "../../packages/normalization-core/src/string-coerce.js";
import { callAgentToolGatewayRequest } from "../agents/tools/in-process-gateway.js";
import {
  formatSessionToolAccessDenial,
  resolveSessionToolAccess,
} from "../agents/tools/sessions-access.js";
import { resolveSessionReadToolContext } from "../agents/tools/sessions-helpers.js";
import { sessionEntryMatchesScopedAccess } from "../config/sessions/session-entry-view.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import type {
  createSessionVisibilityGuard,
  createSessionHistoryVisibilityGuard,
} from "./session-visibility.js";

export async function createSessionHistoryVisibilityGuardRuntime(
  params: Parameters<typeof createSessionHistoryVisibilityGuard>[0],
  createGuard: typeof createSessionVisibilityGuard,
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
  const guard = await createGuard({ ...policy, callGateway: callAgentToolGatewayRequest });
  return {
    check: guard.check,
    checkRow: async (row) => {
      const targetAgentId =
        normalizeLowercaseStringOrEmpty(row.agentId) ||
        resolveAgentIdFromSessionKey(row.key, params.requesterAgentId);
      const access = await resolveSessionToolAccess({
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
