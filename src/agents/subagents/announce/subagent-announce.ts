import { hasUnstartedDelegateForRun } from "../../../auto-reply/continuation/delegate-flow-store.js";
import { matchesContinuationRequesterSession } from "../../../auto-reply/continuation/delegate-fold-payment.js";
import { stripContinuationSignal } from "../../../auto-reply/continuation/signal.js";
import { deliverGoalCommandResult } from "../../../auto-reply/reply/goal-continuation.js";
import { isSilentReplyText } from "../../../auto-reply/tokens.js";
import { getRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
import { withPluginRuntimeGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { parseAgentSessionKey } from "../../../routing/session-key.js";
import { defaultRuntime } from "../../../runtime.js";
import { markNetworkChildResult } from "../../../sessions/session-controller.child-result.js";
import { retireSessionControllerInput } from "../../../sessions/session-controller.mailbox.js";
import { waitForSessionRunEnd } from "../../../sessions/session-controller.native-runtime.js";
import { isSessionRunActive } from "../../../sessions/session-controller.queries.js";
import { isCronSessionKey } from "../../../sessions/session-key-utils.js";
import { createLazyPromise } from "../../../shared/lazy-promise.js";
import { subagentCompletionForOutcome } from "../../../shared/subagent-completion.js";
import { normalizeDeliveryContext } from "../../../utils/delivery-context.shared.js";
import {
  isDeliverableMessageChannel,
  normalizeMessageChannel,
} from "../../../utils/message-channel.js";
import {
  buildAnnounceIdFromChildRun,
  buildAnnounceIdempotencyKey,
} from "../../announce-idempotency.js";
import { wrapPromptDataBlock } from "../../sanitize-for-prompt.js";
import { buildSubagentAnnounceMessages } from "../../subagent-announce-message.js";
import { settleRetiredSubagentControllerInput } from "../registry/subagent-controller-inputs.js";
import { subagentWorkerOutcomeStatus } from "../registry/subagent-lifecycle-events.js";
import { describeReadyEndedSubagentCommands } from "../registry/subagent-registry-execution-cleanup.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
import {
  countPendingDescendantRuns,
  buildLatestSubagentSessionListReadIndex,
  isSubagentSessionRunActive,
  listSubagentRunsForRequester,
  resolveRequesterForChildSession,
  shouldIgnorePostCompletionAnnounceForSession,
} from "../registry/subagent-registry-read.js";
import { getSubagentTerminalReplySummary } from "../registry/subagent-run-payload-facts.js";
import { deleteSubagentSessionForCleanup } from "../registry/subagent-session-cleanup.js";
import { getSubagentDepthFromSessionStoreInWorker } from "../spawn/subagent-depth.js";
import type { SubagentRunOutcome } from "../subagent-run-outcome.types.js";
import { summarizeDeliveryError } from "./subagent-announce-delivery-retry.js";
import {
  deliverSubagentAnnouncement,
  loadRequesterSessionEntry,
  loadSessionEntryByKey,
} from "./subagent-announce-delivery.js";
import {
  hasUsableSessionEntry,
  withSubagentRequesterSource,
} from "./subagent-announce-delivery.runtime.js";
import { runDescendantWake } from "./subagent-announce-descendant-wake.js";
import type { SubagentAnnounceDeliveryResult } from "./subagent-announce-dispatch.js";
import { createSubagentAnnounceObligation } from "./subagent-announce-obligation-lifecycle.js";
import type { SubagentAnnounceFlowOutcome } from "./subagent-announce-obligation.js";
import {
  resolveAnnounceOrigin,
  resolveSubagentCompletionOrigin,
  type DeliveryContext,
} from "./subagent-announce-origin.js";
import {
  readChildCompletionFindings,
  readSubagentRunAnnounceResult,
  buildCompactAnnounceStatsLine,
  dedupeLatestChildCompletionRows,
  filterCurrentDirectChildCompletionRows,
  readLatestSubagentOutputWithRetry,
  readSubagentOutput,
  readSubagentTimeoutProgress,
} from "./subagent-announce-output.js";
import {
  createOwnerBoundContinuationEntryLoader,
  createSubagentAnnounceEntryReaders,
  formatSubagentAnnounceOwnerFailure,
} from "./subagent-announce-owner-coordination.js";
import type { PreparedAnnounceResult } from "./subagent-announce-result.js";
import {
  callSubagentLifecycleGateway,
  getRuntimeConfig,
  resolveContinuationRuntimeConfig,
} from "./subagent-announce.runtime.js";
import type { SubagentAnnounceFlowParams } from "./subagent-announce.types.js";
import { resolveRequesterStorageKey } from "./subagent-requester-store-key.js";

const loadSubagentRegistryRuntime = createLazyPromise(
  () => import("../registry/subagent-registry.js"),
);
const loadSubagentContinuationRuntime = createLazyPromise(
  () => import("../../subagent-announce.continuation.runtime.js"),
);

export { captureSubagentCompletionReply } from "./subagent-announce-output.js";
export type { SubagentAnnounceFlowOutcome } from "./subagent-announce-obligation.js";
export type { SubagentAnnounceFlowParams } from "./subagent-announce.types.js";

export async function runSubagentAnnounceFlow(
  params: SubagentAnnounceFlowParams,
): Promise<SubagentAnnounceFlowOutcome> {
  return await (params.resolveGatewayContext
    ? withPluginRuntimeGatewayContextResolver(params.resolveGatewayContext, () =>
        runSubagentAnnounceFlowBound(params),
      )
    : runSubagentAnnounceFlowBound(params));
}

async function runSubagentAnnounceFlowBound(
  params: SubagentAnnounceFlowParams,
): Promise<SubagentAnnounceFlowOutcome> {
  const obligation = createSubagentAnnounceObligation(params.onDeliveryResult);
  const reportDeliveryResult = obligation.report;
  let failureStage = "session-owner-resolution";
  const expectsCompletionMessage = params.expectsCompletionMessage === true;
  let shouldDeleteChildSession = params.cleanup === "delete";
  let continuationCoordinated = false;
  let bracketElectionUnresolved = false;
  let suppressPostCompletionAnnounce = params.suppressRequesterPost === true;
  const initialChildRun = subagentRuns.get(params.childRunId);
  const reviewedFinal = initialChildRun?.completion?.reviewedFinal;
  const bracketCheckNeeded = () =>
    Boolean(params.hasPendingContinuationElection) ||
    initialChildRun?.continuationBracketPresence === "present" ||
    (initialChildRun !== undefined && initialChildRun.continuationCustodyArmed !== false) ||
    getRuntimeConfigSnapshot()?.agents?.defaults?.continuation?.enabled === true;
  const childSessionEffectsAllowed = () =>
    params.suppressChildSessionEffects !== true &&
    params.isChildSessionEffectsAllowed?.() !== false;
  // Upstream result-currency gating: a result that changed mid-announce must
  // not be delivered. Both closures are replaced by prepared reads below.
  const prepareChildSessionEffects = async () =>
    childSessionEffectsAllowed() &&
    (await params.prepareChildSessionEffects?.()) !== false &&
    childSessionEffectsAllowed();
  let ownResult: PreparedAnnounceResult | undefined;
  let isChildResultsCurrent = () => true;
  const completionDeliveryAllowed = () =>
    params.isCompletionDeliveryAllowed?.() !== false &&
    (ownResult?.isCurrent() ?? true) &&
    isChildResultsCurrent();
  let childSessionId: string | undefined;
  try {
    const { invalidateSessionEntry, readRequesterSessionEntry, readSessionEntryByKey } =
      createSubagentAnnounceEntryReaders();
    let targetRequesterSessionKey = params.requesterSessionKey;
    let targetRequesterAgentId = params.requesterAgentId;
    let targetRequesterOrigin = normalizeDeliveryContext(params.requesterOrigin);
    const childSessionEntry =
      !(await prepareChildSessionEffects()) || !childSessionEffectsAllowed()
        ? undefined
        : await loadSessionEntryByKey(
            params.childSessionKey,
            parseAgentSessionKey(params.childSessionKey) ? undefined : params.childAgentId,
          );
    childSessionId =
      typeof childSessionEntry?.sessionId === "string" && childSessionEntry.sessionId.trim()
        ? childSessionEntry.sessionId.trim()
        : undefined;
    const settleTimeoutMs = Math.min(Math.max(params.timeoutMs, 1), 120_000);
    const legacySilent = !params.terminalReply && isSilentReplyText(params.roundOneReply);
    let reply =
      params.terminalReply?.disposition === "visible"
        ? params.terminalReply.text
        : params.terminalReply || legacySilent
          ? undefined
          : params.roundOneReply;
    const outcome: SubagentRunOutcome = params.outcome ?? { status: "unknown" };
    let followUpActive = false;
    const runScoped = params.cleanup !== "delete" && params.wakeOnDescendantSettle !== true;
    if (
      childSessionId &&
      (await prepareChildSessionEffects()) &&
      childSessionEffectsAllowed() &&
      isSessionRunActive(childSessionId)
    ) {
      const settled =
        !reviewedFinal &&
        (await waitForSessionRunEnd(
          childSessionId,
          settleTimeoutMs,
          runScoped ? params.childRunId : undefined,
        ));
      if (settled && isSessionRunActive(childSessionId)) {
        followUpActive = true;
        shouldDeleteChildSession = false;
      } else if (!settled && isSessionRunActive(childSessionId)) {
        shouldDeleteChildSession = false;
        if (!reviewedFinal && (outcome.status !== "timeout" || params.cleanup === "delete")) {
          return "undelivered";
        }
      }
    }
    const failedTerminalOutcome = outcome.status === "error";
    const workerStatus = subagentWorkerOutcomeStatus(params.endedReason, outcome);
    const killed = workerStatus === "killed";
    const allowFailedOutputCapture =
      !killed && (!failedTerminalOutcome || (!params.roundOneReply && !params.fallbackReply));
    if (failedTerminalOutcome && !params.terminalReply) {
      reply = undefined;
    }

    let requesterDepth = await getSubagentDepthFromSessionStoreInWorker(targetRequesterSessionKey, {
      cfg: getRuntimeConfig(),
      agentId: targetRequesterAgentId,
      lineageOnly: true,
    });
    const requesterIsInternalSession = () =>
      requesterDepth >= 1 || isCronSessionKey(targetRequesterSessionKey);
    // Keep this aligned with the targeted-return router. Any explicit target,
    // plural target set, or fanout mode must reach that router even if the
    // immediate requester has already been cleaned up.
    const hasTargeting = Boolean(
      params.continuationTargetSessionKey ||
      (params.continuationTargetSessionKeys && params.continuationTargetSessionKeys.length > 0) ||
      params.continuationFanoutMode,
    );

    let childCompletionFindings: string | undefined;
    let childCompletionRows: Parameters<typeof readChildCompletionFindings>[0] | undefined;
    let subagentRegistryRuntime:
      | Awaited<ReturnType<typeof loadSubagentRegistryRuntime>>
      | undefined;
    try {
      subagentRegistryRuntime = await loadSubagentRegistryRuntime();
      if (requesterIsInternalSession()) {
        if (!isSubagentSessionRunActive(targetRequesterSessionKey, targetRequesterAgentId)) {
          // A cleaned-up intermediate child normally must not receive a late
          // ordinary completion announcement. A tree continuation return is
          // different: its ancestor set is resolved from that intermediate
          // child, so dropping here strands a completed grandchild before the
          // targeted-return router can deliver to the root.
          if (
            params.completionTarget !== "parent" &&
            !hasTargeting &&
            (await shouldIgnorePostCompletionAnnounceForSession(
              targetRequesterSessionKey,
              targetRequesterAgentId,
            ))
          ) {
            if (bracketCheckNeeded()) {
              suppressPostCompletionAnnounce = true;
            } else {
              return "delivered";
            }
          }
          if (
            !suppressPostCompletionAnnounce &&
            !hasUsableSessionEntry(await readSessionEntryByKey(targetRequesterSessionKey))
          ) {
            if (params.completionTarget === "parent") {
              shouldDeleteChildSession = false;
              return params.hasPendingContinuationElection ? "election_unresolved" : "undelivered";
            }
            const fallback = await resolveRequesterForChildSession(
              targetRequesterSessionKey,
              targetRequesterAgentId,
            );
            if (!fallback?.requesterSessionKey) {
              shouldDeleteChildSession = false;
              return params.hasPendingContinuationElection ? "election_unresolved" : "undelivered";
            }
            targetRequesterSessionKey = fallback.requesterSessionKey;
            targetRequesterAgentId = fallback.requesterAgentId;
            targetRequesterOrigin =
              normalizeDeliveryContext(fallback.requesterOrigin) ?? targetRequesterOrigin;
            requesterDepth = await getSubagentDepthFromSessionStoreInWorker(
              targetRequesterSessionKey,
              {
                cfg: getRuntimeConfig(),
                agentId: targetRequesterAgentId,
                lineageOnly: true,
              },
            );
          }
        }
      }

      const childSessionCurrent = await prepareChildSessionEffects();
      const assertChildSessionCurrent = () => {
        if (!childSessionEffectsAllowed()) {
          throw new Error("Subagent child-session effects are no longer current.");
        }
      };
      if (
        childSessionCurrent &&
        childSessionEffectsAllowed() &&
        (!reviewedFinal || shouldDeleteChildSession) &&
        (await countPendingDescendantRuns(params.childSessionKey, assertChildSessionCurrent)) > 0
      ) {
        shouldDeleteChildSession = false;
        if (
          !reviewedFinal &&
          (await countPendingDescendantRuns(params.childSessionKey, assertChildSessionCurrent, {
            excludeSettledDelivery: true,
            childSessionKeys: runScoped
              ? listSubagentRunsForRequester(params.childSessionKey, {
                  requesterRunId: params.childRunId,
                }).map((entry) => entry.childSessionKey)
              : undefined,
          })) > 0
        ) {
          return params.hasPendingContinuationElection ? "election_unresolved" : "undelivered";
        }
      }

      if (
        childSessionCurrent &&
        childSessionEffectsAllowed() &&
        params.wakeOnDescendantSettle === true &&
        !reviewedFinal
      ) {
        const directChildren = listSubagentRunsForRequester(params.childSessionKey, {
          requesterRunId: params.childRunId,
        });
        if (directChildren.length > 0) {
          childCompletionRows = dedupeLatestChildCompletionRows(
            filterCurrentDirectChildCompletionRows(directChildren, {
              requesterSessionKey: params.childSessionKey,
              getLatestSubagentRunByChildSessionKey: buildLatestSubagentSessionListReadIndex(
                directChildren.map((entry) => entry.childSessionKey),
              ).getLatestSubagentRun,
            }),
          );
        }
      }
    } catch {}

    if (
      childCompletionRows &&
      (await prepareChildSessionEffects()) &&
      childSessionEffectsAllowed()
    ) {
      try {
        const prepared = await readChildCompletionFindings(childCompletionRows);
        childCompletionFindings = prepared.text;
        isChildResultsCurrent = prepared.isCurrent;
      } catch (err) {
        if (bracketCheckNeeded() || params.wakeOnDescendantSettle === true) {
          shouldDeleteChildSession = false;
          await params.onContinuationElectionUnresolved?.();
          return "election_unresolved";
        }
        throw err;
      }
    }

    const announceId = buildAnnounceIdFromChildRun({
      childSessionKey: params.childSessionKey,
      childRunId: params.childRunId,
    });

    const cfg = getRuntimeConfig();
    const requesterStorageKey = resolveRequesterStorageKey(
      cfg,
      targetRequesterSessionKey,
      targetRequesterAgentId,
    );
    const continuationCustodyApplicable =
      cfg.agents?.defaults?.continuation?.enabled === true ||
      Boolean(params.hasPendingContinuationElection) ||
      initialChildRun?.continuationBracketPresence === "present" ||
      (initialChildRun !== undefined && initialChildRun.continuationCustodyArmed !== false);
    const coordinatePreparedReply = async (
      prepared: Awaited<ReturnType<typeof prepareChildAnnounceReply>>,
    ) => {
      const candidateOwnResult = prepared.ownResult;
      const candidateText = prepared.reply;
      if (initialChildRun?.continuationBracketResolvedAt !== undefined) {
        return {
          kind: "coordinated" as const,
          continuation: {
            findings: candidateText || "(no output)",
            skipAnnounceDelivery: Boolean(prepared.skipAnnounceDelivery),
            continuationEnabled: false,
            isContinuationChainDelegate: false,
            ownerAgentId: params.childAgentId ?? "main",
            originDelegateFlowStatus: undefined,
            bracketElectionResolved: true,
            bracketElectionUnresolved: false,
          },
        };
      }
      if (continuationCustodyApplicable && candidateOwnResult?.authoritativeSourceUnavailable) {
        shouldDeleteChildSession = false;
        await params.onContinuationElectionUnresolved?.();
        return { kind: "unavailable" as const };
      }
      const continuationRuntime = await loadSubagentContinuationRuntime();
      failureStage = "terminal-token-admission";
      const continuation = await continuationRuntime.coordinateSubagentContinuation({
        cfg,
        childSessionKey: params.childSessionKey,
        childAgentId: params.childAgentId,
        childRunId: params.childRunId,
        ...(params.childSessionIdentity
          ? { childSessionIdentity: params.childSessionIdentity }
          : {}),
        ...(typeof params.childUsageTokens === "number"
          ? { childUsageTokens: params.childUsageTokens }
          : {}),
        ...(params.childUsageAbsentAtTerminal ? { childUsageAbsentAtTerminal: true } : {}),
        childRunEndedAt: params.endedAt,
        followUpActive,
        targetRequesterSessionKey: requesterStorageKey,
        targetRequesterAgentId,
        targetRequesterOrigin,
        task: params.task ?? "",
        findings: candidateText || "(no output)",
        ...(candidateOwnResult?.continuationParts && candidateText === candidateOwnResult.text
          ? { continuationParts: candidateOwnResult.continuationParts }
          : {}),
        skipAnnounceDelivery: Boolean(prepared.skipAnnounceDelivery),
        silentAnnounce: params.silentAnnounce,
        wakeOnReturn: params.wakeOnReturn,
        traceparent: params.traceparent,
        loadEntry: createOwnerBoundContinuationEntryLoader({
          childSessionKey: params.childSessionKey,
          childAgentId: params.childAgentId,
          requesterSessionKey: requesterStorageKey,
          requesterAgentId: targetRequesterAgentId,
          loadOwned: loadSessionEntryByKey,
          loadFallback: readSessionEntryByKey,
        }),
        invalidateSessionEntry,
        onBracketElectionUnresolved: async () => {
          bracketElectionUnresolved = true;
          await params.onContinuationElectionUnresolved?.();
        },
      });
      return { kind: "coordinated" as const, continuation };
    };

    let preWakePreparedReply: Awaited<ReturnType<typeof prepareChildAnnounceReply>> | undefined;
    let preWakeContinuation: Awaited<ReturnType<typeof coordinatePreparedReply>> | undefined;
    if (
      params.wakeOnDescendantSettle === true &&
      childCompletionFindings?.trim() &&
      subagentRegistryRuntime
    ) {
      // Always read the authoritative raw parts BEFORE runDescendantWake retires/replaces
      // params.childRunId, regardless of the current continuation.enabled setting — an
      // election obligation created while continuation was enabled survives a later disable.
      preWakePreparedReply = await prepareChildAnnounceReply(params, {
        reply,
        outcome,
        legacySilent,
        allowFailedOutputCapture,
        completionDeliveryAllowed,
        prepareChildSessionEffects,
        childSessionEffectsAllowed,
        followUpActive,
        continuationCustodyApplicable,
      });
      const preWakeRawHasDelegateBracket =
        !preWakePreparedReply.silent &&
        (
          preWakePreparedReply.ownResult?.continuationParts ??
          (preWakePreparedReply.reply ? [preWakePreparedReply.reply] : [])
        ).some((part) => stripContinuationSignal(part).signal?.kind === "delegate");
      const preWakeUnavailable =
        continuationCustodyApplicable &&
        !preWakePreparedReply.silent &&
        preWakePreparedReply.ownResult?.authoritativeSourceUnavailable === true;
      const mustResolveBeforeWake =
        Boolean(params.hasPendingContinuationElection) ||
        initialChildRun?.continuationBracketPresence === "present" ||
        preWakeRawHasDelegateBracket ||
        preWakeUnavailable;
      if (preWakePreparedReply.silent) {
        if (mustResolveBeforeWake) {
          shouldDeleteChildSession = false;
          await params.onContinuationElectionUnresolved?.();
          return "election_unresolved";
        }
      } else if (preWakeUnavailable) {
        shouldDeleteChildSession = false;
        await params.onContinuationElectionUnresolved?.();
        return "election_unresolved";
      } else if (bracketCheckNeeded() || mustResolveBeforeWake) {
        preWakeContinuation = await coordinatePreparedReply(preWakePreparedReply);
        if (
          preWakeContinuation.kind === "unavailable" ||
          preWakeContinuation.continuation.bracketElectionUnresolved
        ) {
          shouldDeleteChildSession = false;
          return "election_unresolved";
        }
        if (preWakeContinuation.continuation.bracketElectionResolved) {
          continuationCoordinated = true;
          params.onContinuationElectionResolved?.({ durableBracketDecision: true });
        } else if (
          params.hasPendingContinuationElection &&
          !preWakeRawHasDelegateBracket &&
          Boolean(preWakePreparedReply.ownResult?.continuationParts?.length) &&
          !preWakePreparedReply.ownResult?.authoritativeSourceUnavailable
        ) {
          continuationCoordinated = true;
          params.onContinuationElectionResolved?.();
        } else if (mustResolveBeforeWake) {
          shouldDeleteChildSession = false;
          await params.onContinuationElectionUnresolved?.();
          return "election_unresolved";
        }
      }
      const woke = await runDescendantWake({
        runId: params.childRunId,
        childSessionKey: params.childSessionKey,
        runTimeoutSeconds: params.runTimeoutSeconds,
        taskLabel: params.label || params.task || "task",
        findings: childCompletionFindings,
        announceId,
        prepareCurrent: prepareChildSessionEffects,
        isChildSessionEffectsAllowed: () =>
          childSessionEffectsAllowed() && completionDeliveryAllowed(),
        resolveGatewayContext: params.resolveGatewayContext,
        replaceSubagentRunAfterSteer: subagentRegistryRuntime.replaceSubagentRunAfterSteerCore,
        signal: params.signal,
      });
      if (woke) {
        shouldDeleteChildSession = false;
        if (
          preWakeContinuation?.kind === "coordinated" &&
          (preWakeContinuation.continuation.originDelegateFlowStatus === "queued" ||
            preWakeContinuation.continuation.originDelegateFlowStatus === "running")
        ) {
          return "undelivered";
        }
        return "delivered";
      }
    }

    const preparedReply =
      preWakePreparedReply ??
      (await prepareChildAnnounceReply(params, {
        reply,
        outcome,
        legacySilent,
        allowFailedOutputCapture,
        completionDeliveryAllowed,
        prepareChildSessionEffects,
        childSessionEffectsAllowed,
        followUpActive,
        continuationCustodyApplicable,
      }));
    if (preparedReply.silent) {
      if (params.hasPendingContinuationElection) {
        shouldDeleteChildSession = false;
        return "election_unresolved";
      }
      return "delivered";
    }
    reply = preparedReply.reply;
    ownResult = preparedReply.ownResult;
    const { childSessionCurrent } = preparedReply;

    const announceSessionId =
      !suppressPostCompletionAnnounce && childSessionCurrent && childSessionEffectsAllowed()
        ? childSessionId || "unknown"
        : "unknown";

    const taskLabel = params.label || params.task || "task";
    // Descendant findings are wake input; only this child's own answer travels
    // onward, so private descendants can never leak through the parent result.
    const childResultText = reply;
    if (ownResult?.turnTainted && childResultText === ownResult.text && params.controllerInput) {
      markNetworkChildResult(params.controllerInput);
    }
    let findings = childResultText || "(no output)";
    const coordinated = preWakeContinuation ?? (await coordinatePreparedReply(preparedReply));
    if (coordinated.kind === "unavailable") {
      shouldDeleteChildSession = false;
      return "election_unresolved";
    }
    const continuation = coordinated.continuation;
    findings = continuation.findings;
    if (continuation.bracketElectionUnresolved) {
      shouldDeleteChildSession = false;
      return "election_unresolved";
    }
    if (!preWakeContinuation) {
      const ownRawHasDelegateBracket = (
        ownResult?.continuationParts ?? (childResultText ? [childResultText] : [])
      ).some((part) => stripContinuationSignal(part).signal?.kind === "delegate");
      if (continuation.bracketElectionResolved) {
        continuationCoordinated = true;
        params.onContinuationElectionResolved?.({ durableBracketDecision: true });
      } else if (
        params.hasPendingContinuationElection &&
        !ownRawHasDelegateBracket &&
        Boolean(ownResult?.continuationParts?.length) &&
        !ownResult?.authoritativeSourceUnavailable
      ) {
        // Authoritative raw assistant parts (never a display/delivery mirror) are readable
        // and verified bracket-free; clear a transient-miss pending marker rather than looping.
        continuationCoordinated = true;
        params.onContinuationElectionResolved?.();
      } else if (
        params.hasPendingContinuationElection ||
        (ownRawHasDelegateBracket &&
          (!continuation.continuationEnabled || suppressPostCompletionAnnounce))
      ) {
        shouldDeleteChildSession = false;
        await params.onContinuationElectionUnresolved?.();
        return "election_unresolved";
      }
    }
    if (
      continuation.originDelegateFlowStatus === "queued" ||
      continuation.originDelegateFlowStatus === "running" ||
      (continuationCustodyApplicable &&
        (await hasUnstartedDelegateForRun(params.childSessionKey, params.childRunId))) ||
      ((await prepareChildSessionEffects()) &&
        childSessionEffectsAllowed() &&
        !reviewedFinal &&
        (await countPendingDescendantRuns(
          params.childSessionKey,
          () => {
            if (!childSessionEffectsAllowed()) {
              throw new Error("Subagent child-session effects are no longer current.");
            }
          },
          {
            excludeSettledDelivery: true,
            childSessionKeys: runScoped
              ? listSubagentRunsForRequester(params.childSessionKey, {
                  requesterRunId: params.childRunId,
                }).map((entry) => entry.childSessionKey)
              : undefined,
          },
        )) > 0)
    ) {
      // Coordination can admit a child after the earlier descendant check.
      // Recheck now so cleanup cannot retire the orchestrator before its return.
      // It holds exactly what upstream's descendant gate holds: a settled descendant,
      // a later run's helper, or a reviewed final answer cannot hold this completion
      // (upstream #197323, #203102, #214547). Delegates coordination admits are bound
      // to this run through requesterTurnRunId, so the run-scoped list includes them.
      shouldDeleteChildSession = false;
      return "undelivered";
    }
    if (continuation.requesterIdentityUnproven) {
      shouldDeleteChildSession = false;
      defaultRuntime.log(
        `[continuation:return-refused] The requester session is not the one that started this run: requester=${targetRequesterSessionKey} child=${params.childSessionKey} run=${params.childRunId}`,
      );
      params.onRequesterIdentityUnproven?.();
      return "requester_unproven";
    }
    if (suppressPostCompletionAnnounce || continuation.skipAnnounceDelivery) {
      return "delivered";
    }
    const requesterIsSubagent = requesterIsInternalSession();
    await withSubagentRequesterSource(
      targetRequesterSessionKey,
      targetRequesterAgentId,
      async (isRequesterCurrent) => {
        let directOrigin = targetRequesterOrigin;
        if (!requesterIsSubagent) {
          const { entry } = await readRequesterSessionEntry(
            targetRequesterSessionKey,
            targetRequesterAgentId,
          );
          directOrigin = resolveAnnounceOrigin(entry, targetRequesterOrigin);
        }
        const candidateCompletionDirectOrigin =
          expectsCompletionMessage && !requesterIsSubagent && params.completionTarget !== "parent"
            ? !(await prepareChildSessionEffects()) || !childSessionEffectsAllowed()
              ? targetRequesterOrigin
              : await resolveSubagentCompletionOrigin({
                  childSessionKey: params.childSessionKey,
                  requesterSessionKey: targetRequesterSessionKey,
                  requesterOrigin: directOrigin,
                  childRunId: params.childRunId,
                  spawnMode: params.spawnMode,
                  expectsCompletionMessage,
                })
            : targetRequesterOrigin;
        const completionDirectOrigin =
          (await prepareChildSessionEffects()) && childSessionEffectsAllowed()
            ? candidateCompletionDirectOrigin
            : targetRequesterOrigin;
        const completionChannel = normalizeMessageChannel(completionDirectOrigin?.channel);
        const modelRouteChange =
          params.terminalReply?.disposition === "visible"
            ? params.terminalReply.modelRouteChange
            : undefined;
        const preserveModelRouteNotice =
          requesterIsSubagent ||
          !completionChannel ||
          !isDeliverableMessageChannel(completionChannel);

        const candidateStatsLine =
          params.completionTarget === "parent" ||
          !(await prepareChildSessionEffects()) ||
          !childSessionEffectsAllowed()
            ? undefined
            : await buildCompactAnnounceStatsLine({
                sessionKey: params.childSessionKey,
                childAgentId: params.childAgentId,
                startedAt: params.startedAt,
                endedAt: params.endedAt,
              });
        const childStatsAllowed =
          (await prepareChildSessionEffects()) && childSessionEffectsAllowed();
        const leftoverCommands = childStatsAllowed
          ? describeReadyEndedSubagentCommands(subagentRuns.get(params.childRunId))
          : undefined;
        const statsLine =
          [
            childStatsAllowed ? candidateStatsLine : undefined,
            leftoverCommands
              ? wrapPromptDataBlock({ label: "Commands left behind", text: leftoverCommands })
              : undefined,
          ]
            .filter(Boolean)
            .join("\n\n") || undefined;
        const { internalEvents, triggerMessage } = buildSubagentAnnounceMessages({
          requesterIsSubagent,
          requesterOrigin: directOrigin,
          completionTarget: params.completionTarget,
          childSessionKey: params.childSessionKey,
          childSessionId: announceSessionId,
          childRunId: params.childRunId,
          taskLabel,
          outcome,
          workerStatus,
          findings,
          noVisibleResult: !childResultText && findings === "(no output)",
          lineageMissing: params.continuationLineageMissing,
          statsLine,
          modelRouteChange,
          preserveModelRouteNotice,
        });
        failureStage = "return-routing";
        const continuationRuntime = await loadSubagentContinuationRuntime();
        const returnRoute = await continuationRuntime.routeSubagentContinuationReturn({
          cfg,
          continuationEnabled: continuation.continuationEnabled,
          isContinuationChainDelegate: continuation.isContinuationChainDelegate,
          maxChainLength: resolveContinuationRuntimeConfig(cfg).maxChainLength,
          task: params.task ?? "",
          taskLabel,
          triggerMessage,
          announceId,
          childSessionKey: params.childSessionKey,
          childAgentId: continuation.ownerAgentId,
          childRunId: params.childRunId,
          targetRequesterSessionKey: requesterStorageKey,
          targetRequesterAgentId,
          silentAnnounce: params.silentAnnounce,
          wakeOnReturn: params.wakeOnReturn,
          continuationTargetSessionKey: params.continuationTargetSessionKey,
          continuationTargetSessionKeys: params.continuationTargetSessionKeys,
          continuationFanoutMode: params.continuationFanoutMode,
          continuationRecipientAuthorityBinding: params.continuationRecipientAuthorityBinding,
          persistContinuationRecipientAuthorityBinding:
            params.persistContinuationRecipientAuthorityBinding,
          traceparent: params.traceparent,
          // Resolve the reads lazily: building this object eagerly would touch the
          // read-module namespace on every announce, including flows that never
          // reach the continuation-return router.
          registryRuntime: {
            shouldIgnorePostCompletionAnnounceForSession: (sessionKey: string) =>
              shouldIgnorePostCompletionAnnounceForSession(sessionKey),
          },
        });
        if (returnRoute.handled) {
          // The continuation return router committed this completion to its targets.
          obligation.consume();
          return;
        }

        failureStage = "completion-delivery";
        if (continuation.continuationEnabled && continuation.expectedRequesterTarget) {
          let latestMatches: boolean;
          try {
            const latestRequester = await readRequesterSessionEntry(
              targetRequesterSessionKey,
              targetRequesterAgentId,
              { refresh: true },
            );
            latestMatches = matchesContinuationRequesterSession(
              latestRequester.entry,
              continuation.expectedRequesterTarget,
            );
          } catch {
            latestMatches = false;
          }
          if (!latestMatches) {
            shouldDeleteChildSession = false;
            params.onRequesterIdentityUnproven?.();
            obligation.suppressUnproven();
            return;
          }
        }
        // Send to the requester session. For nested subagents this is an internal
        // follow-up injection (deliver=false) so the orchestrator receives it.
        const directIdempotencyKey = buildAnnounceIdempotencyKey(announceId);
        const announcement: Parameters<typeof deliverSubagentAnnouncement>[0] = {
          requesterSessionKey: targetRequesterSessionKey,
          requesterAgentId: targetRequesterAgentId,
          ...(continuation.continuationEnabled && continuation.expectedRequesterTarget
            ? { expectedRequesterTarget: continuation.expectedRequesterTarget }
            : {}),
          triggerMessage,
          internalEvents,
          subagentCompletions: [
            subagentCompletionForOutcome(
              { runId: params.childRunId, sessionKey: params.childSessionKey, label: params.label },
              workerStatus,
            ),
          ].filter((completion) => completion !== undefined),
          requesterSessionOrigin: targetRequesterOrigin,
          completionDirectOrigin,
          directOrigin,
          sourceSessionKey: params.childSessionKey,
          sourceAgentId: params.childAgentId,
          sourceRunId: params.childRunId,
          oneShotSourceRevision:
            params.spawnMode === "run" ? params.childSessionIdentity?.lifecycleRevision : undefined,
          sourceTool: "subagent_announce",
          isSourceSessionEffectsAllowed: () =>
            isRequesterCurrent?.() !== false && completionDeliveryAllowed(),
          isCompletionOwnedByRequesterYield: params.isCompletionOwnedByRequesterYield,
          targetRequesterSessionKey,
          requesterIsSubagent,
          expectsCompletionMessage,
          completionTarget: params.completionTarget,
          directIdempotencyKey,
          onDeliveryResult: reportDeliveryResult,
          signal: params.signal,
          continuationTriggerOverride: returnRoute.continuationTriggerOverride,
          ...(returnRoute.traceparent ? { traceparent: returnRoute.traceparent } : {}),
          onAccepted: params.onAccepted,
          onExecutionStarted: params.onExecutionStarted,
          resolveGatewayContext: params.resolveGatewayContext,
          controllerInput: params.controllerInput,
        };
        const deliver = () => deliverSubagentAnnouncement(announcement);
        const delivery = params.controllerInput
          ? await deliverGoalCommandResult(
              {
                sessionKey: targetRequesterSessionKey,
                runId: directIdempotencyKey,
                input: params.controllerInput,
              },
              deliver,
            )
          : await deliver();
        if (delivery.reason === "requester_incarnation_mismatch") {
          shouldDeleteChildSession = false;
          params.onRequesterIdentityUnproven?.();
          obligation.suppressUnproven();
          return;
        }
        await reportDeliveryResult(delivery);
      },
      () => params.controllerInput,
    );
  } catch (err) {
    shouldDeleteChildSession = false;
    if (
      hasSqliteWorkerOutcomeUnknown(err) ||
      (err instanceof Error && err.name === "ContinuationFoldHoldPersistenceError")
    ) {
      throw err;
    }
    defaultRuntime.error(
      formatSubagentAnnounceOwnerFailure({
        childSessionKey: params.childSessionKey,
        childAgentId: params.childAgentId,
        requesterAgentId: params.requesterAgentId,
        failureStage,
        error: err,
      }),
    );
    await reportDeliveryResult({
      delivered: false,
      path: "none",
      error: summarizeDeliveryError(err),
    });
  } finally {
    if (params.controllerInput && !params.controllerInput.custody.rpcAdopted) {
      retireSessionControllerInput(params.controllerInput);
      settleRetiredSubagentControllerInput(params.controllerInput);
    }
    if (
      shouldDeleteChildSession &&
      (await prepareChildSessionEffects()) &&
      childSessionEffectsAllowed()
    ) {
      if (params.deleteChildSession) {
        await params.deleteChildSession();
      } else {
        await deleteSubagentSessionForCleanup({
          callGateway: callSubagentLifecycleGateway,
          gatewayBinding: { resolveGatewayContext: params.resolveGatewayContext },
          prepareCurrent: prepareChildSessionEffects,
          isCurrent: childSessionEffectsAllowed,
          childSessionKey: params.childSessionKey,
          childAgentId: params.childAgentId,
          spawnMode: params.spawnMode,
          expectedSessionId: params.childSessionIdentity?.sessionId,
          expectedLifecycleRevision: params.childSessionIdentity?.lifecycleRevision,
        });
      }
    }
  }
  if (
    bracketElectionUnresolved ||
    (params.hasPendingContinuationElection && !continuationCoordinated)
  ) {
    return "election_unresolved";
  }
  return obligation.outcome;
}

export async function deliverSubagentStallNotice(params: {
  requesterSessionKey: string;
  requesterAgentId?: string;
  requesterOrigin?: DeliveryContext;
  sourceSessionKey: string;
  noticeId: string;
  text: string;
  resolveGatewayContext: NonNullable<SubagentAnnounceFlowParams["resolveGatewayContext"]>;
}): Promise<SubagentAnnounceDeliveryResult> {
  return await withPluginRuntimeGatewayContextResolver(params.resolveGatewayContext, async () => {
    const { requesterSessionKey, requesterAgentId } = params;
    const requesterIsSubagent =
      (await getSubagentDepthFromSessionStoreInWorker(requesterSessionKey, {
        cfg: getRuntimeConfig(),
        agentId: requesterAgentId,
        lineageOnly: true,
      })) >= 1 || isCronSessionKey(requesterSessionKey);
    const requesterSessionOrigin = normalizeDeliveryContext(params.requesterOrigin);
    return await deliverSubagentAnnouncement({
      requesterSessionKey,
      requesterAgentId,
      targetRequesterSessionKey: requesterSessionKey,
      triggerMessage: params.text,
      requesterSessionOrigin,
      directOrigin: requesterIsSubagent
        ? requesterSessionOrigin
        : resolveAnnounceOrigin(
            (await loadRequesterSessionEntry(requesterSessionKey, requesterAgentId)).entry,
            requesterSessionOrigin,
          ),
      sourceSessionKey: params.sourceSessionKey,
      sourceTool: "subagent_stall",
      requesterIsSubagent,
      expectsCompletionMessage: false,
      directIdempotencyKey: params.noticeId,
      resolveGatewayContext: params.resolveGatewayContext,
    });
  });
}

async function prepareChildAnnounceReply(
  params: SubagentAnnounceFlowParams,
  context: {
    reply: string | undefined;
    outcome: SubagentRunOutcome;
    legacySilent: boolean;
    allowFailedOutputCapture: boolean;
    completionDeliveryAllowed: () => boolean;
    prepareChildSessionEffects: () => Promise<boolean>;
    childSessionEffectsAllowed: () => boolean;
    followUpActive: boolean;
    continuationCustodyApplicable: boolean;
  },
) {
  let { reply } = context;
  const {
    outcome,
    legacySilent,
    allowFailedOutputCapture,
    completionDeliveryAllowed,
    prepareChildSessionEffects,
    childSessionEffectsAllowed,
    followUpActive,
    continuationCustodyApplicable,
  } = context;
  const transcriptReadAllowed = () => !followUpActive && childSessionEffectsAllowed();
  const failedTerminalOutcome = outcome.status === "error";
  const expectsCompletionMessage = params.expectsCompletionMessage === true;
  let ownResult: PreparedAnnounceResult | undefined;
  let skipAnnounceDelivery = false;
  const fallbackReply =
    params.terminalReply || failedTerminalOutcome ? undefined : params.fallbackReply?.trim();
  const visibleFallback =
    fallbackReply && !isSilentReplyText(fallbackReply) ? fallbackReply : undefined;

  const childRun = subagentRuns.get(params.childRunId);
  const hasLegacyResultText =
    !params.terminalReply &&
    (Boolean(reply?.trim()) ||
      typeof childRun?.completion?.resultText === "string" ||
      typeof childRun?.completion?.fallbackResultText === "string");
  const requiresAuthoritativeReply =
    outcome.status === "ok" &&
    (params.terminalReply?.disposition === "visible" ||
      hasLegacyResultText ||
      params.terminalReply?.disposition === "empty" ||
      params.terminalReply?.disposition === "silent");
  if (
    childRun?.childSessionKey === params.childSessionKey &&
    (completionDeliveryAllowed() ||
      params.hasPendingContinuationElection ||
      params.suppressRequesterPost)
  ) {
    try {
      ownResult = await readSubagentRunAnnounceResult(childRun);
      reply = ownResult.text;
    } catch (err) {
      if (
        (requiresAuthoritativeReply && continuationCustodyApplicable) ||
        params.hasPendingContinuationElection
      ) {
        ownResult = {
          text: reply,
          isCurrent: () => false,
          authoritativeSourceUnavailable: true,
        };
      } else {
        throw err;
      }
    }
  } else if (requiresAuthoritativeReply && continuationCustodyApplicable) {
    ownResult = {
      text: reply,
      isCurrent: () => false,
      authoritativeSourceUnavailable: true,
    };
  }

  const rawHasDelegateBracket = (ownResult?.continuationParts ?? []).some(
    (part) => stripContinuationSignal(part).signal?.kind === "delegate",
  );
  if (
    params.terminalReply?.disposition === "silent" &&
    !rawHasDelegateBracket &&
    !ownResult?.authoritativeSourceUnavailable
  ) {
    if (!expectsCompletionMessage) {
      return { silent: true as const };
    }
    reply = undefined;
  }
  if (
    params.terminalReply?.disposition === "empty" &&
    outcome.status === "timeout" &&
    (await prepareChildSessionEffects()) &&
    transcriptReadAllowed()
  ) {
    const timeoutProgress = await readSubagentTimeoutProgress(
      params.childSessionKey,
      params.timeoutMs,
      outcome,
      params.childAgentId,
    );
    if (timeoutProgress) {
      reply = timeoutProgress;
    }
  }
  if (
    !params.terminalReply &&
    (!ownResult || !childRun || !getSubagentTerminalReplySummary(childRun))
  ) {
    if (
      !legacySilent &&
      !reply &&
      allowFailedOutputCapture &&
      (await prepareChildSessionEffects()) &&
      transcriptReadAllowed()
    ) {
      reply = await readSubagentOutput(params.childSessionKey, outcome, {
        childAgentId: params.childAgentId,
      });
    }
    if (
      !legacySilent &&
      !reply?.trim() &&
      allowFailedOutputCapture &&
      (await prepareChildSessionEffects()) &&
      transcriptReadAllowed()
    ) {
      reply = await readLatestSubagentOutputWithRetry({
        sessionKey: params.childSessionKey,
        childAgentId: params.childAgentId,
        maxWaitMs: params.timeoutMs,
        outcome,
      });
    }
    if (!reply?.trim() && visibleFallback) {
      reply = visibleFallback;
    }
    if (legacySilent && !reply?.trim() && !expectsCompletionMessage) {
      // Continuation coordination still runs for a silent child; it decides
      // whether the suppressed completion is delivered at all.
      skipAnnounceDelivery = true;
    }
  }

  const childSessionCurrent = await prepareChildSessionEffects();
  if (!ownResult && (!childSessionCurrent || !childSessionEffectsAllowed())) {
    reply =
      params.terminalReply?.disposition === "visible"
        ? (params.roundOneReply ?? params.terminalReply.text)
        : params.terminalReply
          ? undefined
          : legacySilent
            ? visibleFallback
            : (params.roundOneReply ?? visibleFallback);
  }

  return { silent: false as const, reply, ownResult, childSessionCurrent, skipAnnounceDelivery };
}
