import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import {
  assertAdmittedRunOperatorAuthority,
  assertOperatorModelAllowed,
  type AdmittedRunOperatorAuthority,
} from "../agents/admitted-run-context.js";
import { captureOperatorModelPolicyConstraints } from "../agents/operator-model-policy.js";
import { createToolPolicyMatcher } from "../agents/tool-policy-match.js";
import { getGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import {
  captureLocalStateOwnerOperatorAuthority,
  isCurrentLocalStateOwnerSource,
} from "../cli/local-state-owner.js";
import {
  assertHostAcceptedRequesterInput,
  type HostAcceptedRequesterInput,
} from "../config/sessions/session-accessor.pending-inputs.js";
import { intersectRetainedOperatorCeiling } from "../gateway/operator-admission.js";
import {
  captureAmbientGatewayOperatorAuthority,
  hasOperatorToolGatewayAuthority,
} from "../gateway/operator-invocation-authority.js";
import { OperatorRefusalError } from "../gateway/operator-refusal.js";
import { captureQueuedOperatorRecoverySource } from "../gateway/operator-run-recovery-source.js";
import {
  restoreGatewayQueuedOperatorRecovery,
  restoreScheduledAutomationOperator,
} from "../gateway/operator-run-recovery.js";
import {
  prepareAcceptedCallSessionTarget,
  prepareAcceptedPluginCallSessionTarget,
  prepareGatewayOperatorSessionRun,
} from "../gateway/operator-session-run.js";
import { runWithOperatorToolGatewayAuthority } from "../gateway/operator-tool-gateway-authority.js";
import {
  readPluginSessionWorkAuthority,
  runOutsidePluginSessionWorkAuthority,
  runWithPluginSessionWorkAuthority,
} from "../gateway/plugin-session-work-authority.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "../gateway/session-utils-store-worker.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createCorePluginStateKeyedStoreV2 } from "../plugin-state/plugin-state-store.js";
import {
  acceptPluginServiceCallInWorker,
  settlePluginServiceCallInWorker,
} from "../plugin-state/plugin-state-worker-client.js";
import { operatorScopeSatisfied } from "../shared/operator-scope-compat.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { getPluginRuntimeGatewayRequestScope } from "./runtime/gateway-request-scope.js";
import { issueAcceptedCallPlacement } from "./service-session-work.accepted-call-binding.js";
import {
  ACCEPTED_CALL_CORE_OWNER,
  acceptedCallKey,
  acceptedCallNamespace,
  decodeAcceptedCallRecord,
  readAcceptedCallRecordForProvider,
  readUnsupportedAcceptedCallIdentity,
  type AcceptedCallRecord,
} from "./service-session-work.accepted-call-record.js";
import type {
  AcceptedCallExecutionContext,
  AcceptedCallIdentity,
  AcceptedCallObligation,
  AcceptedCallSettlementResult,
  PluginServiceAcceptedCallWork,
  VoiceCallLiveBorrow,
  VoiceCallRetainedBorrow,
} from "./service-session-work.accepted-call.types.js";
import type { createPluginServiceSessionWork } from "./service-session-work.js";

export type PluginServiceAcceptedCallOwner = Parameters<
  typeof createPluginServiceSessionWork
>[0] & {
  /** Host cleanup custody, closed only after the original service drain settles. */
  settlementSignal?: AbortSignal;
};
const log = createSubsystemLogger("plugins/accepted-calls");
const outstanding = (record: AcceptedCallRecord): AcceptedCallObligation[] =>
  record.obligations
    .filter((item) => item.outcome === "pending" || item.outcome === "uncertain")
    .map(({ id, kind }) => ({ id, kind }));
const initialObligations = (identity: AcceptedCallIdentity) =>
  [
    { id: identity.placementOperationId, kind: "placement", outcome: "pending" },
    { id: `delivery:${identity.placementOperationId}`, kind: "delivery", outcome: "pending" },
  ] as const;

