import { captureExecRequestCancellation } from "../agents/bash-process-control.js";
import { listExecSessionsForCancellation } from "../agents/bash-process-registry.js";
import { withAgentHarnessDescendantCancellation } from "../agents/harness/descendant-cancellation.js";
import { matchesSubagentChildSessionOwner } from "../agents/subagents/registry/subagent-child-owner-match.js";
import {
  isUndeliveredSubagentResult,
  listUndeliveredSubagentResults,
} from "../agents/subagents/registry/subagent-control-drop-results.js";
import { killAllControlledSubagentRuns } from "../agents/subagents/registry/subagent-control-kill.js";
import { resolveSubagentControllerIdentity } from "../agents/subagents/registry/subagent-control-scope.js";
import {
  hasRequesterWakeForRun,
  resolveSessionYieldedRequesterRunId,
} from "../agents/subagents/registry/subagent-registry-read.js";
import { hasRequesterTurn } from "../agents/subagents/registry/subagent-requester-turn-custody.js";
import { getSubagentRunRuntimeKey } from "../agents/subagents/registry/subagent-run-generation.js";
import { collectSessionSubagentTree } from "../agents/subagents/registry/subagent-session-tree.js";
import { markSubagentsStopping } from "../agents/subagents/registry/subagent-stop-mark.js";
import { enqueueStoppedSubagentsNotice } from "../agents/subagents/registry/subagent-stop-notice.js";
import { matchesSessionGeneration } from "../config/sessions/session-delivery-generation.types.js";
import { getAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  activeExecRequestOwners,
  captureExecRequestCustodySelection,
  execRequestMatches,
  readExecRequestOwners,
  type ExecRequestIdentity,
} from "../infra/exec-request-context.js";
import { isIncognitoDiagnosticSession } from "../logging/diagnostic-session-state.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { runWithRetainedGatewayRootWork } from "../process/gateway-work-admission.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { chatRef } from "../sessions/chat-ref.js";
import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import { captureSessionTarget } from "../sessions/session-controller.lifecycle.js";
import {
  getRpcSourceForGateway,
  getRpcSourceIdentity,
} from "../sessions/session-controller.rpc-sources.js";
import {
  findSessionControllerEntries,
  isCurrentSessionControllerOperation,
} from "../sessions/session-controller.state.js";
import { inputMatchesStopIncarnation } from "../sessions/session-controller.stop-capture.js";
import {
  captureSessionControllerStop,
  stopSession,
  type SessionControllerStopCapture,
} from "../sessions/session-controller.stop.js";
import { runOutsideAsyncWorkScope } from "../shared/async-work-scope.js";
import { waitForChatAbortAcknowledgment } from "./chat-abort-lifecycle-internal.js";
import { createChatAbortOps } from "./chat-abort-ops.js";
import { prepareChatSessionAbort } from "./server-methods/chat-abort-session-plan.js";
import {
  prepareChatAbortSessionSnapshot,
  type ChatAbortSessionSnapshot,
} from "./server-methods/chat-aborted-partial.js";
import { broadcastChatTerminal } from "./server-methods/chat-broadcast.js";
import { createSessionAbortPersistence } from "./server-methods/session-abort-persistence.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { getWorkerInferenceSessionControl } from "./worker-environments/inference-control-internal.js";

const forceKillLog = createSubsystemLogger("gateway/force-kill");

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
      runsStopped: number;
      queuedCancelled: number;
      resultsPending: number;
      storeUnanswered?: true;
      failures: string[];
    };

export class SessionForceKillReadError extends Error {
  constructor(sessionKey: string, cause: unknown) {
    super(
      `Couldn't read session ${sessionKey}, so nothing was stopped: ${formatErrorMessage(cause)}. Try again, or restart the Gateway.`,
      { cause },
    );
    this.name = "SessionForceKillReadError";
  }
}

export type SessionForceKillResult = {
  receipt: SessionForceKillReceipt;
  cleanup: Promise<void>;
};

const FORCE_KILL_SESSION_READ_TIMEOUT_MS = 2_000;

