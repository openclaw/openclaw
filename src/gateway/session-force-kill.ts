import { captureExecRequestCancellation } from "../agents/bash-process-control.js";
import { abortControlledSubagents } from "../agents/subagents/cancel-descendants.js";
import {
  holdWaitingSubagentResults,
  isUndeliveredSubagentResult,
  listUndeliveredSubagentResults,
} from "../agents/subagents/registry/subagent-control-drop-results.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { resolveControllerSessionKey } from "../agents/subagents/registry/subagent-registry-read-topology.js";
import type { SubagentRunRecord } from "../agents/subagents/registry/subagent-registry.types.js";
import { markSubagentsStopping } from "../agents/subagents/registry/subagent-stop-mark.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeAgentId } from "../routing/session-key.js";
import {
  captureSessionControllerStopCandidates,
  stopSession,
} from "../sessions/session-controller.stop.js";
import { isDashboardSessionKey } from "../sessions/session-key-utils.js";
import { resolveSessionStoreKey } from "./session-store-key.js";

const log = createSubsystemLogger("gateway/force-kill");

export type SessionForceKillResult =
  | { found: false; sessionKey: string }
  | {
      found: true;
      sessionKey: string;
      subagentsStopped: number;
      turnsAborted: number;
      queuedCancelled: number;
      resultsHeld: number;
      failures: string[];
    };

function collectSubagentTree(sessionKey: string) {
  const keys = new Set([sessionKey]);
  const runs = new Set<SubagentRunRecord>();
  for (let grew = true; grew;) {
    grew = false;
    for (const entry of subagentRuns.values()) {
      if (
        !runs.has(entry) &&
        keys.has(resolveControllerSessionKey(entry)) &&
        !isDashboardSessionKey(entry.childSessionKey)
      ) {
        runs.add(entry);
        keys.add(entry.childSessionKey);
        grew = true;
      }
    }
  }
  const live = [...runs].filter((entry) => entry.execution.status !== "terminal");
  return {
    runs,
    live,
    liveKeys: new Set([sessionKey, ...live.map((entry) => entry.childSessionKey)]),
    roots: [...runs].filter((entry) => resolveControllerSessionKey(entry) === sessionKey),
  };
}

export function forceKillSession(params: {
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId?: string;
}): SessionForceKillResult {
  const agentId = params.agentId ? normalizeAgentId(params.agentId) : undefined;
  const sessionKey = resolveSessionStoreKey({
    cfg: params.cfg,
    sessionKey: params.sessionKey,
    storeAgentId: agentId,
  });
  const tree = collectSubagentTree(sessionKey);
  const candidates = captureSessionControllerStopCandidates().filter(
    (candidate) =>
      [...tree.liveKeys].some((key) => candidate.aliases.has(key)) &&
      !(
        candidate.aliases.has(sessionKey) &&
        agentId &&
        candidate.agentId &&
        normalizeAgentId(candidate.agentId) !== agentId
      ),
  );
  if (
    tree.live.length === 0 &&
    candidates.length === 0 &&
    ![...tree.runs].some(isUndeliveredSubagentResult)
  ) {
    return { found: false, sessionKey };
  }

  log.warn(`force-kill: ending session ${sessionKey} without waiting for it`);
  const failures: string[] = [];
  const mark = markSubagentsStopping(tree.roots, {
    includeInteractive: "root",
    rootSessionKey: sessionKey,
  });
  mark.accept();
  const held = holdWaitingSubagentResults({
    mark,
    dropErrors: new Map(),
    unstoppable: new Set(),
  });
  const resultsHeld = listUndeliveredSubagentResults(mark).length;

  for (const key of tree.liveKeys) {
    try {
      captureExecRequestCancellation({
        sessionKey: key,
        ...(key === sessionKey && agentId ? { agentId } : {}),
      }).cancel();
    } catch (error) {
      failures.push(formatErrorMessage(error));
    }
  }

  let turnsAborted = 0;
  let queuedCancelled = 0;
  for (const candidate of candidates) {
    try {
      const stopped = stopSession({
        source: "force-kill",
        capture: candidate.capture,
        onError: (_target, error) => {
          failures.push(formatErrorMessage(error));
          return "continue";
        },
      });
      void stopped.completed.catch((error: unknown) => {
        log.warn(`force-kill cancellation failed for ${sessionKey}: ${formatErrorMessage(error)}`);
      });
      turnsAborted += stopped.activeCancelled;
      queuedCancelled += stopped.queuedCancelled;
    } catch (error) {
      failures.push(formatErrorMessage(error));
    }
  }

  const rootOperation = candidates
    .filter((candidate) => candidate.aliases.has(sessionKey))
    .flatMap((candidate) => candidate.capture.operations)
    .find((operation) => operation.key === sessionKey);
  const sessionId = rootOperation?.sessionId;
  void reap({ cfg: params.cfg, sessionKey, agentId, sessionId, mark, held });

  return {
    found: true,
    sessionKey,
    subagentsStopped: tree.live.length,
    turnsAborted,
    queuedCancelled,
    resultsHeld,
    failures,
  };
}

async function reap(params: {
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId?: string;
  sessionId?: string;
  mark: ReturnType<typeof markSubagentsStopping>;
  held: ReturnType<typeof holdWaitingSubagentResults>;
}) {
  const startedAt = Date.now();
  try {
    try {
      await params.held.drop();
      params.held.release();
    } catch (error) {
      log.warn(
        `force-kill could not drop held subagent results for ${params.sessionKey}; they stay held until restart: ${formatErrorMessage(error)}`,
      );
    }
    await abortControlledSubagents({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      agentId: params.agentId,
      sessionId: params.sessionId,
      stopSource: "client-session",
    });
    log.info(`force-kill cleanup for ${params.sessionKey} finished in ${Date.now() - startedAt}ms`);
  } catch (error) {
    log.warn(
      `force-kill cleanup for ${params.sessionKey} is incomplete: ${formatErrorMessage(error)}`,
    );
  } finally {
    params.mark.lift();
  }
}
