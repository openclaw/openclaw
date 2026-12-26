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
import { isSystemEventStoreCurrent } from "../infra/system-event-ownership.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import { isCurrentSessionControllerOperation } from "../sessions/session-controller.state.js";
import {
  captureSessionControllerStopCandidates,
  stopSession,
  type SessionControllerStopCapture,
} from "../sessions/session-controller.stop.js";
import { isDashboardSessionKey } from "../sessions/session-key-utils.js";
import { resolveSessionStoreKey } from "./session-store-key.js";

const log = createSubsystemLogger("gateway/force-kill");

export type SessionForceKillReceipt =
  | { found: false; sessionKey: string }
  | {
      found: true;
      sessionKey: string;
      subagentsSignalled: number;
      turnsAborted: number;
      turnsFinishing: number;
      queuedCancelled: number;
      resultsPending: number;
      failures: string[];
    };

export type SessionForceKillResult = {
  receipt: SessionForceKillReceipt;
  cleanup: Promise<void>;
};

function controllerAgentId(entry: SubagentRunRecord): string | undefined {
  const agentId =
    parseAgentSessionKey(resolveControllerSessionKey(entry))?.agentId ?? entry.requesterAgentId;
  return agentId ? normalizeAgentId(agentId) : undefined;
}

function isControllerStoreCurrent(entry: SubagentRunRecord): boolean {
  const storePath = entry.controllerSessionKey?.trim()
    ? entry.controllerStorePath
    : entry.requesterStorePath;
  return (
    storePath === undefined ||
    isSystemEventStoreCurrent(
      resolveControllerSessionKey(entry),
      storePath,
      controllerAgentId(entry),
    )
  );
}

function collectSubagentTree(sessionKey: string, agentId: string | undefined) {
  const keys = new Set([sessionKey]);
  const runs = new Set<SubagentRunRecord>();
  const belongs = (entry: SubagentRunRecord) => {
    const controller = resolveControllerSessionKey(entry);
    return controller === sessionKey
      ? (!agentId || controllerAgentId(entry) === agentId) && isControllerStoreCurrent(entry)
      : keys.has(controller);
  };
  for (let grew = true; grew;) {
    grew = false;
    for (const entry of subagentRuns.values()) {
      if (!runs.has(entry) && belongs(entry) && !isDashboardSessionKey(entry.childSessionKey)) {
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
  const notFound = (sessionKey: string): SessionForceKillResult => ({
    receipt: { found: false, sessionKey },
    cleanup: Promise.resolve(),
  });
  const agentId = params.agentId ? normalizeAgentId(params.agentId) : undefined;
  const sessionKey = resolveSessionStoreKey({
    cfg: params.cfg,
    sessionKey: params.sessionKey,
    storeAgentId: agentId,
  });
  const tree = collectSubagentTree(sessionKey, agentId);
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
  const commands = [...tree.liveKeys].map((key) =>
    captureExecRequestCancellation({
      sessionKey: key,
      ...(key === sessionKey && agentId ? { agentId } : {}),
    }),
  );
  const rootCommands = commands[0];
  if (
    tree.live.length === 0 &&
    candidates.length === 0 &&
    !rootCommands?.owners.length &&
    ![...tree.runs].some(isUndeliveredSubagentResult)
  ) {
    return notFound(sessionKey);
  }

  log.warn(`force-kill: ending session ${sessionKey} without waiting for it`);
  const failures: string[] = [];
  const mark = markSubagentsStopping(tree.roots, {
    includeInteractive: "root",
    rootSession: { key: sessionKey, agentId },
  });
  mark.accept();
  const held = holdWaitingSubagentResults({
    mark,
    dropErrors: new Map(),
    unstoppable: new Set(),
  });
  const resultsPending = listUndeliveredSubagentResults(mark).length;

  for (const captured of commands) {
    try {
      captured.cancel();
    } catch (error) {
      failures.push(formatErrorMessage(error));
    }
  }

  let turnsAborted = 0;
  let turnsFinishing = 0;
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
      turnsFinishing += operationsOf(candidate).filter(
        (operation) =>
          !operation.abortSignal.aborted && isCurrentSessionControllerOperation(operation),
      ).length;
      queuedCancelled += stopped.queuedCancelled;
    } catch (error) {
      failures.push(formatErrorMessage(error));
    }
  }

  let rootOperation: ReplyOperation | undefined;
  for (const candidate of candidates) {
    if (candidate.aliases.has(sessionKey)) {
      rootOperation ??= operationsOf(candidate).find((operation) => operation.key === sessionKey);
    }
  }
  const cleanup = reap({
    cfg: params.cfg,
    sessionKey,
    agentId,
    sessionId: rootOperation?.sessionId,
    execCancellation: rootCommands,
    mark,
    held,
  });

  return {
    receipt: {
      found: true,
      sessionKey,
      subagentsSignalled: tree.live.length,
      turnsAborted,
      turnsFinishing,
      queuedCancelled,
      resultsPending,
      failures,
    },
    cleanup,
  };
}

function operationsOf(candidate: { capture: SessionControllerStopCapture }): ReplyOperation[] {
  const operations = [...candidate.capture.operations];
  for (const input of candidate.capture.activeInputs) {
    if (input.claim?.operation && !operations.includes(input.claim.operation)) {
      operations.push(input.claim.operation);
    }
  }
  return operations;
}

async function reap(params: {
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId?: string;
  sessionId?: string;
  execCancellation: ReturnType<typeof captureExecRequestCancellation> | undefined;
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
    const cleanup = await abortControlledSubagents({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      agentId: params.agentId,
      sessionId: params.sessionId,
      execCancellation: params.execCancellation,
      stopSource: "client-session",
    });
    if (cleanup?.status === "error") {
      log.warn(
        `force-kill cleanup for ${params.sessionKey} left ${cleanup.failed} subagents running: ${cleanup.error}`,
      );
    } else {
      log.info(
        `force-kill cleanup for ${params.sessionKey} finished in ${Date.now() - startedAt}ms`,
      );
    }
  } catch (error) {
    log.warn(
      `force-kill cleanup for ${params.sessionKey} is incomplete: ${formatErrorMessage(error)}`,
    );
  } finally {
    params.mark.lift();
  }
}
