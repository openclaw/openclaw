/** Captured destination identity and live generation facts for ordinary session events. */

import {
  assertAdmittedRunOperatorAuthority,
  type AdmittedRunOperatorAuthority,
} from "../../agents/admitted-run-context.js";
import type { TurnGrant } from "../../agents/admitted-run-operator-authority.types.js";
import { prepareAgentDeletionBlocked } from "../../agents/agent-lifecycle-registry.js";
import { resolveConfiguredAgentId } from "../../agents/agent-scope-config.js";
import type { ModelRef } from "../../agents/model-ref-shared.js";
import {
  captureRequesterOrigin,
  hasSameRequesterOrigin,
  resolveRequesterPrincipalKey,
  requesterCreatorProfileId,
  type RequesterOrigin,
} from "../../agents/requester-origin.js";
import { createRuntimeToolMatcher } from "../../agents/tool-policy-match.js";
import {
  attachToolAllowlistIntersection,
  expandToolGroups,
  normalizeToolPolicyName,
  readToolAllowlistIntersection,
} from "../../agents/tool-policy-shared.js";
import {
  getGatewayToolCallerIdentity,
  prepareGatewayToolCallerAssertion,
} from "../../agents/tools/gateway-caller-context.js";
import { getRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { canonicalizeMainSessionAlias } from "../../config/sessions/main-session.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import { sessionToolOverridesEqual } from "../../config/sessions/session-tool-overrides.js";
import type { ScheduledRequesterRef } from "../../cron/execution-context.js";
import { admitScheduledRequesterGrant } from "../../gateway/operator-admission.js";
import type { RestartRecoveryOperatorSource } from "../../gateway/operator-run-recovery-source.codec.js";
import {
  restoreScheduledAutomationOperator,
  type RestoredGatewayOperatorAuthority,
} from "../../gateway/operator-run-recovery.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { lookupCronRunExecSource } from "../../infra/cron-run-exec-source.js";
import { GatewayOperatorAccessUnavailableError } from "../../infra/operator-authority-error.js";
import { listSessionBindingsBySessionAsync } from "../../infra/outbound/session-binding-service.js";
import { channelRouteDedupeKey, stringifyRouteThreadId } from "../../plugin-sdk/channel-route.js";
import {
  bindGatewayContextResolver,
  getGatewayContextResolver,
  getInProcessGatewayRequestContext,
} from "../../plugins/runtime/gateway-request-scope.js";
import {
  normalizeAccountId,
  normalizeAgentId,
  parseAgentSessionKey,
  toAgentStoreSessionKey,
} from "../../routing/session-key.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { readAgentDeletionJournalStatusInWorker } from "../../state/agent-deletion-journal.read.js";
import { deliveryContextFromSession } from "../../utils/delivery-context.read.js";
import { normalizeMessageChannel } from "../../utils/message-channel-core.js";
import {
  prepareCommandOwnerAuthority,
  type PreparedCommandOwnerAuthority,
} from "../command-owner-facts.js";
import { resolveEffectiveReplyRoute } from "./effective-reply-route.js";
import type { SessionEventTarget } from "./session-event-contract.js";
import { narrowSessionEventSettings } from "./session-event-policy-inheritance.js";

const targetScopes = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionEvents.targetScopes"),
  () =>
    new WeakMap<
      SessionEventTarget,
      {
        env?: NodeJS.ProcessEnv;
        operatorAuthority?: AdmittedRunOperatorAuthority;
        operatorSource?: RestartRecoveryOperatorSource;
        hasOriginatingCaller?: true;
        scheduledOrigin?: true;
        /** The producing run's model; the event turn uses it in place of the agent default. */
        producingRunModel?: ModelRef;
        requesterOrigin?: RequesterOrigin;
        runtimePolicySessionKey?: string;
        /** The captured requester keys the authority, whose source label is shared by owners. */
        commandOwner?: {
          authority: PreparedCommandOwnerAuthority;
          requester: CommandOwnerRequester;
        };
        /** A scheduled job's recorded requester; see `scheduledRequester` on capture. */
        scheduledRequester?: SessionEventScheduledRequester;
        deletion?: { agentId: string; isBlocked: () => boolean };
      }
    >(),
);

export function getSessionEventRuntimeConfig() {
  const cfg = getRuntimeConfigSnapshot();
  if (!cfg) {
    throw new Error(
      "Session event admission requires an initialized runtime config; start the Gateway and retry",
    );
  }
  return cfg;
}

