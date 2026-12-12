import { isSilentReplyText, SILENT_REPLY_TOKEN } from "../../../auto-reply/tokens.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
import { withPluginRuntimeGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { parseAgentSessionKey } from "../../../routing/session-key.js";
import { defaultRuntime } from "../../../runtime.js";
import { markNetworkChildResult } from "../../../sessions/session-controller.child-result.js";
import {
  retireSessionControllerInput,
  type SessionControllerInput,
} from "../../../sessions/session-controller.mailbox.js";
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
import {
  formatAgentInternalEventsForPrompt,
  type AgentInternalEvent,
} from "../../internal-events.js";
import { wrapPromptDataBlock } from "../../sanitize-for-prompt.js";
import {
  buildSubagentPrivateCompletionInstruction,
  SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION,
} from "../completion/subagent-completion-instructions.js";
import { subagentWorkerOutcomeStatus } from "../registry/subagent-lifecycle-events.js";
import { describeEndedSubagentCommands } from "../registry/subagent-registry-execution-cleanup.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
import {
  countPendingDescendantRuns,
  buildLatestSubagentSessionListReadIndex,
  isSubagentSessionRunActive,
  listSubagentRunsForRequester,
  resolveRequesterForChildSession,
  shouldIgnorePostCompletionAnnounceForSession,
} from "../registry/subagent-registry-read.js";
import type { PendingFinalDeliveryPayload } from "../registry/subagent-registry-read.types.js";
import type { SubagentRunRecord } from "../registry/subagent-registry.types.js";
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
import type { PreparedAnnounceResult } from "./subagent-announce-result.js";
import { describeChildrenEndedWithoutResult } from "./subagent-announce.requester-settle-message.js";
import { callSubagentLifecycleGateway, getRuntimeConfig } from "./subagent-announce.runtime.js";

const loadSubagentRegistryRuntime = createLazyPromise(
  () => import("../registry/subagent-registry.js"),
);

export { captureSubagentCompletionReply } from "./subagent-announce-output.js";

export type { SubagentAnnounceFlowOutcome } from "./subagent-announce-obligation.js";

function buildAnnounceReplyInstruction(params: {
  requesterIsSubagent: boolean;
  requesterOrigin: DeliveryContext | undefined;
  completionTarget?: "parent";
  modelRouteChange?: string;
  preserveModelRouteNotice: boolean;
  completedOk: boolean;
}): string {
  const modelRouteInstruction = !params.modelRouteChange
    ? ""
    : params.preserveModelRouteNotice
      ? " Preserve any runtime-authored model-route change notice in your update."
      : " Keep runtime-authored model-route change notices internal on this shared surface.";
  if (params.completionTarget === "parent") {
    return buildSubagentPrivateCompletionInstruction(params.requesterOrigin);
  }
  if (params.requesterIsSubagent) {
    return `${SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION} Convert the reviewed outcome into a concise internal orchestration update for your parent agent in your own words.${modelRouteInstruction} Keep this internal context private (don't mention system/log/stats/session details or announce type).`;
  }
  const quietEnding = params.completedOk
    ? ` If the user's request was already answered and this result changes nothing they need to know (a duplicate or superseded child, for example), reply with exactly ${SILENT_REPLY_TOKEN}: that settles this completion quietly.`
    : "";
  return `A completed subagent task is ready for parent review. ${SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION}${modelRouteInstruction} Otherwise send a truthful user-facing update unless this exact result is already visible to the user in this same turn. Address that update to the user of this conversation directly, in second person, never as an internal orchestration note about them, and follow the conversation's normal reply rules: if replies there must go through the message tool, send the update with it.${quietEnding} Keep this internal context private (don't mention system/log/stats/session details or announce type), and do not copy the internal event text verbatim.`;
}

type SubagentAnnounceFlowParams = Omit<PendingFinalDeliveryPayload, "requesterDisplayKey"> & {
  childAgentId?: string;
  childSessionIdentity?: { sessionId: string; lifecycleRevision?: string };
  runTimeoutSeconds?: number;
  requesterAgentId?: string;
  timeoutMs: number;
  cleanup: "delete" | "keep";
  roundOneReply?: string;
  /** Cached pre-wake result for legacy runs without terminal facts. */
  fallbackReply?: string;
  /** Deliver only frozen terminal facts; never inspect or mutate the child session. */
  suppressChildSessionEffects?: boolean;
  /** Refresh database currency before child-session reads or effects. */
  prepareChildSessionEffects?: () => Promise<boolean>;
  /** Synchronous host-owner check immediately before child-session effects. */
  isChildSessionEffectsAllowed?: () => boolean;
  /** Live owner check for requester delivery after awaited phases. */
  isCompletionDeliveryAllowed?: () => boolean;
  isCompletionOwnedByRequesterYield?: () => boolean;
  /** Exact source reserved synchronously by the durable registry handoff. */
  controllerInput?: SessionControllerInput;
  signal?: AbortSignal;
  onAccepted?: () => void;
  onExecutionStarted?: () => void;
  onDeliveryResult?: (delivery: SubagentAnnounceDeliveryResult) => void | Promise<void>;
  onBeforeDeleteChildSession?: () => boolean | Promise<boolean>;
  resolveGatewayContext?: import("../../../gateway/server-methods/types.js").GatewayContextResolver;
  /** A killed child produces no further output, so its notice never waits for one. */
  endedReason?: SubagentRunRecord["endedReason"];
};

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
  const expectsCompletionMessage = params.expectsCompletionMessage === true;
  let shouldDeleteChildSession = params.cleanup === "delete";
  const reviewedFinal = subagentRuns.get(params.childRunId)?.completion?.reviewedFinal;
  const childSessionEffectsAllowed = () =>
    params.suppressChildSessionEffects !== true &&
    params.isChildSessionEffectsAllowed?.() !== false;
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
        // Keep the child session until the active child can be removed.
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
    });
    const requesterIsInternalSession = () =>
      requesterDepth >= 1 || isCronSessionKey(targetRequesterSessionKey);

    let childCompletionFindings: string | undefined;
    let childCompletionRows: Parameters<typeof readChildCompletionFindings>[0] | undefined;
    let subagentRegistryRuntime:
      | Awaited<ReturnType<typeof loadSubagentRegistryRuntime>>
      | undefined;
    try {
      subagentRegistryRuntime = await loadSubagentRegistryRuntime();
      if (
        params.completionTarget !== "parent" &&
        requesterDepth >= 1 &&
        (await shouldIgnorePostCompletionAnnounceForSession(
          targetRequesterSessionKey,
          targetRequesterAgentId,
        ))
      ) {
        return "delivered";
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
        // Settled descendant delivery may retain cleanup but cannot hold this completion.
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
          return "undelivered";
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
    } catch {
      // Best-effort only.
    }

    if (
      childCompletionRows &&
      (await prepareChildSessionEffects()) &&
      childSessionEffectsAllowed()
    ) {
      const prepared = await readChildCompletionFindings(childCompletionRows);
      childCompletionFindings = prepared.text;
      isChildResultsCurrent = prepared.isCurrent;
    }

    const announceId = buildAnnounceIdFromChildRun({
      childSessionKey: params.childSessionKey,
      childRunId: params.childRunId,
    });

    if (
      params.wakeOnDescendantSettle === true &&
      childCompletionFindings?.trim() &&
      subagentRegistryRuntime
    ) {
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
        return "delivered";
      }
    }

    const preparedReply = await prepareChildAnnounceReply(params, {
      reply,
      outcome,
      legacySilent,
      allowFailedOutputCapture,
      completionDeliveryAllowed,
      prepareChildSessionEffects,
      childSessionEffectsAllowed,
      followUpActive,
    });
    if (preparedReply.silent) {
      return "delivered";
    }
    reply = preparedReply.reply;
    ownResult = preparedReply.ownResult;
    const { childSessionCurrent } = preparedReply;

    const taskLabel = params.label || params.task || "task";
    const statusLabel = killed
      ? describeChildrenEndedWithoutResult([taskLabel])
      : {
          ok: "completed; ready for parent review",
          timeout: outcome.error ? `timed out: ${outcome.error}` : "timed out",
          error: `failed: ${outcome.error || "unknown error"}`,
          unknown: outcome.error || "worker outcome unknown",
          interrupted: outcome.error || "worker outcome unknown",
        }[workerStatus];

    const announceSessionId =
      childSessionCurrent && childSessionEffectsAllowed() ? childSessionId || "unknown" : "unknown";
    // Descendant findings are wake input; only this child's own answer travels onward.
    const childResultText = reply;
    const findings = childResultText || "(no output)";
    if (ownResult?.turnTainted && childResultText === ownResult.text && params.controllerInput) {
      markNetworkChildResult(params.controllerInput);
    }

    let requesterIsSubagent = requesterIsInternalSession();
    if (requesterIsSubagent) {
      if (!isSubagentSessionRunActive(targetRequesterSessionKey, targetRequesterAgentId)) {
        if (
          params.completionTarget !== "parent" &&
          (await shouldIgnorePostCompletionAnnounceForSession(
            targetRequesterSessionKey,
            targetRequesterAgentId,
          ))
        ) {
          return "delivered";
        }
        const parentSessionEntry = await loadSessionEntryByKey(targetRequesterSessionKey);
        const parentSessionAlive = hasUsableSessionEntry(parentSessionEntry);

        if (!parentSessionAlive) {
          if (params.completionTarget === "parent") {
            shouldDeleteChildSession = false;
            return "undelivered";
          }
          const fallback = await resolveRequesterForChildSession(
            targetRequesterSessionKey,
            targetRequesterAgentId,
          );
          if (!fallback?.requesterSessionKey) {
            shouldDeleteChildSession = false;
            return "undelivered";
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
            },
          );
          requesterIsSubagent = requesterIsInternalSession();
        }
      }
    }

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
    const childStatsAllowed = (await prepareChildSessionEffects()) && childSessionEffectsAllowed();
    const leftoverCommands = childStatsAllowed
      ? describeEndedSubagentCommands(params.childSessionKey, params.childAgentId)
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
    await withSubagentRequesterSource(
      targetRequesterSessionKey,
      targetRequesterAgentId,
      async (isRequesterCurrent) => {
        // Send to the requester session. For nested subagents this is an internal
        // follow-up injection (deliver=false) so the orchestrator receives it.
        let directOrigin = targetRequesterOrigin;
        if (!requesterIsSubagent) {
          const { entry } = await loadRequesterSessionEntry(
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
        const replyInstruction = buildAnnounceReplyInstruction({
          requesterIsSubagent,
          requesterOrigin: directOrigin,
          completionTarget: params.completionTarget,
          modelRouteChange,
          // Nested and local operator parents may report the route fact. External
          // channel parents receive it only as private orchestration context.
          preserveModelRouteNotice:
            requesterIsSubagent ||
            !completionChannel ||
            !isDeliverableMessageChannel(completionChannel),
          completedOk: workerStatus === "ok",
        });
        const internalEvents: AgentInternalEvent[] = [
          {
            type: "task_completion",
            source: "subagent",
            announceType: "subagent task",
            childSessionKey: params.childSessionKey,
            childSessionId: announceSessionId,
            taskLabel,
            // The internal event contract has no killed or interrupted status: keep the
            // recorded producer status for a stop, unknown for a restart, as before.
            status: killed
              ? outcome.status
              : workerStatus === "interrupted"
                ? "unknown"
                : workerStatus,
            statusLabel,
            result: findings,
            ...(childResultText ? {} : { noVisibleResult: true }),
            modelRouteChange,
            statsLine,
            replyInstruction,
          },
        ];
        const triggerMessage =
          formatAgentInternalEventsForPrompt(internalEvents) ||
          "A background task finished. Process the completion update now.";
        const directIdempotencyKey = buildAnnounceIdempotencyKey(announceId);
        const delivery = await deliverSubagentAnnouncement({
          requesterSessionKey: targetRequesterSessionKey,
          requesterAgentId: targetRequesterAgentId,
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
          onAccepted: params.onAccepted,
          onExecutionStarted: params.onExecutionStarted,
          resolveGatewayContext: params.resolveGatewayContext,
          controllerInput: params.controllerInput,
        });
        await reportDeliveryResult(delivery);
      },
      () => params.controllerInput,
    );
  } catch (err) {
    shouldDeleteChildSession = false;
    if (hasSqliteWorkerOutcomeUnknown(err)) {
      throw err;
    }
    defaultRuntime.error(`Subagent announce failed: ${String(err)}`);
    await reportDeliveryResult({
      delivered: false,
      path: "none",
      error: summarizeDeliveryError(err),
    });
  } finally {
    if (params.controllerInput && !params.controllerInput.custody.rpcAdopted) {
      retireSessionControllerInput(params.controllerInput);
    }
    if (
      shouldDeleteChildSession &&
      (await prepareChildSessionEffects()) &&
      childSessionEffectsAllowed() &&
      ((await params.onBeforeDeleteChildSession?.()) ?? true) &&
      childSessionEffectsAllowed()
    ) {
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
  return obligation.outcome;
}

/** A stall notice is not a completion: it never reserves, steers or records the result. */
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

/** Read one authoritative child result; legacy transcript recovery stays confined here. */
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
  } = context;
  const transcriptReadAllowed = () => !followUpActive && childSessionEffectsAllowed();
  const failedTerminalOutcome = outcome.status === "error";
  const expectsCompletionMessage = params.expectsCompletionMessage === true;
  let ownResult: PreparedAnnounceResult | undefined;
  const fallbackReply =
    params.terminalReply || failedTerminalOutcome ? undefined : params.fallbackReply?.trim();
  const visibleFallback =
    fallbackReply && !isSilentReplyText(fallbackReply) ? fallbackReply : undefined;

  const childRun = subagentRuns.get(params.childRunId);
  if (childRun?.childSessionKey === params.childSessionKey && completionDeliveryAllowed()) {
    ownResult = await readSubagentRunAnnounceResult(childRun);
    reply = ownResult.text;
  }

  if (params.terminalReply?.disposition === "silent") {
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
    // Empty remains the authoritative terminal fact. Transcript text is a
    // timeout-only progress hint and must never reclassify silence as output.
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
      return { silent: true as const };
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

  return { silent: false as const, reply, ownResult, childSessionCurrent };
}
