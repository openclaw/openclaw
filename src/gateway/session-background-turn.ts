import {
  getSubagentRunByRunId,
  registerSubagentRun,
} from "../agents/subagents/registry/subagent-registry.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { matchesPersistedClientRunId } from "../config/sessions/terminal-status.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getAgentRunContext, listLiveAgentRunIds } from "../infra/agent-run-registry.js";
import { readRunWorkflowSkill } from "../skills/runtime/run-usage.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import { resolveSessionStoreKey } from "./session-store-key.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";

export type BackgroundTurn = {
  runId: string;
  skillName: string;
  sessionKey: string;
};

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

export async function registerBackgroundTurn(params: {
  turn: BackgroundTurn;
  cfg: OpenClawConfig;
  foregroundSessionKey: string;
  foregroundAgentId?: string;
  resolveGatewayContext?: GatewayContextResolver;
}): Promise<void> {
  const { turn } = params;
  const child = await loadGatewaySessionEntryReadOnlyInWorker({
    cfg: params.cfg,
    key: turn.sessionKey,
  });
  await registerSubagentRun({
    runId: turn.runId,
    childSessionKey: turn.sessionKey,
    childAgentId: child.agentId,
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
  const linked = await patchSessionEntryCore(
    { agentId: child.agentId, sessionKey: turn.sessionKey, storePath: child.storePath },
    (entry) => ({
      spawnedBy: params.foregroundSessionKey,
      backgroundTurn: {
        runId: turn.runId,
        ...(entry.lastRunId && matchesPersistedClientRunId(entry.lastRunId, turn.runId)
          ? { endedAt: entry.endedAt }
          : {}),
      },
    }),
    { preserveActivity: true },
  );
  if (!linked) {
    throw new Error("The original chat is no longer available. Refresh your chats.");
  }
}