export function resolveSessionEventKey(agentId: string, sessionKey: string) {
  const cfg = getSessionEventRuntimeConfig();
  const raw = sessionKey.trim();
  const owner = parseAgentSessionKey(raw)?.agentId;
  if (!raw || (owner && owner !== agentId)) {
    throw new Error("Session event requires an exact session owned by its agent");
  }
  if (raw === "global") {
    return raw;
  }
  return canonicalizeMainSessionAlias({
    cfg,
    agentId,
    sessionKey: toAgentStoreSessionKey({ agentId, requestKey: raw, mainKey: cfg.session?.mainKey }),
  });
}

/** Capture at the producer's admission, before asynchronous work can outlive its session. */
export async function captureSessionEventTargetForHost(
  requestedAgentId: string,
  requestedSessionKey: string,
  options: {
    env?: NodeJS.ProcessEnv;
    runtimePolicySessionKey?: string;
    assertCurrent?: () => void;
    /** Submitting invocation authority ends after capture/acceptance, not event settlement. */
    assertCaptureCurrent?: () => void;
    requiredQueuedStartScope?: SessionEventTarget["requiredQueuedStartScope"];
    /** Prepared host policy survives adapters that translate or clear the original tool cap. */
    producerPolicy?: Readonly<Pick<SessionEventTarget, "toolsAllow" | "settings">>;
    /** Original host-issued source; the producer owns its lifetime until enqueue. */
    operatorAuthority?: AdmittedRunOperatorAuthority;
    /** Deferred requester reference, admitted by the event's start owner. */
    operatorSource?: RestartRecoveryOperatorSource;
    /**
     * Continue the producing turn's requester as command owner while they remain one.
     * The identity comes from the host-owned caller, never from the producer.
     */
    retainRequesterOwner?: true;
    /** Retain the producing run's scheduling provenance for a detached exec completion. */
    retainScheduledOrigin?: true;
    /** A source-less scheduled job's requester, admitted when the event starts; a known caller. */
    scheduledRequester?: SessionEventScheduledRequester["requester"];
  } = {},
): Promise<SessionEventTarget> {
  const operatorAuthority = options.operatorAuthority;
  if (operatorAuthority) {
    assertAdmittedRunOperatorAuthority(operatorAuthority);
  }
  options.assertCaptureCurrent?.();
  options.assertCurrent?.();
  const agentId = normalizeAgentId(requestedAgentId);
  const sessionKey = resolveSessionEventKey(agentId, requestedSessionKey);
  const cfg = getSessionEventRuntimeConfig();
  const env = options.env ? { ...options.env } : undefined;
  const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId, env });
  const generation = getAgentEventLifecycleGeneration();
  const caller = getGatewayToolCallerIdentity();
  const callerAgentMatches = caller?.agentId === agentId;
  const callerRunId = callerAgentMatches ? caller.operationalRunInstance?.runId : undefined;
  const callerRun = callerRunId ? getAgentRunContext(callerRunId) : undefined;
  if (callerAgentMatches) {
    // Validate producer ownership even when routing selects another session of this agent.
    resolveSessionEventKey(agentId, caller.sessionKey);
  }
  // Routing can remap a completion without widening its originating delivery policy.
  const deliver =
    callerAgentMatches &&
    (caller.sessionEventDelivery === false || callerRun?.sessionEventDelivery === false)
      ? false
      : undefined;
  const scheduledCaller =
    (callerRun?.agentId === agentId && callerRun.sessionEventScheduledOrigin === true) ||
    Boolean(callerRunId && lookupCronRunExecSource(callerRunId)?.agentId === agentId);
  const scheduledOrigin = options.retainScheduledOrigin && scheduledCaller ? true : undefined;
  // In memory only: after a Gateway restart a pending wake runs on the agent default.
  const producingRunModel = callerAgentMatches ? caller.sessionEventModel : undefined;
  const preparedCaller =
    callerAgentMatches && caller?.operationalRunInstance
      ? await prepareGatewayToolCallerAssertion()
      : undefined;
  const assertCaptureCurrent = () => {
    options.assertCaptureCurrent?.();
    options.assertCurrent?.();
    if (!callerAgentMatches || !caller) {
      return;
    }
    if (preparedCaller) {
      preparedCaller.assertCurrent?.();
    } else {
      caller.receiptAuthority?.();
      if (caller.approvalSignals?.some((signal) => signal.aborted)) {
        throw new Error("Session event producer no longer owns its invocation");
      }
    }
  };
  try {
    assertCaptureCurrent();
    const { withSessionEntryReadOnlyInWorker } =
      await import("../../config/sessions/session-entry-read-runtime.js");
    await readAgentDeletionJournalStatusInWorker(agentId, { env });
    const deletion = { agentId, isBlocked: prepareAgentDeletionBlocked(agentId, { env }) };
    const entry = await withSessionEntryReadOnlyInWorker(
      { agentId, storePath, sessionKey, env },
      assertCaptureCurrent,
      async (read) => {
        if (!read.ok) {
          throw read.error;
        }
        return read.value;
      },
    );
    let toolsAllow: string[] | undefined;
    if (caller && callerAgentMatches) {
      assertCaptureCurrent();
      // A session-scoped surface is this session's own policy, so its follow-ups need no ceiling.
      const sessionScopedSurface =
        caller.sessionEventToolsAllowSessionScoped === true &&
        resolveSessionEventKey(agentId, caller.sessionKey) === sessionKey;
      if (caller.sessionEventToolsAllow && !sessionScopedSurface) {
        // A host-prepared capture keeps its full ceiling even for large catalogs, mirroring the
        // producer-policy channel; the bound only guards adapter-supplied surfaces.
        if (
          !caller.sessionEventToolsAllowHostPrepared &&
          (caller.sessionEventToolsAllow.length > 512 ||
            caller.sessionEventToolsAllow.some((name) => name.length > 256))
        ) {
          throw new Error("Session event producer tool surface exceeds the supported bound");
        }
        toolsAllow = intersectSessionEventToolsAllow(caller.sessionEventToolsAllow);
      }
    }
    toolsAllow = intersectSessionEventToolsAllow(toolsAllow, options.producerPolicy?.toolsAllow);
    const destinationSettings = entry
      ? { permissionMode: entry.permissionMode, toolOverrides: entry.toolOverrides }
      : undefined;
    const callerSettings = callerAgentMatches ? caller?.sessionEventSettings : undefined;
    const producerSettings =
      options.producerPolicy?.settings && callerSettings
        ? narrowSessionEventSettings(options.producerPolicy.settings, callerSettings)
        : (options.producerPolicy?.settings ?? callerSettings);
    const requester =
      options.retainRequesterOwner && callerAgentMatches ? caller?.requesterOrigin : undefined;
    const commandOwner =
      requester?.messageProvider && requester.senderId
        ? await prepareCommandOwnerAuthority(
            cfg,
            {
              channel: requester.messageProvider,
              accountId: requester.accountId ?? undefined,
              senderId: requester.senderId,
              senderE164: requester.senderE164 ?? undefined,
            },
            { env },
          )
        : undefined;
    // A hidden subagent reports to its requester through the completion handoff, so its event
    // turns (an exec wake after sessions_yield) stay out of the chat. A session bound to its own
    // conversation (a thread-bound spawn, a persistent ACP session) still replies there.
    // Loaded lazily: subagent capabilities import this module's graph (runtime import cycle).
    const { isSubagentEnvelopeSession, isVisibleSpawnedSession } =
      await import("../../agents/subagents/spawn/subagent-capabilities.js");
    const hiddenSubagent =
      deliver === undefined &&
      isSubagentEnvelopeSession(sessionKey, { cfg, entry }) &&
      !isVisibleSpawnedSession(sessionKey, { cfg, entry }) &&
      !(await listSessionBindingsBySessionAsync(sessionKey)).some(
        (binding) => binding.status === "active",
      );
    assertCaptureCurrent();
    const target: SessionEventTarget = {
      agentId,
      sessionKey,
      storePath,
      toolsAllow,
      deliver: hiddenSubagent ? false : deliver,
      assertCurrent: options.assertCurrent,
      requiredQueuedStartScope: options.requiredQueuedStartScope,
      // Empty identity pins absence until normal admission creates the first session.
      sessionId: entry?.sessionId ?? "",
      lifecycleRevision: entry?.lifecycleRevision,
      generation,
      deliveryContext: structuredClone(deliveryContextFromSession(entry)),
      chatType: resolveEffectiveReplyRoute({ ctx: { InternalTurnSource: "event" }, entry })
        .chatType,
      settings: producerSettings
        ? narrowSessionEventSettings(producerSettings, destinationSettings)
        : structuredClone(destinationSettings),
    };
    const inheritedOrigin =
      !caller?.requesterOrigin?.conversationId?.trim() &&
      callerRun?.agentId === agentId &&
      callerRun.sessionEventRequesterOrigin &&
      caller?.requesterOrigin &&
      hasSameRequesterOrigin(caller.requesterOrigin, callerRun.sessionEventRequesterOrigin)
        ? callerRun.sessionEventRequesterOrigin
        : undefined;
    const origin = caller?.requesterOrigin?.conversationId?.trim()
      ? caller.requesterOrigin
      : inheritedOrigin;
    const originSessionKey = origin?.sessionKey?.trim();
    const originAgentId = originSessionKey
      ? parseAgentSessionKey(originSessionKey)?.agentId
      : undefined;
    const requesterOrigin =
      callerAgentMatches &&
      origin &&
      originSessionKey &&
      target.deliver !== false &&
      !scheduledCaller &&
      !options.scheduledRequester &&
      (!originAgentId || originAgentId === agentId) &&
      resolveSessionEventKey(agentId, caller.sessionKey) === sessionKey &&
      resolveSessionEventKey(agentId, originSessionKey) === sessionKey
        ? captureRequesterOrigin({ requesterOrigin: origin })
        : undefined;
    targetScopes.set(target, {
      env,
      operatorAuthority,
      operatorSource: options.operatorSource,
      scheduledOrigin,
      producingRunModel,
      requesterOrigin,
      runtimePolicySessionKey: options.runtimePolicySessionKey,
      ...(options.scheduledRequester ||
      options.operatorSource ||
      (callerAgentMatches &&
        (resolveRequesterPrincipalKey(caller) ||
          requesterCreatorProfileId(caller?.requesterOrigin)))
        ? { hasOriginatingCaller: true as const }
        : {}),
      ...(options.scheduledRequester
        ? { scheduledRequester: { requester: options.scheduledRequester } }
        : {}),
      ...(requester?.messageProvider &&
      requester.senderId &&
      commandOwner?.source &&
      commandOwner.isCurrent(cfg)
        ? {
            commandOwner: {
              authority: commandOwner,
              requester: Object.freeze({
                channel: requester.messageProvider,
                accountId: requester.accountId ?? undefined,
                senderId: requester.senderId,
                senderE164: requester.senderE164 ?? undefined,
              }),
            },
          }
        : {}),
      deletion,
    });
    return target;
  } finally {
    preparedCaller?.release();
  }
}

