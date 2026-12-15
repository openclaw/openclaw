import { setTimeout as delay } from "node:timers/promises";
import { isSessionDeliveryGenerationRevokedError } from "../../../config/sessions/session-delivery-generation.js";
import { readSessionSubmittedInput } from "../../../config/sessions/session-pending-input-source.js";
import { discardSessionPendingInput } from "../../../config/sessions/session-pending-input-withdrawal.js";
import {
  acquireTranscriptLease,
  type TranscriptLease,
} from "../../../config/sessions/transcript-lease.js";
import { SavedDeviceSignInEndedError } from "../../../gateway/operator-admission.js";
import {
  isDefiniteRecoveryRefusal,
  restoreGatewayQueuedOperatorRecovery,
} from "../../../gateway/operator-run-recovery.js";
import type { GatewayContextResolver } from "../../../gateway/server-methods/types.js";
import { withOperatorToolGatewayAuthority } from "../../../gateway/server-plugin-in-process-authority.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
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
import { persistWatchdogDecision } from "./subagent-registry-completion-runtime.js";
import {
  GATEWAY_ADMISSION_RETRY_DELAY_MS,
  SESSION_DELIVERY_DEADLINE_MS,
} from "./subagent-registry-helpers.js";
import { subagentRegistryLog } from "./subagent-registry-lifecycle-log.js";
import {
  getCurrentSubagentRunOwner,
  getSubagentRunsForChildSession,
  subagentRuns,
} from "./subagent-registry-memory.js";
import {
  assertSubagentRegistryWriteSourceCurrent,
  mutateSubagentRuns,
  restoreSubagentRunsFromDisk,
  SubagentRegistryWriteError,
} from "./subagent-registry-persistence.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { compareSubagentRunGeneration, isSameSubagentRunOwner } from "./subagent-run-generation.js";

function permitsLateExecCompletion(entry: SubagentRunRecord): boolean {
  return (
    entry.completionTarget === "parent" &&
    entry.watchdogStopped === true &&
    entry.cleanup === "keep" &&
    (entry.execution.outcome === undefined || entry.execution.outcome.status === "error") &&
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
  payload: NonNullable<SubagentRunRecord["lateExecCompletion"]>,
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
        entry.execution.outcome?.status !== "error" ||
        ![correction.runId, ...(correction.previousRunIds ?? [])].includes(payload.runId) ||
        !permitsLateExecCompletion(entry) ||
        Date.now() >= (entry.execution.endedAt ?? Date.now()) + SESSION_DELIVERY_DEADLINE_MS
      ) {
        return undefined;
      }
      return payload;
    },
    assertCurrent,
  );
}

