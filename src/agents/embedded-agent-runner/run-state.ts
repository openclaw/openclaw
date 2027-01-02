import { selectBySessionId } from "../../config/sessions/session-entry-view.js";
import type { AgentRuntimeIdentity } from "../../gateway/agent-runtime-identity-token.js";
import {
  isAgentEventLifecycleGenerationCurrent,
  registerAgentEventLifecycleRotationHandler,
} from "../../infra/agent-events.js";
import {
  getActiveAgentRunDelegatedAuthority,
  validateAgentRunDelegatedAuthority,
  type AgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import type {
  ReplyOperation,
  SessionControllerEntry,
  EmbeddedAgentQueueHandle,
  EmbeddedRunRegistration,
  EmbeddedRunAttachment,
  ActiveEmbeddedRunAttachment,
  DetachedEmbeddedRunAttachment,
} from "../../sessions/session-controller.contracts.js";
import {
  attachControllerNativeAttempt,
  detachControllerNativeAttempt,
  hasSessionControllerIdentity,
  resolveControllerNativeAttempt,
  activeSessionOperations,
  resolveReplyRunForCurrentSessionId,
  getSessionControllerEntryForOperation,
  getAttachedBackend,
} from "../../sessions/session-controller.state.js";
import type { SessionTarget } from "../../sessions/session-controller.target.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { OperationalRunInstanceRef } from "../admitted-run-context.js";
export {
  embeddedRunCleanupAttachment,
  type EmbeddedAgentQueueHandle,
  type EmbeddedAgentQueueMessageOptions,
  type EmbeddedAgentQueueMessageResult,
  type EmbeddedRunToolAuthorityBinding,
  type EmbeddedRunRegistration,
  type EmbeddedRunAttachment,
  type ActiveEmbeddedRunAttachment,
} from "../../sessions/session-controller.contracts.js";

export const cliHandoff = Symbol("openclaw.cliHandoff");

export type EmbeddedRunCompletionRegistration = {
  toolAuthority: NonNullable<EmbeddedRunRegistration["toolAuthority"]>;
};

export type EmbeddedRunCompletionClaim = {
  sessionId: string;
  target?: SessionTarget;
  attachment?: ActiveEmbeddedRunAttachment;
  runId: string;
  operation?: ReplyOperation;
  lifecycleGeneration: string;
  operationalRunInstance?: OperationalRunInstanceRef;
  promoted: boolean;
  settleRegistration: (registration: EmbeddedRunCompletionRegistration | undefined) => void;
};

export type AbandonedEmbeddedRun = {
  sessionId: string;
  runId?: string;
  sessionKey?: string;
  sessionFile?: string;
  abandonedAtMs: number;
  reason: "timeout";
};

const EMBEDDED_RUN_STATE_KEY = Symbol.for("openclaw.embeddedRunState");

const embeddedRunState = resolveGlobalSingleton(EMBEDDED_RUN_STATE_KEY, () => ({
  detachedAttempts: new Set<DetachedEmbeddedRunAttachment>(),
  activeRunsByRunId: new Map<string, ActiveEmbeddedRunAttachment>(),
  completionClaims: new Set<EmbeddedRunCompletionClaim>(),
  runsByFile: new Map<string, ActiveEmbeddedRunAttachment>(),
  prompts: new WeakMap<ActiveEmbeddedRunAttachment, string>(),
  abandonedRuns: new Map<SessionControllerEntry | string, AbandonedEmbeddedRun>(),
  forcedTerminalSettlements: new WeakMap<EmbeddedAgentQueueHandle, () => Promise<void>>(),
}));

const detachedAttempts = embeddedRunState.detachedAttempts;

export function getControllerEmbeddedAttachment(
  operation: ReplyOperation,
): EmbeddedRunAttachment | undefined {
  const attachment = getSessionControllerEntryForOperation(operation).attachment;
  return attachment && "handle" in attachment && attachment.operation === operation
    ? attachment
    : undefined;
}

export function getCurrentControllerEmbeddedRun(
  runId: string,
  requiredSessionId?: string,
): EmbeddedRunAttachment | undefined {
  const attachment = ACTIVE_EMBEDDED_RUNS_BY_RUN_ID.get(runId);
  const operation = attachment?.operation;
  return operation &&
    getControllerEmbeddedAttachment(operation) === attachment &&
    (requiredSessionId === undefined || selectBySessionId(operation, requiredSessionId))
    ? selectBySessionId(attachment, operation.sessionId)
    : undefined;
}

export function getEmbeddedRunAttachment(
  handle: EmbeddedAgentQueueHandle,
): ActiveEmbeddedRunAttachment | undefined {
  const indexed = handle.runId ? ACTIVE_EMBEDDED_RUNS_BY_RUN_ID.get(handle.runId) : undefined;
  if (indexed?.handle === handle) {
    return indexed;
  }
  for (const operation of activeSessionOperations()) {
    const attachment = getControllerEmbeddedAttachment(operation);
    if (attachment?.handle === handle) {
      return attachment;
    }
  }
  for (const attachment of detachedAttempts) {
    if (attachment.handle === handle) {
      return attachment;
    }
  }
  return undefined;
}

export function getDetachedNativeAttachment(
  sessionId: string,
): DetachedEmbeddedRunAttachment | undefined {
  for (const attachment of detachedAttempts) {
    if (attachment.sessionId === sessionId) {
      return attachment;
    }
  }
  return undefined;
}

export function getActiveNativeAttempt(sessionId: string): EmbeddedAgentQueueHandle | undefined {
  const scoped = resolveControllerNativeAttempt(sessionId);
  if (
    scoped ||
    resolveReplyRunForCurrentSessionId(sessionId).kind !== "none" ||
    hasSessionControllerIdentity(sessionId)
  ) {
    return scoped;
  }
  return getDetachedNativeAttachment(sessionId)?.handle;
}

export function isCurrentEmbeddedRunAttachment(attachment: ActiveEmbeddedRunAttachment): boolean {
  return (
    getEmbeddedRunAttachment(attachment.handle) === attachment &&
    (attachment.operation
      ? getControllerEmbeddedAttachment(attachment.operation) === attachment
      : getActiveNativeAttempt(attachment.sessionId) === attachment.handle)
  );
}

export function* nativeAttemptAttachments(): IterableIterator<ActiveEmbeddedRunAttachment> {
  for (const operation of activeSessionOperations()) {
    const attachment = getControllerEmbeddedAttachment(operation);
    if (attachment) {
      yield attachment;
    }
  }
  yield* detachedAttempts;
}

export function attachNativeAttempt(attachment: ActiveEmbeddedRunAttachment): void {
  if (attachment.operation) {
    attachControllerNativeAttempt(attachment.operation, attachment);
  } else {
    detachedAttempts.add(attachment);
  }
}
export function detachNativeAttempt(attachment: ActiveEmbeddedRunAttachment): void {
  if (attachment.operation) {
    detachControllerNativeAttempt(attachment.operation, attachment);
  } else {
    detachedAttempts.delete(attachment);
  }
}

export async function waitForEmbeddedRunOwnerSettlement(
  attachment: ActiveEmbeddedRunAttachment,
): Promise<void> {
  await Promise.all([
    attachment.settlement.promise,
    attachment.runCleanupSettlement,
    attachment.operation?.ownerSettlement,
  ]);
}

export const ACTIVE_EMBEDDED_RUNS_BY_RUN_ID = embeddedRunState.activeRunsByRunId;
export const EMBEDDED_RUN_COMPLETION_CLAIMS = embeddedRunState.completionClaims;

function captureActiveEmbeddedRunToolAuthority(
  identity: AgentRuntimeIdentity,
  options?: { allowMissingRegistry?: boolean },
) {
  const instance = identity.operationalRunInstance;
  const registration = ACTIVE_EMBEDDED_RUNS_BY_RUN_ID.get(instance.runId);
  if (!registration) {
    return undefined;
  }
  const handle = registration.handle;
  const toolAuthority = registration.toolAuthority;
  if (options?.allowMissingRegistry && !toolAuthority?.personalToolParticipants) {
    return undefined;
  }
  const delegatedAuthority = registration.delegatedAuthority;
  const executionSessionKey =
    identity.messageActionContext?.sourceReplySessionKey ?? identity.sessionKey;
  const ownsRegistration = () =>
    registration.operationalRunInstance?.instanceId === instance.instanceId &&
    registration.operationalRunInstance.runId === instance.runId &&
    registration.sessionKey === executionSessionKey &&
    registration.agentId === identity.agentId &&
    handle.runId === instance.runId &&
    ACTIVE_EMBEDDED_RUNS_BY_RUN_ID.get(instance.runId) === registration &&
    isCurrentEmbeddedRunAttachment(registration) &&
    registration.delegatedAuthority === delegatedAuthority &&
    registration.toolAuthority === toolAuthority;
  const assertCurrent = () => {
    toolAuthority?.assertActive();
    if (
      !ownsRegistration() ||
      !toolAuthority ||
      !delegatedAuthority ||
      getActiveAgentRunDelegatedAuthority(instance) !== delegatedAuthority ||
      !validateAgentRunDelegatedAuthority(identity.delegatedAuthority, delegatedAuthority) ||
      handle.isAborted?.() ||
      handle.isStopped?.() ||
      !ownsRegistration()
    ) {
      throw new Error("This agent run is no longer active. Start a new turn to retry.");
    }
  };
  assertCurrent();
  return { toolAuthority, sessionId: registration.sessionId, assertCurrent };
}

export function captureActiveEmbeddedRunPersonalToolParticipants(
  identity: AgentRuntimeIdentity,
  options?: { allowMissingRegistry?: boolean },
) {
  const captured = captureActiveEmbeddedRunToolAuthority(identity, options);
  return captured
    ? {
        participants: captured.toolAuthority?.personalToolParticipants,
        assertCurrent: captured.assertCurrent,
      }
    : undefined;
}

export function captureActiveEmbeddedRunParticipation(identity: AgentRuntimeIdentity) {
  if (
    !ACTIVE_EMBEDDED_RUNS_BY_RUN_ID.get(identity.operationalRunInstance.runId)?.toolAuthority
      ?.operatorAuthority?.participationCeiling
  ) {
    return undefined;
  }
  const captured = captureActiveEmbeddedRunToolAuthority(identity);
  const ceiling = captured?.toolAuthority?.operatorAuthority?.participationCeiling;
  if (!captured || !ceiling) {
    return undefined;
  }
  if (ceiling.sessionKey !== identity.sessionKey && ceiling.source?.agentId !== identity.agentId) {
    throw new Error("Participation approval does not match its admitted session");
  }
  return { ceiling, sessionId: captured.sessionId, assertCurrent: captured.assertCurrent };
}

export function registerActiveEmbeddedRunHumanInputWait(
  authority: AgentRunDelegatedAuthority,
  isPending: () => boolean,
): ((resolved: boolean) => void) | undefined {
  const registration = ACTIVE_EMBEDDED_RUNS_BY_RUN_ID.get(authority.operationalRunInstance.runId);
  const handle = registration?.handle;
  const isRegistered = () =>
    registration?.operation
      ? getControllerEmbeddedAttachment(registration.operation) === registration
      : ACTIVE_EMBEDDED_RUNS_BY_RUN_ID.get(authority.operationalRunInstance.runId) === registration;
  if (
    !handle ||
    !registration ||
    !isRegistered() ||
    !validateAgentRunDelegatedAuthority(authority) ||
    registration.delegatedAuthority !==
      getActiveAgentRunDelegatedAuthority(authority.operationalRunInstance)
  ) {
    return undefined;
  }
  const waits = (registration.humanInputWaits ??= new Set());
  waits.add(isPending);
  const wait = registration.watchdogAttempt?.beginWait({
    kind: "human_question",
    isCurrent: () =>
      waits.has(isPending) &&
      isPending() &&
      isRegistered() &&
      validateAgentRunDelegatedAuthority(authority) &&
      !handle.isAborted?.(),
  });
  return (resolved) => {
    wait?.close();
    if (
      waits.delete(isPending) &&
      resolved &&
      isRegistered() &&
      validateAgentRunDelegatedAuthority(authority) &&
      !handle.isAborted?.()
    ) {
      registration.watchdogAttempt?.progress("semantic", "human_input:resolved");
      registration.onHumanInputResolved?.();
    }
  };
}

export function registerActiveEmbeddedRunHumanInputWaitForRun(
  runId: string,
  isPending: () => boolean,
): ((resolved: boolean) => void) | undefined {
  const authority = ACTIVE_EMBEDDED_RUNS_BY_RUN_ID.get(runId)?.delegatedAuthority;
  return authority ? registerActiveEmbeddedRunHumanInputWait(authority, isPending) : undefined;
}

type EmbeddedRunRecoveryBlocker =
  | "human_input_wait"
  | "runtime_owned_wait"
  | "stale_session_state"
  | undefined;

export function resolveActiveEmbeddedRunRecoveryBlocker(
  sessionId: string,
): EmbeddedRunRecoveryBlocker {
  const handle = getActiveNativeAttempt(sessionId);
  const registration = handle && getEmbeddedRunAttachment(handle);
  return registration
    ? resolveRegisteredEmbeddedRunRecoveryBlocker(
        registration,
        () =>
          getActiveNativeAttempt(sessionId) === registration.handle &&
          getEmbeddedRunAttachment(registration.handle) === registration,
      )
    : undefined;
}

export function resolveRegisteredEmbeddedRunRecoveryBlocker(
  registration: ActiveEmbeddedRunAttachment,
  isCurrent: () => boolean,
): EmbeddedRunRecoveryBlocker {
  if (!isCurrent()) {
    return "stale_session_state";
  }
  const { handle, delegatedAuthority: authority } = registration;
  if (!authority) {
    return undefined;
  }
  for (const isPending of registration.humanInputWaits ?? []) {
    const pending = isPending() && !handle.isAborted?.();
    if (!isCurrent() || !registration.humanInputWaits?.has(isPending)) {
      return "stale_session_state";
    }
    if (pending && validateAgentRunDelegatedAuthority(authority)) {
      return "human_input_wait";
    }
  }
  let ownsLiveness = false;
  try {
    ownsLiveness =
      handle.ownsLiveness?.() === true && !handle.isAborted?.() && !handle.isStopped?.();
  } catch {}
  if (!isCurrent()) {
    return "stale_session_state";
  }
  return ownsLiveness &&
    ACTIVE_EMBEDDED_RUNS_BY_RUN_ID.get(authority.operationalRunInstance.runId) === registration &&
    getActiveAgentRunDelegatedAuthority(authority.operationalRunInstance) === authority
    ? "runtime_owned_wait"
    : undefined;
}

export const ACTIVE_EMBEDDED_RUNS_BY_FILE = embeddedRunState.runsByFile;
export const ACTIVE_EMBEDDED_RUN_PROMPTS = embeddedRunState.prompts;

export const ABANDONED_EMBEDDED_RUNS = embeddedRunState.abandonedRuns;
export const EMBEDDED_RUN_FORCED_TERMINAL_SETTLEMENTS = embeddedRunState.forcedTerminalSettlements;

function evictPriorLifecycleEmbeddedRuns(): void {
  const staleHandles = new Set<EmbeddedAgentQueueHandle>();
  const controllerOwnedHandles = new Set<EmbeddedAgentQueueHandle>();
  for (const attachment of nativeAttemptAttachments()) {
    const { handle, lifecycleGeneration } = attachment;
    if (lifecycleGeneration && isAgentEventLifecycleGenerationCurrent(lifecycleGeneration)) {
      continue;
    }
    handle.closeDiagnostics?.();
    attachment?.humanInputWaits?.clear();
    staleHandles.add(handle);
    if (
      attachment?.operation &&
      attachment.backend &&
      getSessionControllerEntryForOperation(attachment.operation).active === attachment.operation &&
      getAttachedBackend(attachment.operation) === attachment.backend.handle
    ) {
      controllerOwnedHandles.add(handle);
    }
    detachNativeAttempt(attachment);
  }
  for (const [runId, attachment] of ACTIVE_EMBEDDED_RUNS_BY_RUN_ID) {
    const { handle, lifecycleGeneration } = attachment;
    if (lifecycleGeneration && isAgentEventLifecycleGenerationCurrent(lifecycleGeneration)) {
      continue;
    }
    handle.closeDiagnostics?.();
    staleHandles.add(handle);
    if (ACTIVE_EMBEDDED_RUNS_BY_RUN_ID.get(runId) === attachment) {
      ACTIVE_EMBEDDED_RUNS_BY_RUN_ID.delete(runId);
    }
  }
  for (const claim of EMBEDDED_RUN_COMPLETION_CLAIMS) {
    if (!isAgentEventLifecycleGenerationCurrent(claim.lifecycleGeneration)) {
      claim.settleRegistration(undefined);
      EMBEDDED_RUN_COMPLETION_CLAIMS.delete(claim);
    }
  }
  for (const [key, attachment] of ACTIVE_EMBEDDED_RUNS_BY_FILE) {
    if (!isAgentEventLifecycleGenerationCurrent(attachment.lifecycleGeneration)) {
      ACTIVE_EMBEDDED_RUNS_BY_FILE.delete(key);
    }
  }
  const abortErrors: unknown[] = [];
  for (const handle of staleHandles) {
    if (controllerOwnedHandles.has(handle)) {
      continue;
    }
    try {
      handle.abort("restart");
    } catch (error) {
      abortErrors.push(error);
    }
  }
  if (abortErrors.length > 0) {
    throw new AggregateError(abortErrors, "Failed to abort stale embedded agent runs");
  }
}

registerAgentEventLifecycleRotationHandler("embedded-agent-runs", evictPriorLifecycleEmbeddedRuns);