/** Validate the original destination; callers still own the live execution/delivery claim. */
export function assertSessionEventTargetCurrent(target: SessionEventTarget): void {
  target.assertCurrent?.();
  if (!target.agentId || !target.sessionKey) {
    throw new Error("Session event target has no original owner");
  }
  const cfg = getSessionEventRuntimeConfig();
  resolveConfiguredAgentId(cfg, target.agentId);
  const scope = targetScopes.get(target);
  let deletion = scope?.deletion;
  if (!deletion || deletion.agentId !== target.agentId) {
    deletion = {
      agentId: target.agentId,
      isBlocked: prepareAgentDeletionBlocked(target.agentId, { env: scope?.env }),
    };
    targetScopes.set(target, { ...scope, deletion });
  }
  if (deletion.isBlocked()) {
    throw new Error("Session event owner is being deleted");
  }
}

/** Deferred producers retain snapshots; only admitted consumption holds live generation facts. */
export async function prepareSessionEventTargetForHost(
  target: SessionEventTarget,
  options: { createIfMissing?: true; assertAcceptanceCurrent?: () => void } = {},
) {
  assertSessionEventTargetCurrent(target);
  if (!target.agentId || !target.sessionKey || !target.storePath) {
    throw new Error("Session event target has no captured destination");
  }
  const { prepareChatLease } = await import("../../config/sessions/session-delivery-generation.js");
  const scope = targetScopes.get(target);
  const env = scope?.env;
  const assertAcceptance = () => {
    options.assertAcceptanceCurrent?.();
    assertSessionEventTargetCurrent(target);
  };
  assertAcceptance();
  let preparation:
    | ReturnType<
        typeof import("../../config/sessions/session-accessor.entry-mutation.js").prepareSessionEntryMutationDatabases
      >
    | undefined;
  if (!target.sessionId && options.createIfMissing) {
    const { prepareSessionEntryMutationDatabases } =
      await import("../../config/sessions/session-accessor.entry-mutation.js");
    assertAcceptance();
    preparation = prepareSessionEntryMutationDatabases(
      [
        {
          scope: {
            agentId: target.agentId,
            storePath: target.storePath,
            sessionKey: target.sessionKey,
            env,
          },
          assertCurrent: assertAcceptance,
        },
      ],
      Promise.resolve(),
    );
  }
  let lease: Awaited<ReturnType<typeof prepareChatLease>> | undefined;
  let restored: RestoredGatewayOperatorAuthority | undefined;
  try {
    try {
      const prepared = await preparation?.preparations[0];
      assertAcceptance();
      prepared?.assertCurrent();
      const { agentId, storePath, sessionKey } = target;
      lease = await prepareChatLease(chatRef({ agentId, storePath, sessionKey }), {
        env,
        ...(target.sessionId ? {} : { absent: true }),
      });
      prepared?.assertCurrent();
      assertAcceptance();
    } finally {
      await preparation?.[Symbol.asyncDispose]();
    }
    assertAcceptance();
    lease.assertCurrent();
    // The lease follows the key; later admission pins the chat's current transcript.
    const current = lease.readSessionSettings();
    if (current) {
      target.sessionId = current.sessionId;
      target.lifecycleRevision = current.lifecycleRevision;
    }
    if (scope?.operatorSource) {
      const context = getInProcessGatewayRequestContext(getGatewayContextResolver(target));
      if (!context) {
        throw new GatewayOperatorAccessUnavailableError();
      }
      // Only cron supplies a deferred operator source: the event is a scheduled automation start.
      restored = await restoreScheduledAutomationOperator({
        agentId: target.agentId,
        source: { kind: "gateway", snapshot: scope.operatorSource.snapshot },
        context,
        assertCurrent: assertAcceptance,
      });
      scope.operatorAuthority = restored.authority;
    }
    if (scope?.scheduledRequester) {
      scope.scheduledRequester = {
        requester: scope.scheduledRequester.requester,
        // Job notices keep "refused = no grant"; only a scheduled occurrence fails on a refusal.
        grant: await admitScheduledRequesterGrant(
          getSessionEventRuntimeConfig(),
          target.agentId,
          scope.scheduledRequester.requester,
        ).then(
          (admission) => admission?.grant,
          () => undefined,
        ),
      };
    }
    if (scope?.commandOwner) {
      const { requester, authority } = scope.commandOwner;
      const config = getSessionEventRuntimeConfig();
      const admitted = await prepareCommandOwnerAuthority(
        config,
        authority.recoveryReference?.version === 1 ? authority.recoveryReference : requester,
      );
      scope.hasOriginatingCaller = true;
      scope.commandOwner =
        admitted.source && admitted.isCurrent(config)
          ? { requester, authority: admitted }
          : undefined;
    }
    const retained = lease;
    const assertTargetCurrent = () => {
      assertSessionEventTargetCurrent(target);
    };
    const assertCurrent = () => {
      assertTargetCurrent();
      retained.assertCurrent();
    };
    const source = composeSessionSourceAssertion(
      [target.assertCurrent, retained.assertCurrent],
      (assertSource) => {
        assertSource();
        assertCurrent();
      },
    );
    Object.assign(assertCurrent, {
      prepareSessionSourceEffect: source.prepareSessionSourceEffect,
      prepareSessionSourceStorageEffect: source.prepareSessionSourceStorageEffect,
    });
    assertCurrent();
    return {
      ...retained,
      assertCurrent,
      release: () => {
        if (scope && restored && scope.operatorAuthority === restored.authority) {
          scope.operatorAuthority = undefined;
        }
        restored?.release();
        retained.release();
      },
      readSessionSettings: () => {
        assertTargetCurrent();
        return retained.readSessionSettings();
      },
      bindCreation: (
        operation: Parameters<typeof retained.bindCreation>[0],
      ): SessionSourceAssertion => {
        assertTargetCurrent();
        const assertCreationCurrent = retained.bindCreation(operation, (binding) => {
          // Retain the committed origin even if this attempt stops before model start.
          target.sessionId = binding.sessionId;
          target.lifecycleRevision = binding.lifecycleRevision;
        });
        const assertBoundCurrent = () => {
          assertTargetCurrent();
          assertCreationCurrent();
        };
        const boundSource = composeSessionSourceAssertion(
          [target.assertCurrent, assertCreationCurrent],
          (assertSource) => {
            assertSource();
            assertBoundCurrent();
          },
        );
        return Object.assign(assertBoundCurrent, {
          prepareSessionSourceEffect: boundSource.prepareSessionSourceEffect,
          prepareSessionSourceStorageEffect: boundSource.prepareSessionSourceStorageEffect,
        });
      },
    };
  } catch (error) {
    lease?.release();
    restored?.release();
    throw error;
  }
}