export async function bindLateExecCompletion(params: {
  sourceRunId: string;
  continuationRunId: string;
  child: ChatRef;
  assertCurrent: () => void;
}): Promise<(() => Promise<void>) | undefined> {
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
  const context = captureOpenClawStateWorkerContext();
  const startedLinkingAt = Date.now();
  const linkExpired = () =>
    Date.now() >=
    (getCurrentSubagentRunOwner(subagentRuns, source)?.execution.endedAt ??
      source.execution.endedAt ??
      startedLinkingAt) +
      SESSION_DELIVERY_DEADLINE_MS;
  let child: TranscriptLease | undefined;
  try {
    let bound: Awaited<ReturnType<typeof updateLateExecCompletion>>;
    let reconcileLink = false;
    let reportedLinkFailure = false;
    for (;;) {
      params.assertCurrent();
      assertSubagentRegistryWriteSourceCurrent(context);
      if (linkExpired()) {
        return undefined;
      }
      let writing = false;
      try {
        if (reconcileLink) {
          await restoreSubagentRunsFromDisk({
            runs: subagentRuns,
            context,
            assertCurrent: () => {
              params.assertCurrent();
              assertSubagentRegistryWriteSourceCurrent(context);
            },
          });
          reconcileLink = false;
        }
        const current = getCurrentSubagentRunOwner(subagentRuns, source);
        if (
          !current ||
          !permitsLateExecCompletion(current) ||
          current.lateExecCompletion?.settled ||
          Date.now() >=
            (current.execution.endedAt ?? startedLinkingAt) + SESSION_DELIVERY_DEADLINE_MS
        ) {
          return undefined;
        }
        child ??= await acquireTranscriptLease(params.child, {
          sessionId: source.childSessionIdentity.sessionId,
          lifecycleRevision: source.childSessionIdentity.lifecycleRevision,
        });
        const lease = child;
        lease.assertCurrent();
        params.assertCurrent();
        if (linkExpired()) {
          return undefined;
        }
        if (
          current.lateExecCompletion &&
          [
            current.lateExecCompletion.runId,
            ...(current.lateExecCompletion.previousRunIds ?? []),
          ].includes(params.continuationRunId)
        ) {
          bound = current;
          break;
        }
        writing = true;
        bound = await updateLateExecCompletion(
          source,
          (entry) => {
            const correction = entry.lateExecCompletion;
            if (
              correction?.pendingMessage ||
              correction?.settled ||
              [correction?.runId, ...(correction?.previousRunIds ?? [])].includes(
                params.continuationRunId,
              ) ||
              !permitsLateExecCompletion(entry) ||
              Date.now() >=
                (entry.execution.endedAt ?? startedLinkingAt) + SESSION_DELIVERY_DEADLINE_MS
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
            assertSubagentRegistryWriteSourceCurrent(context);
            lease.assertCurrent();
          },
        );
        break;
      } catch (error) {
        params.assertCurrent();
        assertSubagentRegistryWriteSourceCurrent(context);
        if (
          linkExpired() ||
          isDefiniteRecoveryRefusal(error) ||
          isSessionDeliveryGenerationRevokedError(error)
        ) {
          return undefined;
        }
        reconcileLink ||=
          hasSqliteWorkerOutcomeUnknown(error) ||
          (writing &&
            !(error instanceof SubagentRegistryWriteError && error.outcome === "not-committed"));
        if (!reportedLinkFailure) {
          reportedLinkFailure = true;
          subagentRegistryLog.warn("late task continuation link is pending; retaining admission", {
            runId: source.runId,
            error,
          });
        }
      }
      await delay(GATEWAY_ADMISSION_RETRY_DELAY_MS);
    }
    if (!bound?.lateExecCompletion || bound.lateExecCompletion.settled) {
      return undefined;
    }
    const { scheduleSubagentRegistrySweep } = await import("./subagent-registry.js");
    return async () => {
      const deadline =
        (getCurrentSubagentRunOwner(subagentRuns, source)?.execution.endedAt ??
          source.execution.endedAt ??
          Date.now()) + SESSION_DELIVERY_DEADLINE_MS;
      let completedChild: TranscriptLease | undefined;
      let payload: NonNullable<SubagentRunRecord["lateExecCompletion"]> | undefined;
      let reconcile = false;
      let reportedFailure = false;
      const currentOwner = () => getCurrentSubagentRunOwner(subagentRuns, source);
      const retired = () => {
        const current = currentOwner();
        const correction = current?.lateExecCompletion;
        return (
          !current ||
          !permitsLateExecCompletion(current) ||
          !correction ||
          correction.settled ||
          (!correction.pendingMessage &&
            (Date.now() >= deadline ||
              ![correction.runId, ...(correction.previousRunIds ?? [])].includes(
                params.continuationRunId,
              )))
        );
      };
      const assertCompletedCurrent = () => {
        params.assertCurrent();
        assertSubagentRegistryWriteSourceCurrent(context);
        completedChild?.assertCurrent();
        if (retired()) {
          throw new Error("Late correction capture was retired");
        }
      };
      try {
        for (;;) {
          params.assertCurrent();
          assertSubagentRegistryWriteSourceCurrent(context);
          let writing = false;
          try {
            if (currentOwner()?.lateExecCompletion?.pendingMessage) {
              return;
            }
            if (reconcile) {
              await restoreSubagentRunsFromDisk({
                runs: subagentRuns,
                context,
                assertCurrent: () => {
                  params.assertCurrent();
                  assertSubagentRegistryWriteSourceCurrent(context);
                },
              });
              reconcile = false;
              continue;
            }
            if (retired()) {
              return;
            }
            completedChild ??= await acquireTranscriptLease(params.child, {
              sessionId: source.childSessionIdentity!.sessionId,
              lifecycleRevision: source.childSessionIdentity!.lifecycleRevision,
            });
            assertCompletedCurrent();
            if (!payload) {
              const answer = await readSubagentRunFinalAnswerEvidence({
                ...source,
                runId: params.continuationRunId,
              });
              assertCompletedCurrent();
              if (!answer?.text) {
                throw new Error("Confirmed late task report is not available yet");
              }
              payload = {
                runId: params.continuationRunId,
                pendingMessage: [
                  "[Subagent Context] The same task completed after the earlier failure. Review the corrected result below; this is not a new assignment. Keep the result in this parent session. If the current conversation is the OpenClaw chat and your permitted message tool can reply to it, report the reviewed outcome with a final reply to the current chat, without a channel or target. Do not send this correction elsewhere.",
                  wrapPromptDataBlock({ label: "Task", text: bound.task }),
                  wrapPromptDataBlock({ label: "Report", text: answer.text }),
                ].join("\n"),
                ...(answer.turnTainted ? { turnTainted: true } : {}),
              };
            }
            writing = true;
            const frozen = await freezeLateExecCompletion(source, payload, assertCompletedCurrent);
            if (frozen?.lateExecCompletion?.pendingMessage) {
              return;
            }
          } catch (error) {
            params.assertCurrent();
            assertSubagentRegistryWriteSourceCurrent(context);
            if (
              retired() ||
              isDefiniteRecoveryRefusal(error) ||
              isSessionDeliveryGenerationRevokedError(error)
            ) {
              return;
            }
            reconcile ||=
              hasSqliteWorkerOutcomeUnknown(error) ||
              (writing &&
                !(
                  error instanceof SubagentRegistryWriteError && error.outcome === "not-committed"
                ));
            if (!reportedFailure) {
              reportedFailure = true;
              subagentRegistryLog.warn(
                "late task report capture is pending; retaining completion",
                {
                  runId: source.runId,
                  error,
                },
              );
            }
          }
          await delay(
            Math.min(GATEWAY_ADMISSION_RETRY_DELAY_MS, Math.max(0, deadline - Date.now())),
          );
        }
      } finally {
        completedChild?.release();
        scheduleSubagentRegistrySweep({ delayMs: 0 });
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
    persistWatchdogDecision({
      runId: observed.runId,
      runs: subagentRuns,
      context,
      isCurrent,
      write: async () => {
        const { requesterAgentId, completionRequesterSessionId } = observed;
        if (
          !controllerInput &&
          correction?.pendingMessage &&
          requesterAgentId &&
          completionRequesterSessionId
        ) {
          const target = {
            agentId: requesterAgentId,
            sessionKey: observed.requesterSessionKey,
            sessionId: completionRequesterSessionId,
            storePath: observed.requesterStorePath,
          };
          const runId = subagentLateExecCompletionRunId(observed)!;
          const input = await readSessionSubmittedInput(target, `${runId}:user`, {
            includeSource: true,
          });
          if (
            input?.state === "queued" &&
            input.message.provenance?.kind === "inter_session" &&
            input.message.provenance.sourceTool === "subagent_settle" &&
            input.message.provenance.sourceSessionKey === observed.childSessionKey
          ) {
            await discardSessionPendingInput(target, runId, assertCurrent);
          }
        }
        return updateLateExecCompletion(
          observed,
          () => ({ runId: correction!.runId, settled: true }),
          assertCurrent,
        );
      },
    });
  try {
    assertCurrent();
    const current = subagentRuns.get(observed.runId)!;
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
    if (
      error instanceof SavedDeviceSignInEndedError ||
      isDefiniteRecoveryRefusal(error) ||
      isSessionDeliveryGenerationRevokedError(error)
    ) {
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
