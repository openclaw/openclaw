import type { AgentTurnExecutionResult } from "../../../auto-reply/reply/agent-runner-execution.types.js";
import { isSessionDeliveryGenerationRevokedError } from "../../../config/sessions/session-delivery-generation.js";
import { matchesSessionGeneration } from "../../../config/sessions/session-delivery-generation.types.js";
import { readSessionSubmittedInput } from "../../../config/sessions/session-pending-input-source.js";
import { discardSessionPendingInput } from "../../../config/sessions/session-pending-input-withdrawal.js";
import { isRestartResumeEntryOutOfScope } from "../../../config/sessions/session-restart-resume-scope.js";
import {
  acquireTranscriptLease,
  type TranscriptLease,
} from "../../../config/sessions/transcript-lease.js";
import { sameSessionTranscriptStorePath } from "../../../config/sessions/transcript-store-identity.js";
import type { InternalSessionEntry } from "../../../config/sessions/types.js";
import { restoreGatewayQueuedOperatorRecovery } from "../../../gateway/operator-run-recovery.js";
import type { GatewayContextResolver } from "../../../gateway/server-methods/types.js";
import { withOperatorToolGatewayAuthority } from "../../../gateway/server-plugin-in-process-authority.js";
import { withPluginRuntimeGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import {
  isGatewayRestartDraining,
  runWithGatewayDetachedWorkContinuation,
} from "../../../process/gateway-work-admission.js";
import { chatRef, type ChatRef } from "../../../sessions/chat-ref.js";
import { markNetworkChildResult } from "../../../sessions/session-controller.child-result.js";
import {
  retireSessionControllerInput,
  type SessionControllerInput,
} from "../../../sessions/session-controller.mailbox.js";
import { resolvePendingInputEndCause } from "../../../sessions/user-turn-transcript-processing.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import { isInternalMessageChannel } from "../../../utils/message-channel.js";
import { wrapPromptDataBlock } from "../../sanitize-for-prompt.js";
import { reserveSubagentControllerSource } from "../announce/subagent-announce-controller-source.js";
import { loadRequesterSessionEntry } from "../announce/subagent-announce-delivery.runtime.js";
import { readSubagentRunFinalAnswerEvidence } from "../announce/subagent-announce-output.js";
import { resolveSubagentChildAuthority } from "./subagent-child-owner-match.js";
import { isSubagentCompletionCancelled } from "./subagent-control-kill-intent.js";
import {
  subagentLateExecCompletionRunId,
  subagentLateExecCompletionSourceId,
} from "./subagent-controller-inputs.js";
import { watchdogWorkFor } from "./subagent-delivery-state.js";
import { persistWatchdogDecision } from "./subagent-registry-completion-runtime.js";
import { SESSION_DELIVERY_DEADLINE_MS } from "./subagent-registry-helpers.js";
import { subagentRegistryLog } from "./subagent-registry-lifecycle-log.js";
import {
  getCurrentSubagentRunOwner,
  getSubagentRunsForChildSession,
  subagentRuns,
} from "./subagent-registry-memory.js";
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

type Correction = NonNullable<SubagentRunRecord["lateExecCompletion"]>;

function continuationRunIds(correction: Correction | undefined) {
  return correction ? [...(correction.previousRunIds ?? []), correction.runId] : [];
}

export async function bindLateExecCompletion(params: {
  sourceRunId: string;
  continuationRunId: string;
  child: ChatRef;
  assertCurrent: () => void;
}): Promise<((result: AgentTurnExecutionResult) => Promise<void>) | undefined> {
  const { child, continuationRunId, sourceRunId } = params;
  const sources = [...getSubagentRunsForChildSession(child.sessionKey, child.agentId)].filter(
    (entry) =>
      [entry.runId, ...continuationRunIds(entry.lateExecCompletion)].includes(sourceRunId) ||
      watchdogWorkFor(entry).links.has(sourceRunId),
  );
  const source = sources.length === 1 ? sources[0] : undefined;
  const identity = source?.childSessionIdentity;
  if (!source || !identity?.sessionId) {
    return undefined;
  }
  const work = watchdogWorkFor(source);
  const marker = source.watchdogStopped ? undefined : work.marker;
  if (!marker && !permitsLateExecCompletion(source)) {
    return undefined;
  }

  const context = captureOpenClawStateWorkerContext();
  const startedAt = Date.now();
  const current = () => getCurrentSubagentRunOwner(subagentRuns, source);
  const deadline = () => (current()?.execution.endedAt ?? startedAt) + SESSION_DELIVERY_DEADLINE_MS;
  const retrying = createDeferredCore<true>();
  let assertChild: (() => void) | undefined = params.assertCurrent;
  const defer = () => {
    assertChild?.();
    assertChild = undefined;
    retrying.resolve(true);
  };
  const isCurrent = () => {
    assertChild?.();
    const entry = current();
    return Boolean(
      entry &&
      permitsLateExecCompletion(entry) &&
      !entry.lateExecCompletion?.settled &&
      !entry.lateExecCompletion?.pendingMessage,
    );
  };

  let report: Correction | undefined;
  const persist = (stage: "link" | "capture") =>
    persistWatchdogDecision({
      runId: source.runId,
      runs: subagentRuns,
      context,
      isCurrent,
      deadline,
      write: async () => {
        let lease: TranscriptLease | undefined;
        const assertCurrent = () => {
          lease?.assertCurrent();
          if (!isCurrent() || Date.now() >= deadline()) {
            throw new Error("Late completion is no longer current");
          }
        };
        try {
          lease = await acquireTranscriptLease(child, identity);
          assertCurrent();
          if (stage === "capture" && !report) {
            const entry = current()!;
            if (!continuationRunIds(entry.lateExecCompletion).includes(continuationRunId)) {
              return undefined;
            }
            const answer = await readSubagentRunFinalAnswerEvidence({
              ...source,
              runId: continuationRunId,
            });
            assertCurrent();
            if (!answer?.text) {
              throw new Error("Confirmed late task report is not available yet");
            }
            report = {
              runId: continuationRunId,
              pendingMessage: [
                "[Subagent Context] The same task completed after the earlier failure. Review the corrected result below; this is not a new assignment. Keep the result in this parent session. If the current conversation is the OpenClaw chat and your permitted message tool can reply to it, report the reviewed outcome with a final reply to the current chat, without a channel or target. Do not send this correction elsewhere.",
                wrapPromptDataBlock({ label: "Task", text: entry.task }),
                wrapPromptDataBlock({ label: "Report", text: answer.text }),
              ].join("\n"),
              ...(answer.turnTainted ? { turnTainted: true } : {}),
            };
          }
          return await updateLateExecCompletion(
            source,
            (entry) => {
              const previous = entry.lateExecCompletion;
              const previousRunIds = continuationRunIds(previous);
              const linked = previousRunIds.includes(continuationRunId);
              if (stage === "capture") {
                if (entry.execution.outcome?.status !== "error") {
                  throw new Error("Watchdog failure publication is pending");
                }
                return linked ? report : undefined;
              }
              if (linked) {
                return previous;
              }
              return {
                runId: continuationRunId,
                ...(previous ? { previousRunIds } : {}),
              };
            },
            assertCurrent,
          );
        } catch (error) {
          if (isSessionDeliveryGenerationRevokedError(error)) {
            return undefined;
          }
          defer();
          throw error;
        } finally {
          lease?.release();
        }
      },
    });

  const linked = runWithGatewayDetachedWorkContinuation(async () => {
    work.links.add(continuationRunId);
    try {
      if (marker) {
        defer();
        await marker;
      }
      return await persist("link");
    } finally {
      work.links.delete(continuationRunId);
    }
  }, "subagents:late-link");
  if (!(await Promise.race([linked, retrying.promise]))) {
    return undefined;
  }
  return async (result) => {
    const { outcome } = result;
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
    const captured = runWithGatewayDetachedWorkContinuation(async () => {
      if (await linked) {
        try {
          await persist("capture");
        } finally {
          const { scheduleSubagentRegistrySweep } = await import("./subagent-registry.js");
          scheduleSubagentRegistrySweep({ delayMs: 0 });
        }
      }
    }, "subagents:late-capture");
    await Promise.race([captured, retrying.promise]);
  };
}

export function matchesCorrectionRequester(
  entry: SubagentRunRecord,
  parent: InternalSessionEntry,
  storePath: string,
) {
  return (
    sameSessionTranscriptStorePath(entry.requesterStorePath, storePath) &&
    entry.completionRequesterSessionId !== undefined &&
    parent.archivedAt === undefined &&
    !isRestartResumeEntryOutOfScope(parent) &&
    matchesSessionGeneration(
      {
        sessionId: entry.completionRequesterSessionId,
        lifecycleRevision: entry.completionRequesterLifecycleRevision,
        exact: "transcript",
      },
      parent,
    )
  );
}

function endsCorrection(error: unknown) {
  const cause = resolvePendingInputEndCause(undefined, error);
  return (
    cause === "revoked" ||
    cause === "reset" ||
    cause === "user-stop" ||
    isSessionDeliveryGenerationRevokedError(error)
  );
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
      !matchesCorrectionRequester(
        current,
        parent,
        requester.physicalStorePath ?? requester.storePath,
      ) ||
      !child.entry ||
      child.entry.archivedAt !== undefined ||
      childAuthority.status !== "verified"
    ) {
      await settle();
      return;
    }
    const frozenMessage = correction.pendingMessage;
    if (!frozenMessage || current.delivery?.requesterDelivery?.state !== "consumed") {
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
    const { sendSubagentAnnounceDirectly } =
      await import("../announce/subagent-announce-direct-delivery.js");
    if (!sourceCurrent()) {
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
          if (endsCorrection(error)) {
            throw error;
          }
        },
      }),
    );
    if (delivered.delivered || delivered.reason === "delivery_suppressed") {
      await settle();
    }
  } catch (error) {
    if (endsCorrection(error)) {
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