export function readSessionEventTargetEnvironment(
  target: SessionEventTarget,
): NodeJS.ProcessEnv | undefined {
  return targetScopes.get(target)?.env;
}

export function readSessionEventTargetOperatorAuthority(
  target: SessionEventTarget,
): AdmittedRunOperatorAuthority | undefined {
  return targetScopes.get(target)?.operatorAuthority;
}

/** The recorded schedule requester survives a durable event handoff without borrowing its receiver. */
export function readSessionEventTargetScheduledRequesterRef(
  target: SessionEventTarget,
): Exclude<ScheduledRequesterRef, { kind: "unknown" }> | undefined {
  const scope = targetScopes.get(target);
  return scope?.operatorSource
    ? { kind: "operator-source", source: scope.operatorSource }
    : scope?.scheduledRequester?.requester;
}

export function readSessionEventTargetScheduledOrigin(
  target: SessionEventTarget,
): true | undefined {
  return targetScopes.get(target)?.scheduledOrigin;
}

export function readSessionEventTargetProducingRunModel(
  target: SessionEventTarget,
): ModelRef | undefined {
  return targetScopes.get(target)?.producingRunModel;
}

export function readSessionEventTargetRequesterOrigin(
  target: SessionEventTarget,
): RequesterOrigin | undefined {
  return targetScopes.get(target)?.requesterOrigin;
}

