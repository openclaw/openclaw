import { captureExecRequestCancellation } from "../agents/bash-process-control.js";
import { abortControlledSubagents } from "../agents/subagents/cancel-descendants.js";
import {
  holdWaitingSubagentResults,
  listUndeliveredSubagentResults,
} from "../agents/subagents/registry/subagent-control-drop-results.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { resolveControllerSessionKey } from "../agents/subagents/registry/subagent-registry-read-topology.js";
import type { SubagentRunRecord } from "../agents/subagents/registry/subagent-registry.types.js";
import { markSubagentsStopping } from "../agents/subagents/registry/subagent-stop-mark.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  captureSessionControllerStopCandidates,
  stopSession,
} from "../sessions/session-controller.stop.js";
import { isDashboardSessionKey } from "../sessions/session-key-utils.js";

const log = createSubsystemLogger("gateway/force-kill");

export type SessionForceKillResult = {
  helpers: number;
  turnsAborted: number;
  queuedCancelled: number;
  commandsCancelled: number;
  resultsHeld: number;
  failures: string[];
};

function collectHelperTree(sessionKey: string) {
  const keys = new Set([sessionKey]);
  const helpers = new Set<SubagentRunRecord>();
  for (let grew = true; grew;) {
    grew = false;
    for (const entry of subagentRuns.values()) {
      if (
        !helpers.has(entry) &&
        keys.has(resolveControllerSessionKey(entry)) &&
        !isDashboardSessionKey(entry.childSessionKey)
      ) {
        helpers.add(entry);
        grew = !keys.has(entry.childSessionKey) || grew;
        keys.add(entry.childSessionKey);
      }
    }
  }
  const roots = [...helpers].filter((entry) => resolveControllerSessionKey(entry) === sessionKey);
  return { keys, helpers, roots };
}

export function forceKillSession(params: {
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId?: string;
}): SessionForceKillResult {
  const { sessionKey } = params;
  const failures: string[] = [];
  const tree = collectHelperTree(sessionKey);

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

  let commandsCancelled = 0;
  for (const key of tree.keys) {
    try {
      const commands = captureExecRequestCancellation({
        sessionKey: key,
        ...(key === sessionKey && params.agentId ? { agentId: params.agentId } : {}),
      });
      if (commands.cancel()) {
        commandsCancelled += commands.owners.length;
      }
    } catch (error) {
      failures.push(formatErrorMessage(error));
    }
  }

  let turnsAborted = 0;
  let queuedCancelled = 0;
  for (const candidate of captureSessionControllerStopCandidates()) {
    if (![...tree.keys].some((key) => candidate.aliases.has(key))) {
      continue;
    }
    if (
      candidate.aliases.has(sessionKey) &&
      params.agentId &&
      candidate.agentId &&
      candidate.agentId !== params.agentId
    ) {
      continue;
    }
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

  void reap({ ...params, mark, held }).catch(() => {});

  return {
    helpers: tree.helpers.size,
    turnsAborted,
    queuedCancelled,
    commandsCancelled,
    resultsHeld,
    failures,
  };
}

async function reap(params: {
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId?: string;
  mark: ReturnType<typeof markSubagentsStopping>;
  held: ReturnType<typeof holdWaitingSubagentResults>;
}) {
  const startedAt = Date.now();
  try {
    await params.held.drop();
    await abortControlledSubagents({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      agentId: params.agentId,
    });
    params.held.release();
    params.mark.lift();
    log.info(`force-kill cleanup for ${params.sessionKey} finished in ${Date.now() - startedAt}ms`);
  } catch (error) {
    log.warn(
      `force-kill cleanup for ${params.sessionKey} is incomplete; helpers stay blocked until restart: ${formatErrorMessage(error)}`,
    );
    throw error;
  }
}
