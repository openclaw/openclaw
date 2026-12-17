import type { WorkboardSessionFacts } from "@openclaw/workboard-contract";
import { resolveSessionAgentIdStrict } from "openclaw/plugin-sdk/agent-scope-runtime";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { createSessionHistoryVisibilityGuard } from "openclaw/plugin-sdk/session-visibility";

export async function resolveSessionsBoardToolReader(
  context: OpenClawPluginToolContext,
): Promise<(row: WorkboardSessionFacts) => Promise<boolean>> {
  const config = context.getRuntimeConfig?.() ?? context.runtimeConfig ?? context.config;
  const requesterSessionKey = context.sessionKey?.trim();
  if (!config || !requesterSessionKey) {
    return async () => false;
  }
  const requesterAgentId = resolveSessionAgentIdStrict({
    config,
    sessionKey: requesterSessionKey,
    agentId: context.agentId,
  });
  const guard = await createSessionHistoryVisibilityGuard({
    config,
    requesterAgentId,
    requesterSessionKey,
    sandboxed: context.sandboxed,
  });
  return async (row) => (await guard.checkRow(row)).allowed;
}
