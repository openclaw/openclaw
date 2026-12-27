import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { assertAdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import type { SubagentRequestSessionOrigin } from "../../agents/subagents/registry/subagent-exec-request-ownership.js";
import { readGoalStarter } from "../../auto-reply/reply/goal-continuation.js";
import { captureSessionEntryView } from "../../config/sessions/session-entry-view.js";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { isCurrentSessionControllerTurnInput } from "../../sessions/session-controller.context.js";
import { getSessionControllerSourceIdentity } from "../../sessions/session-controller.identity.js";
import type { SessionControllerInput } from "../../sessions/session-controller.mailbox.js";
import {
  listRpcSourceEntriesForSession,
  type RpcSourceRef,
  type RpcSourceAdapter,
} from "../../sessions/session-controller.rpc-sources.js";
import { isPreAdmissionRetryStopReason } from "../../shared/chat-send-ack-status.js";
import { setGatewayDedupeEntry } from "../agent-turn/agent-job.js";
import { ADMIN_SCOPE, authorizeOperatorScopesForMethod } from "../method-scopes.js";
import { createChatAbortMarker } from "../server-chat-state.js";
import {
  PENDING_CHAT_SEND_DEDUPE_PREFIX,
  pendingChatSendDedupeKey,
  type DedupeEntry,
} from "../server-shared.js";
import { canManageSessionSharing, prepareSessionSharingRole } from "../session-sharing-policy.js";
import type { ChatAbortSessionSnapshot } from "./chat-aborted-partial.js";
import type { ChatSendPreAdmissionParams } from "./chat-send-pre-admission.types.js";
import { resolveAuthenticatedPersonalGatewayProfileId } from "./gateway-personal-caller.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type {
  GatewayRequestContext,
  GatewayRequestHandlerOptions,
  SessionMutationAuthorization,
} from "./types.js";

export type ChatAbortRequester = {
  connId?: string;
  deviceId?: string;
  isAdmin: boolean;
  participationOnly?: boolean;
  personalAuthority?: {
    profileId: string;
    target: NonNullable<SessionMutationAuthorization["admittedTarget"]>;
    assertCurrent: () => void;
  };
  sessionAuthority?: {
    target: NonNullable<SessionMutationAuthorization["admittedTarget"]>;
    assertCurrent: () => void;
  };
  managesSession?: (snapshot: {
    cfg: OpenClawConfig;
    canonicalKey: string;
    entry: SessionEntry;
  }) => boolean;
  managesLoadedSession?: true;
};

export function bindChatAbortManagedSession(
  requester: ChatAbortRequester,
  session: ChatAbortSessionSnapshot | undefined,
): ChatAbortRequester {
  const value = session?.ok ? session.value : undefined;
  const entry = value?.entry;
  return value &&
    entry &&
    requester.managesSession?.({ cfg: value.cfg, canonicalKey: value.canonicalKey, entry })
    ? { ...requester, managesLoadedSession: true }
    : requester;
}

export function captureSessionAbortRequestOrigin(
  params: {
    session?: ChatAbortSessionSnapshot;
    requiredSessionId?: string;
    sessionId?: string;
  },
  acceptsRequest: SubagentRequestSessionOrigin["acceptsRequest"],
): SubagentRequestSessionOrigin | undefined {
  const session = params.session?.ok ? params.session.value : undefined;
  return session?.entry &&
    (params.requiredSessionId === undefined ||
      session.entry.sessionId === params.requiredSessionId) &&
    (params.sessionId === undefined || session.entry.sessionId === params.sessionId)
    ? {
        target: {
          agentId: session.agentId,
          storePath: session.readSource?.path ?? session.storePath,
          sessionKey: session.canonicalKey,
          sessionId: session.entry.sessionId,
          lifecycleRevision: session.entry.lifecycleRevision ?? null,
        },
        acceptsRequest,
      }
    : undefined;
}

type PreRegisteredAgentDedupePayload = {
  agentId?: unknown;
  attemptId?: unknown;
  controlUiVisible?: unknown;
  dedupeKeys?: unknown;
  expiresAtMs?: unknown;
  ownerConnId?: unknown;
  ownerDeviceId?: unknown;
  reservationId?: unknown;
  runId?: unknown;
  sessionKey?: unknown;
  sessionId?: unknown;
  sessionKeyAliases?: unknown;
  status?: unknown;
  turnKind?: unknown;
};

