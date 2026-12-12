import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  type MessageActionParams,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  isFencedProviderReadAction,
  isScheduledMessageWriteAction,
} from "../../channels/plugins/message-action-dispatch.js";
import { scheduledDiscordReadAccount } from "../../channels/scheduled-discord-read.js";
import type { InternalChannelThreadingToolContext } from "../../channels/threading-tool-context-internal.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  collectActionMediaSourceHints,
  resolveExtraActionMediaSourceParamKeysAsync,
} from "../../infra/outbound/message-action-params.js";
import { resolveAgentScopedOutboundMediaAccess } from "../../media/read-capability.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import {
  normalizeSessionKeyPreservingOpaquePeerIds,
  parseAgentSessionKey,
} from "../../sessions/session-key-utils.js";
import {
  readMessageActionInvocationConfig,
  resolveMessageActionTurnAuthorization,
  selectMessageActionRequesterIdentity,
  type MessageActionAuthorization,
} from "../message-action-turn-capability.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { captureAgentRuntimeTurnAssertion } from "./agent-runtime-authority.js";
import type { GatewayClient, GatewayRequestHandlers } from "./types.js";

/** Redeem host-only message authority from a trusted local agent runtime. */
export function resolveAgentRuntimeMessageActionAuthorization(
  client: GatewayClient | null,
): MessageActionAuthorization | undefined {
  const identity = client?.internal?.agentRuntimeIdentity;
  const messageActionContext = identity?.messageActionContext;
  return identity && messageActionContext?.turnCapability
    ? resolveMessageActionTurnAuthorization({
        token: messageActionContext.turnCapability,
        agentId: identity.agentId,
        runId: identity.operationalRunInstance.runId,
        sessionKey: identity.sessionKey,
        sessionId: messageActionContext.sessionId,
      })
    : undefined;
}

/** Resolve the admitted config only while the matching bound action is dispatched. */
export function resolveAgentRuntimeMessageActionConfig(
  client: GatewayClient | null,
): OpenClawConfig | undefined {
  const token = client?.internal?.agentRuntimeIdentity?.messageActionContext?.turnCapability;
  return resolveAgentRuntimeMessageActionAuthorization(client)?.scheduled
    ? readMessageActionInvocationConfig(token)
    : undefined;
}

export type MessageActionCallerAuthority = {
  authorize: () => boolean;
};

/** Retain the live caller and scheduled source through this action's requests. */
export function createMessageActionRuntimeAuthority(
  params: Pick<
    Parameters<GatewayRequestHandlers["message.action"]>[0],
    "client" | "sessionMutationCommitGuard"
  > & {
    request: Pick<MessageActionParams, "action" | "accountId" | "params"> & { channel?: string };
    authorization?: MessageActionAuthorization;
    assertClientUploadAllowed?: () => void;
  },
) {
  const assertTurnCurrent = captureAgentRuntimeTurnAssertion(params.client);
  const assertScheduledSourceCurrent =
    params.authorization?.scheduled?.assertSourceCurrent ??
    params.authorization?.scheduled?.assertCurrent;
  const assertReadCurrent = isFencedProviderReadAction(params.request.action)
    ? (assertScheduledSourceCurrent ?? params.authorization?.assertDashboardReadCurrent)
    : undefined;
  const assertScheduledWriteCurrent = isScheduledMessageWriteAction(params.request.action)
    ? assertScheduledSourceCurrent
    : undefined;
  const assertActionCurrent =
    assertReadCurrent ??
    assertScheduledWriteCurrent ??
    params.authorization?.scheduled?.assertCurrent;
  const assertDeliveryCurrent = !isFencedProviderReadAction(params.request.action)
    ? params.authorization?.deliveryAttempt?.assertCurrent
    : undefined;
  const scheduledPolicy =
    assertReadCurrent || assertScheduledWriteCurrent
      ? params.authorization?.scheduled?.policy
      : undefined;
  const assertAdmissionCurrent =
    assertTurnCurrent || assertActionCurrent || assertDeliveryCurrent
      ? () => {
          assertTurnCurrent?.();
          params.sessionMutationCommitGuard?.();
          assertActionCurrent?.();
          assertDeliveryCurrent?.();
        }
      : params.sessionMutationCommitGuard;
  const assertDirectAdapterHandoff = params.assertClientUploadAllowed
    ? () => {
        assertAdmissionCurrent?.();
        params.assertClientUploadAllowed?.();
      }
    : assertAdmissionCurrent;
  const beforeDeliveryAttempt = () =>
    isFencedProviderReadAction(params.request.action)
      ? undefined
      : params.authorization?.deliveryAttempt?.beforeAttempt();
  return {
    authorize(): boolean {
      try {
        assertAdmissionCurrent?.();
        return true;
      } catch (error) {
        if (error instanceof SessionMutationAuthorizationChangedError) {
          throw error;
        }
        return false;
      }
    },
    assertReadCurrent,
    assertScheduledWriteCurrent,
    beforeDeliveryAttempt,
    onPlatformSendDispatch: assertDirectAdapterHandoff
      ? async () => assertDirectAdapterHandoff()
      : undefined,
    routeAccountId:
      normalizeOptionalString(params.request.accountId) ??
      normalizeOptionalString(params.request.params.accountId) ??
      scheduledDiscordReadAccount(
        params.authorization?.scheduled,
        params.request.action,
        params.request.channel,
        params.request.params,
      ) ??
      (scheduledPolicy?.mode === "account" ? scheduledPolicy.ownerAccountId : undefined),
    assertDirectAdapterHandoff,
  };
}