export async function forceKillSession(params: {
  context: GatewayRequestContext;
  sessionKey: string;
  agentId?: string;
  assertCurrent?: () => void;
}): Promise<SessionForceKillResult> {
  const cfg = params.context.getRuntimeConfig();
  const read = prepareChatAbortSessionSnapshot({
    cfg,
    key: params.sessionKey,
    agentId: params.agentId,
    pointRead: true,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, FORCE_KILL_SESSION_READ_TIMEOUT_MS, undefined);
    timer.unref?.();
  });
  const snapshot = await Promise.race([read, timedOut]).finally(() => clearTimeout(timer));
  params.assertCurrent?.();
  if (snapshot) {
    return forceKillAdmittedSession({
      context: params.context,
      sessionKey: params.sessionKey,
      snapshot,
    });
  }
  const live = captureLiveSessionSnapshot({
    cfg,
    sessionKey: params.sessionKey,
    agentId: params.agentId,
  });
  if (!live) {
    throw new SessionForceKillReadError(
      params.sessionKey,
      new Error(
        `the session store didn't answer within ${FORCE_KILL_SESSION_READ_TIMEOUT_MS / 1000} s and no single running turn was found to act on`,
      ),
    );
  }
  const result = forceKillAdmittedSession({
    context: params.context,
    sessionKey: params.sessionKey,
    snapshot: live,
  });
  if (!result.receipt.found) {
    throw new SessionForceKillReadError(
      params.sessionKey,
      new Error(
        `the session store didn't answer within ${FORCE_KILL_SESSION_READ_TIMEOUT_MS / 1000} s and the session had nothing running`,
      ),
    );
  }
  result.receipt.storeUnanswered = true;
  return result;
}

function captureLiveSessionSnapshot(params: {
  cfg: ReturnType<GatewayRequestContext["getRuntimeConfig"]>;
  sessionKey: string;
  agentId?: string;
}): ChatAbortSessionSnapshot | undefined {
  const agentId = params.agentId ? normalizeAgentId(params.agentId) : undefined;
  const owners = findSessionControllerEntries(params.sessionKey).filter(
    (entry) =>
      entry.target !== undefined &&
      (!agentId || !entry.target.agentId || normalizeAgentId(entry.target.agentId) === agentId),
  );
  const active = owners[0]?.active;
  const target = owners[0]?.target;
  const sessionId = active?.sessionId;
  const ownerAgentId = target?.agentId ?? agentId;
  if (
    owners.length !== 1 ||
    !active ||
    !target ||
    !sessionId ||
    !ownerAgentId ||
    (target.incarnation !== undefined && !active.hasOwnedSessionId(target.incarnation))
  ) {
    return undefined;
  }
  return {
    ok: true,
    value: {
      cfg: params.cfg,
      storePath: target.storeScope,
      ...(target.physicalStorePath
        ? {
            readSource: {
              agentId: ownerAgentId,
              path: target.physicalStorePath,
            },
          }
        : {}),
      entry: { sessionId, updatedAt: Date.now() },
      canonicalKey: target.sessionKey,
      agentId: ownerAgentId,
    },
  };
}

