import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
} from "../../../packages/gateway-protocol/src/index.js";
import { captureExecRequestCancellation } from "../../agents/bash-process-control.js";
import { killSubagentRunAdmin } from "../../agents/subagents/registry/subagent-control-kill.js";
import { ensureSubagentControllerOwnsRun } from "../../agents/subagents/registry/subagent-control-scope.js";
import {
  SUBAGENT_KILL_TASK_ERROR,
  type SubagentAdminKillResult,
} from "../../agents/subagents/registry/subagent-control.types.js";
import {
  getCurrentSubagentRunOwner,
  subagentRuns,
} from "../../agents/subagents/registry/subagent-registry-memory.js";
import {
  getLatestLiveSubagentRunByChildSessionKey,
  isSubagentRunQueued,
} from "../../agents/subagents/registry/subagent-registry-read.js";
import { isAgentEventLifecycleGenerationCurrent } from "../../infra/agent-events.js";
import {
  getRpcSourceForGateway,
  getRpcSourceIdentity,
  getRpcSourceLifecycleGeneration,
  getRpcSourceProjectSessionActive,
  isRpcSourceRegistered,
} from "../../sessions/session-controller.rpc-sources.js";
import { isExplicitRunStopSource } from "../../sessions/session-run-stopped.js";
import { captureWorkerInferenceForSession, createChatAbortOps } from "../chat-abort-ops.js";
import { resolveChatRunOwnerAgentId } from "../chat-run-owner.js";
import { errorShapeFromError } from "../error-shape.js";
import { resolveSessionStoreKey } from "../session-utils.js";
import { canRequesterAbortChatRun, getChatRunAbortAuthority } from "./chat-abort-authorization.js";
import { abortControlledSubagents } from "./chat-abort-descendants.js";
import type { ChatSessionAbortParams, ChatSessionAbortResult } from "./chat-abort-runtime.types.js";
import { prepareChatSessionAbort } from "./chat-abort-session-plan.js";
import {
  settleChatAbortPersistence,
  type QueuedCollectorAbortOutcome,
  type ChatAbortSessionSnapshot,
} from "./chat-aborted-partial.js";
import { emitSessionsChanged } from "./session-change-event.js";

export { abortControlledSubagents, descendantAbortError } from "./chat-abort-descendants.js";

function getQueuedCollectorCancellationRunId(result: SubagentAdminKillResult): string | undefined {
  return result.found &&
    result.killed &&
    result.targetState?.state === "terminal" &&
    result.targetState.task.status === "cancelled" &&
    result.targetState.task.error === SUBAGENT_KILL_TASK_ERROR
    ? result.runId
    : undefined;
}