export function resolveTrustedMessageActionToolContext(params: {
  client: Parameters<GatewayRequestHandlers["message.action"]>[0]["client"];
  request: {
    agentId?: string;
    sessionKey?: string;
    sessionId?: string;
  };
}):
  | ({
      ok: true;
      toolContext: InternalChannelThreadingToolContext | undefined;
      sessionId: string | undefined;
      sourceReplySessionKey: string | undefined;
      sourceReplyFinal: boolean | undefined;
      sourceReplyToolCallId: string | undefined;
      runtimeAgentId: string | undefined;
      messageActionAuthorization?: MessageActionAuthorization;
      messageActionConfig?: OpenClawConfig;
    } & ReturnType<typeof selectMessageActionRequesterIdentity>)
  | { ok: false; error: ReturnType<typeof errorShape> } {
  // Current-turn metadata can relax channel read policy. It must come from the
  // signed host-issued turn context, never from message.action request fields.
  const identity = params.client?.internal?.agentRuntimeIdentity;
  const messageActionContext = identity?.messageActionContext;
  if (!identity || !messageActionContext) {
    return {
      ok: true,
      toolContext: undefined,
      ...selectMessageActionRequesterIdentity(undefined),
      sessionId: undefined,
      sourceReplySessionKey: undefined,
      sourceReplyFinal: undefined,
      sourceReplyToolCallId: undefined,
      runtimeAgentId: undefined,
    };
  }
  if (Date.now() >= messageActionContext.expiresAtMs) {
    return {
      ok: false,
      error: errorShape(
        ErrorCodes.INVALID_REQUEST,
        "message.action agent runtime context has expired",
      ),
    };
  }
  const requestSessionKey = normalizeSessionKeyPreservingOpaquePeerIds(params.request.sessionKey);
  const identitySessionKey = normalizeSessionKeyPreservingOpaquePeerIds(identity.sessionKey);
  const identityAgentId = normalizeAgentId(identity.agentId);
  const requestAgentId = normalizeOptionalString(params.request.agentId);
  const sessionAgentId = parseAgentSessionKey(requestSessionKey)?.agentId;
  const requestSessionId = normalizeOptionalString(params.request.sessionId);
  const sourceReplySessionKey =
    normalizeSessionKeyPreservingOpaquePeerIds(messageActionContext.sourceReplySessionKey) ||
    undefined;
  const sourceReplySessionAgentId = parseAgentSessionKey(sourceReplySessionKey)?.agentId;
  if (
    !requestSessionKey ||
    requestSessionKey !== identitySessionKey ||
    (requestAgentId && normalizeAgentId(requestAgentId) !== identityAgentId) ||
    (sessionAgentId && normalizeAgentId(sessionAgentId) !== identityAgentId) ||
    (messageActionContext.sessionId && requestSessionId !== messageActionContext.sessionId) ||
    (sourceReplySessionKey &&
      sourceReplySessionAgentId &&
      normalizeAgentId(sourceReplySessionAgentId) !== identityAgentId)
  ) {
    return {
      ok: false,
      error: errorShape(
        ErrorCodes.INVALID_REQUEST,
        "message.action agent runtime identity does not match the requested session",
      ),
    };
  }
  const messageActionAuthorization = resolveAgentRuntimeMessageActionAuthorization(params.client);
  return {
    ok: true,
    toolContext: messageActionContext.toolContext,
    ...selectMessageActionRequesterIdentity(messageActionContext),
    sessionId: messageActionContext.sessionId,
    sourceReplySessionKey,
    sourceReplyFinal: messageActionContext.sourceReplyFinal,
    sourceReplyToolCallId: messageActionContext.sourceReplyToolCallId,
    runtimeAgentId: identityAgentId,
    messageActionAuthorization,
    messageActionConfig: messageActionAuthorization?.scheduled
      ? readMessageActionInvocationConfig(messageActionContext.turnCapability)
      : undefined,
  };
}

