import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeUniqueTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import type { ErrorShape } from "../../packages/gateway-protocol/src/index.js";
import { tryResolveAmbientOwnerAgentId } from "../agents/agent-scope-config.js";
import { resolveRecordedRequester } from "../agents/subagents/registry/subagent-child-owner-match.js";
import { getLatestSubagentRunByChildSessionKeyFromRuns } from "../agents/subagents/registry/subagent-registry-queries.js";
import { isSameSubagentTask } from "../agents/subagents/registry/subagent-run-generation.js";
import { resolveCanonicalMainSessionKey } from "../config/sessions/main-session-key.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { DEFAULT_AGENT_ID } from "../routing/session-key.js";
import {
  getRpcSourceForGateway,
  getRpcSourceIdentity,
} from "../sessions/session-controller.rpc-sources.js";
import { isIncognitoSessionKey } from "../shared/incognito-session-key.js";
import { resolveSessionMethodScope } from "../shared/session-method-scopes-base.js";
import { resolveAuthorizedBoardViewTicketClaims } from "./board-view-ticket.js";
import type { operatorSessionCap } from "./operator-role-policy.js";
import { gatewayClientSessionCreator } from "./server-methods/gateway-client-identity.js";
import type { GatewayClient, GatewayRequestContext } from "./server-methods/types.js";
import { readSessionGroupCatalog } from "./session-group-catalog.js";
import {
  isApprovalSessionTargetMethod,
  sessionMutationTargetFields,
} from "./session-method-policy.js";
import {
  SessionMutationAuthorizationChangedError,
  type SessionMutationTarget,
} from "./session-mutation-authorization-error.js";
import {
  resolveChatSendSessionKey,
  resolveRequestedSessionAgentId,
} from "./session-request-agent.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import { canonicalizeSessionKeyForAgent } from "./session-store-key.js";
import { resolveUnifiedTalkSessionTarget } from "./talk/session-registry.js";

export type { SessionMutationTarget } from "./session-mutation-authorization-error.js";

function resolveChatSendAuthorizationTarget(
  cfg: OpenClawConfig,
  target: SessionMutationTarget,
): Result<SessionMutationTarget, ErrorShape> {
  const agent = resolveRequestedSessionAgentId(cfg, target.sessionKey, target.agentId);
  return agent.ok
    ? ok({
        ...target,
        agentId: agent.agentId,
        sessionKey: resolveChatSendSessionKey(cfg, target.sessionKey, agent.agentId),
      })
    : err(agent.error);
}

export function resolveSessionMutationGuardTarget<T extends SessionMutationTarget>(
  method: string,
  cfg: OpenClawConfig,
  targetRef: SessionMutationTarget,
  targets: readonly T[],
) {
  let target: SessionMutationTarget = {
    sessionKey: normalizeOptionalString(targetRef.sessionKey) ?? targetRef.sessionKey,
    agentId: normalizeOptionalString(targetRef.agentId),
  };
  if (method === "chat.send") {
    const normalized = resolveChatSendAuthorizationTarget(cfg, target);
    if (!normalized.ok) {
      throw new SessionMutationAuthorizationChangedError(normalized.error);
    }
    target = normalized.value;
  }
  return {
    target,
    expected: targets.find(
      (candidate) =>
        candidate.sessionKey === target.sessionKey && candidate.agentId === target.agentId,
    ),
  };
}

export function resolveChatSendAuthorizationParams(
  cfg: OpenClawConfig,
  params: unknown,
): Result<unknown, ErrorShape> {
  const record = asOptionalRecord(params);
  if (typeof record?.sessionKey !== "string") {
    return ok(params);
  }
  const target = resolveChatSendAuthorizationTarget(cfg, {
    sessionKey: record.sessionKey,
    agentId: normalizeOptionalString(record.agentId),
  });
  return target.ok
    ? ok({ ...record, sessionKey: target.value.sessionKey, agentId: target.value.agentId })
    : err(target.error);
}

