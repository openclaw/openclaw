import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  runWithAgentHarnessCompletionCustody,
  type AgentHarnessCompletionCustody,
} from "../agents/agent-harness-completion-custody.js";
import {
  isDurableHarnessCompletionDelivery,
  registerDetachedCompletion,
  type HarnessCompletionDelivery,
  type HarnessCompletionLifecycle,
} from "../agents/agent-harness-completion-registration.js";
import {
  assertAgentHarnessCompletionScope,
  type AgentHarnessCompletionScope,
} from "../agents/agent-harness-completion-scope.js";
import { buildAnnounceIdempotencyKey } from "../agents/announce-idempotency.js";
import { AGENT_INTERNAL_EVENT_TYPE_TASK_COMPLETION } from "../agents/internal-event-contract.js";
import {
  formatAgentInternalEventsForPrompt,
  type AgentInternalEvent,
} from "../agents/internal-events.js";
import { loadRequesterSessionEntry } from "../agents/subagents/announce/subagent-announce-delivery.runtime.js";
import { captureRequesterLimits } from "../agents/subagents/registry/subagent-requester-limits.js";
import { saveResultAndWake } from "../agents/subagents/result.js";
import { readSessionSubmittedInput } from "../config/sessions/session-pending-input-source.js";
import { captureOrdinaryOperatorRecoverySource } from "../gateway/operator-run-recovery-source.js";
import { runWithOperatorToolGatewayContinuationContext } from "../gateway/server-plugin-in-process-authority.js";
import {
  getGatewayContextResolver,
  getPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { chatRef } from "../sessions/chat-ref.js";
import { buildRunUserTurnIdempotencyKey } from "../sessions/user-turn-transcript.metadata.js";
export {
  captureAgentHarnessCompletionCustody,
  createAgentHarnessCompletionEventSink,
} from "../agents/agent-harness-completion-custody.js";
export type { AgentHarnessCompletionCustody, AgentHarnessCompletionScope };

export type AgentHarnessCompletionStatus = "succeeded" | "failed" | "cancelled";

export type AgentHarnessCompletionDelivery = HarnessCompletionDelivery;

export function registerAgentHarnessCompletion<Completion>(
  params: HarnessCompletionLifecycle<Completion> & {
    scope: AgentHarnessCompletionScope;
    assignmentId: string;
  },
) {
  const { scope: scopeInput, assignmentId, ...lifecycle } = params;
  const scope = assertAgentHarnessCompletionScope(scopeInput);
  return registerDetachedCompletion(
    `${scope.requesterAgentId}\0${scope.requesterSessionKey}\0${assignmentId}`,
    lifecycle,
  );
}

export async function deliverAgentHarnessCompletion(params: {
  scope: AgentHarnessCompletionScope;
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
  isSourceSessionAdmissionAllowed: () => boolean;
  signal?: AbortSignal;
  /**
   * @deprecated Ignored. A completion goes to the requester session key, also after a reset
   * or a compaction successor. Kept for one release so that older plugins still compile.
   */
  expectedRequester?: { sessionId?: string; lifecycleRevision?: string };
}): Promise<AgentHarnessCompletionDelivery> {
  const scope = assertAgentHarnessCompletionScope(params.scope);
  const run = () => deliverToRequester(params);
  return params.completionCustody
    ? runWithAgentHarnessCompletionCustody(params.completionCustody, scope, () =>
        runWithOperatorToolGatewayContinuationContext(run, scope.requesterAgentId),
      )
    : run();
}

async function deliverToRequester(
  params: Parameters<typeof deliverAgentHarnessCompletion>[0],
): Promise<AgentHarnessCompletionDelivery> {
  const { scope } = params;
  const { agentId, canonicalKey, entry, storePath } = await loadRequesterSessionEntry(
    scope.requesterSessionKey,
    scope.requesterAgentId,
  );
  if (!agentId || !storePath || !entry?.sessionId) {
    return {
      delivered: false,
      path: "none",
      recoveryBlocked: true,
      error: "completion requester locator is missing or replaced",
    };
  }
  const operatorAuthority =
    getPluginRuntimeGatewayRequestScope()?.client?.internal?.operatorRunAuthority;
  const originFacts = {
    operatorSource: captureOrdinaryOperatorRecoverySource(operatorAuthority),
    sourcePolicy: await captureRequesterLimits(agentId, canonicalKey, operatorAuthority),
  };
  const chat = { agentId, storePath, sessionKey: canonicalKey };
  const id = buildAnnounceIdempotencyKey(params.announceId);
  const olderInputs = await Promise.all(
    [buildRunUserTurnIdempotencyKey(id), `${id}:active-wake`].map((key) =>
      readSessionSubmittedInput({ ...chat, sessionId: entry.sessionId }, key, {
        includeSource: true,
      }),
    ),
  );
  if (
    params.completionCustody?.isCurrent() === false ||
    !params.isSourceSessionAdmissionAllowed()
  ) {
    throw new Error("Harness completion source owner retired");
  }
  if (olderInputs.some((input) => input?.source === "transcript")) {
    return { delivered: true, path: "direct" };
  }
  const childSessionKey = params.childSessionKey.trim();
  const taskLabel = params.taskLabel?.trim() || "Agent harness task";
  const result: AgentInternalEvent = {
    type: AGENT_INTERNAL_EVENT_TYPE_TASK_COMPLETION,
    source: "subagent",
    childSessionKey,
    childSessionId: params.childSessionId.trim(),
    announceType: params.announceType?.trim() || "Agent harness task",
    taskLabel,
    status: params.status === "succeeded" ? "ok" : "error",
    statusLabel: params.statusLabel?.trim() || params.status,
    result: params.result,
    replyInstruction:
      params.replyInstruction?.trim() ||
      "Use the completed harness task result to continue or wrap up the parent task. If this is a channel session, send the visible response with the message tool instead of only writing a transcript final answer.",
  };
  params.signal?.throwIfAborted();
  const saved = await saveResultAndWake(
    {
      id,
      to: chatRef(chat),
      kind: "exec",
      text: formatAgentInternalEventsForPrompt([result]),
      originFacts: {
        ...originFacts,
        subagent: {
          runId: childSessionKey,
          childSessionKey,
          label: truncateUtf16Safe(taskLabel, 80),
          deliveryContext: scope.requesterOrigin,
        },
      },
    },
    entry.sessionId,
    getGatewayContextResolver(scope),
  );
  return saved
    ? { delivered: true, path: "direct" }
    : { delivered: false, path: "none", recoveryBlocked: true };
}

export function isDurableAgentHarnessCompletionDelivery(
  delivery: AgentHarnessCompletionDelivery,
): boolean {
  return isDurableHarnessCompletionDelivery(delivery);
}
