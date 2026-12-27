import { captureExecRequestCancellation } from "../agents/bash-process-control.js";
import { abortControlledSubagents } from "../agents/subagents/cancel-descendants.js";
import {
  holdWaitingSubagentResults,
  isUndeliveredSubagentResult,
  listUndeliveredSubagentResults,
} from "../agents/subagents/registry/subagent-control-drop-results.js";
import { collectSessionSubagentTree } from "../agents/subagents/registry/subagent-session-tree.js";
import { markSubagentsStopping } from "../agents/subagents/registry/subagent-stop-mark.js";
import { enqueueStoppedSubagentsNotice } from "../agents/subagents/registry/subagent-stop-notice.js";
import { sameSessionTranscriptStorePath } from "../config/sessions/transcript-store-identity.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import { getRpcSource } from "../sessions/session-controller.rpc-sources.js";
import { isCurrentSessionControllerOperation } from "../sessions/session-controller.state.js";
import {
  captureSessionControllerStop,
  captureSessionControllerStopCandidates,
  stopSession,
  type SessionControllerStopCapture,
} from "../sessions/session-controller.stop.js";
import { resolveSessionStoreKey } from "./session-store-key.js";

const log = createSubsystemLogger("gateway/force-kill");

export type SessionForceKillReceipt =
  | { found: false; sessionKey: string }
  | {
      found: true;
      sessionKey: string;
      subagentsSignalled: number;
      subagentsPending: number;
      turnsSignalled: number;
      turnsFinishing: number;
      turnsReleasing: number;
      queuedCancelled: number;
      resultsPending: number;
      failures: string[];
    };

export type SessionForceKillResult = {
  receipt: SessionForceKillReceipt;
  cleanup: Promise<void>;
};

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
  const tree = collectSessionSubagentTree({ key: sessionKey, agentId });
  const failures: string[] = [];
  const rootCandidates = captureSessionControllerStopCandidates().filter(
    (candidate) =>
      candidate.aliases.has(sessionKey) &&
      !(agentId && candidate.agentId && normalizeAgentId(candidate.agentId) !== agentId),
  );
  const rootStores = new Set(rootCandidates.map((candidate) => candidate.storeScope));
  const rootCommandStores = (root: ReturnType<typeof captureExecRequestCancellation>) =>
    new Set(root.owners.map((owner) => owner.identity.storePath));
  const rootCandidate = rootStores.size === 1 ? rootCandidates[0] : undefined;
  const rootCommands = captureExecRequestCancellation(
    { sessionKey, ...(agentId ? { agentId } : {}) },
    (identity) =>
      !rootCandidate ||
      identity.storePath === undefined ||
      sameSessionTranscriptStorePath(identity.storePath, rootCandidate.storeScope) ||
      sameSessionTranscriptStorePath(identity.storePath, rootCandidate.physicalStorePath),
  );
  const rootAmbiguous =
    rootStores.size > 1 || (!rootCandidate && rootCommandStores(rootCommands).size > 1);
  const subagentSources = tree.live.flatMap((entry) => {
    const source = getRpcSource(entry.runId);
    return source ? [{ entry, source }] : [];
  });
  if (
    tree.live.length === 0 &&
    rootCandidates.length === 0 &&
    !rootCommands.owners.length &&
    ![...tree.runs].some(isUndeliveredSubagentResult)
  ) {
    return notFound(sessionKey);
  }

  log.warn(`force-kill: ending session ${sessionKey} without waiting for it`);
  if (rootAmbiguous) {
    failures.push(
      `Session ${sessionKey} is running in more than one session store, so its own turns and commands were left alone. Use Stop for that session.`,
    );
  }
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

  const commands = [
    ...(rootAmbiguous ? [] : [rootCommands]),
    ...tree.live.map((entry) =>
      captureExecRequestCancellation({ runId: entry.runId, sessionKey: entry.childSessionKey }),
    ),
  ];
  for (const captured of commands) {
    try {
      captured.cancel();
    } catch (error) {
      failures.push(formatErrorMessage(error));
    }
  }

  let turnsSignalled = 0;
  let turnsFinishing = 0;
  let turnsReleasing = 0;
  let queuedCancelled = 0;
  const stop = (capture: SessionControllerStopCapture) => {
    const operations = operationsOf(capture);
    turnsReleasing += operations.filter(
      (operation) =>
        operation.abortSignal.aborted && isCurrentSessionControllerOperation(operation),
    ).length;
    const stopped = stopSession({
      source: "force-kill",
      capture,
      onError: (_target, error) => {
        failures.push(formatErrorMessage(error));
        return "continue";
      },
    });
    void stopped.completed.catch((error: unknown) => {
      log.warn(`force-kill cancellation failed for ${sessionKey}: ${formatErrorMessage(error)}`);
    });
    turnsFinishing += operations.filter(
      (operation) =>
        !operation.abortSignal.aborted && isCurrentSessionControllerOperation(operation),
    ).length;
    queuedCancelled += stopped.queuedCancelled;
    return stopped;
  };
  for (const candidate of rootAmbiguous ? [] : rootCandidates) {
    try {
      turnsSignalled += stop(candidate.capture).activeCancelled;
    } catch (error) {
      failures.push(formatErrorMessage(error));
    }
  }
  let subagentsSignalled = 0;
  for (const { source } of subagentSources) {
    try {
      const stopped = stop(captureSessionControllerStop({ inputs: [source.input] }));
      if (stopped.activeCancelled + stopped.queuedCancelled > 0) {
        subagentsSignalled += 1;
      }
    } catch (error) {
      failures.push(formatErrorMessage(error));
    }
  }

  const rootOperation = rootAmbiguous
    ? undefined
    : rootCandidates
        .flatMap((candidate) => operationsOf(candidate.capture))
        .find((operation) => operation.key === sessionKey);
  const cleanup = reap({
    cfg: params.cfg,
    sessionKey,
    agentId,
    sessionId: rootOperation?.sessionId,
    execCancellation: rootAmbiguous
      ? captureExecRequestCancellation({ sessionKey }, () => false)
      : rootCommands,
    mark,
    held,
  });

  return {
    receipt: {
      found: true,
      sessionKey,
      subagentsSignalled,
      subagentsPending: tree.live.length - subagentsSignalled,
      turnsSignalled,
      turnsFinishing,
      turnsReleasing,
      queuedCancelled,
      resultsPending,
      failures,
    },
    cleanup,
  };
}

function operationsOf(capture: SessionControllerStopCapture): ReplyOperation[] {
  const operations = [...capture.operations];
  for (const input of capture.activeInputs) {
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
      const dropped = await params.held.drop();
      params.held.release();
      const requesterAgentId = params.agentId ?? parseAgentSessionKey(params.sessionKey)?.agentId;
      if (dropped > 0 && requesterAgentId) {
        enqueueStoppedSubagentsNotice({
          source: "client-session",
          requesterSessionKey: params.sessionKey,
          requesterAgentId,
          killed: 0,
          labels: [],
          unaddedResults: dropped,
        });
      }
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
