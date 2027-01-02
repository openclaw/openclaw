import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { bindGatewayLifecycleRequest } from "../../gateway/server-lifecycle-runtime-context.js";
import { isCronRunSessionKey } from "../../sessions/session-key-utils.js";
import {
  mergeAcceptedSessionSpawnsForRun,
  type AcceptedSessionSpawn,
} from "../accepted-session-spawn.js";
import { getLatestLiveSubagentRunByChildSessionKey } from "../subagents/registry/subagent-registry-read.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import {
  callAgentToolGatewayRequest,
  getInProcessGatewayToolContext,
  runWithGatewayToolCleanupContext,
} from "./in-process-gateway.js";
import { prepareSessionsSendFollowup } from "./sessions-send-followup-custody.js";
import type { SessionsSendReplyContext } from "./sessions-send-reply-flow.js";
import {
  startSessionsSendAgentRun,
  trySessionsSendActiveRunDelivery,
} from "./sessions-send-tool.delivery.js";
import type { AgentStepSession } from "./sessions-send-tool.types.js";
import { jsonResult } from "./tool-results.js";

function openChildFollowupAdmission(assertCurrent: () => void, assertDispatchCurrent?: () => void) {
  let checks: { assertCurrent: () => void; assertDispatchCurrent?: () => void } | undefined = {
    assertCurrent,
    assertDispatchCurrent,
  };
  return {
    assertDispatchCurrent: () => {
      if (!checks) {
        throw new Error("Child followup admission was closed.");
      }
      checks.assertCurrent();
      checks.assertDispatchCurrent?.();
    },
    close: () => {
      checks = undefined;
    },
  };
}

/**
 * Starts a sessions_send turn. An own helper's run is registered, so its result reaches the caller
 * like any other helper's. Inside a turn that happens at once; outside one, only if the caller
 * stops waiting before the helper has answered.
 */