export function resolveDirectSessionTargets(
  method: string,
  params: unknown,
): SessionMutationTarget[] {
  if (
    method === "sessions.create" ||
    method === "sessions.list" ||
    method === "chat.pendingInputs.own"
  ) {
    return [];
  }
  const record = asOptionalRecord(params);
  if (!record) {
    return [];
  }
  const candidates = [record.key, record.sessionKey];
  if (method.startsWith("sessions.") && Array.isArray(record.keys)) {
    candidates.push(...record.keys);
  }
  if (Array.isArray(record.sessionKeys)) {
    candidates.push(...record.sessionKeys);
  }
  const agentId = normalizeOptionalString(record.agentId);
  return candidates.flatMap((candidate): SessionMutationTarget[] =>
    typeof candidate === "string"
      ? [{ sessionKey: candidate, ...(agentId ? { agentId } : {}) }]
      : [],
  );
}

export function resolveDirectIncognitoTargets(
  method: string,
  params: unknown,
): SessionMutationTarget[] {
  return resolveDirectSessionTargets(method, params).filter((target) =>
    isIncognitoSessionKey(
      canonicalizeSessionKeyForAgent(target.agentId ?? DEFAULT_AGENT_ID, target.sessionKey),
    ),
  );
}

export function resolveProtectedSessionTargets(params: {
  client: GatewayClient | null;
  method: string;
  requestParams: unknown;
  adminBypass: boolean;
  talkTargets?: SessionMutationTarget[];
  sessionCap: () => ReturnType<typeof operatorSessionCap>;
}) {
  const directTargets =
    params.talkTargets ?? resolveDirectSessionTargets(params.method, params.requestParams);
  const hidesForeignSessions =
    !params.adminBypass &&
    directTargets.length > 0 &&
    Boolean(gatewayClientSessionCreator(params.client)) &&
    ["none", "invited"].includes(params.sessionCap() ?? "");
  const protectedTargets = hidesForeignSessions
    ? directTargets
    : (params.talkTargets?.filter((target) => isIncognitoSessionKey(target.sessionKey)) ??
      resolveDirectIncognitoTargets(params.method, params.requestParams));
  return { hidesForeignSessions, protectedTargets };
}

export function readSessionSharingStringParam(params: unknown, key: string): string | undefined {
  return normalizeOptionalString(asOptionalRecord(params)?.[key]);
}

function preparedGroupTargets(context: GatewayRequestContext) {
  const projection = getSessionRowProjection(context);
  if (!projection) {
    throw new Error("Session group membership is unavailable during Gateway startup");
  }
  return projection.sessionGroupTargets();
}

function resolveSessionGroupsPutMutationTargets(
  context: GatewayRequestContext,
  requestParams: unknown,
): SessionMutationTarget[] | undefined {
  const names =
    requestParams && typeof requestParams === "object" && "names" in requestParams
      ? requestParams.names
      : undefined;
  if (!Array.isArray(names)) {
    return undefined;
  }
  const requested = new Set(normalizeUniqueTrimmedStringList(names));
  const dropped = readSessionGroupCatalog()
    .groups.map((group) => group.name)
    .filter((name) => !requested.has(name));
  if (dropped.length === 0) {
    return [];
  }
  const byName = preparedGroupTargets(context);
  return dropped.flatMap((name) => byName.get(name) ?? []);
}

function resolveApprovalSessionTarget(
  method: string,
  params: unknown,
  context: GatewayRequestContext,
): SessionMutationTarget | undefined {
  const id = readSessionSharingStringParam(params, "id");
  if (!id) {
    return undefined;
  }
  const kind = readSessionSharingStringParam(params, "kind");
  const manager =
    method === "plugin.approval.resolve" || kind === "plugin"
      ? context.pluginApprovalManager
      : method === "approval.resolve" && kind === "system-agent"
        ? context.systemAgentApprovalManager
        : context.execApprovalManager;
  const resolvedId = manager?.lookupLocalApprovalId(id, { includeResolved: true });
  const recordId =
    resolvedId?.kind === "exact" || resolvedId?.kind === "prefix" ? resolvedId.id : id;
  const request = manager?.getLocalSnapshot(recordId)?.request;
  const sessionKey = readSessionSharingStringParam(request, "sessionKey");
  const agentId = readSessionSharingStringParam(request, "agentId");
  return sessionKey
    ? {
        sessionKey,
        ...(agentId ? { agentId } : {}),
      }
    : undefined;
}

