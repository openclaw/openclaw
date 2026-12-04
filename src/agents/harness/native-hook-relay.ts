/** Native harness hook event relay and public Plugin SDK facade. */
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  MAX_TIMER_TIMEOUT_MS,
  resolveExpiresAtMsFromDurationMs,
} from "@openclaw/normalization-core/number-coercion";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { retainBeforeToolCallForNativeHookRelay } from "./host-private-capabilities.js";
import { formatPermissionApprovalDescription as formatPermissionApprovalDescriptionForTests } from "./native-hook-relay-approval-presentation.js";
import {
  clearNativeHookRelayBridgesForTests,
  handleNativeHookRelayBridgeRequest,
  NATIVE_HOOK_BRIDGE_REPLACEMENT_RECORD_GRACE_MS,
  NATIVE_HOOK_RELAY_BRIDGE_STALE_REGISTRATION_ERROR,
  readNativeHookRelayBridgeRecordIfExists,
  registerNativeHookRelayBridge,
  retainNativeHookRelayOperation,
  renewNativeHookRelayBridgeRecord,
  unregisterNativeHookRelayBridge,
} from "./native-hook-relay-bridge.js";
import {
  normalizeNativeHookInvocation,
  normalizeNativeHookToolName,
} from "./native-hook-relay-codec.js";
import type {
  ActiveNativeHookRelayRegistration,
  ActiveNativeHookRelayRegistrationHandle,
  NativeHookRelayOwnerOptions,
  NativeHookRelayRegistration,
  OwnedNativeHookRelayParams,
  OwnedNativeHookRelayRegistrationHandle,
  RegisterNativeHookRelayParams,
  RelayLifetime,
} from "./native-hook-relay-contexts.js";
import {
  processNativeHookRelayInvocation,
  snapshotNativeHookRelayExecutionAdmission,
} from "./native-hook-relay-events.js";
import {
  clearNativeHookRelayPermissionsForTests,
  permissionRequestContentFingerprintForTests,
  pruneNativeHookRelayPermissionAllowAlways,
  removeNativeHookRelayPermissionState,
  detachNativeHookRelayApprovalState,
  setNativeHookRelayDeferredToolApprovalRequesterForTests,
  setNativeHookRelayPermissionApprovalRequesterForTests,
} from "./native-hook-relay-permissions.js";
import { buildNativeHookRelayCommandPlan } from "./native-hook-relay-plan.js";
import {
  MAX_NATIVE_HOOK_RELAY_INVOCATIONS,
  nativeHookRelayState,
} from "./native-hook-relay-state.js";
import { NATIVE_HOOK_RELAY_TRANSPORT_FAILED_ERROR } from "./native-hook-relay-transport-error.js";
import {
  nativeHookRelayTransportFailureDisposition,
  createNativeHookRelayPreToolUseFailureProjector,
  readNativeHookRelayTransportFailureTerminal,
  resetNativeHookRelayTransportFailures,
} from "./native-hook-relay-transport-failure.js";
import type {
  InvokeNativeHookRelayParams,
  NativeHookRelayEvent,
  NativeHookRelayInvocation,
  NativeHookRelayInvocationHooks,
  NativeHookRelayProcessResponse,
} from "./native-hook-relay-types.js";
import { NATIVE_HOOK_RELAY_EVENTS } from "./native-hook-relay-types.js";
import {
  isJsonValue,
  normalizePositiveInteger,
  readNativeHookRelayEvent,
  readNativeHookRelayProvider,
  readNonEmptyString,
  snapshotNativeHookRelayPayload,
} from "./native-hook-relay-utils.js";
import {
  assertNativeHookRelayForegroundCurrent,
  drainNativeHookRelayWork,
  prepareNativeHookRelayMcpPolicy,
  resolveNativeHookRelayInvocationBinding,
} from "./native-hook-relay-work.js";
export { buildNativeHookRelayCommand } from "./native-hook-relay-command.js";
export { resolveNativeHookRelayDeferredToolApproval } from "./native-hook-relay-permissions.js";
export type {
  NativeHookRelayEvent,
  NativeHookRelayProcessResponse,
  NativeHookRelayProvider,
} from "./native-hook-relay-types.js";
export type { NativeHookRelayRegistrationHandle } from "./native-hook-relay-contexts.js";