/**
 * Resolves policy-scoped outbound media roots for Gateway `message.action` sends, expanding for
 * concrete local attachment sources when agent filesystem policy permits, without delegating a
 * host `readFile` callback across the RPC boundary.
 */
export async function resolveGatewayMessageActionMediaAccess(params: {
  cfg: OpenClawConfig;
  action: MessageActionParams["action"];
  actionParams: Record<string, unknown>;
  channel: string;
  accountId?: string | null;
  sessionKey?: string;
  sessionId?: string;
  agentId?: string;
  requesterAccountId?: string | null;
  requesterSenderId?: string | null;
  requesterSenderName?: string | null;
  requesterSenderUsername?: string | null;
  requesterSenderE164?: string | null;
  senderIsOwner: boolean;
}) {
  const extraActionMediaSourceParamKeys = await resolveExtraActionMediaSourceParamKeysAsync({
    cfg: params.cfg,
    action: params.action as never,
    args: params.actionParams,
    channel: params.channel,
    accountId: params.accountId,
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    agentId: params.agentId,
    requesterSenderId: params.requesterSenderId,
    senderIsOwner: params.senderIsOwner,
  });
  const mediaSources = collectActionMediaSourceHints(
    params.actionParams,
    extraActionMediaSourceParamKeys,
    { structuredAttachments: params.action === "send" ? "all" : "selected" },
  );
  const resolvedMediaAccess = resolveAgentScopedOutboundMediaAccess({
    cfg: params.cfg,
    agentId: params.agentId,
    mediaSources,
    sessionKey: params.sessionKey,
    messageProvider: params.sessionKey ? undefined : params.channel,
    accountId: params.sessionKey
      ? (params.requesterAccountId ?? params.accountId)
      : params.accountId,
    requesterSenderId: params.requesterSenderId,
    requesterSenderName: params.requesterSenderName,
    requesterSenderUsername: params.requesterSenderUsername,
    requesterSenderE164: params.requesterSenderE164,
  });
  // Gateway actions receive policy-scoped roots/workspace only; the originating
  // agent turn never delegates its host reader over RPC.
  const mediaAccess = {
    localRoots: resolvedMediaAccess.localRoots,
    ...(resolvedMediaAccess.workspaceDir ? { workspaceDir: resolvedMediaAccess.workspaceDir } : {}),
    ...(resolvedMediaAccess.blockedHostnames
      ? { blockedHostnames: resolvedMediaAccess.blockedHostnames }
      : {}),
  };
  return { resolvedMediaAccess, mediaAccess };
}