export async function dispatchSessionsSendFollowup(
  params: Parameters<typeof startSessionsSendAgentRun>[0],
  replyContext: SessionsSendReplyContext,
  options: {
    message: string;
    ownChild: boolean;
    supervised: boolean;
    persistentChildAccess?: boolean;
    reportsHere?: boolean;
    requesterSessionKey: string;
    requesterAgentId: string;
    requesterTurnRunId?: string;
    targetSession?: AgentStepSession & { label?: string };
  },
) {
  const caller = getGatewayToolCallerIdentity();
  const instance = caller?.operationalRunInstance;
  const returnsResult =
    (options.ownChild || options.reportsHere) &&
    replyContext.requesterSessionKey === options.requesterSessionKey;
  const requesterTurn =
    returnsResult &&
    (options.supervised || options.reportsHere) &&
    (!params.expectedSessionId || options.persistentChildAccess)
      ? options.requesterTurnRunId
      : undefined;
  if (requesterTurn && !replyContext.requesterSession) {
    throw new Error("Child followup completion requires its original requester session.");
  }
  const active = await trySessionsSendActiveRunDelivery(params, options.ownChild);
  const registryTurn = "ok" in active ? undefined : requesterTurn;
  const completionTurn = isCronRunSessionKey(options.requesterSessionKey)
    ? undefined
    : registryTurn;
  const selfReply =
    replyContext.replyMode === "self" &&
    options.requesterSessionKey === params.sessionStoreTarget.canonicalKey &&
    options.requesterAgentId === params.sendParams.agentId &&
    getInProcessGatewayToolContext()?.lifecycleRuntime !== undefined;
  const custody =
    !("ok" in active) &&
    (selfReply || (returnsResult && (registryTurn || replyContext.replyMode === "one-way")))
      ? await prepareSessionsSendFollowup({
          requesterAgentId: options.requesterAgentId,
          requesterSessionKey: options.requesterSessionKey,
          targetAgentId: params.sendParams.agentId,
          targetSessionKey: params.sessionStoreTarget.canonicalKey,
        })
      : undefined;
  const assertCurrent = () => custody?.assertCurrent();
  const admission = registryTurn
    ? openChildFollowupAdmission(assertCurrent, params.assertDispatchCurrent)
    : undefined;
  let start: Awaited<ReturnType<typeof startSessionsSendAgentRun>>;
  try {
    start =
      "ok" in active
        ? active
        : await startSessionsSendAgentRun({
            ...params,
            ...active,
            ...(custody && !selfReply ? { retainAcceptance: true } : {}),
            ...(admission ? { assertDispatchCurrent: admission.assertDispatchCurrent } : {}),
          });
  } catch (error) {
    custody?.release();
    throw error;
  }
  const childSessionKey = () =>
    (start.ok ? start.a2aSessionKey : undefined) ?? params.sessionStoreTarget.canonicalKey;
  const register = async (runId: string, turnRunId: string | undefined, owesReply: boolean) => {
    const { registerSubagentRun } = await import("../subagents/registry/subagent-registry.js");
    await registerSubagentRun(
      {
        runId,
        gatewayContextResolver: caller?.gatewayContextResolver,
        childSessionKey: childSessionKey(),
        sessionEntry: options.targetSession,
        childAgentId: params.sessionStoreTarget.agentId,
        ...(options.reportsHere ? { controllerSessionKey: childSessionKey() } : {}),
        permissionCeiling: params.senderPermissionMode,
        requesterSessionKey: options.requesterSessionKey,
        requesterDisplayKey: options.requesterSessionKey,
        requesterAgentId: options.requesterAgentId,
        requesterTurnRunId: turnRunId,
        requesterOrigin: replyContext.requesterOrigin,
        task: options.message,
        label: options.targetSession?.label,
        cleanup: "keep",
        spawnMode: "session",
        expectsCompletionMessage: owesReply,
        completionTarget: owesReply && !options.reportsHere ? "parent" : undefined,
        completionRequesterSessionId: replyContext.requesterSession?.sessionId,
        completionRequesterLifecycleRevision: replyContext.requesterSession?.lifecycleRevision,
      },
      {
        assertCurrent,
        assertPublicationCurrent: assertCurrent,
        acceptedRunReplay: true,
        requesterRunInstance: turnRunId ? instance : undefined,
      },
    );
  };
  if (custody && !registryTurn && start.ok && start.targetDisposition === "queued") {
    const observe = bindGatewayLifecycleRequest(caller?.gatewayContextResolver);
    const observeRun = async <T>(request: Parameters<typeof observe<T>>[0]) => {
      custody.assertCurrent();
      const call =
        selfReply || getInProcessGatewayToolContext()?.lifecycleRuntime
          ? observe
          : (replyContext.callGateway ?? callAgentToolGatewayRequest);
      const result = await call<T>(request);
      custody.assertCurrent();
      return result;
    };
    const { runId } = start;
    return {
      start,
      registryCompletion: false,
      heldReply: {
        observeRun,
        assertCurrent: custody.assertStillAllowed,
        register: selfReply
          ? undefined
          : () => custody.runWithRequester(() => register(runId, undefined, true)),
        release: custody.release,
      },
    };
  }
  try {
    if (start.ok && start.steeredRunId && returnsResult) {
      const { announceSteeredSubagentRun } =
        await import("../subagents/registry/subagent-registry-requester-yield.js");
      await announceSteeredSubagentRun({
        runId: start.steeredRunId,
        requesterSessionKey: options.requesterSessionKey,
        requesterAgentId: options.requesterAgentId,
      });
    }
    if (start.ok && registryTurn) {
      const accepted = start;
      const claim = async (): Promise<AcceptedSessionSpawn> => {
        assertCurrent();
        if (accepted.targetDisposition !== "steered") {
          await register(accepted.runId, registryTurn, Boolean(completionTurn));
          return {
            runId: accepted.runId,
            childSessionKey: childSessionKey(),
            expectsCompletionMessage: Boolean(completionTurn),
          };
        }
        const { claimSteeredHelper } =
          await import("../subagents/registry/subagent-registry-requester-yield.js");
        const expected = accepted.steeredRunId
          ? getLatestLiveSubagentRunByChildSessionKey(
              childSessionKey(),
              (entry) => entry.runId === accepted.steeredRunId,
              params.sessionStoreTarget.agentId,
            )
          : undefined;
        const claimed = expected
          ? await claimSteeredHelper({
              caller,
              expected,
              requesterSessionKey: options.requesterSessionKey,
              requesterAgentId: options.requesterAgentId,
              requesterTurnRunId: registryTurn,
              requesterRunInstance: instance,
              assertCurrent,
            })
          : undefined;
        if (!claimed) {
          throw new Error(
            "Steering was admitted, but its completion could not be claimed. Inspect the target before retrying.",
          );
        }
        return claimed;
      };
      const spawn = await (custody ? custody.runWithRequester(claim) : claim());
      assertCurrent();
      if (instance) {
        mergeAcceptedSessionSpawnsForRun(instance, [spawn]);
      }
    }
  } catch (error) {
    let failure = error;
    if (start.ok && completionTurn) {
      const runId = start.targetDisposition === "steered" ? start.steeredRunId : start.runId;
      if (runId && instance) {
        try {
          const { reconcileRequesterTurnClaimForRun } =
            await import("../subagents/registry/subagent-registry-requester-claim.js");
          await runWithGatewayToolCleanupContext(() =>
            reconcileRequesterTurnClaimForRun({
              runId,
              requesterSessionKey: options.requesterSessionKey,
              requesterAgentId: options.requesterAgentId,
              requesterRunInstance: instance,
            }),
          );
        } catch (reconciliationError) {
          failure = new AggregateError(
            [error, reconciliationError],
            "Accepted child completion could not be reconciled with its requester.",
          );
        }
      }
    }
    return {
      start: {
        ok: false as const,
        selfHeld: undefined,
        result: jsonResult({
          runId: start.ok ? start.runId : params.runId,
          status: "error",
          error: formatErrorMessage(failure),
          sentBeforeError: true,
          sessionKey: replyContext.displayKey,
        }),
      },
      registryCompletion: false,
    };
  } finally {
    admission?.close();
    custody?.release();
  }
  return { start, registryCompletion: Boolean(start.ok && completionTurn) };
}