const DEFAULT_RELAY_TTL_MS = 30 * 60 * 1000;
const log = createSubsystemLogger("agents/harness/native-hook-relay");

const { relays, relayBridges, invocations } = nativeHookRelayState;
const RELAY_LIFETIME = "__openclawNativeHookRelayLifetimeV1";

type RelayLifetimeRegistration = ActiveNativeHookRelayRegistration & {
  [RELAY_LIFETIME]?: RelayLifetime;
};

function readRelayLifetime(
  registration: ActiveNativeHookRelayRegistration,
): RelayLifetime | undefined {
  // SAFETY: this private expando is installed only by setRelayLifetime below.
  return (registration as RelayLifetimeRegistration)[RELAY_LIFETIME];
}

function setRelayLifetime(
  registration: ActiveNativeHookRelayRegistration,
  lifetime: RelayLifetime,
): void {
  Object.defineProperty(registration, RELAY_LIFETIME, {
    configurable: true,
    value: lifetime,
  });
}

function scheduleNativeHookRelayExpiry(
  relayId: string,
  registration: ActiveNativeHookRelayRegistration,
): void {
  const lifetime = readRelayLifetime(registration);
  if (!lifetime) {
    return;
  }
  if (lifetime.expiryTimer) {
    clearTimeout(lifetime.expiryTimer);
  }
  const rearm = () => {
    if (relays.get(relayId) !== registration) {
      return;
    }
    const remainingMs =
      (lifetime.expiresAtMonotonicMs ?? registration.expiresAtMs) - performance.now();
    if (remainingMs < 0) {
      unregisterNativeHookRelay(relayId, registration);
      return;
    }
    lifetime.expiryTimer = setTimeout(rearm, Math.min(remainingMs + 1, MAX_TIMER_TIMEOUT_MS));
    lifetime.expiryTimer.unref();
  };
  rearm();
}

function resolveNativeHookRelayExpiresAtMs(ttlMs: number | undefined): number | undefined {
  return resolveExpiresAtMsFromDurationMs(normalizePositiveInteger(ttlMs, DEFAULT_RELAY_TTL_MS));
}

function resolveNativeHookRelayMonotonicExpiresAtMs(ttlMs: number | undefined): number | undefined {
  const ttlMsValue = normalizePositiveInteger(ttlMs, DEFAULT_RELAY_TTL_MS);
  if (ttlMsValue === undefined) {
    return undefined;
  }
  return performance.now() + ttlMsValue;
}

export function registerNativeHookRelay(
  params: RegisterNativeHookRelayParams,
): ActiveNativeHookRelayRegistrationHandle {
  return registerNativeHookRelayInternal(params);
}

/** Private-local bundled runtime entrypoint; not exported through the public SDK. */
export function registerOwnedNativeHookRelay(
  params: OwnedNativeHookRelayParams,
): OwnedNativeHookRelayRegistrationHandle {
  return registerNativeHookRelayInternal(params, params);
}