type PreRegisteredAgentRun = {
  runId: string;
  sessionKey: string;
  payload: PreRegisteredAgentDedupePayload;
};

export function buildAbortedChatSendPayload(params: {
  runId: string;
  endedAt: number;
  stopReason?: string;
}) {
  return {
    runId: params.runId,
    status: "timeout" as const,
    summary: "aborted",
    ...(params.stopReason ? { stopReason: params.stopReason } : {}),
    endedAt: params.endedAt,
  };
}

export function resolveChatAbortRequester(
  client: GatewayRequestHandlerOptions["client"],
  authorization?: SessionMutationAuthorization,
  assertRequesterCurrent?: () => void,
): ChatAbortRequester {
  const scopes = Array.isArray(client?.connect?.scopes) ? client.connect.scopes : [];
  const caller = client?.internal?.syntheticClient ? client.internal.agentToolCaller : undefined;
  const assertCallerCurrent = caller?.assertCurrent;
  const sessionTarget = authorization?.admittedTarget;
  const assertCurrent =
    assertCallerCurrent && authorization && sessionTarget
      ? composeSessionSourceAssertion([assertCallerCurrent, authorization.assertCurrent])
      : undefined;
  assertCurrent?.();
  const profileId = resolveAuthenticatedPersonalGatewayProfileId(client);
  const personalAuthority =
    profileId && sessionTarget && authorization && assertRequesterCurrent
      ? {
          profileId,
          target: sessionTarget,
          assertCurrent: composeSessionSourceAssertion(
            [assertRequesterCurrent, authorization.assertCurrent],
            (assertSource) => {
              assertSource();
              if (resolveAuthenticatedPersonalGatewayProfileId(client) !== profileId) {
                throw new Error("Gateway requester identity changed");
              }
            },
          ),
        }
      : undefined;
  personalAuthority?.assertCurrent();
  return {
    connId: normalizeOptionalString(client?.connId),
    deviceId: normalizeOptionalString(client?.connect?.device?.id),
    isAdmin: scopes.includes(ADMIN_SCOPE),
    participationOnly: authorization?.participationCeiling !== undefined,
    ...(personalAuthority ? { personalAuthority } : {}),
    ...(assertCurrent && sessionTarget
      ? { sessionAuthority: { target: sessionTarget, assertCurrent } }
      : {}),
    managesSession: ({ cfg, canonicalKey, entry }) =>
      canManageSessionSharing(
        prepareSessionSharingRole({ cfg, client })({ canonicalKey, entry }, false),
      ),
  };
}

export function captureChatAbortAuthority(options: GatewayRequestHandlerOptions) {
  const { client, sessionMutationAuthorization } = options;
  const authority = readGatewayRequestMutationAuthority(options);
  const requester = resolveChatAbortRequester(
    client,
    sessionMutationAuthorization,
    authority.assertCurrent,
  );
  return {
    requester,
    narrow:
      requester.participationOnly === true ||
      authority.sessionScope === "operator.sessions.write" ||
      requester.sessionAuthority !== undefined,
    assertRequesterCurrent: authority.assertCurrent,
  };
}

export type ChatRunAbortAuthority = {
  requester?: RpcSourceAdapter["requester"];
  initiatingPersonalOperator?: RpcSourceAdapter["initiatingPersonalOperator"];
};

export function getChatRunAbortAuthority(source: RpcSourceRef): ChatRunAbortAuthority {
  return {
    requester: source.adapter.requester,
    initiatingPersonalOperator: source.adapter.initiatingPersonalOperator,
  };
}

export function canShowChatBackgroundAction(
  source: RpcSourceRef,
  client: GatewayRequestHandlerOptions["client"],
): boolean {
  if (!authorizeOperatorScopesForMethod("chat.background", client?.connect.scopes ?? []).allowed) {
    return false;
  }
  const authority = getChatRunAbortAuthority(source);
  const starter = authority.initiatingPersonalOperator?.profileId;
  return (
    canRequesterAbortChatRun(authority, resolveChatAbortRequester(client)) ||
    (starter !== undefined && starter === resolveAuthenticatedPersonalGatewayProfileId(client))
  );
}

