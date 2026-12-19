import type { SessionPermissionMode } from "../../../packages/gateway-protocol/src/schema/sessions-row.js";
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
import { intersectRuntimeToolGrants as intersectSessionEventToolsAllow } from "../../agents/tool-policy-match.js";
import {
  getGatewayToolCallerIdentity,
  resolveGatewayToolCallerSteerEligible,
  resolveGatewayToolCallerSteerNarrowed,
  prepareGatewayToolCallerAssertion,
} from "../../agents/tools/gateway-caller-context.js";
import { normalizeChatType, type ChatType } from "../../channels/chat-type.js";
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
import { type ToolGrant, toolGrantNames } from "../../shared/tool-grant.js";
import { readAgentDeletionJournalStatusInWorker } from "../../state/agent-deletion-journal.read.js";
import { deliveryContextFromSession } from "../../utils/delivery-context.read.js";
import { normalizeDeliveryContext } from "../../utils/delivery-context.shared.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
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
        permissionCeiling?: SessionPermissionMode;
        hasOriginatingCaller?: true;
        scheduledOrigin?: true;
        producingRunModel?: ModelRef;
        requesterOrigin?: RequesterOrigin;
        requesterSteerEligible?: true;
        runtimePolicySessionKey?: string;
        commandOwner?: {
          authority: PreparedCommandOwnerAuthority;
          requester: CommandOwnerRequester;
        };
        scheduledRequester?: SessionEventScheduledRequester;
        /** The requester and conversation a completion continues; see `retainRequesterOwner`. */
        retainedRequester?: RetainedSessionEventRequester;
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