function registerNativeHookRelayInternal(
  params: RegisterNativeHookRelayParams,
  owner?: NativeHookRelayOwnerOptions,
): OwnedNativeHookRelayRegistrationHandle {
  if (params.requirePreToolUse && !params.runBeforeToolCall) {
    throw new Error("Required native PreToolUse relay needs a host runBeforeToolCall capability.");
  }
  const { retention, approvalHost } = owner ?? {};
  const executionAdmission = snapshotNativeHookRelayExecutionAdmission(owner?.executionAdmission);
  const postToolUse = owner?.postToolUse
    ? {
        toolNames: [...new Set(owner.postToolUse.toolNames.map(normalizeNativeHookToolName))],
        observe: owner.postToolUse.observe,
      }
    : undefined;
  const postToolUseWork = new Set<Promise<void>>();
  pruneExpiredNativeHookRelays();
  pruneNativeHookRelayPermissionAllowAlways();
  const relayId = normalizeRelayKey(params.relayId, "id") ?? randomUUID();
  const generation = normalizeRelayKey(params.generation, "generation") ?? randomUUID();
  const generationMismatchGraceMs = normalizePositiveInteger(params.generationMismatchGraceMs, 0);
  const commandTimeoutMs = normalizePositiveInteger(params.command?.timeoutMs, 0);
  const now = Date.now();
  const expiresAtMs = resolveNativeHookRelayExpiresAtMs(params.ttlMs);
  const expiresAtMonotonicMs = resolveNativeHookRelayMonotonicExpiresAtMs(params.ttlMs);
  if (expiresAtMs === undefined) {
    throw new Error("Native hook relay expiry is outside the supported Date range");
  }
  const allowedEvents = params.allowedEvents?.length
    ? [...new Set(params.allowedEvents)]
    : NATIVE_HOOK_RELAY_EVENTS;
  const stateDbPath = resolveOpenClawStateSqlitePath();
  let partialRegistration: ActiveNativeHookRelayRegistration | undefined;
  const policy = prepareNativeHookRelayMcpPolicy(
    params,
    stateDbPath,
    () => partialRegistration !== undefined && relays.get(relayId) === partialRegistration,
  );
  unregisterNativeHookRelay(relayId, undefined, {
    deferListenerCloseMs: NATIVE_HOOK_BRIDGE_REPLACEMENT_RECORD_GRACE_MS,
  });
  try {
    const retained =
      params.runBeforeToolCall && retention
        ? retainBeforeToolCallForNativeHookRelay(params.runBeforeToolCall)
        : undefined;
    let deferMcpToolApprovals: boolean | undefined;
    const registration = {
      relayId,
      provider: params.provider,
      generation,
      ...(generationMismatchGraceMs > 0
        ? { generationMismatchGraceExpiresAtMs: now + generationMismatchGraceMs }
        : {}),
      ...(params.agentId ? { agentId: params.agentId } : {}),
      sessionId: params.sessionId,
      ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
      ...(params.config ? { config: params.config } : {}),
      get deferMcpToolApprovals() {
        return deferMcpToolApprovals;
      },
      runId: params.runId,
      ...(params.channelId ? { channelId: params.channelId } : {}),
      ...(params.requester ? { requester: params.requester } : {}),
      ...(params.approvalContext ? { approvalContext: params.approvalContext } : {}),
      allowedEvents,
      requirePreToolUse: params.requirePreToolUse,
      expiresAtMs,
      preToolUseFailureProjections: new Map(),
      relayTransportFailures: { consecutive: 0 },
      ...(commandTimeoutMs > 0 ? { commandTimeoutMs } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
      ...(params.runBeforeToolCall ? { runBeforeToolCall: params.runBeforeToolCall } : {}),
      ...(approvalHost ? { approvalHost } : {}),
      ...(params.assertActive ? { assertActive: params.assertActive } : {}),
      ...(params.assertActiveAsync ? { assertActiveAsync: params.assertActiveAsync } : {}),
      ...(params.onPreToolUseFailure ? { onPreToolUseFailure: params.onPreToolUseFailure } : {}),
      // SAFETY: the literal supplies the complete mutable internal registration contract.
    } as ActiveNativeHookRelayRegistration;
    partialRegistration = registration;
    relays.set(relayId, registration);
    const policyReady = policy.then((prepared) => {
      deferMcpToolApprovals = prepared;
    });
    retainNativeHookRelayOperation(relayId, policyReady);
    setRelayLifetime(registration, {
      foregroundOpen: true,
      ...(owner?.requireForegroundTurn ? { foregroundTurn: null } : {}),
      policyReady,
      expiresAtMonotonicMs,
      ...(retained ? { retained } : {}),
      ...(retention ? { retention } : {}),
      ...(executionAdmission ? { executionAdmission } : {}),
      ...(postToolUse ? { postToolUse } : {}),
      postToolUseWork,
    });
    if (params.signal) {
      const abort = () => unregisterNativeHookRelay(relayId, registration);
      params.signal.addEventListener("abort", abort, { once: true });
      readRelayLifetime(registration)!.removeAbortListener = () =>
        params.signal?.removeEventListener("abort", abort);
      if (params.signal.aborted) {
        unregisterNativeHookRelay(relayId, registration);
        throw new Error("native hook relay registration aborted");
      }
    }
    const bridge = registerNativeHookRelayBridge(registration, stateDbPath, invokeNativeHookRelay);
    scheduleNativeHookRelayExpiry(relayId, registration);
    let pendingRenewal = Promise.resolve();
    const ready = Promise.all([bridge.ready, policyReady]).then(() => undefined);
    // Component owners report failure even when a public synchronous caller never awaits readiness.
    void ready.catch(() => undefined);
    const handle: OwnedNativeHookRelayRegistrationHandle = {
      ...registration,
      ...buildNativeHookRelayCommandPlan({
        ...params,
        relayId,
        generation,
        executionAdmissionToolNames: executionAdmission?.toolNames,
        postToolUseToolNames: postToolUse?.toolNames,
      }),
      get deferMcpToolApprovals() {
        return deferMcpToolApprovals;
      },
      ready,
      bindForegroundTurn: (threadId, turnId) => {
        const lifetime = readRelayLifetime(registration);
        if (!lifetime) {
          throw new Error("native hook relay registration is inactive");
        }
        assertNativeHookRelayForegroundCurrent(registration, lifetime);
        lifetime.foregroundTurn = { threadId, turnId };
      },
      enableRemoteCallback: () => {
        const lifetime = readRelayLifetime(registration);
        if (!lifetime) {
          throw new Error("native hook relay registration is inactive");
        }
        assertNativeHookRelayForegroundCurrent(registration, lifetime);
        bridge.remoteEnabled = true;
        return { token: bridge.token };
      },
      prepareInvocation: async () => {
        const lifetime = readRelayLifetime(registration);
        if (!lifetime) {
          throw new Error("native hook relay registration is inactive");
        }
        assertNativeHookRelayForegroundCurrent(registration, lifetime);
        await policyReady;
        // Only direct transport failure may use the existing Gateway route.
        await bridge.ready.catch(() => undefined);
        assertNativeHookRelayForegroundCurrent(registration, lifetime);
      },
      drain: () =>
        drainNativeHookRelayWork({
          policyReady,
          bridge,
          readRenewal: () => pendingRenewal,
          postToolUseWork,
        }),
      renew: (ttlMs) => {
        const current = relays.get(relayId);
        if (current !== registration) {
          return;
        }
        const renewedExpiresAtMs = resolveNativeHookRelayExpiresAtMs(ttlMs);
        const renewedExpiresAtMonotonicMs = resolveNativeHookRelayMonotonicExpiresAtMs(ttlMs);
        if (renewedExpiresAtMs === undefined || renewedExpiresAtMonotonicMs === undefined) {
          return;
        }
        pendingRenewal = pendingRenewal.then(async () => {
          if (relays.get(relayId) !== current) {
            return;
          }
          if (bridge.server.listening) {
            try {
              const renewal = await renewNativeHookRelayBridgeRecord(
                current,
                bridge,
                renewedExpiresAtMs,
              );
              if (renewal === "unavailable") {
                return;
              }
              if (renewal === "ownership-changed") {
                log.debug("native hook relay bridge record ownership changed", { relayId });
                unregisterNativeHookRelay(relayId, current);
                return;
              }
            } catch (error) {
              log.debug("failed to renew native hook relay bridge record", { error, relayId });
              return;
            }
          }
          if (relays.get(relayId) !== current) {
            return;
          }
          current.expiresAtMs = renewedExpiresAtMs;
          handle.expiresAtMs = renewedExpiresAtMs;
          const renewedLifetime = readRelayLifetime(current);
          if (renewedLifetime) {
            renewedLifetime.expiresAtMonotonicMs = renewedExpiresAtMonotonicMs;
          }
          scheduleNativeHookRelayExpiry(relayId, current);
        });
      },
      unregister: () => deactivateNativeHookRelayForeground(relayId, registration),
    };
    return handle;
  } catch (error) {
    if (partialRegistration) {
      unregisterNativeHookRelay(relayId, partialRegistration);
    }
    throw error;
  }
}

function unregisterNativeHookRelay(
  relayId: string,
  expectedRegistration?: ActiveNativeHookRelayRegistration,
  options?: { deferListenerCloseMs?: number },
): void {
  if (expectedRegistration && relays.get(relayId) !== expectedRegistration) {
    return;
  }
  const registration = expectedRegistration ?? relays.get(relayId);
  if (!registration) {
    return;
  }
  const lifetime = readRelayLifetime(registration);
  const bridge = relayBridges.get(relayId);
  // Detach first: owner cleanup may register a same-id successor, which must
  // never be removed by this registration's later resource cleanup.
  if (relays.get(relayId) === registration) {
    relays.delete(relayId);
  }
  if (lifetime?.expiryTimer) {
    clearTimeout(lifetime.expiryTimer);
  }
  lifetime?.removeAbortListener?.();
  lifetime?.retained?.release();
  // SAFETY: this deletes the same private expando installed by setRelayLifetime.
  delete (registration as RelayLifetimeRegistration)[RELAY_LIFETIME];
  void unregisterNativeHookRelayBridge(relayId, {
    ...options,
    ...(bridge ? { expectedBridge: bridge } : {}),
  });
  removeNativeHookRelayInvocations(relayId);
  const cancelApprovals = detachNativeHookRelayApprovalState(relayId);
  cancelApprovals();
  try {
    lifetime?.retention?.onDispose();
  } catch (error) {
    log.warn("native hook relay unregister callback failed", { error, relayId });
  }
}

function deactivateNativeHookRelayForeground(
  relayId: string,
  registration: ActiveNativeHookRelayRegistration,
): void {
  if (relays.get(relayId) !== registration) {
    return;
  }
  const lifetime = readRelayLifetime(registration);
  if (!lifetime) {
    return;
  }
  lifetime.foregroundOpen = false;
  let shouldRetain = false;
  if (lifetime.retained && lifetime.retention) {
    try {
      shouldRetain = lifetime.retention.shouldRetainAfterForegroundClose();
    } catch (error) {
      try {
        log.warn("native hook relay retention predicate failed", { error, relayId });
      } catch {
        // A logging failure cannot make a throwing retention predicate retain authority.
      }
    }
  }
  if (shouldRetain) {
    // Retention covers child PreToolUse only; foreground approval authority ends now.
    removeNativeHookRelayPermissionState(relayId);
    return;
  }
  unregisterNativeHookRelay(relayId, registration);
}

function normalizeRelayKey(
  value: string | undefined,
  kind: "id" | "generation",
): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.length > 160 || !/^[A-Za-z0-9._:-]+$/u.test(trimmed)) {
    throw new Error(`native hook relay ${kind} must be non-empty, compact, and URL-safe`);
  }
  return trimmed;
}