export function readSessionEventTargetRuntimePolicySessionKey(
  target: SessionEventTarget,
): string | undefined {
  return targetScopes.get(target)?.runtimePolicySessionKey;
}

/** A host-recorded requester and the grant the event's start admitted it with. */
export type SessionEventScheduledRequester = Readonly<{
  requester: Extract<ScheduledRequesterRef, { kind: "channel" | "profile" }>;
  grant?: TurnGrant;
}>;

export function readSessionEventTargetScheduledRequester(
  target: SessionEventTarget,
): SessionEventScheduledRequester | undefined {
  return targetScopes.get(target)?.scheduledRequester;
}

/** A captured channel guest still has a caller even without a profile grant. */
export function hasSessionEventOriginatingCaller(target: SessionEventTarget): boolean {
  return Boolean(
    targetScopes.get(target)?.hasOriginatingCaller ||
    readSessionEventTargetOperatorAuthority(target),
  );
}

export type CommandOwnerRequester = Readonly<{
  channel: string;
  accountId?: string;
  senderId: string;
  senderE164?: string;
}>;

/** The retained owner authority and the host-captured requester it belongs to. */
export function readSessionEventTargetCommandOwner(
  target: SessionEventTarget,
): { authority: PreparedCommandOwnerAuthority; requester: CommandOwnerRequester } | undefined {
  return targetScopes.get(target)?.commandOwner;
}

