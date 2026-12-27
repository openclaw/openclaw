import {
  assertAdmittedRunOperatorAuthority,
  type AdmittedRunOperatorAuthority,
} from "../../agents/admitted-run-context.js";
/** Captured destination identity and live generation facts for ordinary session events. */
import { prepareAgentDeletionBlocked } from "../../agents/agent-lifecycle-registry.js";
import { resolveConfiguredAgentId } from "../../agents/agent-scope-config.js";
import {
  resolveRequesterPrincipalKey,
  requesterCreatorProfileId,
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
import type { SessionEntryCreationOperation } from "../../config/sessions/session-accessor.sqlite-entry-cache.types.js";
import {
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import { sessionToolOverridesEqual } from "../../config/sessions/session-tool-overrides.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { listSessionBindingsBySessionAsync } from "../../infra/outbound/session-binding-service.js";
import { channelRouteDedupeKey } from "../../plugin-sdk/channel-route.js";
import {
  normalizeAgentId,
  parseAgentSessionKey,
  toAgentStoreSessionKey,
} from "../../routing/session-key.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { readAgentDeletionJournalStatusInWorker } from "../../state/agent-deletion-journal.read.js";
import { deliveryContextFromSession } from "../../utils/delivery-context.read.js";
import type { PreparedCommandOwnerAuthority } from "../command-auth.js";
import { resolveEffectiveReplyRoute } from "./effective-reply-route.js";
import type { SessionEventOptions, SessionEventTarget } from "./session-event-contract.js";
import { narrowSessionEventSettings } from "./session-event-policy.js";

const targetScopes = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionEvents.targetScopes"),
  () =>
    new WeakMap<
      SessionEventTarget,
      {
        env?: NodeJS.ProcessEnv;
        operatorAuthority?: AdmittedRunOperatorAuthority;
        ownerContinuation?: true;
        hasOriginatingCaller?: true;
        /** The captured requester keys the authority, whose source label is shared by owners. */
        commandOwner?: {
          authority: PreparedCommandOwnerAuthority;
          requester: CommandOwnerRequester;
        };
        /** A scheduled job's recorded requester; see `requesterOwner` on capture. */
        requesterOwner?: SessionEventRequesterOwner;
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
    assertCurrent?: () => void;
    /** Submitting invocation authority ends after capture/acceptance, not event settlement. */
    assertCaptureCurrent?: () => void;
    /** Prepared host policy survives adapters that translate or clear the original tool cap. */
    producerPolicy?: Readonly<Pick<SessionEventTarget, "toolsAllow" | "settings">>;
    /** Original host-issued source; the producer owns its lifetime until enqueue. */
    operatorAuthority?: AdmittedRunOperatorAuthority;
    /** The producing turn held command-owner authority under `operatorAuthority`. */
    ownerContinuation?: true;
    /**
     * Continue the producing turn's requester as command owner while they remain one.
     * The identity comes from the host-owned caller, never from the producer.
     */
    retainRequesterOwner?: true;
    /**
     * The host names the work's originating requester from its own record (a scheduled
     * job's requester). The turn holds owner tools only while `assertCurrent` passes; a
     * requester without it is a known non-owner caller, so no session-principal fallback.
     */
    requesterOwner?: SessionEventRequesterOwner;
  } = {},
): Promise<SessionEventTarget> {
  const operatorAuthority = options.operatorAuthority;
  if (operatorAuthority) {
    assertAdmittedRunOperatorAuthority(operatorAuthority);
    operatorAuthority.assertCurrent();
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
  if (callerAgentMatches) {
    // Validate producer ownership even when routing selects another session of this agent.
    resolveSessionEventKey(agentId, caller.sessionKey);
  }
  // Routing can remap a completion without widening its originating delivery policy.
  const deliver =
    callerAgentMatches &&
    (caller.sessionEventDelivery === false ||
      (caller.operationalRunInstance &&
        getAgentRunContext(caller.operationalRunInstance.runId)?.sessionEventDelivery === false))
      ? false
      : undefined;
  const preparedCaller =
    callerAgentMatches && caller?.operationalRunInstance
      ? await prepareGatewayToolCallerAssertion()
      : undefined;
  const assertCaptureCurrent = () => {
    operatorAuthority?.assertCurrent();
    options.assertCaptureCurrent?.();
    options.assertCurrent?.();
    if (!callerAgentMatches || !caller) {
      return;
    }
    if (preparedCaller) {
      preparedCaller.assertCurrent?.();
    } else if (
      caller.receiptAuthority?.() === false ||
      caller.approvalSignals?.some((signal) => signal.aborted)
    ) {
      throw new Error("Session event producer no longer owns its invocation");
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
        if (
          caller.sessionEventToolsAllow.length > 512 ||
          caller.sessionEventToolsAllow.some((name) => name.length > 256)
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
        ? await (
            await import("../command-auth.js")
          ).prepareCommandOwnerAuthority(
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
      // Empty identity pins absence until normal admission creates the first session.
      sessionId: entry?.sessionId ?? "",
      lifecycleRevision: entry?.lifecycleRevision,
      generation,
      deliveryContext: structuredClone(deliveryContextFromSession(entry)),
      chatType: resolveEffectiveReplyRoute({ ctx: { InternalTurnSource: "event" }, entry })
        .chatType,
      groupChannel: entry?.groupChannel,
      settings: producerSettings
        ? narrowSessionEventSettings(producerSettings, destinationSettings)
        : structuredClone(destinationSettings),
    };
    targetScopes.set(target, {
      env,
      operatorAuthority,
      ...(options.requesterOwner ||
      (callerAgentMatches &&
        (resolveRequesterPrincipalKey(caller) ||
          requesterCreatorProfileId(caller?.requesterOrigin)))
        ? { hasOriginatingCaller: true as const }
        : {}),
      ...(options.requesterOwner ? { requesterOwner: options.requesterOwner } : {}),
      ...(operatorAuthority && options.ownerContinuation ? { ownerContinuation: true } : {}),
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
  const env = targetScopes.get(target)?.env;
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
    const retained = lease;
    const assertTargetCurrent = () => {
      assertSessionEventTargetCurrent(target);
    };
    const assertCurrent = () => {
      assertTargetCurrent();
      retained.assertCurrent();
    };
    Object.assign(assertCurrent, {
      prepareSessionSourceEffect: composeSessionSourceAssertion(
        [target.assertCurrent, retained.assertCurrent],
        (assertSource) => {
          assertSource();
          assertCurrent();
        },
      ).prepareSessionSourceEffect,
    });
    assertCurrent();
    return {
      ...retained,
      assertCurrent,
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
        return Object.assign(assertBoundCurrent, {
          prepareSessionSourceEffect: composeSessionSourceAssertion(
            [target.assertCurrent, assertCreationCurrent],
            (assertSource) => {
              assertSource();
              assertBoundCurrent();
            },
          ).prepareSessionSourceEffect,
        });
      },
    };
  } catch (error) {
    lease?.release();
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

/** A host-recorded requester; owner tools last only while `assertCurrent` passes. */
export type SessionEventRequesterOwner = Readonly<{ assertCurrent?: () => void }>;

export function readSessionEventTargetRequesterOwner(
  target: SessionEventTarget,
): SessionEventRequesterOwner | undefined {
  return targetScopes.get(target)?.requesterOwner;
}

/** A captured channel guest still has a caller even without a profile grant. */
export function hasSessionEventOriginatingCaller(target: SessionEventTarget): boolean {
  return Boolean(
    targetScopes.get(target)?.hasOriginatingCaller ||
    readSessionEventTargetOperatorAuthority(target),
  );
}

/** Whether the producing turn was an owner under the target's captured operator source. */
export function readSessionEventTargetOwnerContinuation(target: SessionEventTarget): boolean {
  return targetScopes.get(target)?.ownerContinuation === true;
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
      readSessionEventTargetOperatorAuthority(target) !==
        readSessionEventTargetOperatorAuthority(first) ||
      readSessionEventTargetOwnerContinuation(target) !==
        readSessionEventTargetOwnerContinuation(first) ||
      hasSessionEventOriginatingCaller(target) !== hasSessionEventOriginatingCaller(first) ||
      commandOwnerRequesterKey(target) !== commandOwnerRequesterKey(first) ||
      readSessionEventTargetRequesterOwner(target) !==
        readSessionEventTargetRequesterOwner(first) ||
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
  targetScopes.set(combined, targetScopes.get(first) ?? {});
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

export function bindSessionEventTargetCreation(
  creation: SessionEntryCreationOperation,
  readLease: () => Awaited<ReturnType<typeof prepareSessionEventTargetForHost>> | undefined,
  assertOwnerCurrent: () => void,
  automation?: SessionEventOptions["scheduledAutomation"],
) {
  assertOwnerCurrent();
  const generationLease = readLease();
  if (!generationLease) {
    throw new Error("Session event lost its original generation owner");
  }
  const assertCreationCurrent = generationLease.bindCreation(creation);
  const assertNoticeCreationCurrent = automation?.bindSessionCreation?.(creation);
  return () => {
    assertOwnerCurrent();
    assertCreationCurrent();
    assertNoticeCreationCurrent?.();
  };
}

export async function prepareRotatedSessionEventTarget(params: {
  agentId: string;
  sessionKey: string;
  env?: NodeJS.ProcessEnv;
  readSessionId: () => string | undefined;
  assertOwnerCurrent: () => void;
  onPrepared: (
    target: SessionEventTarget,
    lease: Awaited<ReturnType<typeof prepareSessionEventTargetForHost>>,
  ) => void;
}) {
  const { agentId, sessionKey, env, readSessionId, assertOwnerCurrent } = params;
  const replacement = await captureSessionEventTargetForHost(agentId, sessionKey, {
    env,
    assertCurrent: assertOwnerCurrent,
  });
  const replacementLease = await prepareSessionEventTargetForHost(replacement);
  try {
    assertOwnerCurrent();
    if (replacement.sessionId !== readSessionId()) {
      throw new Error("Session event reply owner lost its rotated destination");
    }
  } catch (error) {
    replacementLease.release();
    throw error;
  }
  params.onPrepared(replacement, replacementLease);
}
