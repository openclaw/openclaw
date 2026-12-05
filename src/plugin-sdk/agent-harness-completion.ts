import {
  runWithAgentHarnessCompletionCustody,
  type AgentHarnessCompletionCustody,
} from "../agents/agent-harness-completion-custody.js";
import {
  assertAgentHarnessCompletionScope,
  assertHarnessCompletionSourceAdmission,
  withAgentHarnessCompletionAdmission,
  type AgentHarnessCompletionScope,
} from "../agents/agent-harness-completion-scope.js";
import { buildAnnounceIdempotencyKey } from "../agents/announce-idempotency.js";
import { AGENT_INTERNAL_EVENT_TYPE_TASK_COMPLETION } from "../agents/internal-event-contract.js";
import {
  formatAgentInternalEventsForPrompt,
  type AgentInternalEvent,
} from "../agents/internal-events.js";
import {
  deliverSubagentAnnouncement,
  isInternalAnnounceRequesterSession,
  loadRequesterSessionEntry,
} from "../agents/subagents/announce/subagent-announce-delivery.js";
import {
  captureRequesterSessionEntryCurrent,
  withSubagentRequesterSource,
} from "../agents/subagents/announce/subagent-announce-delivery.runtime.js";
import { createSubagentAnnounceObligation } from "../agents/subagents/announce/subagent-announce-obligation-lifecycle.js";
import { isDurableAnnounceDelivery } from "../agents/subagents/announce/subagent-announce-obligation.js";
import {
  resolveAnnounceOrigin,
  resolveSubagentCompletionOrigin,
} from "../agents/subagents/announce/subagent-announce-origin.js";
import { SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION } from "../agents/subagents/completion/subagent-completion-instructions.js";
import { withNativeGoalBarrier } from "../auto-reply/reply/goal-continuation-return.js";
import { runWithOperatorToolGatewayContinuationContext } from "../gateway/server-plugin-in-process-authority.js";
import {
  getInProcessGatewayRequestContext,
  getGatewayContextResolver,
  withPluginRuntimeGatewayContextResolver,
} from "../plugins/runtime/gateway-request-scope.js";
import { captureSessionTarget } from "../sessions/session-controller.lifecycle.js";
import {
  reserveSessionControllerSource,
  retireSessionControllerInput,
} from "../sessions/session-controller.mailbox.js";
export {
  captureAgentHarnessCompletionCustody,
  createAgentHarnessCompletionEventSink,
} from "../agents/agent-harness-completion-custody.js";
export type { AgentHarnessCompletionCustody, AgentHarnessCompletionScope };

/** Completion states a harness task can report to its requester. */
export type AgentHarnessCompletionStatus = "succeeded" | "failed" | "cancelled";

/** Delivery result returned after routing a harness task completion announcement. */
export type AgentHarnessCompletionDelivery = Awaited<
  ReturnType<typeof deliverSubagentAnnouncement>
> & { recoveryPending?: true; recoveryBlocked?: true };

const detachedCompletionScope = {};

/** Registers one native assignment with the host's completion lifecycle owner. */
export function registerAgentHarnessCompletion<Completion>(params: {
  scope: AgentHarnessCompletionScope;
  assignmentId: string;
  isCurrent(): boolean;
  readiness(): "ready" | "waiting" | "blocked" | "unavailable";
  observeConsumption(assertCurrent: () => void): Promise<boolean>;
  deliver(
    completion: Completion,
    assertCurrent: () => void,
  ): Promise<AgentHarnessCompletionDelivery>;
  retire(
    outcome: "consumed" | "undelivered" | "unavailable",
    assertCurrent: () => void,
  ): Promise<void>;
  settleExecution(): void;
  onError(error: unknown): void;
}) {
  const { scope: scopeInput, assignmentId, ...lifecycle } = params;
  const scope = assertAgentHarnessCompletionScope(scopeInput);
  // Identity groups receipts; it never grants execution or delivery authority.
  // Replacement client contexts still observe the same requester and assignment.
  // The supplied delivery operation still uses the host-issued scope and custody.
  return createSubagentAnnounceObligation(undefined, {
    ...lifecycle,
    scope: detachedCompletionScope,
    key: `${scope.requesterAgentId}\0${scope.requesterSessionKey}\0${assignmentId}`,
  });
}