function commandOwnerRequesterKey(target: SessionEventTarget): string | undefined {
  const requester = targetScopes.get(target)?.commandOwner?.requester;
  return requester
    ? JSON.stringify([
        requester.channel,
        requester.accountId ?? null,
        requester.senderId,
        requester.senderE164 ?? null,
      ])
    : undefined;
}

/** Coalesced work retains every producer's original destination and permission bound. */
export function combineSessionEventTargetsForHost(
  targets: readonly SessionEventTarget[],
): SessionEventTarget {
  const first = targets[0];
  if (!first) {
    throw new Error("Session event batch requires a captured destination");
  }
  const retained = [...targets];
  const route = channelRouteDedupeKey(first.deliveryContext);
  for (const target of retained) {
    if (
      target.agentId !== first.agentId ||
      target.sessionKey !== first.sessionKey ||
      target.storePath !== first.storePath ||
      target.sessionId !== first.sessionId ||
      target.lifecycleRevision !== first.lifecycleRevision ||
      target.chatType !== first.chatType ||
      targetScopes.get(target)?.operatorSource !== targetScopes.get(first)?.operatorSource ||
      readSessionEventTargetOperatorAuthority(target) !==
        readSessionEventTargetOperatorAuthority(first) ||
      hasSessionEventOriginatingCaller(target) !== hasSessionEventOriginatingCaller(first) ||
      readSessionEventTargetScheduledOrigin(target) !==
        readSessionEventTargetScheduledOrigin(first) ||
      readSessionEventTargetRuntimePolicySessionKey(target) !==
        readSessionEventTargetRuntimePolicySessionKey(first) ||
      commandOwnerRequesterKey(target) !== commandOwnerRequesterKey(first) ||
      readSessionEventTargetScheduledRequester(target) !==
        readSessionEventTargetScheduledRequester(first) ||
      channelRouteDedupeKey(target.deliveryContext) !== route
    ) {
      throw new Error(
        "Session event batch has different captured destinations or requester authority",
      );
    }
  }
  const assertCurrent = () => {
    for (const target of retained) {
      assertSessionEventTargetCurrent(target);
    }
  };
  assertCurrent();
  const combined: SessionEventTarget = {
    ...first,
    deliveryContext: structuredClone(first.deliveryContext),
    assertCurrent,
    settings: retained.reduce(
      (settings, target) => narrowSessionEventSettings(settings, target.settings),
      first.settings,
    ),
    toolsAllow: intersectSessionEventToolsAllow(...retained.map((target) => target.toolsAllow)),
    deliver: retained.some((target) => target.deliver === false) ? false : first.deliver,
  };
  const firstOrigin = readSessionEventTargetRequesterOrigin(first);
  const requesterOrigin =
    combined.deliver !== false &&
    firstOrigin &&
    retained.every((t) => {
      const next = readSessionEventTargetRequesterOrigin(t);
      return (
        next !== undefined &&
        hasSameRequesterOrigin(firstOrigin, next) &&
        normalizeMessageChannel(firstOrigin.messageProvider) ===
          normalizeMessageChannel(next.messageProvider) &&
        normalizeAccountId(firstOrigin.accountId) === normalizeAccountId(next.accountId) &&
        firstOrigin.conversationId?.trim() === next.conversationId?.trim() &&
        stringifyRouteThreadId(firstOrigin.messageThreadId) ===
          stringifyRouteThreadId(next.messageThreadId)
      );
    })
      ? firstOrigin
      : undefined;
  targetScopes.set(combined, { ...targetScopes.get(first), requesterOrigin });
  bindGatewayContextResolver(combined, getGatewayContextResolver(first));
  return combined;
}

