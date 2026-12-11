import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
} from "../../../packages/gateway-protocol/src/index.js";
import { captureExecRequestCancellation } from "../../agents/bash-process-control.js";
import { abortControlledSubagents } from "../../agents/subagents/cancel-descendants.js";
import { captureDormantSubagentStop } from "../../agents/subagents/dormant-stop.js";
import { isAgentEventLifecycleGenerationCurrent } from "../../infra/agent-events.js";
import {
  getRpcSourceForGateway,
  getRpcSourceLifecycleGeneration,
  getRpcSourceProjectSessionActive,
  isRpcSourceRegistered,
} from "../../sessions/session-controller.rpc-sources.js";
import { findSessionControllerEntries } from "../../sessions/session-controller.state.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { isExplicitRunStopSource } from "../../sessions/session-run-stopped.js";
import { captureWorkerInferenceForSession, createChatAbortOps } from "../chat-abort-ops.js";
import { resolveChatRunOwnerAgentId } from "../chat-run-owner.js";
import { errorShapeFromError } from "../error-shape.js";
import { resolveSessionSubscriptionKey } from "../session-subscription-keys.js";
import { canRequesterAbortChatRun, getChatRunAbortAuthority } from "./chat-abort-authorization.js";
import type { ChatSessionAbortParams, ChatSessionAbortResult } from "./chat-abort-runtime.types.js";
import { prepareChatSessionAbort } from "./chat-abort-session-plan.js";
import {
  settleChatAbortPersistence,
  type QueuedCollectorAbortOutcome,
  type ChatAbortSessionSnapshot,
} from "./chat-aborted-partial.js";
import { emitSessionsChanged } from "./session-change-event.js";

function captureRetryStop(params: Omit<ChatSessionAbortParams, "ops">) {
  if (params.retryStop) {
    return params.retryStop;
  }
  const agentId = resolveChatRunOwnerAgentId(params);
  const captured =
    agentId &&
    !params.runId &&
    params.announceRunStopped &&
    isExplicitRunStopSource(params.stopSource)
      ? params.context.captureSessionRetryStop?.(
          resolveSessionSubscriptionKey(params.sessionKey, agentId),
          params.retryArmId,
        )
      : undefined;
  return captured ?? (() => []);
}

/** Stops registry-owned work that has no active executor to reach through ordinary abort. */
export function abortDormantSubagentSession(
  initialParams: Omit<ChatSessionAbortParams, "ops">,
  dormant: NonNullable<ReturnType<typeof captureDormantSubagentStop>>,
  prepareSession?: () => Promise<ChatAbortSessionSnapshot>,
): Promise<QueuedCollectorAbortOutcome> {
  let params = { ...initialParams, retryStop: captureRetryStop(initialParams) };
  const cfg = params.session?.ok
    ? params.session.value.cfg
    : (params.context.getRuntimeConfig() ?? {});
  // The dormant child does not grant cancellation authority. Capture its live
  // parent source and carry that exact requester claim through the awaited kill.
  const parentRunId = dormant.parent.runId;
  const parentKey = dormant.parent.sessionKey;
  const controllerAgentId = resolveChatRunOwnerAgentId({
    sessionKey: parentKey,
    defaultAgentId: dormant.parent.agentId,
  });
  const capturedParent = parentRunId
    ? getRpcSourceForGateway(parentRunId, params.context.resolveGatewayContext)
    : undefined;
  // The parent turn is the one running in the parent chat; membership, not copied ids, selects it.
  const parentOwners = new Set(
    findSessionControllerEntries(
      parentKey,
      dormant.parent.storePath === undefined
        ? undefined
        : captureSessionTarget({
            storeScope: dormant.parent.storePath,
            sessionKey: parentKey,
            agentId: controllerAgentId,
          }),
    ),
  );
  const parentSource =
    capturedParent && parentOwners.has(capturedParent.input.mailbox.owner)
      ? capturedParent
      : undefined;
  const assertCurrent = () => {
    params.assertCurrent?.();
    // Registry generation and controller scope protect the child obligation;
    // the source checks below independently protect its parent requester.
    dormant.assertCurrent(cfg, controllerAgentId);
    if (params.requester.isAdmin) {
      return;
    }
    const parentLifecycleGeneration = parentSource && getRpcSourceLifecycleGeneration(parentSource);
    if (
      !parentRunId ||
      !parentSource ||
      !isRpcSourceRegistered(parentSource) ||
      parentSource.input.phase === "consumed" ||
      parentSource.input.retirementRequested ||
      parentSource.input.custody.cancellationRetired ||
      parentSource.input.abortSignal.aborted ||
      !parentLifecycleGeneration ||
      !isAgentEventLifecycleGenerationCurrent(parentLifecycleGeneration) ||
      getRpcSourceProjectSessionActive(parentSource) === false ||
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
    const publishSnapshot = (cancelledRunId: string | undefined) => {
      if (
        blocked !== undefined ||
        (plan && (plan.result.unauthorized || !plan.canCascade)) ||
        cancelledRunId === undefined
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
      await dormant.stop(cfg, {
        onResult: (result) => {
          publishSnapshot(result.cancelledRunId);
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
          if (result.error) {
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
          const { cancelledRunId } = result;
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
            dormant.runId,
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
      });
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
  let params = { ...initialParams, retryStop: captureRetryStop(initialParams) };
  if (params.cascadeDescendants && !params.requester.participationOnly) {
    const dormant = captureDormantSubagentStop(params);
    if (dormant) {
      const result = await abortDormantSubagentSession(params, dormant, prepareSession);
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
      for (const runId of custody ? [...result.runIds] : []) {
        const next = await abortControlledSubagents({
          cfg: params.session?.ok ? params.session.value.cfg : params.context.getRuntimeConfig(),
          sessionKey: params.sessionKey,
          agentId: params.agentId,
          sessionId: params.sessionId,
          requesterTurnRunId: runId,
          execCancellation: custody?.get(runId),
          lifecycleRevision: params.session?.ok
            ? params.session.value.entry?.lifecycleRevision
            : undefined,
          assertCurrent: params.assertCurrent,
          stopSource: isExplicitRunStopSource(params.stopSource) ? params.stopSource : undefined,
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
    // Cancelling the stopped runs' leftover commands is not a stop of its own.
    aborted: result.aborted || Boolean(descendants?.killed || descendants?.continuationRetired),
    descendants,
  };
}