/** Delivers a completed harness task result back to the requester or parent session. */
export async function deliverAgentHarnessCompletion(params: {
  scope: AgentHarnessCompletionScope;
  /** Retained during native admission and released by the assignment lifecycle owner. */
  completionCustody?: AgentHarnessCompletionCustody;
  childSessionKey: string;
  childSessionId: string;
  announceId: string;
  status: AgentHarnessCompletionStatus;
  statusLabel?: string;
  result: string;
  taskLabel?: string;
  announceType?: string;
  replyInstruction?: string;
  /** Current source owner may admit new delivery work; accepted work keeps its own lifecycle. */
  isSourceSessionAdmissionAllowed: () => boolean;
  signal?: AbortSignal;
  /**
   * @deprecated Ignored. A completion goes to the requester session key, also after a reset
   * or a compaction successor. Kept for one release so that older plugins still compile.
   */
  expectedRequester?: { sessionId?: string; lifecycleRevision?: string };
}): Promise<AgentHarnessCompletionDelivery> {
  const scope = assertAgentHarnessCompletionScope(params.scope);
  const run = () =>
    withSubagentRequesterSource(
      scope.requesterSessionKey,
      scope.requesterAgentId,
      async (isCurrent): Promise<AgentHarnessCompletionDelivery> =>
        isCurrent?.() === false
          ? {
              delivered: false,
              path: "none",
              recoveryBlocked: true,
              error: "completion requester locator is missing or replaced",
            }
          : deliverAgentHarnessCompletionBound(params),
    );
  return params.completionCustody
    ? runWithAgentHarnessCompletionCustody(params.completionCustody, scope, () =>
        runWithOperatorToolGatewayContinuationContext(run, scope.requesterAgentId),
      )
    : run();
}