/** Retain each canonical cap independently; overlapping globs cannot be flattened safely. */
export function intersectSessionEventToolsAllow(
  ...allowlists: Array<readonly string[] | undefined>
): string[] | undefined {
  const restrictions = allowlists.flatMap((allow) =>
    allow === undefined
      ? []
      : (readToolAllowlistIntersection(allow) ?? [allow]).map((restriction) => restriction.slice()),
  );
  if (restrictions.length === 0) {
    return undefined;
  }
  const matchers = restrictions.map((restriction) => createRuntimeToolMatcher(restriction));
  const candidates = [
    ...new Set(
      restrictions
        .flat()
        .flatMap((entry) =>
          normalizeToolPolicyName(entry).startsWith("group:") ? expandToolGroups([entry]) : [entry],
        ),
    ),
  ].filter((name) => matchers.every((matches) => matches(name)));
  return attachToolAllowlistIntersection(candidates, restrictions);
}

/** Frozen tools may continue only while the current session still covers their admitted policy. */
export function assertSessionEventSettingsCurrent(
  admitted: SessionEventTarget["settings"],
  current: SessionEventTarget["settings"],
): void {
  const narrowed = narrowSessionEventSettings(admitted, current);
  if (
    admitted?.permissionMode !== narrowed.permissionMode ||
    !sessionToolOverridesEqual(admitted?.toolOverrides, narrowed.toolOverrides)
  ) {
    throw new Error(
      "Session event permissions were restricted; start a new turn under the current policy.",
    );
  }
}