export function resolveTalkSessionTargetInput(
  method: string,
  params: unknown,
  connId?: string,
):
  | { kind: "request"; sessionKey?: string }
  | ({ kind: "relay" } & NonNullable<ReturnType<typeof resolveUnifiedTalkSessionTarget>>)
  | undefined {
  if (
    method === "talk.session.steer" ||
    method === "talk.session.appendAudio" ||
    method === "talk.session.close"
  ) {
    const sessionId = readSessionSharingStringParam(params, "sessionId");
    const retained = sessionId ? resolveUnifiedTalkSessionTarget(sessionId, connId) : undefined;
    return retained ? { kind: "relay", ...retained } : undefined;
  }
  if (
    method !== "talk.client.create" &&
    method !== "talk.client.toolCall" &&
    method !== "talk.session.create" &&
    method !== "talk.dictation.recovery" &&
    method !== "talk.client.transcript" &&
    method !== "talk.client.close" &&
    method !== "talk.client.steer" &&
    method !== "talk.client.say"
  ) {
    return undefined;
  }
  const sessionKey = readSessionSharingStringParam(params, "sessionKey");
  if (sessionKey) {
    return { kind: "request", sessionKey };
  }
  if (method === "talk.client.create") {
    return { kind: "request" };
  }
  if (
    method === "talk.session.create" &&
    (readSessionSharingStringParam(params, "mode") ?? "realtime") === "realtime" &&
    readSessionSharingStringParam(params, "transport") !== "managed-room"
  ) {
    return { kind: "request" };
  }
  return undefined;
}

function resolveGlobalRecoveryParent(
  context: GatewayRequestContext,
  requestParams: unknown,
  childAgentId: string | undefined,
) {
  const input = asOptionalRecord(requestParams);
  const key = readSessionSharingStringParam(input, "key");
  const projection = getSessionRowProjection(context);
  if (
    !key ||
    !childAgentId ||
    context.getRuntimeConfig().session?.scope !== "global" ||
    !projection
  ) {
    return undefined;
  }
  const taskRunId =
    input?.action === "inspect" && input.operation
      ? readSessionSharingStringParam(input.target, "taskRunId")
      : undefined;
  const run = getLatestSubagentRunByChildSessionKeyFromRuns(
    projection.state.rowContext.subagentRunsByChildSessionKey.get(key) ?? [],
    key,
    taskRunId ? (candidate) => isSameSubagentTask(candidate, { runId: taskRunId }) : undefined,
    childAgentId,
  );
  return run?.requesterSessionKey === "global" && run.controllerSessionKey === "global"
    ? resolveRecordedRequester(run)
    : undefined;
}