async function deliverAgentHarnessCompletionBound(
  params: Parameters<typeof deliverAgentHarnessCompletion>[0],
): Promise<AgentHarnessCompletionDelivery> {
  const scope = assertAgentHarnessCompletionScope(params.scope);
  const completionCustody = params.completionCustody;
  const signal = completionCustody
    ? AbortSignal.any([completionCustody.signal, ...(params.signal ? [params.signal] : [])])
    : params.signal;
  const requesterSessionKey = scope.requesterSessionKey;
  const childSessionKey = params.childSessionKey.trim();
  const childSessionId = params.childSessionId.trim();
  const taskLabel = params.taskLabel?.trim() || "Agent harness task";
  const announceType = params.announceType?.trim() || "Agent harness task";
  const statusLabel = params.statusLabel?.trim() || params.status;
  const eventStatus = params.status === "succeeded" ? "ok" : "error";
  const requesterCurrent = await captureRequesterSessionEntryCurrent(
    requesterSessionKey,
    scope.requesterAgentId,
  );
  const { readCurrent: readRequesterCurrent } = requesterCurrent;
  try {
    const requester = await loadRequesterSessionEntry(requesterSessionKey, scope.requesterAgentId);
    const requesterSessionId = requester.entry?.sessionId;
    const isRequesterCurrent = (rejectRetiredCustody = false) => {
      if (completionCustody) {
        try {
          runWithAgentHarnessCompletionCustody(completionCustody, scope, () => undefined);
        } catch (cause) {
          if (rejectRetiredCustody) {
            throw new Error("Harness completion custody retired", { cause });
          }
          return false;
        }
      }
      // The session key is the address. A reset or a compaction successor stays current.
      try {
        return readRequesterCurrent() !== undefined;
      } catch {
        return false;
      }
    };
    const isSourceSessionEffectsAllowed = () =>
      !signal?.aborted && isRequesterCurrent() && params.isSourceSessionAdmissionAllowed();
    const requesterIsSubagent = isInternalAnnounceRequesterSession(requesterSessionKey);
    const directOrigin = requesterIsSubagent
      ? scope.requesterOrigin
      : resolveAnnounceOrigin(requester.entry, scope.requesterOrigin);
    const completionDirectOrigin =
      requesterIsSubagent || !directOrigin
        ? directOrigin
        : await resolveSubagentCompletionOrigin({
            childSessionKey,
            requesterSessionKey,
            requesterOrigin: directOrigin,
            childRunId: childSessionKey,
            spawnMode: "run",
            expectsCompletionMessage: true,
          });
    const internalEvents: AgentInternalEvent[] = [
      {
        type: AGENT_INTERNAL_EVENT_TYPE_TASK_COMPLETION,
        source: "subagent",
        childSessionKey,
        childSessionId,
        announceType,
        taskLabel,
        status: eventStatus,
        statusLabel,
        result: params.result,
        replyInstruction: [
          SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION,
          params.replyInstruction?.trim() ||
            "Use the completed harness task result to continue or wrap up the parent task. If this is a channel session, send the visible response with the message tool instead of only writing a transcript final answer.",
        ].join(" "),
      },
    ];
    const prompt = formatAgentInternalEventsForPrompt(internalEvents);
    const sourceRunId = buildAnnounceIdempotencyKey(params.announceId);
    const deliver = async (): Promise<AgentHarnessCompletionDelivery> => {
      if (!requesterSessionId || !isRequesterCurrent(true)) {
        return {
          delivered: false,
          path: "none",
          recoveryBlocked: true,
          error: "completion requester locator is missing or replaced",
        };
      }
      return await withAgentHarnessCompletionAdmission(
        {
          scope,
          sourceSessionKey: childSessionKey,
          sourceRunId,
          isSourceCurrent: isSourceSessionEffectsAllowed,
        },
        async () => {
          const assertCurrent = assertHarnessCompletionSourceAdmission({
            requesterSessionKey,
            requesterAgentId: scope.requesterAgentId,
            sourceSessionKey: childSessionKey,
            sourceRunId,
          });
          const controllerInput =
            requester.storePath && requester.agentId
              ? reserveSessionControllerSource(requester.canonicalKey, {
                  reservationId: `agent-harness-completion:${sourceRunId}`,
                  protocolRunId: sourceRunId,
                  sourceSessionId: requesterSessionId,
                  policy: { mode: "followup" },
                  target: captureSessionTarget({
                    storeScope: requester.storePath,
                    sessionKey: requester.canonicalKey,
                    aliases: [requesterSessionKey],
                    agentId: requester.agentId,
                    incarnation: requesterSessionId,
                  }),
                  adapter: {
                    ...(signal ? { signal } : {}),
                    authority: { ...(signal ? { signal } : {}), assertCurrent },
                  },
                })
              : undefined;
          const announce = async () => {
            try {
              return await deliverSubagentAnnouncement({
                requesterSessionKey,
                requesterAgentId: scope.requesterAgentId,
                isSourceSessionEffectsAllowed,
                triggerMessage: prompt,
                internalEvents,
                requesterSessionOrigin: scope.requesterOrigin,
                completionDirectOrigin: completionDirectOrigin ?? directOrigin,
                directOrigin,
                sourceSessionKey: childSessionKey,
                sourceTool: "agent_harness_completion",
                isSourceSessionAdmissionAllowed: isSourceSessionEffectsAllowed,
                targetRequesterSessionKey: requesterSessionKey,
                requesterIsSubagent,
                expectsCompletionMessage: true,
                bestEffortDeliver: true,
                directIdempotencyKey: sourceRunId,
                signal,
                controllerInput,
              });
            } finally {
              if (controllerInput && !controllerInput.custody.rpcAdopted) {
                retireSessionControllerInput(controllerInput);
              }
            }
          };
          if (!controllerInput) {
            return announce();
          }
          return withNativeGoalBarrier(
            controllerInput,
            completionCustody &&
              requester.entry &&
              (params.status === "succeeded" || params.status === "failed")
              ? {
                  runId: sourceRunId,
                  sessionKey: requester.canonicalKey,
                  agentId: scope.requesterAgentId,
                  session: requester.entry,
                  isCurrent: isSourceSessionEffectsAllowed,
                }
              : null,
            announce,
            (receipt) =>
              receipt.path === "direct" && isDurableAgentHarnessCompletionDelivery(receipt),
            () =>
              getInProcessGatewayRequestContext(resolveGatewayContext)?.logGateway.warn(
                "Child result delivered, but Goal continuation failed. Check the session before resuming.",
              ),
          );
        },
      );
    };
    const resolveGatewayContext = getGatewayContextResolver(scope);
    const deliverInGateway = () =>
      resolveGatewayContext
        ? withPluginRuntimeGatewayContextResolver(resolveGatewayContext, deliver)
        : deliver();
    return await deliverInGateway();
  } finally {
    requesterCurrent.release();
  }
}

/** Returns true when completion delivery reached a persistent direct or steered path. */
export function isDurableAgentHarnessCompletionDelivery(
  delivery: AgentHarnessCompletionDelivery,
): boolean {
  return isDurableAnnounceDelivery(delivery);
}