export async function invokeNativeHookRelay(
  params: InvokeNativeHookRelayParams,
  invocationSignal?: AbortSignal,
  hooks?: NativeHookRelayInvocationHooks,
): Promise<NativeHookRelayProcessResponse> {
  const provider = readNativeHookRelayProvider(params.provider);
  const relayId = readNonEmptyString(params.relayId, "relayId");
  const event = readNativeHookRelayEvent(params.event);
  const registration = relays.get(relayId);
  if (!registration) {
    pruneExpiredNativeHookRelays();
    throw new Error("native hook relay not found");
  }
  const terminal = readNativeHookRelayTransportFailureTerminal(registration);
  if (terminal) {
    // The relay's transport is dead, not merely slow. Refuse loudly so the child
    // surfaces a hook execution error instead of another benign fail-closed deny.
    throw new Error(NATIVE_HOOK_RELAY_TRANSPORT_FAILED_ERROR);
  }
  const signal =
    invocationSignal && registration.signal
      ? AbortSignal.any([invocationSignal, registration.signal])
      : (invocationSignal ?? registration.signal);
  signal?.throwIfAborted();
  if (Date.now() > registration.expiresAtMs) {
    unregisterNativeHookRelay(relayId, registration);
    throw new Error("native hook relay expired");
  }
  if (registration.provider !== provider) {
    throw new Error("native hook relay provider mismatch");
  }
  if (params.requireGeneration) {
    const generation = readNonEmptyString(params.generation, "generation");
    if (generation !== registration.generation) {
      if (!canAcceptNativeHookRelayGenerationMismatch(registration, generation)) {
        throw new Error(NATIVE_HOOK_RELAY_BRIDGE_STALE_REGISTRATION_ERROR);
      }
      log.debug("native hook relay accepted bootstrap generation mismatch", {
        relayId,
        event,
        runId: registration.runId,
      });
    }
  }
  if (!registration.allowedEvents.includes(event)) {
    throw new Error("native hook relay event not allowed");
  }
  if (!isJsonValue(params.rawPayload)) {
    throw new Error("native hook relay payload must be JSON-compatible");
  }

  const normalized = normalizeNativeHookInvocation({
    registration,
    event,
    rawPayload: params.rawPayload,
  });
  const startedAt = Date.now();
  const projectFailure = createNativeHookRelayPreToolUseFailureProjector(
    registration,
    normalized,
    startedAt,
  );
  let admitted = false;
  try {
    const { registration: effectiveRegistration, assertExecutionAdmissionCurrent } =
      await resolveNativeHookRelayInvocationBinding(
        registration,
        readRelayLifetime(registration),
        event,
        params.rawPayload,
        signal,
      );
    if (event === "pre_tool_use" || event === "permission_request") {
      effectiveRegistration.assertActive?.();
    }
    // The invocation owner accepted this callback for the run it is serving.
    // Everything attributed to the run from here on is attributable to a
    // callback that run admitted; nothing before this point is.
    admitted = true;
    hooks?.onAdmitted?.();
    recordNativeHookRelayInvocation(normalized);
    const lifetime = readRelayLifetime(registration);
    if (
      event === "post_tool_use" &&
      lifetime?.postToolUse?.toolNames.includes(normalizeNativeHookToolName(normalized.toolName))
    ) {
      assertExecutionAdmissionCurrent();
      // Once accepted, the owner's write must settle even if the hook transport disconnects.
      const observation = Promise.resolve(
        lifetime.postToolUse.observe(normalized, assertExecutionAdmissionCurrent),
      );
      lifetime.postToolUseWork.add(observation);
      retainNativeHookRelayOperation(relayId, observation);
      await racePromiseWithAbortSignal(observation, signal);
    }
    const response = await racePromiseWithAbortSignal(
      processNativeHookRelayInvocation({
        registration: effectiveRegistration,
        invocation: normalized,
        executionAdmission: readRelayLifetime(registration)?.executionAdmission,
        assertExecutionAdmissionCurrent,
      }),
      signal,
    );
    // Policy and approval callbacks may yield while their admitted run closes.
    // Never let a late allow cross back into the native runtime.
    if (event === "pre_tool_use" || event === "permission_request") {
      await effectiveRegistration.assertActiveAsync?.();
      effectiveRegistration.assertActive?.();
    }
    if (response.failureDisposition) {
      projectFailure(response.failureDisposition);
    }
    resetNativeHookRelayTransportFailures(registration);
    return response;
  } catch (error) {
    // A caller that abandoned this invocation is a transport failure the parent
    // observed directly, and the only record that a child hook was attempted.
    // The owning run's own signal is not a transport event and projects nothing.
    // An abandon before admission is not this run's tool call at all: a retired
    // command holding a discovered locator token reaches this far, so projecting
    // its failure would report a successor run's call as failed.
    if (admitted && invocationSignal?.aborted) {
      projectFailure(nativeHookRelayTransportFailureDisposition("client-disconnected"));
    }
    throw error;
  }
}