/** The existing service-work owner alone opens this private, non-expiring namespace. */
export function createPluginServiceAcceptedCallWork(
  params: PluginServiceAcceptedCallOwner,
): PluginServiceAcceptedCallWork {
  const inheritedCall = new AsyncLocalStorage<AcceptedCallRecord>();
  let providerOwner:
    | {
        providerId: string;
        assertCurrent: () => void;
        independentInboundAllowed: (from: string | undefined) => boolean;
        captureLiveCall: (
          identity: AcceptedCallIdentity,
          providerCallId?: string,
        ) => Promise<VoiceCallLiveBorrow | undefined>;
        captureRetainedCall: (
          identity: AcceptedCallIdentity,
        ) => Promise<VoiceCallRetainedBorrow | undefined>;
      }
    | undefined;
  const namespace = acceptedCallNamespace(params.pluginId, params.serviceId);
  const assertService = () => {
    params.lease.assertActive("accepted call work");
    params.signal.throwIfAborted();
    if (params.isStopping()) {
      throw new Error("Accepted call service is stopping");
    }
  };
  const settlementSignal = params.settlementSignal ?? params.signal;
  const assertSettlement = () => {
    if (!params.settlementSignal) {
      params.lease.assertActive("accepted call settlement");
    }
    settlementSignal.throwIfAborted();
  };
  const context = () => {
    assertService();
    const owner = params.resolveGatewayContext?.();
    if (!owner) {
      throw new Error("Accepted call work requires its admitted state owner");
    }
    return owner;
  };
  const store = (assertCurrent = assertService) =>
    createCorePluginStateKeyedStoreV2<unknown>(
      {
        ownerId: ACCEPTED_CALL_CORE_OWNER,
        namespace,
        maxEntries: 4096,
        overflowPolicy: "reject-new",
      },
      { assertCurrent },
    );
  const requireRecordOwner = (record: AcceptedCallRecord, identity?: AcceptedCallIdentity) => {
    if (
      record.pluginId !== params.pluginId ||
      record.serviceId !== params.serviceId ||
      (identity && !isDeepStrictEqual(record.identity, identity))
    ) {
      throw new Error("Accepted call belongs to another service or operation");
    }
    return record;
  };
  const decode = (value: unknown, identity?: AcceptedCallIdentity) =>
    requireRecordOwner(decodeAcceptedCallRecord(value), identity);
  const requireRecord = async (identity: AcceptedCallIdentity, assertCurrent = assertService) => {
    const value = await store(assertCurrent).lookup(acceptedCallKey(identity));
    assertCurrent();
    if (value === undefined) {
      throw new OperatorRefusalError("requester-source-unavailable", {
        action: "recover this accepted call",
      });
    }
    return decode(value, identity);
  };
  type FreshRequester = {
    authority: AdmittedRunOperatorAuthority;
    toolConstraints: readonly (readonly string[])[];
  };
  async function requireCurrentTarget(record: AcceptedCallRecord, assertCurrent: () => void) {
    const owner = context();
    const cfg = owner.getCommittedRuntimeConfig?.() ?? owner.getRuntimeConfig();
    const target = await loadGatewaySessionEntryReadOnlyInWorker({
      cfg,
      key: record.target.sessionKey,
      agentId: record.target.agentId,
      assertActive: assertCurrent,
    });
    if (
      !target.entry ||
      target.agentId !== record.target.agentId ||
      target.canonicalKey !== record.target.sessionKey ||
      target.entry.sessionId !== record.target.sessionId ||
      target.entry.lifecycleRevision !== record.target.lifecycleRevision
    ) {
      throw new OperatorRefusalError("requester-source-unavailable", {
        action: "recover this call's original conversation",
      });
    }
    return { cfg, entry: target.entry };
  }
  async function executeIndependent<T>(
    record: AcceptedCallRecord,
    admission: Extract<AcceptedCallRecord["admission"], { kind: "independent-provider" }>,
    input: {
      assertInvocationCurrent: () => void;
      signal: AbortSignal;
      freshRequester?: FreshRequester;
    },
    consume: (execution: AcceptedCallExecutionContext) => Promise<T>,
    purpose: "model" | "successor" | "completion",
  ): Promise<{ status: "completed"; value: T } | { status: "unavailable"; reason: string }> {
    const provider = providerOwner;
    if (!provider || provider.providerId !== admission.providerId) {
      return {
        status: "unavailable",
        reason: "The accepted call's original voice provider is unavailable.",
      };
    }
    provider.assertCurrent();
    if (!provider.independentInboundAllowed(admission.from)) {
      return {
        status: "unavailable",
        reason: "The current inbound-call policy does not admit this call.",
      };
    }
    const live =
      purpose === "completion"
        ? await provider.captureRetainedCall(record.identity)
        : await provider.captureLiveCall(record.identity, record.provider?.callId);
    if (!live) {
      return {
        status: "unavailable",
        reason: "The accepted call is no longer live; use its existing settlement owner.",
      };
    }
    const owner = context();
    const physical = captureOpenClawStateWorkerContext();
    if (physical.admission.identity.key !== record.physicalStateIdentity) {
      return {
        status: "unavailable",
        reason: "The accepted call belongs to a different physical state target.",
      };
    }
    const active = new AbortController();
    const signal = AbortSignal.any([
      params.signal,
      input.signal,
      live.signal,
      active.signal,
      ...(input.freshRequester?.authority.signal ? [input.freshRequester.authority.signal] : []),
    ]);
    const assertCurrent = () => {
      assertService();
      provider.assertCurrent();
      live.assertCurrent();
      input.assertInvocationCurrent();
      physical.admission.assertCurrent();
      signal.throwIfAborted();
      if (context() !== owner) {
        throw new Error("Independent call owner changed");
      }
    };
    try {
      assertCurrent();
      await requireCurrentTarget(record, assertCurrent);
      const execution = Object.freeze({
        identity: record.identity,
        target: record.target,
        signal,
        assertCurrent,
        assertModelAllowed: (model: Parameters<typeof assertOperatorModelAllowed>[1]) => {
          assertCurrent();
          assertOperatorModelAllowed(input.freshRequester?.authority, model);
        },
      });
      const toolConstraints = [
        ...admission.toolConstraints,
        ...(input.freshRequester?.toolConstraints ?? []),
      ];
      const operatorAuthority = input.freshRequester?.authority;
      const run = () => inheritedCall.run(record, () => consume(execution));
      return {
        status: "completed",
        value: await runWithPluginSessionWorkAuthority(
          {
            ...execution,
            pluginId: params.pluginId,
            context: owner,
            operatorAuthority,
            voiceCallerRestrictions: [{ senderId: admission.from }, { senderId: live.callerId }],
            ...(purpose === "completion" ? { isolatedCompletion: true as const } : {}),
            toolConstraints,
            assertToolAllowed: (name) => {
              assertCurrent();
              if (
                !toolConstraints.every((allow) =>
                  createToolPolicyMatcher({ allow: [...allow] })(name),
                )
              ) {
                throw new Error("Tool exceeds the accepted call's original ceiling");
              }
            },
          },
          () =>
            operatorAuthority
              ? runWithOperatorToolGatewayAuthority(
                  {
                    scopes: operatorAuthority.scopes,
                    operatorRunAuthority: operatorAuthority,
                    operatorRoleActor: { kind: "operator", profileId: operatorAuthority.profileId },
                    signal,
                    assertCurrent,
                  },
                  run,
                )
              : run(),
        ),
      };
    } finally {
      active.abort(new Error("Independent call execution closed"));
    }
  }
  async function executeFresh<T>(
    input: {
      identity: AcceptedCallIdentity;
      authority?: AdmittedRunOperatorAuthority;
      freshRequester?: FreshRequester;
      assertInvocationCurrent: () => void;
      signal: AbortSignal;
    },
    consume: (execution: AcceptedCallExecutionContext) => Promise<T>,
    purpose: "model" | "successor" | "completion" = "model",
  ): Promise<
    | { status: "completed"; value: T }
    | { status: "unavailable"; reason: string; retryAfterMs?: number }
  > {
    input.assertInvocationCurrent();
    const owner = context();
    const record = await requireRecord(input.identity);
    const admission = record.admission;
    if (purpose === "completion" && !outstanding(record).some((item) => item.kind === "delivery")) {
      return {
        status: "unavailable",
        reason: "The accepted call has no outstanding report completion.",
      };
    }
    if (admission.kind === "independent-provider") {
      return executeIndependent(record, admission, input, consume, purpose);
    }
    if (!admission.modelConstraints) {
      return {
        status: "unavailable",
        reason:
          "The original call's model ceiling is unavailable; reauthorize the accepted work through its owner.",
      };
    }
    if (record.expiresAt !== undefined && Date.now() >= record.expiresAt) {
      return { status: "unavailable", reason: "The accepted call's execution lifetime has ended." };
    }
    const provider = providerOwner;
    const live =
      purpose === "model"
        ? await provider?.captureLiveCall(record.identity, record.provider?.callId)
        : purpose === "completion"
          ? await provider?.captureRetainedCall(record.identity)
          : undefined;
    if (purpose !== "successor" && !live) {
      return {
        status: "unavailable",
        reason:
          "The accepted call is unavailable; reconcile its existing settlement obligations without redial.",
      };
    }
    const active = new AbortController();
    let signal = AbortSignal.any([
      params.signal,
      input.signal,
      active.signal,
      ...(live ? [live.signal] : []),
    ]);
    const physical = captureOpenClawStateWorkerContext();
    if (physical.admission.identity.key !== record.physicalStateIdentity) {
      return {
        status: "unavailable",
        reason: "The accepted call belongs to a different physical state target.",
      };
    }
    const assertCurrent = () => {
      assertService();
      signal.throwIfAborted();
      live?.assertCurrent();
      if (live) {
        provider?.assertCurrent();
      }
      input.assertInvocationCurrent();
      physical.admission.assertCurrent();
      if (context() !== owner) {
        throw new Error("Accepted call execution owner changed");
      }
    };
    const liveAuthority =
      admission.source.localStateOwner &&
      input.authority &&
      isCurrentLocalStateOwnerSource(input.authority.source)
        ? input.authority
        : undefined;
    const recovery = {
      source: admission.source.recovery,
      liveAuthority,
      agentId: record.target.agentId,
      context: owner,
      assertCurrent,
    };
    // Invited participants start through sessions.read; cron-only sources keep their
    // automation start. Saved channel/Gateway sources restore themselves, never the caller.
    const restored =
      recovery.source.kind === "gateway" &&
      !operatorScopeSatisfied("operator.sessions.write", recovery.source.snapshot.scopes) &&
      !(
        recovery.source.snapshot.participationCeiling &&
        operatorScopeSatisfied("operator.sessions.read", recovery.source.snapshot.scopes)
      )
        ? await restoreScheduledAutomationOperator(recovery)
        : await restoreGatewayQueuedOperatorRecovery(recovery);
    if (restored.authority.signal) {
      signal = AbortSignal.any([signal, restored.authority.signal]);
    }
    try {
      let authority = intersectRetainedOperatorCeiling(restored.authority, {
        ...admission,
        modelConstraints: admission.modelConstraints,
      });
      if (input.freshRequester) {
        const modelConstraints = captureOperatorModelPolicyConstraints(
          input.freshRequester.authority.modelPolicy,
        );
        if (!modelConstraints) {
          return {
            status: "unavailable",
            reason: "The fresh requester's model ceiling is unavailable.",
          };
        }
        authority = intersectRetainedOperatorCeiling(authority, {
          ...input.freshRequester.authority,
          modelConstraints,
        });
      }
      const toolConstraints = [
        ...admission.toolConstraints,
        ...(input.freshRequester?.toolConstraints ?? []),
      ];
      const cfg = owner.getCommittedRuntimeConfig?.() ?? owner.getRuntimeConfig();
      const target = await loadGatewaySessionEntryReadOnlyInWorker({
        cfg,
        key: record.target.sessionKey,
        agentId: record.target.agentId,
        assertActive: assertCurrent,
      });
      if (
        !target.entry ||
        target.agentId !== record.target.agentId ||
        target.canonicalKey !== record.target.sessionKey ||
        target.entry.sessionId !== record.target.sessionId ||
        target.entry.lifecycleRevision !== record.target.lifecycleRevision
      ) {
        return {
          status: "unavailable",
          reason: "The accepted call's conversation is unavailable or changed.",
        };
      }
      const session = prepareGatewayOperatorSessionRun({
        authority,
        cfg,
        agentId: record.target.agentId,
        sessionKey: record.target.sessionKey,
        currentSource: () => ({ abortSignal: signal, assertSourceCurrent: assertCurrent }),
      });
      session.assertAuthorized(target.entry);
      const execution = Object.freeze({
        identity: record.identity,
        target: record.target,
        signal,
        assertCurrent,
        assertModelAllowed: (model: Parameters<typeof assertOperatorModelAllowed>[1]) => {
          assertCurrent();
          assertOperatorModelAllowed(authority, model);
        },
      });
      const source = {
        authenticatedUserProfile: restored.authenticatedUserProfile,
        scopes: authority.scopes,
        operatorRoleActor: { kind: "operator" as const, profileId: authority.profileId },
        operatorRunAuthority: authority,
        signal,
        assertCurrent,
      };
      return {
        status: "completed",
        value: await runWithPluginSessionWorkAuthority(
          {
            ...execution,
            pluginId: params.pluginId,
            context: owner,
            operatorAuthority: authority,
            requesterOrigin: admission.source.requesterOrigin,
            ...(live ? { voiceCallerRestrictions: [{ senderId: live.callerId }] } : {}),
            ...(purpose === "completion" ? { isolatedCompletion: true as const } : {}),
            toolConstraints,
            assertToolAllowed: (name) => {
              assertCurrent();
              if (
                !toolConstraints.every((allow) =>
                  createToolPolicyMatcher({ allow: [...allow] })(name),
                )
              ) {
                throw new Error("Tool exceeds the accepted call's original ceiling");
              }
            },
          },
          () =>
            runWithOperatorToolGatewayAuthority(source, () =>
              inheritedCall.run(record, () => consume(execution)),
            ),
        ),
      };
    } finally {
      active.abort(new Error("Accepted call execution closed"));
      restored.release();
    }
  }
  async function withCurrentSource<T>(
    identity: AcceptedCallIdentity,
    consume: (execution: AcceptedCallExecutionContext) => Promise<T>,
    purpose: "model" | "successor" | "completion",
  ) {
    const captured = await captureAmbientGatewayOperatorAuthority({
      missingBindingError: () => new Error("Accepted call wake lost its original operator source"),
      retainInherited: true,
    });
    const local =
      !captured.authority && !hasOperatorToolGatewayAuthority()
        ? await captureLocalStateOwnerOperatorAuthority()
        : undefined;
    try {
      return await executeFresh(
        {
          identity,
          authority: captured.authority ?? local?.authority,
          signal: params.signal,
          assertInvocationCurrent: () => {
            captured.assertInvocationCurrent?.();
            local?.assertInvocationCurrent();
          },
        },
        consume,
        purpose,
      );
    } finally {
      captured.release?.();
      local?.release();
    }
  }
  const api: PluginServiceAcceptedCallWork = {
    async captureFreshExecution() {
      const invocationScope = AsyncLocalStorage.snapshot();
      const owner = context();
      const caller = getGatewayToolCallerIdentity();
      caller?.assertToolAllowed?.("voice_call");
      const parent = inheritedCall.getStore();
      const borrowed = readPluginSessionWorkAuthority();
      const captured = await captureAmbientGatewayOperatorAuthority({
        missingBindingError: () => new Error("Call continuation lost its authenticated requester"),
        retainInherited: true,
      });
      const local =
        !captured.authority && !hasOperatorToolGatewayAuthority()
          ? await captureLocalStateOwnerOperatorAuthority()
          : undefined;
      const authority = captured.authority ?? local?.authority;
      if (
        !authority &&
        (!parent ||
          !borrowed ||
          borrowed.pluginId !== params.pluginId ||
          borrowed.context !== owner ||
          !isDeepStrictEqual(borrowed.target, parent.target))
      ) {
        captured.release?.();
        local?.release();
        throw new OperatorRefusalError("requester-source-unavailable", {
          action: "continue this accepted call",
        });
      }
      const signal = AbortSignal.any([
        params.signal,
        ...(authority?.signal ? [authority.signal] : []),
        ...(borrowed ? [borrowed.signal] : []),
      ]);
      let active = true;
      let used = false;
      const release = () => {
        if (active) {
          active = false;
          captured.release?.();
          local?.release();
        }
      };
      const assertCurrent = () => {
        assertService();
        signal.throwIfAborted();
        captured.assertInvocationCurrent?.();
        local?.assertInvocationCurrent();
        if (!active || context() !== owner) {
          throw new Error("Call continuation invocation closed");
        }
        if (!authority) {
          borrowed?.assertCurrent();
        }
      };
      return Object.freeze({
        release,
        run: async (identity, consume) => {
          try {
            assertCurrent();
            if (used) {
              throw new Error("Call continuation invocation was already consumed");
            }
            used = true;
            if (authority) {
              return await invocationScope(() =>
                api.withFreshExecution(
                  { identity, authority, signal, assertInvocationCurrent: assertCurrent },
                  consume,
                ),
              );
            }
            if (!isDeepStrictEqual(parent?.identity, identity)) {
              throw new Error("An accepted call cannot continue another call");
            }
            borrowed?.assertToolAllowed("voice_call");
            return await executeFresh(
              { identity, signal, assertInvocationCurrent: assertCurrent },
              consume,
            );
          } finally {
            release();
          }
        },
      });
    },
    bindVoiceProvider(source) {
      assertService();
      if (params.pluginId !== "voice-call" || params.serviceId !== "voicecall" || providerOwner) {
        throw new Error("Voice provider admission requires its sole registered service owner");
      }
      let active = true;
      const binding = {
        providerId: source.providerId,
        independentInboundAllowed: source.independentInboundAllowed,
        captureLiveCall: source.captureLiveCall,
        captureRetainedCall: source.captureRetainedCall,
        assertCurrent: () => {
          assertService();
          if (!active || providerOwner !== binding) {
            throw new Error("Voice provider admission closed");
          }
        },
      };
      providerOwner = binding;
      const events = new WeakMap<
        object,
        {
          requestKey: string;
          providerCallId: string;
          direction?: "inbound" | "outbound";
          from?: string;
          to?: string;
          assertCurrent: () => void;
        }
      >();
      return {
        async withRequest(request, consume) {
          binding.assertCurrent();
          const verification = source.verifyWebhook(request);
          let open = true;
          const assertCurrent = () => {
            binding.assertCurrent();
            if (!open) {
              throw new Error("Verified voice request closed");
            }
          };
          try {
            return await consume({
              verification,
              parse: () => {
                assertCurrent();
                if (!verification.ok || !verification.verifiedRequestKey) {
                  throw new Error("Voice request is not authenticated");
                }
                const parsed = source.parseWebhookEvent(request, {
                  verifiedRequestKey: verification.verifiedRequestKey,
                });
                if (verification.authenticated === true && !verification.isReplay) {
                  for (const event of parsed.events) {
                    const providerCallId = event.providerCallId || event.callId;
                    if (providerCallId) {
                      events.set(event, {
                        requestKey: verification.verifiedRequestKey,
                        providerCallId,
                        direction: event.direction,
                        from: event.from,
                        to: event.to,
                        assertCurrent,
                      });
                    }
                  }
                }
                return parsed;
              },
            });
          } finally {
            open = false;
          }
        },
        isAuthenticatedEvent(event) {
          const admitted = events.get(event);
          if (!admitted) {
            return false;
          }
          admitted.assertCurrent();
          return true;
        },
        async acceptProviderCall(event, input) {
          const admitted = events.get(event);
          if (!admitted) {
            throw new OperatorRefusalError("requester-source-unavailable", {
              action: "admit this provider call",
            });
          }
          admitted.assertCurrent();
          const provider = { id: source.providerId, callId: admitted.providerCallId };
          let known: AcceptedCallRecord | undefined;
          for (const { value } of await store(admitted.assertCurrent).entries()) {
            const record = readAcceptedCallRecordForProvider(value, provider);
            if (record) {
              requireRecordOwner(record);
              if (known && !isDeepStrictEqual(known.identity, record.identity)) {
                throw new Error("Provider call has conflicting placement identities");
              }
              known = record;
            }
          }
          if (known) {
            return { identity: known.identity, target: known.target };
          }
          if (
            input.predecessor &&
            (await requireRecord(input.predecessor)).admission.kind === "inherited-requester"
          ) {
            return api.prepareSuccessor(input.predecessor, (placement) =>
              placement.accept({ ...input, provider }),
            );
          }
          if (
            admitted.direction !== "inbound" ||
            !source.independentInboundAllowed(admitted.from)
          ) {
            throw new OperatorRefusalError("requester-source-unavailable", {
              action: "admit this independent inbound call",
            });
          }
          const owner = context();
          const target = await prepareAcceptedPluginCallSessionTarget({
            pluginId: params.pluginId,
            resolveGatewayContext: () => owner,
            agentId: input.agentId,
            sessionKey: input.sessionKey,
            signal: params.signal,
            assertCurrent: admitted.assertCurrent,
          });
          const physical = captureOpenClawStateWorkerContext();
          const assertCurrent = () => {
            admitted.assertCurrent();
            physical.admission.assertCurrent();
          };
          const record = decodeAcceptedCallRecord({
            version: 1,
            pluginId: params.pluginId,
            serviceId: params.serviceId,
            identity: input.identity,
            provider,
            physicalStateIdentity: physical.admission.identity.key,
            target,
            admission: {
              kind: "independent-provider",
              providerId: source.providerId,
              verifiedRequestKey: admitted.requestKey,
              providerCallId: admitted.providerCallId,
              from: admitted.from,
              to: admitted.to,
              toolConstraints: [],
            },
            predecessor: input.predecessor,
            acceptedAt: Date.now(),
            acceptedChildren: [],
            obligations: initialObligations(input.identity),
          });
          const result = await acceptPluginServiceCallInWorker({
            pluginId: ACCEPTED_CALL_CORE_OWNER,
            namespace,
            key: acceptedCallKey(record.identity),
            valueJson: JSON.stringify(record),
            context: physical,
            assertCurrent,
            signal: params.signal,
          });
          return { identity: result.record.identity, target: result.record.target };
        },
        close() {
          active = false;
          if (providerOwner === binding) {
            providerOwner = undefined;
          }
        },
      };
    },
    async preparePlacement(consume) {
      const owner = context();
      const scope = getPluginRuntimeGatewayRequestScope();
      if (
        scope?.pluginId !== params.pluginId ||
        !params.registry.tools.some(
          (tool) =>
            tool.pluginId === params.pluginId &&
            (tool.declaredNames?.has("voice_call") ?? tool.names.includes("voice_call")),
        )
      ) {
        throw new Error("Accepted call placement requires its registered tool owner");
      }
      const caller = getGatewayToolCallerIdentity();
      const providerParent = inheritedCall.getStore();
      if (providerParent?.admission.kind === "independent-provider") {
        const parentAdmission = providerParent.admission;
        const current = readPluginSessionWorkAuthority();
        const withInput = caller?.withRequesterInput;
        if (
          !current ||
          current.pluginId !== params.pluginId ||
          current.context !== owner ||
          !isDeepStrictEqual(current.target, providerParent.target) ||
          !caller?.operationalRunInstance ||
          !withInput ||
          !caller.assertToolAllowed ||
          !caller.executableToolConstraints?.length
        ) {
          throw new OperatorRefusalError("requester-source-unavailable", {
            action: "place this call from its admitted voice input",
          });
        }
        current.assertCurrent();
        caller.assertToolAllowed("voice_call");
        const toolConstraints = caller.executableToolConstraints;
        return withInput(async (input) => {
          assertHostAcceptedRequesterInput(input);
          let open = true;
          const assertCurrent = () => {
            assertService();
            current.assertCurrent();
            input.assertCurrent();
            if (!open) {
              throw new Error("Independent call placement closed");
            }
          };
          try {
            return await consume(
              issueAcceptedCallPlacement(
                Object.freeze({
                  accept: async (request) => {
                    assertCurrent();
                    if (request.approval) {
                      throw new Error(
                        "Independent provider placement cannot consume an operator approval",
                      );
                    }
                    // This is an explicitly admitted new call. Its existing registered-plugin
                    // route decides the new target; an inherited requester never takes this path.
                    const target = await runOutsidePluginSessionWorkAuthority(() =>
                      prepareAcceptedPluginCallSessionTarget({
                        pluginId: params.pluginId,
                        resolveGatewayContext: () => owner,
                        agentId: request.agentId,
                        sessionKey: request.sessionKey,
                        signal: current.signal,
                        assertCurrent,
                      }),
                    );
                    const physical = captureOpenClawStateWorkerContext();
                    const assertAcceptance = () => {
                      assertCurrent();
                      physical.admission.assertCurrent();
                    };
                    const existing = await store(assertAcceptance).lookup(
                      acceptedCallKey(request.identity),
                    );
                    const previous =
                      existing === undefined ? undefined : decode(existing, request.identity);
                    const record = decodeAcceptedCallRecord({
                      version: 1,
                      pluginId: params.pluginId,
                      serviceId: params.serviceId,
                      identity: request.identity,
                      provider: request.provider,
                      physicalStateIdentity: physical.admission.identity.key,
                      target,
                      admission: {
                        ...parentAdmission,
                        toolConstraints,
                        delegatedInput: {
                          agentId: input.agentId,
                          sessionKey: input.sessionKey,
                          sessionId: input.sessionId,
                          inputId: input.inputId,
                          sourceRunId: caller.operationalRunInstance?.runId,
                        },
                      },
                      acceptedAt: previous?.acceptedAt ?? Date.now(),
                      predecessor: providerParent.identity,
                      acceptedChildren: [],
                      obligations: initialObligations(request.identity),
                    });
                    const result = await acceptPluginServiceCallInWorker({
                      pluginId: ACCEPTED_CALL_CORE_OWNER,
                      namespace,
                      key: acceptedCallKey(record.identity),
                      valueJson: JSON.stringify(record),
                      context: physical,
                      assertCurrent: assertAcceptance,
                      signal: current.signal,
                    });
                    return Object.freeze({
                      identity: result.record.identity,
                      target: result.record.target,
                    });
                  },
                }),
              ),
            );
          } finally {
            open = false;
          }
        });
      }
      const captured = await captureAmbientGatewayOperatorAuthority({
        missingBindingError: () => new Error("Call placement lost its authenticated requester"),
        retainInherited: true,
      });
      const local =
        !captured.authority && !hasOperatorToolGatewayAuthority()
          ? await captureLocalStateOwnerOperatorAuthority()
          : undefined;
      const admitted = captured.authority ?? local?.authority;
      if (!admitted) {
        captured.release?.();
        throw new OperatorRefusalError("requester-source-unavailable", {
          action: "place this call",
        });
      }
      const signal = AbortSignal.any([
        params.signal,
        ...(admitted.signal ? [admitted.signal] : []),
        ...(scope?.signal ? [scope.signal] : []),
      ]);
      const assertCurrent = () => {
        assertService();
        signal.throwIfAborted();
        captured.assertInvocationCurrent?.();
        local?.assertInvocationCurrent();
        if (context() !== owner) {
          throw new Error("Call placement owner changed");
        }
      };
      const place = async (input?: HostAcceptedRequesterInput) => {
        const parent = inheritedCall.getStore();
        const inherited =
          parent?.admission.kind === "inherited-requester" ? parent.admission : undefined;
        if (input) {
          assertHostAcceptedRequesterInput(input);
        }
        if (
          caller?.operationalRunInstance &&
          (!input || !caller.assertToolAllowed || !caller.executableToolConstraints?.length)
        ) {
          throw new OperatorRefusalError("requester-source-unavailable", {
            action: "place this call from its admitted input",
          });
        }
        caller?.assertToolAllowed?.("voice_call");
        if (
          inherited &&
          !inherited.toolConstraints.every((allow) =>
            createToolPolicyMatcher({ allow: [...allow] })("voice_call"),
          )
        ) {
          throw new Error("The accepted call cannot authorize another voice call");
        }
        const recovery = input?.recoverySource ??
          captureQueuedOperatorRecoverySource(admitted) ?? {
            kind: "unavailable" as const,
            reason: "no-source" as const,
          };
        const source =
          input || !inherited
            ? {
                ...(input
                  ? {
                      agentId: input.agentId,
                      sessionKey: input.sessionKey,
                      sessionId: input.sessionId,
                      inputId: input.inputId,
                      requesterOrigin: input.requesterOrigin,
                    }
                  : {}),
                ...(caller?.operationalRunInstance
                  ? { sourceRunId: caller.operationalRunInstance.runId }
                  : {}),
                issuerProfileId: admitted.profileId,
                recovery,
                ...(recovery.kind === "unavailable" &&
                recovery.reason === "no-source" &&
                isCurrentLocalStateOwnerSource(admitted.source)
                  ? { localStateOwner: true as const }
                  : {}),
              }
            : inherited.source;
        let open = true;
        const assertPlacement = () => {
          assertCurrent();
          input?.assertCurrent();
          if (!open) {
            throw new Error("Accepted call placement closed");
          }
        };
        try {
          return await consume(
            issueAcceptedCallPlacement(
              Object.freeze({
                accept: async (request) => {
                  assertPlacement();
                  const cfg = owner.getCommittedRuntimeConfig?.() ?? owner.getRuntimeConfig();
                  const target = await prepareAcceptedCallSessionTarget({
                    authority: admitted,
                    cfg,
                    agentId: request.agentId,
                    sessionKey: request.sessionKey,
                    signal,
                    assertCurrent: assertPlacement,
                  });
                  const physical = captureOpenClawStateWorkerContext();
                  const assertAcceptance = () => {
                    assertPlacement();
                    physical.admission.assertCurrent();
                  };
                  const existing = await store(assertAcceptance).lookup(
                    acceptedCallKey(request.identity),
                  );
                  const previous =
                    existing === undefined ? undefined : decode(existing, request.identity);
                  const constraints = captureOperatorModelPolicyConstraints(admitted.modelPolicy);
                  const record = decodeAcceptedCallRecord({
                    version: 1,
                    pluginId: params.pluginId,
                    serviceId: params.serviceId,
                    identity: request.identity,
                    provider: request.provider,
                    physicalStateIdentity: physical.admission.identity.key,
                    target,
                    admission: {
                      kind: "inherited-requester",
                      source,
                      scopes: [...admitted.scopes],
                      grant: admitted.grant,
                      rolePolicy: admitted.rolePolicy,
                      modelConstraints: constraints,
                      participationCeiling: admitted.participationCeiling,
                      tools: ["voice_call"],
                      toolConstraints:
                        caller?.executableToolConstraints ?? inherited?.toolConstraints ?? [],
                    },
                    acceptedAt: previous?.acceptedAt ?? Date.now(),
                    predecessor: parent?.identity ?? request.predecessor,
                    acceptedChildren: [],
                    obligations: initialObligations(request.identity),
                  });
                  const result = await acceptPluginServiceCallInWorker({
                    pluginId: ACCEPTED_CALL_CORE_OWNER,
                    namespace,
                    key: acceptedCallKey(record.identity),
                    valueJson: JSON.stringify(record),
                    approval: request.approval,
                    context: physical,
                    assertCurrent: assertAcceptance,
                    signal,
                  });
                  return Object.freeze({
                    identity: result.record.identity,
                    target: result.record.target,
                  });
                },
              }),
            ),
          );
        } finally {
          open = false;
        }
      };
      try {
        return caller?.withRequesterInput ? await caller.withRequesterInput(place) : await place();
      } finally {
        captured.release?.();
        local?.release();
      }
    },
    async prepareSuccessor(identity, consume) {
      const result = await withCurrentSource(
        identity,
        () => api.preparePlacement(consume),
        "successor",
      );
      if (result.status === "unavailable") {
        throw new Error(result.reason);
      }
      return result.value;
    },
    async lookupCall(callId) {
      const entries = await store(assertSettlement).entries();
      assertSettlement();
      const found: AcceptedCallRecord[] = [];
      for (const { value } of entries) {
        try {
          const record = decode(value);
          if (record.identity.callId === callId) {
            found.push(record);
          }
        } catch (error) {
          const locator = readUnsupportedAcceptedCallIdentity(value);
          if (!locator || locator.callId === callId) {
            throw new Error(
              "Accepted call custody is unreadable by this version. Preserve the work and restore its matching application version.",
              { cause: error },
            );
          }
        }
      }
      if (found.length > 1) {
        throw new Error("Accepted call has conflicting placement identities");
      }
      return found[0]?.identity;
    },
    async enumerateOutstanding() {
      const entries = await store(assertSettlement).entries();
      assertSettlement();
      const identities: AcceptedCallIdentity[] = [];
      let unreadable = 0;
      for (const { value } of entries) {
        try {
          identities.push(decode(value).identity);
        } catch {
          unreadable++;
        }
      }
      if (unreadable) {
        log.warn(
          "Accepted call custody is unreadable by this version; raw work remains retained. Restore its matching application version.",
          { count: unreadable },
        );
      }
      return identities;
    },
    async withSettlementClaim(identity, select, consume) {
      await requireRecord(identity, assertSettlement);
      return select(identity, async (selection) => {
        if (!isDeepStrictEqual(selection.identity, identity)) {
          throw new Error("Voice recovery selected another accepted call");
        }
        let active = true;
        const assertCurrent = () => {
          assertSettlement();
          if (!active) {
            throw new Error("Accepted call settlement claim closed");
          }
        };
        const update = async (change?: {
          obligationId: string;
          outcome: "completed" | "failed" | "uncertain";
        }): Promise<AcceptedCallSettlementResult> => {
          assertCurrent();
          return settlePluginServiceCallInWorker({
            pluginId: ACCEPTED_CALL_CORE_OWNER,
            namespace,
            key: acceptedCallKey(identity),
            identity,
            ...(change ? { change } : {}),
            confirmedNotRetained: selection.kind === "not-retained",
            context: captureOpenClawStateWorkerContext(),
            assertCurrent,
            signal: settlementSignal,
          });
        };
        try {
          const record = await requireRecord(identity, assertCurrent);
          const claim = {
            identity: record.identity,
            obligations: outstanding(record),
            signal: settlementSignal,
            assertCurrent,
            settle: update,
          };
          return await consume(
            selection.kind === "not-retained"
              ? Object.freeze({
                  ...claim,
                  retention: "not-retained" as const,
                  confirmEligible: () => update(),
                })
              : Object.freeze({ ...claim, retention: selection.kind }),
          );
        } finally {
          active = false;
        }
      });
    },
    async withFreshExecution(input, consume) {
      assertAdmittedRunOperatorAuthority(input.authority);
      input.assertInvocationCurrent();
      const record = await requireRecord(input.identity, input.assertInvocationCurrent);
      const target = await requireCurrentTarget(record, input.assertInvocationCurrent);
      prepareGatewayOperatorSessionRun({
        authority: input.authority,
        cfg: target.cfg,
        agentId: record.target.agentId,
        sessionKey: record.target.sessionKey,
        currentSource: () => ({
          abortSignal: input.signal,
          assertSourceCurrent: input.assertInvocationCurrent,
        }),
      }).assertAuthorized(target.entry);
      const caller = getGatewayToolCallerIdentity();
      caller?.assertToolAllowed?.("voice_call");
      return executeFresh(
        {
          ...input,
          freshRequester: {
            authority: input.authority,
            toolConstraints: caller?.executableToolConstraints ?? [],
          },
        },
        consume,
      );
    },
    async withCurrentExecution(identity, consume) {
      return withCurrentSource(identity, consume, "model");
    },
    async withCurrentCompletion(identity, consume) {
      return withCurrentSource(identity, consume, "completion");
    },
  };
  return api;
}