export function resolveSessionMutationTargets(params: {
  method: string;
  participationRequired?: true;
  hasInvitedAccessCeiling?: boolean;
  sessionScope?: string;
  client?: GatewayClient | null;
  requestParams: unknown;
  context: GatewayRequestContext;
}): SessionMutationTarget[] | undefined {
  if (
    (params.method === "session.typing" || params.method === "session.suggestions.add") &&
    (params.participationRequired ||
      (params.sessionScope === "operator.sessions.write" && params.hasInvitedAccessCeiling))
  ) {
    const sessionKey = readSessionSharingStringParam(params.requestParams, "sessionKey");
    const agentId = readSessionSharingStringParam(params.requestParams, "agentId");
    return sessionKey ? [{ sessionKey, ...(agentId ? { agentId } : {}) }] : undefined;
  }
  if (params.method === "sessions.patchMany") {
    const targets =
      params.requestParams &&
      typeof params.requestParams === "object" &&
      "targets" in params.requestParams
        ? params.requestParams.targets
        : undefined;
    return Array.isArray(targets)
      ? targets.slice(0, 101).flatMap((target): SessionMutationTarget[] => {
          const sessionKey = readSessionSharingStringParam(target, "key");
          const agentId = readSessionSharingStringParam(target, "agentId");
          return sessionKey ? [{ sessionKey, ...(agentId ? { agentId } : {}) }] : [];
        })
      : undefined;
  }
  if (
    params.method === "sessions.groups.rename" ||
    params.method === "sessions.groups.delete" ||
    params.method === "sessions.groups.update"
  ) {
    const groupName = readSessionSharingStringParam(params.requestParams, "name");
    return groupName ? [...(preparedGroupTargets(params.context).get(groupName) ?? [])] : undefined;
  }
  if (params.method === "sessions.groups.put") {
    return resolveSessionGroupsPutMutationTargets(params.context, params.requestParams);
  }
  if (isApprovalSessionTargetMethod(params.method)) {
    const target = resolveApprovalSessionTarget(
      params.method,
      params.requestParams,
      params.context,
    );
    return target ? [target] : undefined;
  }
  const requestedAgentId = readSessionSharingStringParam(params.requestParams, "agentId");
  const directTargets: SessionMutationTarget[] = [];
  for (const field of sessionMutationTargetFields(params.method)) {
    const sessionKey = readSessionSharingStringParam(params.requestParams, field);
    if (!sessionKey) {
      continue;
    }
    if (
      params.method === "sessions.subagentRecovery" &&
      field === "parentKey" &&
      sessionKey === "global"
    ) {
      const agentId = resolveGlobalRecoveryParent(
        params.context,
        params.requestParams,
        requestedAgentId,
      );
      if (!agentId) {
        return undefined;
      }
      directTargets.push({ sessionKey, agentId });
      continue;
    }
    const parentUsesRequestedAgent =
      (field !== "parentSessionKey" &&
        field !== "parentKey" &&
        field !== "requesterSessionKey" &&
        field !== "sidebarParentKey") ||
      ["global", "unknown"].includes(sessionKey.toLowerCase());
    directTargets.push({
      sessionKey,
      ...(requestedAgentId && parentUsesRequestedAgent ? { agentId: requestedAgentId } : {}),
    });
  }
  if (directTargets.length) {
    return directTargets;
  }
  if (params.method === "wake") {
    const cfg = params.context.getRuntimeConfig();
    const agentId = tryResolveAmbientOwnerAgentId(
      cfg,
      requestedAgentId ?? params.client?.internal?.agentRuntimeIdentity?.agentId,
    );
    return agentId
      ? [
          {
            agentId,
            sessionKey: resolveCanonicalMainSessionKey({
              agentId,
              mainKey: cfg.session?.mainKey,
              sessionScope: cfg.session?.scope,
            }),
          },
        ]
      : undefined;
  }
  if (
    params.method === "board.event" ||
    params.method === "board.action" ||
    (params.method === "board.data.read" &&
      resolveSessionMethodScope(params.method, params.requestParams) === "operator.sessions.read")
  ) {
    const ticket = readSessionSharingStringParam(params.requestParams, "ticket");
    const claims = ticket
      ? resolveAuthorizedBoardViewTicketClaims(ticket, { gatewayContext: params.context })
      : undefined;
    if (!claims || (requestedAgentId && requestedAgentId !== claims.agentId)) {
      return undefined;
    }
    return [
      {
        sessionKey: claims.sessionKey,
        ...(claims.agentId ? { agentId: claims.agentId } : {}),
      },
    ];
  }
  if (params.method !== "sessions.abort") {
    return undefined;
  }
  const runId = asOptionalRecord(params.requestParams)?.runId;
  const run =
    typeof runId === "string"
      ? getRpcSourceForGateway(runId, params.context.resolveGatewayContext)
      : undefined;
  const identity = run ? getRpcSourceIdentity(run) : undefined;
  return identity
    ? [
        {
          sessionKey: identity.sessionKey,
          ...(identity.agentId ? { agentId: identity.agentId } : {}),
        },
      ]
    : undefined;
}