export function hasNativeHookRelayInvocation(params: {
  relayId: string;
  event: NativeHookRelayEvent;
  toolUseId?: string;
}): boolean {
  const toolUseId = params.toolUseId?.trim();
  if (!toolUseId) {
    return false;
  }
  return invocations.some(
    (invocation) =>
      invocation.relayId === params.relayId &&
      invocation.event === params.event &&
      invocation.toolUseId === toolUseId,
  );
}

function recordNativeHookRelayInvocation(invocation: NativeHookRelayInvocation): void {
  invocations.push({
    ...invocation,
    rawPayload: snapshotNativeHookRelayPayload(invocation.rawPayload),
  });
  if (invocations.length > MAX_NATIVE_HOOK_RELAY_INVOCATIONS) {
    invocations.splice(0, invocations.length - MAX_NATIVE_HOOK_RELAY_INVOCATIONS);
  }
}

function removeNativeHookRelayInvocations(relayId: string): void {
  for (let index = invocations.length - 1; index >= 0; index -= 1) {
    if (invocations[index]?.relayId === relayId) {
      invocations.splice(index, 1);
    }
  }
}

function canAcceptNativeHookRelayGenerationMismatch(
  registration: NativeHookRelayRegistration,
  generation: string,
): boolean {
  const expiresAtMs = registration.generationMismatchGraceExpiresAtMs;
  if (typeof expiresAtMs !== "number" || Date.now() > expiresAtMs) {
    return false;
  }
  if (registration.generationMismatchGraceAcceptedGeneration) {
    return registration.generationMismatchGraceAcceptedGeneration === generation;
  }
  registration.generationMismatchGraceAcceptedGeneration = generation;
  return true;
}

