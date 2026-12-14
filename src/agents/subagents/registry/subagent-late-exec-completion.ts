import {
  isDefiniteRecoveryRefusal,
  restoreGatewayQueuedOperatorRecovery,
} from "../../../gateway/operator-run-recovery.js";
import type { GatewayContextResolver } from "../../../gateway/server-methods/types.js";
import { withOperatorToolGatewayAuthority } from "../../../gateway/server-plugin-in-process-authority.js";
import { withPluginRuntimeGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { isGatewayRestartDraining } from "../../../process/gateway-work-admission.js";
import { markNetworkChildResult } from "../../../sessions/session-controller.child-result.js";
import {
  retireSessionControllerInput,
  type SessionControllerInput,
} from "../../../sessions/session-controller.mailbox.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import { isInternalMessageChannel } from "../../../utils/message-channel.js";
import { wrapPromptDataBlock } from "../../sanitize-for-prompt.js";
import { reserveSubagentControllerSource } from "../announce/subagent-announce-controller-source.js";
import {
  captureRequesterSessionEntryCurrent,
  loadRequesterSessionEntry,
} from "../announce/subagent-announce-delivery.runtime.js";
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
import { isSameSubagentRunOwner } from "./subagent-run-generation.js";

function permitsLateExecCompletion(entry: SubagentRunRecord): boolean {
  return (
    entry.completionTarget === "parent" &&
    entry.watchdogStopped === true &&
    entry.cleanup === "keep" &&
    entry.execution.outcome?.status === "error" &&
    !isSubagentCompletionCancelled(entry) &&
    entry.suppressAnnounceReason === undefined &&
    ![...getSubagentRunsForChildSession(entry.childSessionKey, entry.childAgentId)].some(
      (candidate) => (candidate.generation ?? 0) > (entry.generation ?? 0),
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

export async function bindLateExecCompletion(params: {
  sourceRunId: string;
  continuationRunId: string;
  childSessionKey: string;
  childSessionId: string;
  assertCurrent: () => void;
}): Promise<void> {
  const sources = [...getSubagentRunsForChildSession(params.childSessionKey)].filter(
    (entry) =>
      entry.runId === params.sourceRunId ||
      entry.lateExecCompletion?.runId === params.sourceRunId ||
      entry.lateExecCompletion?.previousRunIds?.includes(params.sourceRunId),
  );
  const source = sources.length === 1 ? sources[0] : undefined;
  if (
    !source ||
    !permitsLateExecCompletion(source) ||
    source.childSessionKey !== params.childSessionKey ||
    source.childSessionIdentity?.sessionId !== params.childSessionId
  ) {
    return;
  }
  await updateLateExecCompletion(
    source,
    (current) => {
      const correction = current.lateExecCompletion;
      if (
        correction?.pendingMessage ||
        correction?.settled ||
        correction?.runId === params.continuationRunId ||
        correction?.previousRunIds?.includes(params.continuationRunId) ||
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
    params.assertCurrent,
  );
}

const delivering = new Set<string>();

export async function deliverLateExecCompletion(
  observed: SubagentRunRecord,
  resolveGatewayContext: GatewayContextResolver,
): Promise<void> {
  const correction = observed.lateExecCompletion;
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
  let parentCurrent: Awaited<ReturnType<typeof captureRequesterSessionEntryCurrent>> | undefined;
  let childCurrent: Awaited<ReturnType<typeof captureRequesterSessionEntryCurrent>> | undefined;
  let controllerInput: SessionControllerInput | undefined;
  let admitted: Awaited<ReturnType<typeof restoreGatewayQueuedOperatorRecovery>> | undefined;
  const isCurrent = () => {
    const current = subagentRuns.get(observed.runId);
    return (
      current !== undefined &&
      isSameSubagentRunOwner(current, observed) &&
      current.lateExecCompletion?.runId === correction.runId &&
      !current.lateExecCompletion.settled &&
      resolveGatewayContext() === gateway &&
      !isGatewayRestartDraining()
    );
  };
  const assertCurrent = () => {
    assertSubagentRegistryWriteSourceCurrent(context);
    if (!isCurrent()) {
      throw new Error("Late subagent completion owner changed");
    }
  };
  const settle = () =>
    updateLateExecCompletion(
      observed,
      () => ({ runId: correction.runId, settled: true }),
      assertCurrent,
    );
  try {
    assertCurrent();
    const current = subagentRuns.get(observed.runId)!;
    if (
      !permitsLateExecCompletion(current) ||
      !current.completionRequesterSessionId ||
      !current.requesterOperatorSource ||
      (!correction.pendingMessage &&
        Date.now() >= (current.execution.endedAt ?? Date.now()) + SESSION_DELIVERY_DEADLINE_MS)
    ) {
      await settle();
      return;
    }
    if (current.delivery?.requesterDelivery?.state !== "consumed") {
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
      parent.archivedAt !== undefined ||
      parent.sessionId !== observed.completionRequesterSessionId ||
      parent.lifecycleRevision !== observed.completionRequesterLifecycleRevision ||
      !child.entry ||
      child.entry.archivedAt !== undefined ||
      childAuthority.status !== "verified"
    ) {
      await settle();
      return;
    }
    let message = correction.pendingMessage;
    let turnTainted = correction.turnTainted;
    if (!message) {
      if (child.entry.status !== "done" || child.entry.lastRunId !== correction.runId) {
        return;
      }
      const answer = await readSubagentRunFinalAnswerEvidence({
        ...observed,
        runId: correction.runId,
      });
      assertCurrent();
      if (!answer?.text) {
        return;
      }
      message = [
        "[Subagent Context] The same task completed after the earlier failure. Review the corrected result below; this is not a new assignment. Keep the result in this parent session. If the current conversation is the OpenClaw chat and your permitted message tool can reply to it, report the reviewed outcome with a final reply to the current chat, without a channel or target. Do not send this correction elsewhere.",
        wrapPromptDataBlock({ label: "Task", text: observed.task }),
        wrapPromptDataBlock({ label: "Report", text: answer.text }),
      ].join("\n");
      turnTainted = answer.turnTainted;
      const frozen = message;
      await updateLateExecCompletion(
        observed,
        (entry) =>
          permitsLateExecCompletion(entry)
            ? {
                runId: correction.runId,
                pendingMessage: frozen,
                ...(turnTainted ? { turnTainted } : {}),
              }
            : undefined,
        assertCurrent,
      );
    }
    const frozenMessage = message;
    parentCurrent = await captureRequesterSessionEntryCurrent(
      observed.requesterSessionKey,
      observed.requesterAgentId,
    );
    childCurrent = await captureRequesterSessionEntryCurrent(
      observed.childSessionKey,
      observed.childAgentId,
    );
    const sourceCurrent = () => {
      const entry = subagentRuns.get(observed.runId);
      const currentParent = parentCurrent?.readCurrent();
      const currentChild = childCurrent?.readCurrent();
      return (
        isCurrent() &&
        entry !== undefined &&
        permitsLateExecCompletion(entry) &&
        currentParent?.sessionId === observed.completionRequesterSessionId &&
        currentParent?.lifecycleRevision === observed.completionRequesterLifecycleRevision &&
        currentChild?.sessionId === childAuthority.sessionIdentity.sessionId &&
        currentChild?.lifecycleRevision === childAuthority.sessionIdentity.lifecycleRevision
      );
    };
    if (!sourceCurrent()) {
      return;
    }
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
    if (isDefiniteRecoveryRefusal(error)) {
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