function forceKillAdmittedSession(params: {
  context: GatewayRequestContext;
  sessionKey: string;
  snapshot: ChatAbortSessionSnapshot;
}): SessionForceKillResult {
  const { context, snapshot } = params;
  if (!snapshot.ok) {
    throw new SessionForceKillReadError(params.sessionKey, snapshot.error);
  }
  const session = snapshot.value;
  const sessionEntry = session.entry;
  if (!sessionEntry) {
    return {
      receipt: { found: false, sessionKey: session.canonicalKey },
      cleanup: Promise.resolve(),
    };
  }
  const sessionKey = session.canonicalKey;
  const agentId = normalizeAgentId(session.agentId);
  const sessionId = sessionEntry.sessionId;
  const physicalStorePath = session.readSource?.path;
  const target = captureSessionTarget({
    storeScope: session.storePath,
    ...(physicalStorePath ? { physicalStorePath } : {}),
    sessionKey,
    agentId,
    incarnation: sessionId,
  });
  const storePaths = [session.storePath, ...(physicalStorePath ? [physicalStorePath] : [])];
  const tree = collectSessionSubagentTree({
    key: sessionKey,
    agentId,
    sessionId,
    storePaths,
  });
  const yieldedRunId = resolveSessionYieldedRequesterRunId(sessionEntry);
  const lifecycleGeneration = getAgentEventLifecycleGeneration();
  const wakes = yieldedRunId
    ? new Set(
        tree.roots
          .filter(
            (entry) =>
              entry.requesterSessionKey === sessionKey &&
              (entry.requesterSettleWake?.requesterRunId
                ? hasRequesterWakeForRun(entry, yieldedRunId)
                : hasRequesterTurn(entry, yieldedRunId)),
          )
          .map(getSubagentRunRuntimeKey),
      )
    : undefined;
  const before = captureSessionControllerStop({
    targets: [target],
    resolveGatewayContext: context.resolveGatewayContext,
  });
  const rootOperations = operationsOf(before);
  const workers = getWorkerInferenceSessionControl(context.workerEnvironmentService);
  const inference = workers?.captureSessionCancellation(sessionId);
  const ownsInference = inference?.runIds.every((runId) => {
    const worker = workers?.resolveSessionTargetForRunId(runId);
    return (
      worker?.sessionKey === sessionKey &&
      worker.agentId === agentId &&
      storePaths.includes(worker.storePath)
    );
  });
  const plan = prepareChatSessionAbort(
    {
      context,
      ops: createChatAbortOps(context),
      sessionKey,
      agentId,
      sessionId,
      requiredSessionId: sessionId,
      session: snapshot,
      controllerTargets: [target],
      stopReason: "rpc",
      diagnosticReason: "rpc",
      stopSource: "interrupt",
      requester: { isAdmin: true },
      cascadeDescendants: true,
      includeProtectedRuns: true,
    },
    ownsInference ? inference : undefined,
  );

  const log = isIncognitoDiagnosticSession({ sessionId, sessionKey }) ? undefined : forceKillLog;
  const failures: string[] = [];
  const mark = markSubagentsStopping(tree.roots, { includeInteractive: "root" });
  const coversCapturedTree = mark.covers.bind(mark);
  mark.covers = (entry) =>
    (tree.ownsRoot(entry) && !mark.keepsRunning(entry)) || coversCapturedTree(entry);
  mark.accept();
  const resultsPending = listUndeliveredSubagentResults(mark).length;

  const turnsReleasing = rootOperations.filter(
    (operation) => operation.abortSignal.aborted && isCurrentSessionControllerOperation(operation),
  ).length;
  const signalledBefore = new Set(
    rootOperations.filter((operation) => operation.abortSignal.aborted),
  );
  const queuedBefore = new Set(before.queuedInputs.filter((input) => input.abortSignal.aborted));
  try {
    const result = plan.abort();
    if (result.unauthorized || result.error) {
      failures.push(result.error?.message ?? "Some of the session's work could not be stopped.");
    }
  } catch (error) {
    failures.push(formatErrorMessage(error));
  }
  const turnsSignalled = rootOperations.filter(
    (operation) => operation.abortSignal.aborted && !signalledBefore.has(operation),
  ).length;
  const turnsFinishing = rootOperations.filter(
    (operation) => !operation.abortSignal.aborted && isCurrentSessionControllerOperation(operation),
  ).length;
  const queuedCancelled = before.queuedInputs.filter(
    (input) => input.abortSignal.aborted && !queuedBefore.has(input),
  ).length;

  const commandOwners = new Set(plan.commands.owners);
  const signalled = new Set<(typeof tree.live)[number]>();
  if (tree.live.length) {
    const pending = new Map<(typeof tree.live)[number], AbortSignal>();
    try {
      const commands = captureExecRequestCancellation({});
      const selected = new Set<Readonly<ExecRequestIdentity>>();
      for (const entry of tree.live) {
        const child = {
          runId: entry.runId,
          sessionKey: entry.childSessionKey,
          sessionId: entry.childSessionIdentity?.sessionId,
          agentId: entry.childAgentId,
        };
        for (const owner of [
          ...activeExecRequestOwners(child, () => true),
          ...commands.owners.filter((candidate) => execRequestMatches(candidate, child)),
        ]) {
          selected.add(owner.identity);
          commandOwners.add(owner);
          if (!owner.signal.aborted) {
            pending.set(entry, owner.signal);
          }
        }
      }
      commands.cancel((identity) => selected.has(identity));
    } catch (error) {
      failures.push(formatErrorMessage(error));
    }
    for (const [entry, signal] of pending) {
      if (signal.aborted) {
        signalled.add(entry);
      }
    }
  }
  for (const entry of tree.live) {
    try {
      const source = getRpcSourceForGateway(entry.runId, context.resolveGatewayContext);
      if (!source) {
        continue;
      }
      const identity = getRpcSourceIdentity(source);
      if (
        !matchesSubagentChildSessionOwner(entry, identity.sessionKey, identity.agentId) ||
        !inputMatchesStopIncarnation(source.input, entry.childSessionIdentity?.sessionId)
      ) {
        continue;
      }
      const stopped = stopSession({
        source: "mutation",
        mutation: { cancelQueued: true, stopChildren: false },
        cause: "subagent-kill",
        capture: captureSessionControllerStop({ inputs: [source.input] }),
        onError: (_target, error) => {
          failures.push(formatErrorMessage(error));
          return "continue";
        },
      });
      void stopped.completed.catch(() => {
        log?.warn(`force-kill helper cancellation failed for ${sessionKey}`);
      });
      if (stopped.activeCancelled + stopped.queuedCancelled > 0) {
        signalled.add(entry);
      }
    } catch (error) {
      failures.push(formatErrorMessage(error));
    }
  }

  let escalated = false;
  for (const command of listExecSessionsForCancellation()) {
    if (
      !readExecRequestOwners(command)?.some(
        (owner) => commandOwners.has(owner) && owner.signal.aborted,
      )
    ) {
      continue;
    }
    try {
      if (command.processActivity?.escalateCancellation?.()) {
        escalated = true;
      }
    } catch (error) {
      failures.push(formatErrorMessage(error));
    }
  }

  if (
    !escalated &&
    rootOperations.length === 0 &&
    before.inputs.length === 0 &&
    !plan.result.aborted &&
    tree.live.length === 0 &&
    ![...tree.runs].some(isUndeliveredSubagentResult)
  ) {
    mark.lift();
    return { receipt: { found: false, sessionKey }, cleanup: Promise.resolve() };
  }

  log?.warn(`force-kill: ending session ${sessionKey} without waiting for it`);

  async function settle() {
    let retiredWake = false;
    const cfg = session.cfg;
    const [registry, harness, parent] = await Promise.allSettled([
      killAllControlledSubagentRuns({
        cfg,
        controller: {
          ...resolveSubagentControllerIdentity({ cfg, agentSessionKey: sessionKey, agentId }),
          controlScope: "children",
        },
        runs: tree.roots,
        requestSelection: { runs: tree.roots, ownsRoot: tree.ownsRoot },
        suppressTaskDelivery: true,
        deferInertRoots: true,
        stopParentAfterCapture: true,
        onCancelled(entry) {
          if (wakes?.has(getSubagentRunRuntimeKey(entry))) {
            retiredWake = true;
          }
        },
      }),
      withAgentHarnessDescendantCancellation(
        {
          agentId,
          sessionKey,
          sessionId,
          lifecycleRevision: sessionEntry?.lifecycleRevision,
          acceptsRequest: captureExecRequestCustodySelection(
            plan.commands.owners,
            plan.sessionOrigin,
          ),
          assertCurrent: () => {},
        },
        (cancel) => cancel(),
      ),
      plan.finish(),
    ]);
    const children = registry.status === "fulfilled" ? registry.value : undefined;
    const native = harness.status === "fulfilled" ? harness.value : undefined;
    if (
      yieldedRunId &&
      (retiredWake ||
        native?.cancelledRequesters.some(
          (fact) =>
            fact.agentId === agentId &&
            fact.sessionKey === sessionKey &&
            hasRequesterTurn(fact, yieldedRunId) &&
            matchesSessionGeneration({ ...fact, exact: "transcript" }, sessionEntry),
        ))
    ) {
      const persist = createSessionAbortPersistence({
        persist: context.chatRunState.persistSessionAbort,
        sessionKey,
        agentId,
        lifecycleGeneration,
        stopRequested: true,
      });
      await persist(
        { runId: yieldedRunId, sessionId },
        {
          chat: chatRef({ agentId, storePath: session.storePath, sessionKey }),
          lifecycleRevision: sessionEntry?.lifecycleRevision,
          publish: () =>
            broadcastChatTerminal({
              context,
              terminalEntry: undefined,
              runId: yieldedRunId,
              sessionKey,
              agentId,
              state: "aborted",
              stopReason: "rpc",
            }),
        },
      );
    }
    enqueueStoppedSubagentsNotice({
      source: "client-session",
      requesterSessionKey: sessionKey,
      requesterAgentId: agentId,
      killed: (children?.killed ?? 0) + (native?.killed ?? 0),
      labels: children?.labels ?? [],
      unaddedResults: children?.unaddedResults,
    });
    return (
      children?.status === "ok" &&
      harness.status === "fulfilled" &&
      !native?.errors?.length &&
      parent.status === "fulfilled"
    );
  }

  async function reap() {
    const startedAt = Date.now();
    const finished = await waitForChatAbortAcknowledgment(settle()).catch(() => false);
    mark.lift();
    const elapsed = Date.now() - startedAt;
    if (finished) {
      log?.info(`force-kill cleanup for ${sessionKey} finished in ${elapsed}ms`);
    } else {
      log?.warn(`force-kill cleanup for ${sessionKey} is incomplete after ${elapsed}ms`);
    }
  }

  return {
    receipt: {
      found: true,
      sessionKey,
      subagentsSignalled: signalled.size,
      subagentsPending: tree.live.length - signalled.size,
      turnsSignalled,
      turnsFinishing,
      turnsReleasing,
      runsStopped: plan.result.runIds.length,
      queuedCancelled,
      resultsPending,
      failures,
    },
    cleanup: runOutsideAsyncWorkScope(() => runWithRetainedGatewayRootWork(reap)),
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
