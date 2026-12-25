import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { captureExecRequestCustodySelection } from "../../infra/exec-request-context.js";
import type { ExplicitRunStopSource } from "../../sessions/session-run-stopped.js";
import { captureExecRequestCancellation } from "../bash-process-control.js";
import { withAgentHarnessDescendantCancellation } from "../harness/descendant-cancellation.js";
import type { AgentHarnessDescendantCancellationResult } from "../harness/types.js";
import {
  captureExecRequestSubagentSelection,
  resolveSubagentControllerIdentity,
} from "./registry/subagent-control-scope.js";
import { killAllControlledSubagentRuns } from "./registry/subagent-control.js";
import type { SubagentRequestSessionOrigin } from "./registry/subagent-exec-request-ownership.js";
import { hasRequesterTurnYielded } from "./registry/subagent-requester-turn-custody.js";
import {
  getSubagentRunRuntimeKey,
  isSameSubagentRunOwner,
} from "./registry/subagent-run-generation.js";
import { enqueueStoppedSubagentsNotice } from "./registry/subagent-stop-notice.js";
import { recordUnaddedSubagentResults } from "./registry/subagent-unadded-results-notice.js";

export async function abortControlledSubagents(params: {
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId?: string;
  requesterTurnRunId?: string;
  yieldedRequesterRunId?: string;
  sessionId?: string;
  lifecycleRevision?: string;
  execCancellation?: ReturnType<typeof captureExecRequestCancellation>;
  sessionOrigin?: SubagentRequestSessionOrigin;
  assertCurrent?: () => void;
  beforeKill?: Parameters<typeof killAllControlledSubagentRuns>[0]["beforeKill"];
  stopParentAfterCapture?: boolean;
  parentStopAccepted?: () => boolean;
  stopSource?: ExplicitRunStopSource | "talk";
  deferUnaddedResultsNotice?: boolean;
  prepareSelection?: {
    acceptsRequest: SubagentRequestSessionOrigin["acceptsRequest"];
    prepare: () => Promise<{
      execCancellation: ReturnType<typeof captureExecRequestCancellation>;
      sessionOrigin?: SubagentRequestSessionOrigin;
    }>;
  };
}) {
  const controllerParams = {
    cfg: params.cfg,
    agentSessionKey: params.sessionKey,
    agentId: params.agentId,
  };
  const controller = {
    ...resolveSubagentControllerIdentity(controllerParams),
    controlScope: "children" as const,
  };
  const assertCurrent = () => {
    params.assertCurrent?.();
  };
  let commands =
    params.execCancellation ??
    captureExecRequestCancellation({
      runId: params.requesterTurnRunId,
      sessionKey: params.sessionKey,
      agentId: params.agentId,
      sessionId: params.sessionId,
    });
  let selected = captureExecRequestSubagentSelection({
    ...params,
    controller,
    owners: commands.owners,
    candidateOrigin: params.prepareSelection
      ? {
          target: {
            sessionKey: controller.controllerSessionKey,
            agentId: controller.controllerAgentId,
          },
          acceptsRequest: params.prepareSelection.acceptsRequest,
        }
      : undefined,
  });
  let sessionOrigin = params.sessionOrigin;
  const preparation = params.prepareSelection;
  const prepare = preparation
    ? async () => {
        const prepared = await preparation.prepare();
        commands = prepared.execCancellation;
        sessionOrigin = prepared.sessionOrigin;
        selected = captureExecRequestSubagentSelection({
          ...params,
          controller,
          owners: commands.owners,
          sessionOrigin: prepared.sessionOrigin,
        });
      }
    : undefined;
  const requestSelection = {
    runs: selected.runs,
    ownsRoot: (entry: (typeof selected.runs)[number]) => selected.ownsRoot(entry),
    selectPublishedRoot:
      preparation || selected.selectPublishedRoot
        ? (entry: (typeof selected.runs)[number]) => selected.selectPublishedRoot?.(entry) === true
        : undefined,
    get sessionGeneration() {
      return selected.sessionGeneration;
    },
    prepare,
  };
  let execAborted = false;
  type Requester = AgentHarnessDescendantCancellationResult["cancelledRequesters"][number];
  const registryCancelledRequesters: Requester[] = [];
  const cancelledTurns = new Set<string>();
  const yieldedRequesters = new Map<
    object,
    {
      entry: (typeof selected.runs)[number];
      requester: Requester;
    }
  >();
  let native: Promise<PromiseSettledResult<AgentHarnessDescendantCancellationResult>> | undefined;
  const commandErrors: unknown[] = [];
  const beforeKill = async (sealRootSelection = () => {}) => {
    sealRootSelection();
    let entered = false;
    let accepted = false;
    const stop = async (cancelNative: () => Promise<AgentHarnessDescendantCancellationResult>) => {
      entered = true;
      if ((await params.beforeKill?.(sealRootSelection)) === false) {
        return false;
      }
      try {
        assertCurrent();
      } catch (error) {
        if (requestSelection.runs.length === 0) {
          throw error;
        }
        commandErrors.push(error);
        return false;
      }
      accepted = true;
      const sessionId = params.sessionId ?? sessionOrigin?.target.sessionId;
      if (sessionId) {
        for (const entry of requestSelection.runs) {
          const parked = entry.requesterSettleWake?.requesterYieldBatch
            ? entry.requesterSettleWake.requesterRunId
            : undefined;
          const requesterTurnRunId =
            parked ??
            params.yieldedRequesterRunId ??
            (hasRequesterTurnYielded(entry) ? entry.requesterTurnRunId : undefined);
          if (
            selected.ownsRoot(entry) &&
            entry.requesterSessionKey === controller.controllerSessionKey &&
            (entry.requesterAgentId ?? controller.controllerAgentId) ===
              controller.controllerAgentId &&
            requesterTurnRunId &&
            (entry.execution.status !== "terminal" ||
              entry.pauseReason === "sessions_yield" ||
              entry.requesterSettleWake)
          ) {
            yieldedRequesters.set(getSubagentRunRuntimeKey(entry), {
              entry,
              requester: {
                agentId: controller.controllerAgentId,
                sessionKey: controller.controllerSessionKey,
                sessionId: (parked && entry.completionRequesterSessionId) || sessionId,
                lifecycleRevision:
                  parked && entry.completionRequesterSessionId
                    ? entry.completionRequesterLifecycleRevision
                    : (params.lifecycleRevision ??
                      sessionOrigin?.target.lifecycleRevision ??
                      undefined),
                requesterTurnRunId,
              },
            });
          }
        }
      }
      native = Promise.allSettled([cancelNative()]).then(([result]) => result);
      try {
        execAborted = commands.cancel();
      } finally {
        await native;
      }
      return true;
    };
    const sessionId = params.sessionId ?? sessionOrigin?.target.sessionId;
    if (!sessionId) {
      return stop(async () => ({ killed: 0, cancelledRequesters: [] }));
    }
    try {
      return await withAgentHarnessDescendantCancellation(
        {
          agentId: controller.controllerAgentId,
          sessionKey: controller.controllerSessionKey,
          sessionId,
          lifecycleRevision:
            params.lifecycleRevision ?? sessionOrigin?.target.lifecycleRevision ?? undefined,
          requesterTurnRunId: params.requesterTurnRunId,
          acceptsRequest: captureExecRequestCustodySelection(
            commands.owners,
            params.requesterTurnRunId === undefined ? sessionOrigin : undefined,
          ),
          assertCurrent,
        },
        stop,
      );
    } catch (error) {
      if (entered) {
        if (!accepted) {
          throw error;
        }
        commandErrors.push(error);
        return true;
      }
      assertCurrent();
      return stop(async () => {
        throw error;
      });
    }
  };
  type DescendantStop = Awaited<ReturnType<typeof killAllControlledSubagentRuns>>;
  const nothingStopped: DescendantStop = { status: "ok", killed: 0, labels: [] };
  let descendants: DescendantStop | undefined;
  let failure: { error: unknown } | undefined;
  try {
    if (requestSelection.runs.length === 0 && !prepare) {
      await beforeKill();
    } else {
      descendants = await killAllControlledSubagentRuns({
        cfg: params.cfg,
        controller,
        runs: requestSelection.runs,
        requestSelection,
        includeInteractive: params.stopSource ? undefined : "all",
        suppressTaskDelivery: true,
        deferInertRoots: params.requesterTurnRunId === undefined,
        stopParentAfterCapture: params.stopParentAfterCapture,
        onCancelled: (entry) => {
          const captured = yieldedRequesters.get(getSubagentRunRuntimeKey(entry));
          if (captured && isSameSubagentRunOwner(entry, captured.entry)) {
            const { requester } = captured;
            const key = JSON.stringify([
              requester.sessionId,
              requester.lifecycleRevision,
              requester.requesterTurnRunId,
            ]);
            if (!cancelledTurns.has(key)) {
              cancelledTurns.add(key);
              registryCancelledRequesters.push(requester);
            }
          }
        },
        assertCurrent,
        beforeKill,
      });
    }
  } catch (error) {
    failure = { error };
  }
  try {
    await commands.settle();
  } catch (error) {
    commandErrors.push(error);
  }
  const settledNative = await native;
  if (settledNative?.status === "fulfilled") {
    commandErrors.push(...(settledNative.value.errors ?? []));
  }
  if (settledNative?.status === "rejected") {
    commandErrors.push(settledNative.reason);
  }
  const killed =
    (descendants?.killed ?? 0) +
    (settledNative?.status === "fulfilled" ? settledNative.value.killed : 0);
  const cancelledRequesters = [
    ...registryCancelledRequesters,
    ...(settledNative?.status === "fulfilled" ? settledNative.value.cancelledRequesters : []),
  ];
  if (params.stopSource && params.stopSource !== "talk") {
    enqueueStoppedSubagentsNotice({
      source: params.stopSource,
      requesterSessionKey: controller.controllerSessionKey,
      requesterAgentId: controller.controllerAgentId,
      killed,
      labels: descendants?.labels ?? [],
    });
  }
  const unaddedResults = descendants?.unaddedResults ?? 0;
  if (!params.deferUnaddedResultsNotice) {
    void recordUnaddedSubagentResults({
      requesterSessionKey: controller.controllerSessionKey,
      requesterAgentId: controller.controllerAgentId,
      transcript:
        params.sessionId && params.lifecycleRevision
          ? { sessionId: params.sessionId, lifecycleRevision: params.lifecycleRevision }
          : undefined,
      count: unaddedResults,
    });
  }
  if (failure && !settledNative && !descendants && !execAborted && !params.parentStopAccepted?.()) {
    throw commandErrors.length > 0
      ? new AggregateError([failure.error, ...commandErrors], "Request cancellation was incomplete")
      : failure.error;
  }
  if (failure) {
    commandErrors.push(failure.error);
  }
  if (commandErrors.length > 0) {
    return {
      ...(descendants ?? nothingStopped),
      killed,
      cancelledRequesters,
      status: "error" as const,
      failed: (descendants?.status === "error" ? descendants.failed : 0) + commandErrors.length,
      error: [
        ...(descendants && descendants.status !== "ok" ? [descendants.error] : []),
        ...commandErrors.map(formatErrorMessage),
      ].join("; "),
      execAborted: execAborted || descendants?.execAborted === true,
    };
  }
  return descendants || execAborted || killed
    ? {
        ...(descendants ?? nothingStopped),
        killed,
        cancelledRequesters,
        execAborted: execAborted || descendants?.execAborted === true,
      }
    : undefined;
}