/** Stops registry-owned work that has no active executor to reach through ordinary abort. */
export function abortDormantSubagentSession(
  initialParams: Omit<ChatSessionAbortParams, "ops">,
  prepareSession?: () => Promise<ChatAbortSessionSnapshot>,
): Promise<QueuedCollectorAbortOutcome> | undefined {
  let params = initialParams;
  const entry = getLatestLiveSubagentRunByChildSessionKey(
    params.sessionKey,
    undefined,
    params.agentId,
  );
  if (
    !entry ||
    (!isSubagentRunQueued(entry) && entry.pauseReason !== "sessions_yield") ||
    (params.runId && entry.runId !== params.runId)
  ) {
    return undefined;
  }
  const cfg = params.session?.ok
    ? params.session.value.cfg
    : (params.context.getRuntimeConfig() ?? {});
  // The dormant child does not grant cancellation authority. Capture its live
  // parent source and carry that exact requester claim through the awaited kill.
  const parentRunId = entry.requesterTurnRunId;
  const capturedParent = parentRunId
    ? getRpcSourceForGateway(parentRunId, params.context.resolveGatewayContext)
    : undefined;
  const parentSource =
    capturedParent &&
    (entry.requesterStorePath === undefined ||
      capturedParent.input.target?.storeScope === entry.requesterStorePath)
      ? capturedParent
      : undefined;
  const parentKey = entry.controllerSessionKey?.trim() || entry.requesterSessionKey;
  const controller = {
    controllerSessionKey: parentKey,
    controllerAgentId: resolveChatRunOwnerAgentId({
      sessionKey: parentKey,
      defaultAgentId: entry.requesterAgentId,
    }),
  };
  const assertCurrent = () => {
    params.assertCurrent?.();
    // Registry generation and controller scope protect the child obligation;
    // the source checks below independently protect its parent requester.
    const current = getCurrentSubagentRunOwner(subagentRuns, entry);
    if (!current || (current.execution.status === "queued" && !isSubagentRunQueued(current))) {
      throw new Error("Dormant subagent obligation changed; retry Stop.");
    }
    const ownershipError = ensureSubagentControllerOwnsRun({ cfg, controller, entry: current });
    if (ownershipError) {
      throw new Error(ownershipError);
    }
    if (params.requester.isAdmin) {
      return;
    }
    const parentIdentity = parentSource && getRpcSourceIdentity(parentSource);
    const parentLifecycleGeneration = parentSource && getRpcSourceLifecycleGeneration(parentSource);
    if (
      !parentRunId ||
      !parentSource ||
      !parentIdentity ||
      !isRpcSourceRegistered(parentSource) ||
      parentSource.input.phase === "consumed" ||
      parentSource.input.retirementRequested ||
      parentSource.input.custody.cancellationRetired ||
      parentSource.input.abortSignal.aborted ||
      !parentLifecycleGeneration ||
      !isAgentEventLifecycleGenerationCurrent(parentLifecycleGeneration) ||
      getRpcSourceProjectSessionActive(parentSource) === false ||
      resolveSessionStoreKey({
        cfg,
        sessionKey: parentIdentity.sessionKey,
        storeAgentId: controller.controllerAgentId,
      }) !== parentKey ||
      resolveChatRunOwnerAgentId(parentIdentity) !== controller.controllerAgentId ||
      !canRequesterAbortChatRun(getChatRunAbortAuthority(parentSource), params.requester, {
        requireOwnerMatch: true,
      })
    ) {
      throw new Error(
        "Unauthorized dormant subagent Stop; use its active parent requester connection or an administrator.",
      );
    }
  };
  return (async () => {
    let plan: ReturnType<typeof prepareChatSessionAbort> | undefined;
    let blocked: ErrorShape | undefined;
    let outcome: QueuedCollectorAbortOutcome = {
      ok: false,
      error: errorShape(
        ErrorCodes.UNAVAILABLE,
        "Dormant subagent cancellation was not published; retry Stop.",
      ),
    };
    let failure: { error: unknown } | undefined;
    const publishSnapshot = (result: SubagentAdminKillResult) => {
      if (
        blocked !== undefined ||
        (plan && (plan.result.unauthorized || !plan.canCascade)) ||
        getQueuedCollectorCancellationRunId(result) === undefined
      ) {
        return;
      }
      // The event owner prepares current row truth; cancellation retains its exact result.
      emitSessionsChanged(params.context, {
        sessionKey: params.sessionKey,
        agentId: params.agentId,
        reason: "abort",
      });
    };
    try {
      assertCurrent();
      let prepared = prepareSession === undefined;
      let preparation: Promise<void> | undefined;
      await killSubagentRunAdmin(
        {
          cfg,
          sessionKey: params.sessionKey,
          agentId: params.agentId,
          expectedRunId: entry.runId,
          expectedGeneration: entry.generation,
          expectedOwnerKey: entry.requesterSessionKey,
          onResult: (result) => {
            publishSnapshot(result);
            if (blocked) {
              outcome = { ok: false, error: blocked };
              return;
            }
            if (plan?.result.unauthorized) {
              outcome = {
                ok: false,
                error: errorShape(ErrorCodes.INVALID_REQUEST, "unauthorized"),
              };
              return;
            }
            if (result.found && result.error) {
              outcome = { ok: false, error: errorShape(ErrorCodes.UNAVAILABLE, result.error) };
              return;
            }
            if (plan && !plan.canCascade) {
              outcome = {
                ok: false,
                error: errorShape(
                  ErrorCodes.UNAVAILABLE,
                  "Dormant subagent was not stopped; other session work was preserved. Wait for it to finish or cancel it through its owner, then retry.",
                ),
              };
              return;
            }
            const cancelledRunId = getQueuedCollectorCancellationRunId(result);
            outcome = {
              ok: true,
              value: {
                aborted: cancelledRunId !== undefined || plan?.result.aborted === true,
                runIds: uniqueStrings([
                  ...(cancelledRunId ? [cancelledRunId] : []),
                  ...(plan?.result.runIds ?? []),
                ]),
              },
            };
          },
        },
        {
          assertCurrent,
          requiredSessionId: params.requiredSessionId,
          prepareRead: () => {
            if (prepared || !prepareSession) {
              return undefined;
            }
            return (preparation ??= prepareSession().then((session) => {
              params = {
                ...params,
                session,
                sessionId: session.ok ? session.value.entry?.sessionId : params.sessionId,
              };
              prepared = true;
            }));
          },
          onSnapshot: publishSnapshot,
          beforeSessionKill: async () => {
            assertCurrent();
            plan = prepareChatSessionAbort(
              {
                ...params,
                ops: createChatAbortOps(params.context),
                cascadeDescendants: true,
                includeProtectedRuns: params.runId ? true : params.includeProtectedRuns,
              },
              captureWorkerInferenceForSession({
                context: params.context,
                sessionId: params.sessionId,
              }),
              entry.runId,
            );
            if (params.runId && plan.hasOtherWork) {
              blocked = errorShape(
                ErrorCodes.UNAVAILABLE,
                "Other work is active in this child session; use a full-session Stop.",
              );
              return false;
            }
            plan.abort();
            return plan.canCascade;
          },
        },
      );
    } catch (error) {
      failure = { error };
      outcome = { ok: false, error: errorShapeFromError(ErrorCodes.INVALID_REQUEST, error) };
    }
    if (plan) {
      try {
        await plan.finish();
      } catch (error) {
        if (outcome.ok) {
          throw error;
        }
        throw new AggregateError(
          [failure?.error ?? outcome.error, error],
          "Dormant subagent cancellation and persistence failed",
          { cause: error },
        );
      }
    }
    return outcome;
  })();
}