function pruneExpiredNativeHookRelays(now = Date.now()): void {
  for (const [relayId, registration] of relays) {
    if (now > registration.expiresAtMs) {
      unregisterNativeHookRelay(relayId, registration);
    }
  }
}

export const testing = {
  async clearNativeHookRelaysForTests(): Promise<void> {
    for (const [relayId, registration] of relays) {
      unregisterNativeHookRelay(relayId, registration);
    }
    await clearNativeHookRelayBridgesForTests();
    invocations.length = 0;
    clearNativeHookRelayPermissionsForTests();
  },
  getNativeHookRelayInvocationsForTests(): NativeHookRelayInvocation[] {
    return [...invocations];
  },
  getNativeHookRelayRegistrationForTests(relayId: string): NativeHookRelayRegistration | undefined {
    return relays.get(relayId);
  },
  async getNativeHookRelayBridgeRecordForTests(
    relayId: string,
  ): Promise<Record<string, unknown> | undefined> {
    const record = await readNativeHookRelayBridgeRecordIfExists(relayId);
    return record ? { ...record } : undefined;
  },
  formatPermissionApprovalDescriptionForTests,
  permissionRequestContentFingerprintForTests,
  setNativeHookRelayPermissionApprovalRequesterForTests,
  setNativeHookRelayDeferredToolApprovalRequesterForTests,
} as const;

/** Token-scoped dedicated-harness callback; never accepts Gateway operator credentials. */
export async function dispatchNativeHookRelayHttpCallback(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const match = /^\/__openclaw__\/native-hook\/([A-Za-z0-9_-]+)$/.exec(req.url ?? "");
  const relayId = match?.[1];
  const registration = relayId ? relays.get(relayId) : undefined;
  const bridge = relayId ? nativeHookRelayState.relayBridges.get(relayId) : undefined;
  if (req.method !== "POST" || !match) {
    res.writeHead(404).end();
    return;
  }
  if (!registration || !bridge?.remoteEnabled) {
    log.warn("native hook remote callback refused", { relayId, status: 403 });
    res.writeHead(403).end();
    return;
  }
  await handleNativeHookRelayBridgeRequest(req, res, {
    provider: registration.provider,
    relayId: registration.relayId,
    token: bridge.token,
    registration,
    bridge,
    invokeRelay: invokeNativeHookRelay,
    remote: true,
  });
}