export function inputStartedBy(input: SessionControllerInput, adapter = input.sourceAdapter) {
  const goal = input.source?.goalContinuation;
  const sessionKey = getSessionControllerSourceIdentity(input).sessionKey;
  return goal
    ? readGoalStarter({ sessionKey, goalId: goal.goalId })
    : adapter?.initiatingPersonalOperator;
}

export function canRequesterAbortChatRun(
  entry: ChatRunAbortAuthority,
  requester: ChatAbortRequester,
  options: { requireOwnerMatch?: boolean } = {},
): boolean {
  if (requester.sessionAuthority && !requester.participationOnly) {
    requester.sessionAuthority.assertCurrent();
    return true;
  }
  if (requester.isAdmin) {
    return true;
  }
  const personal = requester.personalAuthority;
  const initiator = entry.initiatingPersonalOperator;
  if (personal && initiator) {
    assertAdmittedRunOperatorAuthority(initiator);
    personal.assertCurrent();
    if (initiator.profileId === personal.profileId) {
      return true;
    }
  }
  if (requester.participationOnly) {
    return false;
  }
  const ownerDeviceId = normalizeOptionalString(entry.requester?.deviceId);
  const ownerConnId = normalizeOptionalString(entry.requester?.connectionId);
  if (!ownerDeviceId && !ownerConnId) {
    return !options.requireOwnerMatch && requester.managesLoadedSession === true;
  }
  return Boolean(
    (ownerDeviceId && requester.deviceId && ownerDeviceId === requester.deviceId) ||
    (ownerConnId && requester.connId && ownerConnId === requester.connId),
  );
}

export function resolveChatAbortSessionRestriction(params: {
  requestedSessionId?: string;
  runId?: string;
  discardPendingInput?: boolean;
  narrow: boolean;
  admittedTarget: SessionMutationAuthorization["admittedTarget"];
  sessionKey: string;
  agentId: string;
}): { ok: false; message: string } | { ok: true; requiredSessionId?: string } {
  const { requestedSessionId, admittedTarget, narrow } = params;
  if (requestedSessionId && !params.runId) {
    return { ok: false, message: "sessionId requires an exact runId" };
  }
  if (params.discardPendingInput && !params.runId) {
    return { ok: false, message: "discardPendingInput requires an exact runId" };
  }
  if (params.discardPendingInput && isIncognitoSessionKey(params.sessionKey)) {
    return {
      ok: false,
      message:
        "Removing accepted queued input is unavailable in incognito sessions. Use Stop to cancel it.",
    };
  }
  if (
    narrow &&
    (!admittedTarget?.sessionId.trim() ||
      admittedTarget.sessionKey !== params.sessionKey ||
      admittedTarget.agentId !== params.agentId)
  ) {
    return { ok: false, message: "session target is unavailable" };
  }
  if (narrow && requestedSessionId && requestedSessionId !== admittedTarget?.sessionId) {
    return { ok: false, message: "session incarnation changed" };
  }
  return {
    ok: true,
    requiredSessionId: requestedSessionId ?? (narrow ? admittedTarget?.sessionId : undefined),
  };
}

export function readPreRegisteredRun(params: {
  key: string;
  entry: DedupeEntry | undefined;
}): PreRegisteredAgentRun | undefined {
  if (!params.key.startsWith(PENDING_CHAT_SEND_DEDUPE_PREFIX) || !params.entry?.ok) {
    return undefined;
  }
  const payload = params.entry.payload as PreRegisteredAgentDedupePayload | undefined;
  if (payload?.status !== "accepted") {
    return undefined;
  }
  if (payload.controlUiVisible === false) {
    return undefined;
  }
  const runId =
    (typeof payload.runId === "string" ? payload.runId : undefined) ??
    params.key.slice(PENDING_CHAT_SEND_DEDUPE_PREFIX.length);
  const sessionKey = normalizeOptionalString(payload.sessionKey);
  if (!runId || !sessionKey) {
    return undefined;
  }
  return { runId, sessionKey, payload };
}

