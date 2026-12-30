import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { isCronRunSessionKey } from "../../sessions/session-key-utils.js";
import { mergeAcceptedSessionSpawnsForRun } from "../accepted-session-spawn.js";
import { withFollowupRequest } from "../subagents/completion/session-followup-completion.js";
import type { FollowupRequest } from "../subagents/completion/session-followup-completion.types.js";
import { subagentRuns } from "../subagents/registry/subagent-registry-memory.js";
import {
  prepareSubagentTaskLaunch,
  stageSubagentTaskPeerFollowup,
} from "../subagents/registry/subagent-task-capacity.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import {
  getInProcessGatewayToolContext,
  runWithGatewayToolCleanupContext,
} from "./in-process-gateway.js";
import { prepareSessionsSendFollowup } from "./sessions-send-followup-custody.js";
import { sendFailure } from "./sessions-send-helpers.js";
import { startSessionsSendReplyFlow } from "./sessions-send-reply-flow.js";
import {
  startSessionsSendAgentRun,
  trySessionsSendActiveRunDelivery,
} from "./sessions-send-tool.delivery.js";
import type { AgentStepSession } from "./sessions-send-tool.types.js";
import { jsonResult } from "./tool-results.js";

export async function startSessionsSendFollowup(
  request: FollowupRequest | undefined,
  params: Parameters<typeof startSessionsSendAgentRun>[0],
  replyContext: Omit<
    Parameters<typeof startSessionsSendReplyFlow>[0],
    "runId" | "skip" | "completion" | "reply"
  >,
) {
  const dispatch = () => startSessionsSendAgentRun(params);
  const start = request ? await withFollowupRequest(request, dispatch) : await dispatch();
  const completion = request?.completion;
  if (!start.ok) {
    if (completion?.accepted && request) {
      await startSessionsSendReplyFlow({
        ...replyContext,
        runId: request.runId,
        completion,
        skip: false,
        targetSessionKey: request.targetSessionKey,
        targetAgentId: request.targetAgentId,
        requesterAgentId: request.requesterAgentId,
        requesterSessionKey: request.requesterSessionKey,
        replyMode: replyContext.replyMode === "self" ? "self" : "one-way",
        notifyRequesterOnWaitFailure: true,
      });
      return {
        start: {
          ...start,
          selfHeld: undefined,
          result: jsonResult({
            ...start.result.details,
            sentBeforeError: true,
          }),
        },
        completion,
      };
    }
    completion?.close();
    if (!completion) {
      request?.custody.release();
    }
  } else if (request && !completion) {
    request.custody.release();
    throw new Error("Gateway did not retain followup result custody; inspect the accepted run.");
  }
  return { start, completion };
}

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

