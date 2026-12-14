import type { AgentTurnExecutionResult } from "../../../auto-reply/reply/agent-runner-execution.types.js";
import { isSessionDeliveryGenerationRevokedError } from "../../../config/sessions/session-delivery-generation.js";
import {
  acquireTranscriptLease,
  type TranscriptLease,
} from "../../../config/sessions/transcript-lease.js";
import {
  isDefiniteRecoveryRefusal,
  restoreGatewayQueuedOperatorRecovery,
} from "../../../gateway/operator-run-recovery.js";
import type { GatewayContextResolver } from "../../../gateway/server-methods/types.js";
import { withOperatorToolGatewayAuthority } from "../../../gateway/server-plugin-in-process-authority.js";
import { withPluginRuntimeGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { isGatewayRestartDraining } from "../../../process/gateway-work-admission.js";
import { chatRef, type ChatRef } from "../../../sessions/chat-ref.js";
import { markNetworkChildResult } from "../../../sessions/session-controller.child-result.js";
import {
  retireSessionControllerInput,
  type SessionControllerInput,
} from "../../../sessions/session-controller.mailbox.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import { isInternalMessageChannel } from "../../../utils/message-channel.js";
import { wrapPromptDataBlock } from "../../sanitize-for-prompt.js";
import { reserveSubagentControllerSource } from "../announce/subagent-announce-controller-source.js";
import { loadRequesterSessionEntry } from "../announce/subagent-announce-delivery.runtime.js";
import { sendSubagentAnnounceDirectly } from "../announce/subagent-announce-direct-delivery.js";
import { readSubagentRunFinalAnswerEvidence } from "../announce/subagent-announce-output.js";
import { resolveSubagentChildAuthority } from "./subagent-child-owner-match.js";
import { isSubagentCompletionCancelled } from "./subagent-control-kill-intent.js";
import {
  subagentLateExecCompletionRunId,
  subagentLateExecCompletionSourceId,
} from "./subagent-controller-inputs.js";
import { SESSION_DELIVERY_DEADLINE_MS } from "./subagent-registry-helpers.js";
import { subagentRegistryLog } from "./subagent-registry-lifecycle-log.js";
import { getSubagentRunsForChildSession, subagentRuns } from "./subagent-registry-memory.js";
import {
  assertSubagentRegistryWriteSourceCurrent,
  mutateSubagentRuns,
} from "./subagent-registry-persistence.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { compareSubagentRunGeneration, isSameSubagentRunOwner } from "./subagent-run-generation.js";

function permitsLateExecCompletion(entry: SubagentRunRecord): boolean {
  return (
    entry.completionTarget === "parent" &&
    entry.watchdogStopped === true &&
    entry.cleanup === "keep" &&
    entry.execution.outcome?.status === "error" &&
    !isSubagentCompletionCancelled(entry) &&
    entry.suppressAnnounceReason === undefined &&
    ![...getSubagentRunsForChildSession(entry.childSessionKey, entry.childAgentId)].some(
      (candidate) => compareSubagentRunGeneration(candidate, entry) > 0,
    )
  );
}

async function updateLateExecCompletion(
  observed: SubagentRunRecord,
  update: (entry: SubagentRunRecord) => SubagentRunRecord["lateExecCompletion"],
  assertCurrent: () => void,
) {
  const context = captureOpenClawStateWorkerContext();
  return mutateSubagentRuns(
    [observed.runId],
    (rows) => {
      const current = rows.get(observed.runId);
      if (!current || !isSameSubagentRunOwner(current, observed)) {
        return { value: undefined };
      }
      const next = update(current);
      if (!next || next === current.lateExecCompletion) {
        return { value: current };
      }
      const draft = { ...current, lateExecCompletion: next };
      return { value: draft, postimages: new Map([[current.runId, draft]]) };
    },
    { runs: subagentRuns, context, assertCurrent },
  );
}

async function freezeLateExecCompletion(
  observed: SubagentRunRecord,
  runId: string,
  answer: { text: string; turnTainted?: true },
  assertCurrent: () => void,
) {
  return updateLateExecCompletion(
    observed,
    (entry) => {
      const correction = entry.lateExecCompletion;
      if (correction?.pendingMessage || correction?.settled) {
        return correction;
      }
      if (
        !correction ||
        ![correction.runId, ...(correction.previousRunIds ?? [])].includes(runId) ||
        !permitsLateExecCompletion(entry) ||
        Date.now() >= (entry.execution.endedAt ?? Date.now()) + SESSION_DELIVERY_DEADLINE_MS
      ) {
        return undefined;
      }
      return {
        runId,
        pendingMessage: [
          "[Subagent Context] The same task completed after the earlier failure. Review the corrected result below; this is not a new assignment. Keep the result in this parent session. If the current conversation is the OpenClaw chat and your permitted message tool can reply to it, report the reviewed outcome with a final reply to the current chat, without a channel or target. Do not send this correction elsewhere.",
          wrapPromptDataBlock({ label: "Task", text: entry.task }),
          wrapPromptDataBlock({ label: "Report", text: answer.text }),
        ].join("\n"),
        ...(answer.turnTainted ? { turnTainted: true } : {}),
      };
    },
    assertCurrent,
  );
}

export async function bindLateExecCompletion(params: {
  sourceRunId: string;
  continuationRunId: string;
  child: ChatRef;
  assertCurrent: () => void;
}): Promise<((result: AgentTurnExecutionResult) => Promise<void>) | undefined> {
  const sources = [
    ...getSubagentRunsForChildSession(params.child.sessionKey, params.child.agentId),
  ].filter((entry) =>
    [
      entry.runId,
      entry.lateExecCompletion?.runId,
      ...(entry.lateExecCompletion?.previousRunIds ?? []),
    ].includes(params.sourceRunId),
  );
  const source = sources.length === 1 ? sources[0] : undefined;
  if (!source || !permitsLateExecCompletion(source) || !source.childSessionIdentity?.sessionId) {
    return undefined;
  }
  let child: TranscriptLease | undefined;
  try {
    child = await acquireTranscriptLease(params.child, {
      sessionId: source.childSessionIdentity.sessionId,
      lifecycleRevision: source.childSessionIdentity.lifecycleRevision,
    });
    const lease = child;
    const bound = await updateLateExecCompletion(
      source,
      (current) => {
        const correction = current.lateExecCompletion;
        if (
          correction?.pendingMessage ||
          correction?.settled ||
          [correction?.runId, ...(correction?.previousRunIds ?? [])].includes(
            params.continuationRunId,
          ) ||
          !permitsLateExecCompletion(current)
        ) {
          return correction;
        }
        return {
          runId: params.continuationRunId,
          ...(correction
            ? { previousRunIds: [...(correction.previousRunIds ?? []), correction.runId] }
            : {}),
        };
      },
      () => {
        params.assertCurrent();
        lease.assertCurrent();
      },
    );
    if (!bound?.lateExecCompletion || bound.lateExecCompletion.settled) {
      return undefined;
    }
    // The execution owner confirms completion. A plain assistant stop in the
    // transcript is insufficient: it can be a checkpoint from an interrupted run.
    return async ({ outcome }) => {
      if (
        outcome.kind !== "settled" ||
        outcome.status !== "ok" ||
        outcome.result.meta?.yielded ||
        outcome.result.meta?.continuationPending ||
        outcome.result.unfinishedPlanSaved ||
        outcome.result.meta?.terminalReply?.disposition !== "visible"
      ) {
        return;
      }
      const completedChild = await acquireTranscriptLease(params.child, {
        sessionId: source.childSessionIdentity!.sessionId,
        lifecycleRevision: source.childSessionIdentity!.lifecycleRevision,
      });
      try {
        const assertCompletedCurrent = () => {
          params.assertCurrent();
          completedChild.assertCurrent();
        };
        assertCompletedCurrent();
        const answer = await readSubagentRunFinalAnswerEvidence({
          ...source,
          runId: params.continuationRunId,
        });
        if (!answer?.text) {
          return;
        }
        const frozen = await freezeLateExecCompletion(
          source,
          params.continuationRunId,
          answer,
          assertCompletedCurrent,
        );
        if (frozen?.lateExecCompletion?.pendingMessage) {
          const { scheduleSubagentRegistrySweep } = await import("./subagent-registry.js");
          scheduleSubagentRegistrySweep({ delayMs: 0 });
        }
      } finally {
        completedChild.release();
      }
    };
  } catch (error) {
    if (!isSessionDeliveryGenerationRevokedError(error)) {
      throw error;
    }
  } finally {
    child?.release();
  }
  return undefined;
}

const delivering = new Set<string>();

export async function deliverLateExecCompletion(
  observed: SubagentRunRecord,
  resolveGatewayContext: GatewayContextResolver,
): Promise<void> {
  let correction = observed.lateExecCompletion;
  if (
    !correction ||
    correction.settled ||
    delivering.has(observed.runId) ||
    isGatewayRestartDraining()
  ) {
    return;
  }
  const gateway = resolveGatewayContext();
  if (!gateway) {
    return;
  }
  const context = captureOpenClawStateWorkerContext();
  delivering.add(observed.runId);
  let parentCurrent: TranscriptLease | undefined;
  let childCurrent: TranscriptLease | undefined;
  let controllerInput: SessionControllerInput | undefined;
  let admitted: Awaited<ReturnType<typeof restoreGatewayQueuedOperatorRecovery>> | undefined;
  const isCurrent = () => {
    const current = subagentRuns.get(observed.runId);
    return (
      current !== undefined &&
      isSameSubagentRunOwner(current, observed) &&
      current.lateExecCompletion !== undefined &&
      !current.lateExecCompletion.settled &&
      resolveGatewayContext() === gateway &&
      !isGatewayRestartDraining()
    );
  };
  const assertCurrent = () => {
    assertSubagentRegistryWriteSourceCurrent(context);
    if (!isCurrent()) {
      throw new Error("Late subagent completion owner is unavailable");
    }
  };
  const settle = () =>
    updateLateExecCompletion(
      observed,
      () => ({ runId: correction!.runId, settled: true }),
      assertCurrent,
    );
  try {
    assertCurrent();
    let current = subagentRuns.get(observed.runId)!;
    correction = current.lateExecCompletion!;
    if (
      !permitsLateExecCompletion(current) ||
      !current.completionRequesterSessionId ||
      !current.requesterOperatorSource ||
      ((current.delivery?.requesterDelivery?.state !== "consumed" || !correction.pendingMessage) &&
        Date.now() >= (current.execution.endedAt ?? Date.now()) + SESSION_DELIVERY_DEADLINE_MS)
    ) {
      await settle();
      return;
    }
    const [requester, child] = await Promise.all([
      loadRequesterSessionEntry(observed.requesterSessionKey, observed.requesterAgentId),
      loadRequesterSessionEntry(observed.childSessionKey, observed.childAgentId),
    ]);
    assertCurrent();
    const parent = requester.entry;
    const childAuthority = resolveSubagentChildAuthority(observed, child.entry);
    if (
      !parent ||
      !requester.agentId ||
      !requester.storePath ||
      !child.storePath ||
      parent.archivedAt !== undefined ||
      !child.entry ||
      child.entry.archivedAt !== undefined ||
      childAuthority.status !== "verified"
    ) {
      await settle();
      return;
    }
    parentCurrent = await acquireTranscriptLease(
      chatRef({
        agentId: requester.agentId,
        storePath: requester.storePath,
        sessionKey: requester.canonicalKey,
      }),
      {
        sessionId: current.completionRequesterSessionId,
        lifecycleRevision: current.completionRequesterLifecycleRevision,
      },
    );
    childCurrent = await acquireTranscriptLease(
      chatRef({
        agentId: childAuthority.childAgentId,
        storePath: child.storePath,
        sessionKey: child.canonicalKey,
      }),
      childAuthority.sessionIdentity,
    );
    const sourceCurrent = () => {
      const entry = subagentRuns.get(observed.runId);
      parentCurrent!.assertCurrent();
      childCurrent!.assertCurrent();
      return isCurrent() && entry !== undefined && permitsLateExecCompletion(entry);
    };
    if (!sourceCurrent()) {
      return;
    }
    if (!correction.pendingMessage) {
      for (const runId of [...(correction.previousRunIds ?? []), correction.runId]) {
        const answer = await readSubagentRunFinalAnswerEvidence({ ...observed, runId });
        assertCurrent();
        if (!sourceCurrent()) {
          return;
        }
        if (!answer?.text || answer.completedAt === undefined) {
          continue;
        }
        const frozen = await freezeLateExecCompletion(observed, runId, answer, () => {
          assertCurrent();
          parentCurrent!.assertCurrent();
          childCurrent!.assertCurrent();
        });
        if (!frozen?.lateExecCompletion) {
          return;
        }
        current = frozen;
        correction = frozen.lateExecCompletion;
        break;
      }
    }
    const frozenMessage = correction.pendingMessage;
    if (
      !frozenMessage ||
      correction.settled ||
      current.delivery?.requesterDelivery?.state !== "consumed"
    ) {
      return;
    }
    const turnTainted = correction.turnTainted;
    const deliveryKey = subagentLateExecCompletionRunId(current)!;
    admitted = await restoreGatewayQueuedOperatorRecovery({
      agentId: requester.agentId,
      source: current.requesterOperatorSource,
      context: gateway,
      assertCurrent,
    });
    const { authority, authenticatedUserProfile } = admitted;
    const requesterSessionOrigin = isInternalMessageChannel(current.requesterOrigin?.channel)
      ? { channel: current.requesterOrigin?.channel }
      : undefined;
    const reservedInput = await reserveSubagentControllerSource(
      current,
      subagentLateExecCompletionSourceId(current)!,
      deliveryKey,
      {
        deliveryRoute: requesterSessionOrigin,
        run: (dispatch) =>
          withOperatorToolGatewayAuthority(
            {
              operatorRunAuthority: authority,
              authenticatedUserProfile,
              operatorRoleActor: { kind: "system" },
              scopes: authority.scopes,
              assertCurrent,
            },
            dispatch,
          ),
      },
      { requester },
    );
    if (!reservedInput) {
      return;
    }
    controllerInput = reservedInput;
    if (turnTainted) {
      markNetworkChildResult(reservedInput);
    }
    if (reservedInput.custody.rpcAdopted) {
      return;
    }
    const delivered = await withPluginRuntimeGatewayContextResolver(resolveGatewayContext, () =>
      sendSubagentAnnounceDirectly({
        requesterSessionKey: observed.requesterSessionKey,
        targetRequesterSessionKey: observed.requesterSessionKey,
        requesterAgentId: requester.agentId,
        requesterIsSubagent: requester.canonicalKey.includes(":subagent:"),
        requesterSessionOrigin,
        sourceSessionKey: observed.childSessionKey,
        completionTarget: "parent",
        expectsCompletionMessage: false,
        triggerMessage: frozenMessage,
        sourceTool: "subagent_settle",
        directIdempotencyKey: deliveryKey,
        resolveGatewayContext,
        controllerInput: reservedInput,
        signal: reservedInput.abortSignal,
        isSourceSessionAdmissionAllowed: sourceCurrent,
        isSourceSessionEffectsAllowed: sourceCurrent,
        onDeliveryError: (error) => {
          if (isDefiniteRecoveryRefusal(error)) {
            throw error;
          }
        },
      }),
    );
    if (delivered.delivered || delivered.reason === "delivery_suppressed") {
      await settle();
    }
  } catch (error) {
    if (isDefiniteRecoveryRefusal(error) || isSessionDeliveryGenerationRevokedError(error)) {
      await settle();
    } else if (!isGatewayRestartDraining()) {
      subagentRegistryLog.warn("late subagent completion remains pending", {
        runId: observed.runId,
        error,
      });
    }
  } finally {
    if (controllerInput && !controllerInput.custody.rpcAdopted) {
      retireSessionControllerInput(controllerInput);
    }
    const release = () => {
      parentCurrent?.release();
      childCurrent?.release();
      admitted?.release();
    };
    if (controllerInput?.custody.rpcAdopted) {
      void controllerInput.settlement.promise.then(release, release);
    } else {
      release();
    }
    delivering.delete(observed.runId);
  }
}
