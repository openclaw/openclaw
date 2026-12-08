import {
  getSubagentRunByRunId,
  registerSubagentRun,
} from "../agents/subagents/registry/subagent-registry.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getAgentRunContext, listLiveAgentRunIds } from "../infra/agent-run-registry.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { readRunWorkflowSkill } from "../skills/runtime/run-usage.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import { resolveSessionStoreKey } from "./session-store-key.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";

const log = createSubsystemLogger("gateway/session-background-turn");

export type BackgroundTurn = {
  runId: string;
  skillName: string;
  sessionKey: string;
};

/**
 * The session's running turn that can move to the background: one using a skill its author
 * declared a workflow. Instruction and reference skills never qualify, and neither does a turn
 * that already reports to another chat, such as one moved before.
 */
export function findBackgroundableTurn(
  cfg: OpenClawConfig,
  requestedKey: string,
): BackgroundTurn | undefined {
  const sessionKey = resolveSessionStoreKey({ cfg, sessionKey: requestedKey });
  for (const runId of listLiveAgentRunIds()) {
    if (getAgentRunContext(runId)?.sessionKey !== sessionKey || getSubagentRunByRunId(runId)) {
      continue;
    }
    const skill = readRunWorkflowSkill(runId);
    if (skill) {
      return { runId, skillName: skill.name, sessionKey };
    }
  }
  return undefined;
}

/**
 * The turn keeps running in its own session, with its own approvals, as a sub-agent of the chat
 * that moved it: that chat lists it, can stop it, and gets its result when it ends.
 */
export async function registerBackgroundTurn(params: {
  turn: BackgroundTurn;
  cfg: OpenClawConfig;
  foregroundSessionKey: string;
  foregroundAgentId?: string;
  resolveGatewayContext?: GatewayContextResolver;
}): Promise<void> {
  const { turn } = params;
  try {
    const childAgentId = resolveAgentIdFromSessionKey(turn.sessionKey);
    const child = await loadGatewaySessionEntryReadOnlyInWorker({
      cfg: params.cfg,
      key: turn.sessionKey,
      agentId: childAgentId,
    });
    await registerSubagentRun({
      runId: turn.runId,
      childSessionKey: turn.sessionKey,
      childAgentId,
      sessionEntry: child.entry,
      requesterSessionKey: params.foregroundSessionKey,
      requesterDisplayKey: params.foregroundSessionKey,
      requesterAgentId: params.foregroundAgentId,
      task: turn.skillName,
      label: turn.skillName,
      cleanup: "keep",
      spawnMode: "session",
      expectsCompletionMessage: true,
      gatewayContextResolver: params.resolveGatewayContext,
    });
    await patchSessionEntryCore(
      { agentId: childAgentId, sessionKey: turn.sessionKey },
      () => ({ spawnedBy: params.foregroundSessionKey }),
      { preserveActivity: true },
    );
  } catch (error) {
    log.warn("Background task was not attached to its new chat", {
      runId: turn.runId,
      error: formatErrorMessage(error),
    });
  }
}
