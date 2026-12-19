import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";

export type GoalWaitInvocationFacts = {
  /** Host-bound session that owns the goal and takes its wake. */
  sessionKey?: string | undefined;
};

export type GoalWaitBinding = Readonly<{
  sessionKey: string;
  agentId: string;
  storePath: string;
  config: OpenClawConfig;
}>;

export function resolveGoalWaitSessionKey(facts: GoalWaitInvocationFacts): string | undefined {
  const sessionKey = facts.sessionKey?.trim();
  return sessionKey ? sessionKey : undefined;
}

export function resolveGoalWaitBinding(
  facts: GoalWaitInvocationFacts & { agentId?: string | undefined; config?: OpenClawConfig },
): GoalWaitBinding | undefined {
  const sessionKey = resolveGoalWaitSessionKey(facts);
  if (!sessionKey) {
    return undefined;
  }
  const config = facts.config ?? {};
  const agentId = normalizeAgentId(parseAgentSessionKey(sessionKey)?.agentId ?? facts.agentId);
  return Object.freeze({
    sessionKey,
    agentId,
    storePath: resolveSessionStorePathCore(config.session?.store, { agentId }),
    config,
  });
}
