import { getRuntimeConfig } from "../../../config/config.js";
import {
  GOAL_WAIT_RETENTION_GRACE_MS,
  isGoalWaitEnabled,
} from "../../../config/sessions/goal-wait-config.js";
import { getSessionGoal } from "../../../config/sessions/goals.js";
import { resolveSessionStorePathCore } from "../../../config/sessions/paths.js";
import { hasSessionControllerQueuedWork } from "../../../sessions/session-controller.context.js";
import { isSessionControllerWorkActive } from "../../../sessions/session-controller.lifecycle-observation.js";
import { resolveSubagentChildAgentId } from "./subagent-child-owner-match.js";

const SUBAGENT_GOAL_WAIT_RETRY_MS = 30_000;

export async function resolveSubagentSessionGoalWaitDeadline(params: {
  childSessionKey: string;
  childAgentId?: string;
  expectedSessionId?: string;
  expectedLifecycleRevision?: string;
  now?: number;
}): Promise<number | undefined> {
  const cfg = getRuntimeConfig();
  if (!isGoalWaitEnabled(cfg)) {
    return undefined;
  }
  const agentId = resolveSubagentChildAgentId({
    childSessionKey: params.childSessionKey,
    childAgentId: params.childAgentId,
  });
  if (!agentId) {
    return undefined;
  }
  const now = params.now ?? Date.now();
  const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId });
  const snapshot = await getSessionGoal({
    sessionKey: params.childSessionKey,
    storePath,
    agentId,
    now,
    persist: false,
  });
  if (!snapshot.goal) {
    return undefined;
  }
  if (params.expectedSessionId !== undefined && snapshot.sessionId !== params.expectedSessionId) {
    return undefined;
  }
  if (
    params.expectedLifecycleRevision !== undefined &&
    snapshot.lifecycleRevision !== params.expectedLifecycleRevision
  ) {
    return undefined;
  }
  if (snapshot.goal.status !== "active") {
    return undefined;
  }
  const wait = snapshot.goal.wait;
  if (wait && now < wait.untilMs + GOAL_WAIT_RETENTION_GRACE_MS) {
    return Math.max(wait.untilMs, now + SUBAGENT_GOAL_WAIT_RETRY_MS);
  }
  const identities = [params.childSessionKey, snapshot.sessionId];
  if (
    isSessionControllerWorkActive(storePath, identities, agentId) ||
    hasSessionControllerQueuedWork(storePath, identities, agentId)
  ) {
    return now + SUBAGENT_GOAL_WAIT_RETRY_MS;
  }
  return undefined;
}
