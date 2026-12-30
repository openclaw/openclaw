import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import {
  withSessionSendLaunchRestriction,
  type SessionSendLaunchRestriction,
} from "../../gateway/session-send-delivery.js";
import { readRpcSourceLaunchRestriction } from "../../sessions/session-controller.rpc-sources.js";
import { isCronRunSessionKey } from "../../sessions/session-key-utils.js";
import {
  mergeAcceptedSessionSpawnsForRun,
  type AcceptedSessionSpawn,
} from "../accepted-session-spawn.js";
import { withFollowupRequest } from "../subagents/completion/session-followup-completion.js";
import type { FollowupRequest } from "../subagents/completion/session-followup-completion.types.js";
import { subagentRuns } from "../subagents/registry/subagent-registry-memory.js";
import { getLatestLiveSubagentRunByChildSessionKey } from "../subagents/registry/subagent-registry-read.js";
import type { SubagentRunRecord } from "../subagents/registry/subagent-registry.types.js";
import type { LaunchBinding } from "../subagents/spawn/subagent-launch-budget.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import {
  getInProcessGatewayToolContext,
  runWithGatewayToolCleanupContext,
} from "./in-process-gateway.js";
import { prepareSessionsSendFollowup } from "./sessions-send-followup-custody.js";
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
  restriction?: SessionSendLaunchRestriction,
) {
  const submit = () => startSessionsSendAgentRun(params);
  const dispatch = restriction
    ? () => withSessionSendLaunchRestriction(restriction, submit)
    : submit;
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
    ownChild: boolean;
    persistentChildAccess?: boolean;
    nativeChild: boolean;
    nativePeer?: boolean;
    retainedSelfLaunch?: LaunchBinding;
    requesterSessionKey: string;
    requesterAgentId: string;
    requesterTurnRunId?: string;
    requesterSession?: { sessionId: string; storePath: string };
    targetStorePath?: string;
    targetSession?: AgentStepSession &
      Pick<InternalSessionEntry, "label" | "$subagentLaunchTurns" | "$subagentTaskLaunches">;
    withRequesterAuthority?: <T>(run: () => T) => T;
  },
) {
  const caller = getGatewayToolCallerIdentity();
  const instance = caller?.operationalRunInstance;
  const sameRequester = replyContext.requesterSessionKey === options.requesterSessionKey;
  const isCronRequester = isCronRunSessionKey(options.requesterSessionKey);
  const requesterTurn =
    (!params.expectedSessionId || options.persistentChildAccess) &&
    options.nativeChild &&
    sameRequester &&
    options.ownChild
      ? options.requesterTurnRunId
      : undefined;
  if (requesterTurn && !replyContext.requesterSession) {
    throw new Error("Child followup completion requires its original requester session.");
  }
  const active = await trySessionsSendActiveRunDelivery(params, options.ownChild);
  const startsChildTurn = options.ownChild && !("ok" in active);
  const registryTurn = startsChildTurn ? requesterTurn : undefined;
  const { agentId, canonicalKey: sessionKey } = params.sessionStoreTarget;
  const sameSession =
    options.requesterAgentId === agentId && options.requesterSessionKey === sessionKey;
  const nativeSelf = options.nativePeer && sameSession;
  const requiresTaskBinding = (options.ownChild && options.nativeChild) || nativeSelf;
  const peer =
    options.nativePeer &&
    !sameSession &&
    options.requesterSession &&
    options.requesterTurnRunId &&
    (options.targetSession?.$subagentLaunchTurns?.length ||
      options.targetSession?.$subagentTaskLaunches?.length)
      ? options.targetSession
      : undefined;
  let launch: Pick<SubagentRunRecord, "launchOrigin" | "restrictedLaunchOrigin"> | undefined;
  let selfLaunch = nativeSelf ? options.retainedSelfLaunch : undefined;
  let restriction: SessionSendLaunchRestriction | undefined;
  if (
    !("ok" in active) &&
    !params.targetSessionEntry?.swarmCollector &&
    params.cfg.agents?.defaults?.subagents?.maxLaunchesPerTask !== undefined &&
    (requiresTaskBinding || peer)
  ) {
    const sender =
      options.requesterSession ?? (sameRequester ? replyContext.requesterSession : undefined);
    const missingTask = sameSession
      ? "Self-send requires its original task session."
      : "Child followup requires its original task session.";
    if (!sender || !options.targetSession || (!options.requesterTurnRunId && !selfLaunch)) {
      throw new Error(missingTask);
    }
    const { bindContinuationTurn, prepareLaunchContinuation } =
      await import("../subagents/spawn/subagent-launch-budget.js");
    params.assertSendCurrent?.();
    const prepared = options.requesterTurnRunId
      ? await prepareLaunchContinuation({
          agentId: options.requesterAgentId,
          sessionKey: options.requesterSessionKey,
          sessionId: sender.sessionId,
          storePath: options.requesterSession?.storePath,
          runId: options.requesterTurnRunId,
          liveRestriction: () =>
            readRpcSourceLaunchRestriction(
              options.requesterTurnRunId,
              {
                agentId: options.requesterAgentId,
                sessionKey: options.requesterSessionKey,
                sessionId: sender.sessionId,
              },
              instance,
              caller?.gatewayContextResolver,
            ),
          sharedWith: peer ? { agentId, sessionKey, entry: peer } : undefined,
        })
      : selfLaunch;
    if (prepared === undefined && requiresTaskBinding) {
      throw new Error(missingTask);
    }
    if (prepared !== undefined) {
      params.assertSendCurrent?.();
      const target = { agentId, sessionKey, sessionId: options.targetSession.sessionId };
      const bound = await bindContinuationTurn(prepared.origin, {
        assertCommitAllowed: params.assertSendCurrent,
        restrictedOrigin: prepared.restrictedOrigin,
        isReplay: () =>
          getInProcessGatewayToolContext(caller?.gatewayContextResolver)?.dedupe.has(
            `agent:${params.runId}`,
          ) === true,
        ...target,
        storePath: options.targetStorePath ?? params.sessionStoreTarget.storePath,
        runId: params.runId,
      });
      const related = prepared.origin ?? prepared.restrictedOrigin;
      if (nativeSelf) {
        selfLaunch = bound ? prepared : { origin: null, restrictedOrigin: related };
      }
      if (!bound) {
        restriction = { runId: params.runId, target, origin: related ?? null };
      }
      launch = prepared.origin
        ? { launchOrigin: prepared.origin, restrictedLaunchOrigin: restriction?.origin }
        : { restrictedLaunchOrigin: prepared.restrictedOrigin ?? null };
    }
  }
  const completionTurn = isCronRequester ? undefined : registryTurn;
  const ownSessionCompletion =
    replyContext.replyMode === "self" &&
    options.requesterSessionKey === params.sessionStoreTarget.canonicalKey &&
    options.requesterAgentId === params.sendParams.agentId &&
    getInProcessGatewayToolContext()?.lifecycleRuntime !== undefined;
  const request =
    !("ok" in active) &&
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
          targetSessionKey: params.sessionStoreTarget.canonicalKey,
        })
      : undefined;
  const assertCurrent = () => request?.custody.assertCurrent();
  const admission = registryTurn
    ? openChildFollowupAdmission(assertCurrent, params.assertDispatchCurrent)
    : undefined;
  const { start, completion } =
    "ok" in active
      ? { start: active, completion: undefined }
      : await startSessionsSendFollowup(
          registryTurn ? undefined : request,
          {
            ...params,
            ...active,
            ...(admission
              ? { retainAcceptance: true, assertDispatchCurrent: admission.assertDispatchCurrent }
              : {}),
          },
          replyContext,
          restriction,
        );
  try {
    if (start.ok && registryTurn) {
      const { registerSubagentRun, adoptSubagentRunForRequesterTurn } =
        await import("../subagents/registry/subagent-registry.js");
      const claim = async () => {
        assertCurrent();
        const childSessionKey = start.a2aSessionKey ?? params.sessionStoreTarget.canonicalKey;
        let accepted: AcceptedSessionSpawn | undefined;
        if (start.targetDisposition === "steered") {
          const expected = start.steeredRunId
            ? getLatestLiveSubagentRunByChildSessionKey(
                childSessionKey,
                (entry) => entry.runId === start.steeredRunId,
                params.sessionStoreTarget.agentId,
              )
            : undefined;
          if (expected) {
            accepted = await adoptSubagentRunForRequesterTurn({
              expected,
              requesterSessionKey: options.requesterSessionKey,
              requesterAgentId: options.requesterAgentId,
              requesterTurnRunId: registryTurn,
              requesterRunInstance: instance,
              assertCurrent,
            });
          }
          if (!accepted) {
            throw new Error(
              "Steering was admitted, but its completion could not be claimed. Inspect the target before retrying.",
            );
          }
        } else {
          await registerSubagentRun(
            {
              runId: start.runId,
              gatewayContextResolver: caller?.gatewayContextResolver,
              childSessionKey,
              sessionEntry: options.targetSession,
              childAgentId: params.sessionStoreTarget.agentId,
              requesterSessionKey: options.requesterSessionKey,
              requesterDisplayKey: options.requesterSessionKey,
              requesterAgentId: options.requesterAgentId,
              requesterTurnRunId: registryTurn,
              ...launch,
              requesterOrigin: replyContext.requesterOrigin,
              task: options.message,
              label: options.targetSession?.label,
              cleanup: "keep",
              spawnMode: "session",
              expectsCompletionMessage: Boolean(completionTurn),
              completionTarget: completionTurn ? "parent" : undefined,
              completionRequesterSessionId: replyContext.requesterSession?.sessionId,
              completionRequesterLifecycleRevision:
                replyContext.requesterSession?.lifecycleRevision,
            },
            {
              assertCurrent,
              assertPublicationCurrent: () => request?.custody.assertCurrent(),
              acceptedRunReplay: true,
              requesterRunInstance: instance,
            },
          );
          accepted = {
            runId: start.runId,
            childSessionKey,
            expectsCompletionMessage: Boolean(completionTurn),
          };
        }
        if (completionTurn && request?.requesterAuthority) {
          const runId = start.targetDisposition === "steered" ? start.steeredRunId : start.runId;
          const entry = runId ? subagentRuns.get(runId) : undefined;
          if (!entry) {
            throw new Error("Accepted child followup has no registry owner.");
          }
          request.requesterAuthority.bind({ entry, runs: subagentRuns });
        }
        return accepted;
      };
      const accepted = await (request ? request.custody.runWithRequester(claim) : claim());
      assertCurrent();
      if (instance) {
        mergeAcceptedSessionSpawnsForRun(instance, [accepted]);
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
    selfLaunch: !start.ok && start.selfHeld ? selfLaunch : undefined,
  };
}