export async function captureSessionEventTargetForHost(
  requestedAgentId: string,
  requestedSessionKey: string,
  options: {
    env?: NodeJS.ProcessEnv;
    runtimePolicySessionKey?: string;
    assertCurrent?: () => void;
    assertCaptureCurrent?: () => void;
    requiredQueuedStartScope?: SessionEventTarget["requiredQueuedStartScope"];
    producerPolicy?: Readonly<Pick<SessionEventTarget, "toolsAllow" | "settings">>;
    operatorAuthority?: AdmittedRunOperatorAuthority;
    operatorSource?: RestartRecoveryOperatorSource;
    /** Mode of the narrower session whose request this event resumes. */
    permissionCeiling?: SessionPermissionMode;
    /**
     * Continue the producing turn's requester: their identity and conversation for current
     * sender and conversation policy, and command-owner authority while they remain an owner.
     * The identity comes from the host-owned caller, never from the producer.
     */
    retainRequesterOwner?: true;
    retainScheduledOrigin?: true;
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
    resolveSessionEventKey(agentId, caller.sessionKey);
  }
  const deliver =
    callerAgentMatches &&
    (caller.sessionEventDelivery === false || callerRun?.sessionEventDelivery === false)
      ? false
      : undefined;
  const scheduledCaller =
    (callerRun?.agentId === agentId && callerRun.sessionEventScheduledOrigin === true) ||
    Boolean(callerRunId && lookupCronRunExecSource(callerRunId)?.agentId === agentId);
  const scheduledOrigin = options.retainScheduledOrigin && scheduledCaller ? true : undefined;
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
    let toolsAllow: ToolGrant | undefined;
    if (caller && callerAgentMatches) {
      assertCaptureCurrent();
      const sessionScopedSurface =
        caller.sessionEventToolsAllowSessionScoped === true &&
        resolveSessionEventKey(agentId, caller.sessionKey) === sessionKey;
      if (caller.sessionEventToolsAllow && !sessionScopedSurface) {
        if (
          !caller.sessionEventToolsAllowHostPrepared &&
          (toolGrantNames(caller.sessionEventToolsAllow).length > 512 ||
            toolGrantNames(caller.sessionEventToolsAllow).some((name) => name.length > 256))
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
    // The route of the requester's own turn. A completion can travel the session's stored route,
    // which in a shared session can name another chat, so restoration compares against this.
    const requesterRoute = requester
      ? normalizeDeliveryContext({
          channel: caller?.turnSourceChannel,
          to: caller?.turnSourceTo,
          accountId: caller?.turnSourceAccountId,
          threadId: caller?.turnSourceThreadId,
        })
      : undefined;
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
    const requesterSteerEligible =
      requesterOrigin &&
      !options.producerPolicy &&
      (inheritedOrigin
        ? callerRun?.sessionEventRequesterSteerEligible &&
          !resolveGatewayToolCallerSteerNarrowed(caller)
        : resolveGatewayToolCallerSteerEligible(caller))
        ? (true as const)
        : undefined;
    targetScopes.set(target, {
      env,
      operatorAuthority,
      operatorSource: options.operatorSource,
      permissionCeiling: options.permissionCeiling,
      scheduledOrigin,
      producingRunModel,
      requesterOrigin,
      requesterSteerEligible,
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
      ...(requester?.messageProvider && requester.senderId && requesterRoute
        ? {
            retainedRequester: Object.freeze({
              channel: requester.messageProvider,
              accountId: requester.accountId ?? undefined,
              senderId: requester.senderId,
              senderAliases: requester.senderAliases?.length
                ? Object.freeze([...requester.senderAliases])
                : undefined,
              senderE164: requester.senderE164 ?? undefined,
              senderName: requester.senderName ?? undefined,
              senderUsername: requester.senderUsername ?? undefined,
              groupSpace: requester.groupSpace ?? undefined,
              groupParentId: requester.groupParentId ?? undefined,
              groupChannel: requester.groupChannel ?? undefined,
              chatType: normalizeChatType(requester.chatType),
              conversationId: requester.conversationId ?? undefined,
              route: Object.freeze(requesterRoute),
            }),
          }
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

export function readSessionEventTargetPermissionCeiling(
  target: SessionEventTarget,
): SessionPermissionMode | undefined {
  return targetScopes.get(target)?.permissionCeiling;
}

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

export function readSessionEventTargetRequesterSteerEligible(
  target: SessionEventTarget,
): true | undefined {
  return targetScopes.get(target)?.requesterSteerEligible;
}

export function readSessionEventTargetRuntimePolicySessionKey(
  target: SessionEventTarget,
): string | undefined {
  return targetScopes.get(target)?.runtimePolicySessionKey;
}

export type SessionEventScheduledRequester = Readonly<{
  requester: Extract<ScheduledRequesterRef, { kind: "channel" | "profile" }>;
  grant?: TurnGrant;
}>;

export function readSessionEventTargetScheduledRequester(
  target: SessionEventTarget,
): SessionEventScheduledRequester | undefined {
  return targetScopes.get(target)?.scheduledRequester;
}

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

/**
 * The host-captured requester of a completion and the conversation they spoke in. Keep every
 * fact that sender and conversation policy match on: the sender's known alternate ids (a
 * Signal UUID, a WhatsApp LID), the mutable name and username keys, and the group space, thread
 * parent and channel name a channel's group policy selects its entry by (a Discord guild, the
 * parent channel of a thread, and the channel). The group id itself comes from the completion's
 * own route, which must reach the conversation of `route`, the route of the requester's turn.
 */
export type RetainedSessionEventRequester = CommandOwnerRequester &
  Readonly<{
    senderAliases?: readonly string[];
    senderName?: string;
    senderUsername?: string;
    groupSpace?: string;
    groupParentId?: string;
    groupChannel?: string;
    chatType?: ChatType;
    conversationId?: string;
    route?: Readonly<DeliveryContext>;
  }>;

export function readSessionEventTargetCommandOwner(
  target: SessionEventTarget,
): { authority: PreparedCommandOwnerAuthority; requester: CommandOwnerRequester } | undefined {
  return targetScopes.get(target)?.commandOwner;
}

export function readSessionEventTargetRetainedRequester(
  target: SessionEventTarget,
): RetainedSessionEventRequester | undefined {
  return targetScopes.get(target)?.retainedRequester;
}

function requesterKey(requester: RetainedSessionEventRequester | undefined): string | undefined {
  return requester
    ? JSON.stringify([
        requester.channel,
        requester.accountId ?? null,
        requester.senderId,
        requester.senderAliases ?? null,
        requester.senderE164 ?? null,
        requester.senderName ?? null,
        requester.senderUsername ?? null,
        requester.groupSpace ?? null,
        requester.groupParentId ?? null,
        requester.groupChannel ?? null,
        requester.chatType ?? null,
        requester.conversationId ?? null,
        channelRouteDedupeKey(requester.route) ?? null,
      ])
    : undefined;
}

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
      targetScopes.get(target)?.permissionCeiling !== targetScopes.get(first)?.permissionCeiling ||
      readSessionEventTargetOperatorAuthority(target) !==
        readSessionEventTargetOperatorAuthority(first) ||
      hasSessionEventOriginatingCaller(target) !== hasSessionEventOriginatingCaller(first) ||
      readSessionEventTargetScheduledOrigin(target) !==
        readSessionEventTargetScheduledOrigin(first) ||
      readSessionEventTargetRuntimePolicySessionKey(target) !==
        readSessionEventTargetRuntimePolicySessionKey(first) ||
      requesterKey(readSessionEventTargetCommandOwner(target)?.requester) !==
        requesterKey(readSessionEventTargetCommandOwner(first)?.requester) ||
      // The combined turn restores the first target's requester for every target.
      requesterKey(readSessionEventTargetRetainedRequester(target)) !==
        requesterKey(readSessionEventTargetRetainedRequester(first)) ||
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
  targetScopes.set(combined, {
    ...targetScopes.get(first),
    requesterOrigin,
    requesterSteerEligible:
      requesterOrigin &&
      retained.every((target) => targetScopes.get(target)?.requesterSteerEligible === true)
        ? true
        : undefined,
  });
  bindGatewayContextResolver(combined, getGatewayContextResolver(first));
  return combined;
}

export { intersectRuntimeToolGrants as intersectSessionEventToolsAllow } from "../../agents/tool-policy-match.js";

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
