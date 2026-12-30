import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { notifyGatewayWorkMetricsChanged } from "../infra/gateway-work-metrics-events.js";
import { logSessionStateChange } from "../logging/diagnostic-runtime.js";
import { peekDiagnosticSessionState } from "../logging/diagnostic-session-state.js";
import {
  bindGatewayContextResolver,
  getGatewayContextResolver,
  getPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { notifyListeners } from "../shared/listeners.js";
import { assertTurnAdmission } from "./session-controller.admission-rule.js";
import {
  hasNetworkChildResult,
  markNetworkChildResult,
} from "./session-controller.child-result.js";
import {
  isProgressCardRefreshOnlyClaim,
  sessionControllerOperationState,
  type SessionControllerMailboxClaim,
  type SessionControllerOperation,
  type SessionControllerTurnKind,
} from "./session-controller.contracts.js";
import { notify } from "./session-controller.lifecycle-state.js";
import {
  bindSessionControllerTarget,
  retainSessionControllerOperation,
} from "./session-controller.lifecycle.js";
import {
  getSessionControllerEntry,
  bindSessionControllerEntryTarget,
  sessionControllers,
  addSessionControllerEntryAlias,
  controllerEntryByOperation,
  notifyReplyRunEnded,
  type SessionControllerEntry,
} from "./session-controller.state.js";
import type { SessionTarget } from "./session-controller.target.js";

export type CreateReplyOperationParams = {
  sessionKey: string;
  sessionId: string;
  agentId?: string;
  turnKind?: SessionControllerTurnKind;
  resetTriggered: boolean;
  routeThreadId?: string | number;
  originatingLeafEntryId?: string | null;
  upstreamAbortSignal?: AbortSignal;
  mailboxClaim?: SessionControllerMailboxClaim;
  target?: SessionTarget;
};

export function prepareReplyOperationAdmission(params: CreateReplyOperationParams) {
  const sessionKey = normalizeOptionalString(params.sessionKey);
  const sessionId = normalizeOptionalString(params.sessionId);
  if (!sessionKey) {
    throw new Error("Reply operations require a canonical sessionKey");
  }
  if (!sessionId) {
    throw new Error("Reply operations require a sessionId");
  }
  const owner =
    params.mailboxClaim?.mailbox.owner ?? getSessionControllerEntry(sessionKey, params.target);
  if (params.target) {
    bindSessionControllerEntryTarget(owner, params.target);
  }
  assertTurnAdmission(owner, {
    kind: params.turnKind ?? "visible",
    sessionKey,
    registeredEntry: sessionControllers.get(owner.id),
    claim: params.mailboxClaim,
  });
  return { sessionKey, sessionId, owner };
}

export function installReplyOperationAdmission(
  operation: SessionControllerOperation,
  admitted: ReturnType<typeof prepareReplyOperationAdmission>,
  mailboxClaim?: SessionControllerMailboxClaim,
): void {
  const { owner, sessionId } = admitted;
  bindGatewayContextResolver(
    operation,
    mailboxClaim
      ? getGatewayContextResolver(mailboxClaim)
      : getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext,
  );
  owner.active = operation;
  const projectSessionActive = mailboxClaim?.inputs[0]?.sourceAdapter?.projectSessionActive;
  if (projectSessionActive !== undefined) {
    owner.attachment = { operation, projectSessionActive };
  }
  addSessionControllerEntryAlias(owner, sessionId);
  controllerEntryByOperation.set(operation, owner);
  retainSessionControllerOperation(operation);
  if (owner.target) {
    bindSessionControllerTarget(operation, owner.target);
  }
  if (mailboxClaim) {
    if (mailboxClaim.inputs.some(hasNetworkChildResult)) {
      markNetworkChildResult(operation);
    }
    mailboxClaim.operation = operation;
  }
  const kind = operation[sessionControllerOperationState].turnKind;
  const listeners = owner.mailbox?.replyTakeovers;
  if (kind === "queued_followup" && mailboxClaim?.sources.length) {
    if (!isProgressCardRefreshOnlyClaim(mailboxClaim)) {
      mailboxClaim.pendingReplyTakeovers = new Set(listeners);
    }
  } else if (listeners?.size && !isProgressCardRefreshOnlyClaim(mailboxClaim)) {
    notifyListeners(listeners, kind === "direct" ? (mailboxClaim?.inputs ?? []) : undefined);
  }
  if (peekDiagnosticSessionState({ sessionKey: operation.key, sessionId })?.state === "waiting") {
    logSessionStateChange({
      sessionKey: operation.key,
      sessionId,
      state: "processing",
      reason: "reply_operation_started",
    });
  }
  notify(owner);
  notifyGatewayWorkMetricsChanged(owner.aliases);
}

export function adoptReplyOperationController(
  operation: SessionControllerOperation,
  {
    owner: previousOwner,
    sessionKey: previousSessionKey,
  }: {
    owner: SessionControllerEntry;
    sessionKey: string;
  },
  owner: SessionControllerEntry,
  target: SessionTarget | undefined,
  mailboxClaim?: SessionControllerMailboxClaim,
): void {
  if (previousSessionKey !== operation.key) {
    logSessionStateChange({
      sessionKey: previousSessionKey,
      sessionId: operation.sessionId,
      state: "idle",
      reason: "reply_operation_moved",
      consumeQueuedTurn: false,
    });
  }
  if (owner !== previousOwner) {
    previousOwner.active = undefined;
    if (!previousOwner.target && !previousOwner.mailbox) {
      previousOwner.lifecycle?.operations.delete(operation);
      notify(previousOwner);
    }
  }
  owner.active = operation;
  addSessionControllerEntryAlias(owner, operation.sessionId);
  controllerEntryByOperation.set(operation, owner);
  retainSessionControllerOperation(operation);
  if (mailboxClaim) {
    mailboxClaim.operation = operation;
  }
  if (target) {
    bindSessionControllerTarget(operation, target);
  }
  logSessionStateChange({
    sessionKey: operation.key,
    sessionId: operation.sessionId,
    state: "processing",
    reason: "reply_operation_adopted",
  });
  if (previousOwner !== owner) {
    notifyReplyRunEnded(previousOwner);
    notifyGatewayWorkMetricsChanged(previousOwner.aliases);
  }
  notifyGatewayWorkMetricsChanged(owner.aliases);
}