type DescendantStop = Awaited<ReturnType<typeof abortControlledSubagents>>;

/** One Stop's report over several stopped runs: every child counts, any failure fails it. */
function mergeDescendantStops(merged: DescendantStop, next: DescendantStop): DescendantStop {
  if (!merged || !next) {
    return merged ?? next;
  }
  const combined = {
    killed: merged.killed + next.killed,
    labels: [...merged.labels, ...next.labels],
    cancelledRequesters: [...merged.cancelledRequesters, ...next.cancelledRequesters],
    execAborted: merged.execAborted || next.execAborted,
    ...(merged.continuationRetired || next.continuationRetired
      ? { continuationRetired: true as const }
      : {}),
  };
  if (merged.status === "error" || next.status === "error") {
    const failures = [merged, next].filter((stop) => stop.status === "error");
    return {
      ...combined,
      status: "error",
      failed: failures.reduce((sum, stop) => sum + stop.failed, 0),
      error: failures.map((stop) => stop.error).join("; "),
    };
  }
  return { ...merged, ...combined };
}

export async function abortChatRunsForSessionKeyWithPartials(
  initialParams: ChatSessionAbortParams,
  prepareSession?: () => Promise<ChatAbortSessionSnapshot>,
): Promise<ChatSessionAbortResult> {
  let params = initialParams;
  if (params.cascadeDescendants) {
    const dormantAbort = abortDormantSubagentSession(params, prepareSession);
    if (dormantAbort) {
      const result = await dormantAbort;
      return result.ok
        ? { ...result.value, unauthorized: false }
        : { aborted: false, runIds: [], unauthorized: false, error: result.error };
    }
  }
  let plan = prepareChatSessionAbort(params, captureWorkerInferenceForSession(params));
  let result = plan.result;
  const prepare = prepareSession
    ? async () => {
        const session = await prepareSession();
        params = {
          ...params,
          session,
          sessionId: session.ok ? session.value.entry?.sessionId : params.sessionId,
        };
        plan = prepareChatSessionAbort(params, captureWorkerInferenceForSession(params));
        result = plan.result;
        return { execCancellation: plan.commands, sessionOrigin: plan.sessionOrigin };
      }
    : undefined;
  let descendants: Awaited<ReturnType<typeof abortControlledSubagents>>;
  let failure: { error: unknown } | undefined;
  // Authority over work with no recorded owner (the session's creator) needs the loaded
  // session: load it before choosing how much of the session this Stop cancels.
  const preparedEarly = Boolean(params.cascadeDescendants && !plan.canCascade && prepare);
  try {
    if (preparedEarly) {
      await prepare?.();
    }
    if (params.cascadeDescendants && plan.canCascade) {
      descendants = await abortControlledSubagents({
        cfg: params.session?.ok ? params.session.value.cfg : params.context.getRuntimeConfig(),
        sessionKey: params.sessionKey,
        agentId: params.agentId,
        sessionId: params.sessionId,
        yieldedRequesterRunId: params.yieldedRequesterRunId,
        lifecycleRevision: params.session?.ok
          ? params.session.value.entry?.lifecycleRevision
          : undefined,
        execCancellation: plan.commands,
        sessionOrigin: plan.sessionOrigin,
        prepareSelection:
          prepare && !preparedEarly ? { acceptsRequest: plan.acceptsRequest, prepare } : undefined,
        assertCurrent: params.assertCurrent,
        beforeKill: async () => {
          plan.abort();
          return plan.canCascade;
        },
        stopSource: isExplicitRunStopSource(params.stopSource) ? params.stopSource : undefined,
      });
    } else {
      if (prepare && !preparedEarly) {
        await prepare();
      }
      // A user's run-less Stop also stops what the stopped turns started: each stopped run
      // cascades to its own descendants, as an exact-run Stop does. Work this Stop did not
      // stop, such as a preserved side run, another person's run or an earlier finished
      // turn, keeps its children; sessions.abort and /stop stop the whole session. Native
      // children follow their turn's exec custody, which ends when the turn unwinds, so it
      // is captured for every selected run before any parent stops.
      const custody = params.announceRunStopped
        ? new Map(
            plan.selectedRunIds.map((runId) => [
              runId,
              captureExecRequestCancellation({
                runId,
                sessionKey: params.sessionKey,
                sessionId: params.sessionId,
                agentId: params.agentId,
              }),
            ]),
          )
        : undefined;
      plan.abort();
      for (const runId of result.runIds) {
        const execCancellation = custody?.get(runId);
        if (!execCancellation) {
          continue;
        }
        const next = await abortControlledSubagents({
          cfg: params.session?.ok ? params.session.value.cfg : params.context.getRuntimeConfig(),
          sessionKey: params.sessionKey,
          agentId: params.agentId,
          sessionId: params.sessionId,
          requesterTurnRunId: runId,
          execCancellation,
          lifecycleRevision: params.session?.ok
            ? params.session.value.entry?.lifecycleRevision
            : undefined,
          assertCurrent: params.assertCurrent,
          parentStopAccepted: () => true,
        });
        descendants = mergeDescendantStops(descendants, next);
      }
    }
    if (!result.unauthorized && !result.error) {
      params.assertCurrent?.();
      params.onCancellationStarted?.();
    }
  } catch (error) {
    failure = { error };
  }
  // Cancellation consumed these buffers before awaited descendant work could fail.
  await settleChatAbortPersistence(() => plan.finish(), failure);
  return {
    ...result,
    aborted:
      result.aborted ||
      Boolean(descendants?.killed || descendants?.continuationRetired || descendants?.execAborted),
    descendants,
  };
}