export function writePreRegisteredChatAbort(params: {
  context: GatewayRequestContext;
  runId: string;
  stopReason: string;
  attemptId?: string;
  requestIdentity?: string;
  admission?: Pick<ChatSendPreAdmissionParams, "request" | "session">;
  reservation?: PreRegisteredAgentRun & { owned: boolean };
}) {
  const pendingKey = pendingChatSendDedupeKey(params.runId);
  const pendingEntry = params.context.dedupe.get(pendingKey);
  const pendingAttemptId = normalizeOptionalString(
    (pendingEntry?.payload as PreRegisteredAgentDedupePayload | undefined)?.attemptId,
  );
  if (pendingEntry && params.attemptId && pendingAttemptId !== params.attemptId) {
    return false;
  }
  const endedAt = Date.now();
  const payload = buildAbortedChatSendPayload({
    runId: params.runId,
    stopReason: params.stopReason,
    endedAt,
  });
  const requestIdentity = pendingEntry ? pendingEntry.requestIdentity : params.requestIdentity;
  const entry = { ts: endedAt, ok: true, payload, ...(requestIdentity ? { requestIdentity } : {}) };
  const marker = createChatAbortMarker(endedAt);
  const { request, session } = params.admission ?? {};
  const pending = params.reservation;
  if (
    isPreAdmissionRetryStopReason(params.stopReason) &&
    params.attemptId &&
    pending?.owned &&
    (!pendingEntry || pendingEntry.payload === pending.payload) &&
    pending.payload.attemptId === params.attemptId &&
    request?.p.requireIdle &&
    request.p.expectedLeafEntryId &&
    requestIdentity &&
    requestIdentity === request.requestIdentity &&
    session?.entry?.sessionId &&
    pending.sessionKey === session.sessionKey &&
    typeof pending.payload.sessionId === "string" &&
    request.targetPrecondition?.matches({ sessionId: pending.payload.sessionId }) &&
    request.targetPrecondition.matches(session.entry) &&
    !params.context.dedupe.has(`chat:${params.runId}`)
  ) {
    marker.unadmitted = {
      attemptId: params.attemptId,
      chat: chatRef(session),
      view: captureSessionEntryView(session.entry, ["sessionId", "lifecycleRevision"]),
      response: entry,
    };
  }
  params.context.chatRunState.getOrCreate(params.runId).abortMarker = marker;
  params.context.dedupe.delete(pendingKey);
  setGatewayDedupeEntry({
    dedupe: params.context.dedupe,
    key: `chat:${params.runId}`,
    entry,
  });
  return true;
}

type AuthorizedRpcSourceRun = { runId: string; entry: RpcSourceRef };

export function selectAuthorizedRpcSourceRuns(
  entries: ReadonlyArray<{ runId: string; entry: RpcSourceRef }>,
  params: {
    requester: ChatAbortRequester;
    preserveSideRuns?: boolean;
    includeProtectedRuns?: boolean;
  },
) {
  const authorizedByRunId = new Map<string, AuthorizedRpcSourceRun>();
  const matchedRunIds = new Set<string>();
  const authorization = {
    hasUnauthorizedRuns: false,
    hasUnauthorizedProtectedRuns: false,
    hasProtectedRuns: false,
  };
  for (const { runId, entry } of entries) {
    const { adapter } = entry;
    const requesterCanAbort = canRequesterAbortChatRun(
      getChatRunAbortAuthority(entry),
      params.requester,
    );
    matchedRunIds.add(runId);
    if (
      params.includeProtectedRuns !== true &&
      (adapter.controlUiVisible === false ||
        (params.preserveSideRuns && adapter.turnKind === "btw"))
    ) {
      authorization.hasProtectedRuns = true;
      authorization.hasUnauthorizedProtectedRuns ||= !requesterCanAbort;
    } else if (requesterCanAbort) {
      authorizedByRunId.set(runId, { runId, entry });
    } else {
      authorization.hasUnauthorizedRuns = true;
    }
  }
  return {
    authorizedRuns: [...authorizedByRunId.values()],
    matchedRunIds: [...matchedRunIds],
    ...authorization,
  };
}

export function hasGatewaySessionAbortOwner(params: {
  context: GatewayRequestContext;
  storePath: string;
  sessionKeys: string[];
  sessionId?: string;
  agentId?: string;
  defaultAgentId?: string;
}): boolean {
  return listRpcSourceEntriesForSession({
    storeScope: params.storePath,
    resolveGatewayContext: params.context.resolveGatewayContext,
    sessionKeys: params.sessionKeys,
    sessionIds: [params.sessionId],
    agentId: params.agentId,
    defaultAgentId: params.defaultAgentId,
  }).some(({ entry }) => !isCurrentSessionControllerTurnInput(entry.input));
}