export async function dispatchSessionsSendFollowup(
  params: Parameters<typeof startSessionsSendAgentRun>[0],
  replyContext: Parameters<typeof startSessionsSendFollowup>[2],
  options: {
    message: string;
    waitForReply?: boolean;
    ownChild: boolean;
    persistentChildAccess?: boolean;
    nativeChild: boolean;
    requesterSessionKey: string;
    requesterAgentId: string;
    requesterTurnRunId?: string;
    targetSession?: AgentStepSession & { label?: string };
    withRequesterAuthority?: <T>(run: () => T) => T;
  },
) {
  const caller = getGatewayToolCallerIdentity();
  const instance = caller?.operationalRunInstance;
  const sameRequester = replyContext.requesterSessionKey === options.requesterSessionKey;
  const isCronRequester = isCronRunSessionKey(options.requesterSessionKey);
  const nativeFollowup = options.nativeChild && sameRequester;
  const ownedNativeChild = nativeFollowup && options.ownChild;
  const registryTurn =
    ownedNativeChild && (!params.expectedSessionId || options.persistentChildAccess)
      ? options.requesterTurnRunId
      : undefined;
  if (registryTurn && !replyContext.requesterSession) {
    throw new Error("Child followup completion requires its original requester session.");
  }
  const active = await trySessionsSendActiveRunDelivery(params, options.ownChild);
  if ("ok" in active) {
    return { start: active, completion: undefined, registryCompletion: false };
  }
  const limit = params.cfg.agents?.defaults?.subagents?.maxConcurrentPerTask;
  const target = params.sessionStoreTarget;
  using launch =
    ownedNativeChild && instance
      ? prepareSubagentTaskLaunch(
          limit,
          options.requesterSessionKey,
          caller,
          options.requesterTurnRunId,
        )
      : undefined;
  const completionTurn = isCronRequester ? undefined : registryTurn;
  if (options.waitForReply && launch?.callerUsesTaskSlot) {
    let guidance = "Send with timeoutSeconds: 0 and use sessions_yield for pending child results.";
    if (!completionTurn) {
      guidance =
        "No automatic reply is scheduled. If the child can use sessions_send, retry with timeoutSeconds: 0 and ask it to send its result back to this session. End this turn to free the slot.";
      if (params.targetSessionEntry?.completionOwnerSessionKey === options.requesterSessionKey) {
        guidance +=
          " This child's report won't wake you. Arrange to read it on your next turn, or check the child's history if authorized.";
      }
    }
    return {
      start: {
        ok: false as const,
        selfHeld: undefined,
        result: sendFailure(
          "forbidden",
          `Cannot wait synchronously for a child turn sharing this task's execution limit. Nothing was sent. ${guidance}`,
          replyContext.displayKey,
          params.runId,
        ),
      },
      completion: undefined,
      registryCompletion: false,
    };
  }
  launch?.bind(params.runId, target.canonicalKey, params.preparedTargetSessionId);
  using _ =
    limit && nativeFollowup && !options.ownChild && !active.fallbackSessionKey
      ? stageSubagentTaskPeerFollowup(caller, options, target, params.runId)
      : undefined;
  const ownSessionCompletion =
    replyContext.replyMode === "self" &&
    options.requesterSessionKey === target.canonicalKey &&
    options.requesterAgentId === params.sendParams.agentId &&
    getInProcessGatewayToolContext()?.lifecycleRuntime !== undefined;
  const request =
    (registryTurn ||
      ownSessionCompletion ||
      (replyContext.replyMode === "one-way" && options.ownChild)) &&
    sameRequester
      ? await prepareSessionsSendFollowup({
          runId: params.runId,
          requesterTurnRunId: options.requesterTurnRunId,
          withRequesterAuthority: options.withRequesterAuthority,
          requesterAgentId: options.requesterAgentId,
          requesterSessionKey: options.requesterSessionKey,
          targetAgentId: params.sendParams.agentId,
          targetSessionKey: target.canonicalKey,
        })
      : undefined;
  const assertCurrent = () => request?.custody.assertCurrent();
  const admission = registryTurn
    ? openChildFollowupAdmission(assertCurrent, params.assertDispatchCurrent)
    : undefined;
  const { start, completion } = await startSessionsSendFollowup(
    registryTurn ? undefined : request,
    {
      ...params,
      ...active,
      ...(admission
        ? { retainAcceptance: true, assertDispatchCurrent: admission.assertDispatchCurrent }
        : {}),
    },
    replyContext,
  );
  try {
    if (start.ok && registryTurn) {
      const { registerSubagentRun } = await import("../subagents/registry/subagent-registry.js");
      const childSessionKey = start.a2aSessionKey ?? target.canonicalKey;
      const claim = async () => {
        assertCurrent();
        await registerSubagentRun(
          {
            runId: start.runId,
            gatewayContextResolver: caller?.gatewayContextResolver,
            childSessionKey,
            sessionEntry: options.targetSession,
            childAgentId: target.agentId,
            requesterSessionKey: options.requesterSessionKey,
            requesterDisplayKey: options.requesterSessionKey,
            requesterAgentId: options.requesterAgentId,
            requesterTurnRunId: registryTurn,
            requesterOrigin: replyContext.requesterOrigin,
            task: options.message,
            label: options.targetSession?.label,
            cleanup: "keep",
            spawnMode: "session",
            expectsCompletionMessage: Boolean(completionTurn),
            completionTarget: completionTurn ? "parent" : undefined,
            completionRequesterSessionId: replyContext.requesterSession?.sessionId,
            completionRequesterLifecycleRevision: replyContext.requesterSession?.lifecycleRevision,
          },
          {
            assertCurrent,
            assertPublicationCurrent: () => request?.custody.assertCurrent(),
            acceptedRunReplay: true,
            requesterRunInstance: instance,
          },
        );
        if (completionTurn && request?.requesterAuthority) {
          const entry = subagentRuns.get(start.runId);
          if (!entry) {
            throw new Error("Accepted child followup has no registry owner.");
          }
          request.requesterAuthority.bind({ entry, runs: subagentRuns });
        }
      };
      await (request ? request.custody.runWithRequester(claim) : claim());
      assertCurrent();
      if (instance) {
        mergeAcceptedSessionSpawnsForRun(instance, [
          {
            runId: start.runId,
            childSessionKey,
            expectsCompletionMessage: Boolean(completionTurn),
          },
        ]);
      }
    }
  } catch (error) {
    let failure = error;
    if (start.ok && completionTurn) {
      const runId = start.runId;
      if (instance) {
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
      completion,
      registryCompletion: false,
    };
  } finally {
    admission?.close();
    if (registryTurn) {
      request?.custody.release();
    }
  }
  return {
    start,
    completion,
    registryCompletion: Boolean(start.ok && completionTurn),
  };
}
