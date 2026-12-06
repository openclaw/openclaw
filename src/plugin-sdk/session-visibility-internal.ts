/** Core-private spawned-session ownership lookup; not a published plugin SDK subpath. */
import { redactIdentifier } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "../../packages/normalization-core/src/string-coerce.js";
import { normalizeTrimmedStringList } from "../../packages/normalization-core/src/string-normalization.js";
import { isMainGitContributorScope } from "../config/sessions/session-entry-provenance.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  GatewayCredentialsRequiredError,
  GatewayExplicitAuthRequiredError,
  isGatewayTransportError,
  type callGateway as defaultCallGateway,
} from "../gateway/call.js";
import { GatewayClientRequestError } from "../gateway/client.js";
import { GatewaySecretRefUnavailableError } from "../gateway/credentials.js";
import { operatorRefusalText } from "../gateway/operator-refusal.js";
import { formatErrorMessage } from "../infra/errors.js";
import { logWarn } from "../logger.js";
import { normalizeOptionalAccountId } from "../routing/account-id.js";
import {
  isAcpSessionKey,
  isIncognitoSessionKey,
  isSubagentSessionKey,
  parseAgentSessionKey,
  type ParsedAgentSessionKey,
  resolveAgentIdFromSessionKey,
} from "../routing/session-key.js";
import { deriveSessionChatTypeFromKey } from "../sessions/session-chat-type-shared.js";
import {
  normalizeSessionPeerId,
  parseSessionDeliveryRoute,
} from "../sessions/session-key-utils.js";

type GatewayCaller = typeof defaultCallGateway;

/** Trusted stored transport scope; never derive this from model-supplied addresses. */
export type SessionChannelScope = {
  provider: string;
  accountId: string;
  to: string;
  kind: "channel" | "group";
  space?: string;
};
type SessionChannelDestination = Pick<SessionChannelScope, "provider" | "to" | "kind">;

function channelScopeDestinationCandidates(scope: SessionChannelDestination): string[] {
  return [
    scope.to,
    scope.to.toLowerCase().startsWith(scope.provider + ":")
      ? scope.to.slice(scope.provider.length + 1)
      : scope.to,
    scope.to.toLowerCase().startsWith(scope.kind + ":")
      ? scope.to.slice(scope.kind.length + 1)
      : scope.to,
  ];
}

function channelScopeDestinationsMatch(
  left: SessionChannelDestination,
  right: SessionChannelDestination,
): boolean {
  if (left.provider !== right.provider || left.kind !== right.kind) {
    return false;
  }
  const rightPeerIds = new Set(channelScopeDestinationCandidates(right));
  return channelScopeDestinationCandidates(left).some((candidate) => rightPeerIds.has(candidate));
}

/** Read channel identity from a host-projected row, not the opaque peer in its key. */
export function resolveSessionChannelScope(value: unknown): SessionChannelScope | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const row = value;
  const route = parseSessionDeliveryRoute(typeof row.key === "string" ? row.key : undefined);
  if (!route || (route.peerKind !== "channel" && route.peerKind !== "group")) {
    return undefined;
  }
  const origin = isRecord(row.origin) ? row.origin : undefined;
  const delivery = isRecord(row.deliveryContext) ? row.deliveryContext : undefined;
  const provider = normalizeLowercaseStringOrEmpty(delivery?.channel);
  const accountId = normalizeOptionalAccountId(
    typeof delivery?.accountId === "string" ? delivery.accountId : undefined,
  );
  const to = normalizeOptionalString(delivery?.to);
  const kind = row.chatType ?? origin?.chatType;
  const space = normalizeOptionalString(row.space);
  if (
    !provider ||
    provider !== route.channel ||
    !accountId ||
    !to ||
    (kind !== "channel" && kind !== "group") ||
    kind !== route.peerKind ||
    !space ||
    (origin?.chatType !== undefined && origin.chatType !== kind) ||
    (origin?.provider !== undefined &&
      normalizeLowercaseStringOrEmpty(origin.provider) !== provider) ||
    (origin?.accountId !== undefined &&
      normalizeOptionalAccountId(
        typeof origin.accountId === "string" ? origin.accountId : undefined,
      ) !== accountId)
  ) {
    return undefined;
  }
  const scope: SessionChannelScope = { provider, accountId, to, kind, space };
  const originTo = normalizeOptionalString(origin?.to);
  if (
    origin?.to !== undefined &&
    (!originTo || !channelScopeDestinationsMatch(scope, { ...scope, to: originTo }))
  ) {
    return undefined;
  }
  return scope;
}

function channelScopeMatchesSessionKey(
  scope: SessionChannelScope | undefined,
  key: string,
): boolean {
  const route = parseSessionDeliveryRoute(key);
  const destinationCandidates = scope ? channelScopeDestinationCandidates(scope) : [];
  return Boolean(
    scope &&
    route &&
    (route.peerKind === "channel" || route.peerKind === "group") &&
    route.channel === scope.provider &&
    route.peerKind === scope.kind &&
    destinationCandidates.some(
      (candidate) =>
        normalizeSessionPeerId({
          channel: route.channel,
          peerKind: route.peerKind,
          peerId: candidate,
        }) ===
        normalizeSessionPeerId({
          channel: route.channel,
          peerKind: route.peerKind,
          peerId: route.peerId,
        }),
    ),
  );
}

export function sameChannelScope(left?: SessionChannelScope, right?: SessionChannelScope): boolean {
  return Boolean(
    left?.provider &&
    left.accountId &&
    left.space &&
    left.to &&
    (left.kind === "channel" || left.kind === "group") &&
    right &&
    left.provider === right.provider &&
    left.accountId === right.accountId &&
    channelScopeDestinationsMatch(left, right) &&
    left.kind === right.kind &&
    right.space &&
    left.space === right.space,
  );
}

export type LookupFailureKind = "transient" | "credentials" | "unknown";

export type SessionVisibilityDecisionAction = "history" | "send" | "list" | "status";
export type SessionVisibilityDecisionPresentationAction =
  | SessionVisibilityDecisionAction
  | "search";
export type SessionVisibilityDecisionMode = "self" | "tree" | "channel" | "agent" | "all";
export type SessionVisibilityDecisionPolicy = {
  enabled: boolean;
  isAllowed: (requesterAgentId: string, targetAgentId: string) => boolean;
  /** Undefined inherits visibility; true/false is an explicit outbound-only decision. */
  resolveSendAccess?: (requesterAgentId: string, targetAgentId: string) => boolean | undefined;
};
export type SessionVisibilityDecisionRow = {
  key: string;
  channelScope?: SessionChannelScope;
  agentId?: string;
  ownerSessionKey?: string;
  spawnedBy?: string;
  parentSessionKey?: string;
  /** Canonical Gateway relationship projection; raw display lineage is not a fallback when present. */
  childOwnerSessionKeys?: readonly string[];
  /** Gateway sharing decision that the authenticated requester created this row. */
  requesterCreated?: boolean;
  /** Group and channel rows collect many senders; creator reads never admit them. */
  chatType?: string;
};
/**
 * Sandbox reads of the authenticated requester's own sessions. Set only when the sandbox
 * clamps visibility to the spawn tree; `visibility` is the configured, unclamped mode.
 */
export type SessionCreatorReads = {
  visibility: SessionVisibilityDecisionMode;
  /** Only the requester reads the current session, so its transcript may hold their sessions. */
  privateAudience: boolean;
  /** Locates the multi-sender hubs: the agent main row and, under `session.scope=global`, `global`. */
  config: OpenClawConfig;
};
export type SessionVisibilityDenialReason =
  | "agent_to_agent_disabled"
  | "agent_to_agent_not_allowed"
  | "agent_to_agent_send_not_allowed"
  | "channel_retrieval_only"
  | "channel_visibility_restricted"
  | "cross_agent_visibility_restricted"
  | "creator_read_shared_audience"
  | "incognito_session"
  | "invocation_agent_scope_restricted"
  | "session_ownership_lookup_failed_credentials"
  | "session_ownership_lookup_failed_transient"
  | "session_ownership_lookup_failed_unknown"
  | "self_visibility_restricted"
  | "target_agent_ownership_unavailable"
  | "tree_visibility_restricted"
  | "watch_visibility_required";
type SessionVisibilityDenied = {
  allowed: false;
  status: "forbidden";
  reasonCode: SessionVisibilityDenialReason;
  policyRefs: string[];
  contextFieldsUsed: string[];
  missingEvidence: string[];
};
export type SessionVisibilityDecision =
  | { allowed: true; expectedSessionId?: string }
  | SessionVisibilityDenied;

type SessionVisibilityDecisionParams = {
  action: SessionVisibilityDecisionAction;
  defaultAgentId?: string;
  requesterAgentId?: string;
  requesterSessionKey: string;
  requesterChannelScope?: SessionChannelScope;
  mainSessionKey?: string;
  explicitTargetAgentOwnership?: boolean;
  sessionReadAgentOnly?: boolean;
  watch?: boolean;
  visibility: SessionVisibilityDecisionMode;
  a2aPolicy: SessionVisibilityDecisionPolicy;
  creatorReads?: SessionCreatorReads;
};

function denied(
  reasonCode: SessionVisibilityDenialReason,
  policyRefs: string[],
  contextFieldsUsed: string[],
  missingEvidence: string[] = [],
): SessionVisibilityDenied {
  return {
    allowed: false,
    status: "forbidden",
    reasonCode,
    policyRefs,
    contextFieldsUsed,
    missingEvidence,
  };
}

export function resolveIncognitoSessionAccessDecision(
  targetSessionKey: string,
): SessionVisibilityDecision | undefined {
  return isIncognitoSessionKey(targetSessionKey)
    ? denied("incognito_session", ["sessions.incognito"], ["targetSessionKey"])
    : undefined;
}

/** Draft sessions outside group and channel chats have no reader but their creator. */
export function isPrivateSessionAudience(session: {
  visibility?: string;
  chatType?: string;
}): boolean {
  return (
    session.visibility === "draft" && session.chatType !== "group" && session.chatType !== "channel"
  );
}

function rowOwnedByRequester(
  row: SessionVisibilityDecisionRow,
  requesterSessionKey: string,
): boolean {
  if (row.childOwnerSessionKeys !== undefined) {
    return row.childOwnerSessionKeys.includes(requesterSessionKey);
  }
  return (
    row.ownerSessionKey === requesterSessionKey ||
    row.spawnedBy === requesterSessionKey ||
    row.parentSessionKey === requesterSessionKey
  );
}

const nativeChildKeyRest = /^\s*(?:acp|subagent):/i;
// The core row owner lends parsed key facts. SDK callers supply only the row.
type CheckSessionVisibility = (
  row: SessionVisibilityDecisionRow,
  parsedKey?: ParsedAgentSessionKey | null,
) => SessionVisibilityDecision;

/** Core-private policy owner; public SDK wrappers only render this decision. */
export function createSessionVisibilityDecisionChecker(params: SessionVisibilityDecisionParams): {
  check: CheckSessionVisibility;
} {
  const checkRow = createRowCheck(params).check;
  const creator =
    params.creatorReads && params.visibility !== "channel" && params.action !== "send"
      ? {
          ...params.creatorReads,
          check: createRowCheck({ ...params, visibility: params.creatorReads.visibility }).check,
        }
      : undefined;
  return {
    check: (row, parsedKey) => {
      const decision = checkRow(row, parsedKey);
      if (decision.allowed || !creator || !row.requesterCreated) {
        return decision;
      }
      const parsed = parsedKey === undefined ? parseAgentSessionKey(row.key) : parsedKey;
      const chatType =
        row.chatType ?? deriveSessionChatTypeFromKey(row.key, undefined, parsed?.rest ?? null);
      // Creator reads admit a session the requester created, except multi-sender hubs: the agent
      // main row, `global` under session.scope=global, and group or channel chats.
      if (
        chatType === "group" ||
        chatType === "channel" ||
        isMainGitContributorScope({
          agentId: parsed?.agentId ?? "",
          config: creator.config,
          sessionKey: row.key,
        })
      ) {
        return decision;
      }
      // A creator read copies the session into this transcript; every reader here must be the creator.
      const created = creator.check(row, parsed);
      return created.allowed && !creator.privateAudience
        ? denied(
            "creator_read_shared_audience",
            ["sessions.visibility"],
            ["requesterSessionKey", "targetSessionKey", "requesterCreated"],
          )
        : created;
    },
  };
}

function createRowCheck(params: SessionVisibilityDecisionParams): {
  check: CheckSessionVisibility;
} {
  const requesterAgentId =
    normalizeLowercaseStringOrEmpty(params.requesterAgentId) ||
    resolveAgentIdFromSessionKey(params.requesterSessionKey, params.defaultAgentId);
  return {
    check: (row, parsedKey) => {
      const targetSessionKey = row.key;
      const incognito = resolveIncognitoSessionAccessDecision(targetSessionKey);
      if (incognito) {
        return incognito;
      }
      const isRequesterSession =
        targetSessionKey === params.requesterSessionKey || targetSessionKey === "current";
      let targetAgentId = normalizeLowercaseStringOrEmpty(row.agentId);
      if (
        !targetAgentId &&
        (targetSessionKey === "current" ||
          (targetSessionKey === params.requesterSessionKey && !params.defaultAgentId?.trim()))
      ) {
        targetAgentId = requesterAgentId;
      }
      if (!targetAgentId) {
        try {
          targetAgentId = resolveAgentIdFromSessionKey(targetSessionKey, params.defaultAgentId);
        } catch {
          return denied(
            "target_agent_ownership_unavailable",
            ["session.owner"],
            ["requesterSessionKey", "targetSessionKey"],
            ["session.owner"],
          );
        }
      }
      const isCrossAgent = targetAgentId !== requesterAgentId;
      if (params.sessionReadAgentOnly && isCrossAgent) {
        return denied(
          "invocation_agent_scope_restricted",
          ["runtime.sessionReadAgentOnly"],
          ["requesterAgentId", "targetAgentId"],
        );
      }
      // Channel scope is a ceiling: lineage, main-session aliases and A2A
      // permissions must not widen a request into another customer's channel.
      if (params.visibility === "channel" && !isRequesterSession) {
        if (
          isCrossAgent ||
          !channelScopeMatchesSessionKey(
            params.requesterChannelScope,
            params.requesterSessionKey,
          ) ||
          !channelScopeMatchesSessionKey(row.channelScope, targetSessionKey) ||
          !sameChannelScope(params.requesterChannelScope, row.channelScope)
        ) {
          return denied(
            "channel_visibility_restricted",
            ["tools.sessions.visibility"],
            ["requesterAgentId", "targetAgentId", "requesterChannelScope", "targetChannelScope"],
          );
        }
        if (params.action === "send" || params.action === "status") {
          return denied(
            "channel_retrieval_only",
            ["tools.sessions.visibility"],
            ["action", "requesterSessionKey", "targetSessionKey"],
            [params.action],
          );
        }
        return { allowed: true };
      }
      const isRequesterOwned =
        rowOwnedByRequester(row, params.requesterSessionKey) ||
        (params.visibility === "tree" &&
          targetAgentId === requesterAgentId &&
          params.requesterSessionKey === params.mainSessionKey);
      // Native child lineage can authorize a cross-agent backend without
      // weakening ordinary cross-agent session policy.
      if (
        !isRequesterSession &&
        isRequesterOwned &&
        (!isCrossAgent ||
          (parsedKey === undefined
            ? isAcpSessionKey(targetSessionKey) || isSubagentSessionKey(targetSessionKey)
            : nativeChildKeyRest.test(parsedKey?.rest ?? targetSessionKey))) &&
        (params.visibility === "tree" || params.visibility === "all")
      ) {
        return { allowed: true };
      }
      if (isCrossAgent) {
        const a2aDenial = !params.a2aPolicy.enabled
          ? denied(
              "agent_to_agent_disabled",
              ["tools.agentToAgent.enabled"],
              ["requesterAgentId", "targetAgentId"],
            )
          : !params.a2aPolicy.isAllowed(requesterAgentId, targetAgentId)
            ? denied(
                "agent_to_agent_not_allowed",
                ["tools.agentToAgent.allow"],
                ["requesterAgentId", "targetAgentId"],
              )
            : undefined;
        // Status historically reports the explicit fixed-store owner's A2A
        // gate before generic visibility; retain that operator contract here.
        if (params.action === "status" && params.explicitTargetAgentOwnership && a2aDenial) {
          return a2aDenial;
        }
        const sendAccess =
          params.action === "send"
            ? params.a2aPolicy.resolveSendAccess?.(requesterAgentId, targetAgentId)
            : undefined;
        if (sendAccess === false) {
          return denied(
            "agent_to_agent_send_not_allowed",
            [`agents.entries.${requesterAgentId}.tools.agentToAgent.send`],
            ["requesterAgentId", "targetAgentId"],
          );
        }
        // A send edge grants its reply, never observation of unrelated future turns.
        if (params.visibility !== "all" && (sendAccess !== true || params.watch)) {
          return denied(
            sendAccess === true ? "watch_visibility_required" : "cross_agent_visibility_restricted",
            ["tools.sessions.visibility"],
            ["requesterAgentId", "targetAgentId", "visibility"],
          );
        }
        if (a2aDenial) {
          return a2aDenial;
        }
        return { allowed: true };
      }
      if (params.visibility === "self" && !isRequesterSession) {
        return denied(
          "self_visibility_restricted",
          ["tools.sessions.visibility"],
          ["requesterSessionKey", "targetSessionKey", "visibility"],
        );
      }
      if (params.visibility === "tree" && !isRequesterSession && !isRequesterOwned) {
        return denied(
          "tree_visibility_restricted",
          ["tools.sessions.visibility"],
          ["requesterSessionKey", "targetSessionKey", "requesterOwned", "visibility"],
        );
      }
      return { allowed: true };
    },
  };
}

export function sessionOwnershipLookupDenied(kind: LookupFailureKind): SessionVisibilityDenied {
  return denied(
    `session_ownership_lookup_failed_${kind}`,
    ["tools.sessions.visibility"],
    ["requesterSessionKey", "targetSessionKey"],
    ["session.owner"],
  );
}

function actionPrefix(action: SessionVisibilityDecisionPresentationAction): string {
  return `Session ${action}`;
}

/** Creator-scoped reads withheld because this transcript has readers besides the creator. */
export function renderCreatorReadAudienceRefusal(
  action: SessionVisibilityDecisionPresentationAction,
  targetSessionKey?: string,
): string {
  return operatorRefusalText(
    "creator-read-shared-audience",
    targetSessionKey ? `read ${targetSessionKey} here` : `${action} your other sessions here`,
  );
}

/** Preserve the established public/tool prose without making prose the policy fact. */
export function renderSessionVisibilityDenial(
  denial: Extract<SessionVisibilityDecision, { allowed: false }>,
  params: {
    action: SessionVisibilityDecisionPresentationAction;
    targetSessionKey?: string;
  },
): string {
  switch (denial.reasonCode) {
    case "incognito_session":
      return `Session not visible from session tools${params.targetSessionKey ? `: ${params.targetSessionKey}` : ""}`;
    case "target_agent_ownership_unavailable":
      return `${actionPrefix(params.action)} denied because target agent ownership is unavailable.`;
    case "invocation_agent_scope_restricted":
      return "This run can read only its own agent's sessions.";
    case "creator_read_shared_audience":
      return renderCreatorReadAudienceRefusal(params.action, params.targetSessionKey);
    case "cross_agent_visibility_restricted":
      if (params.action === "send") {
        return "Session send visibility is restricted. Configure agents.entries.<id>.tools.agentToAgent.send for explicit send-only destinations, or tools.sessions.visibility=all for shared access. Global agent-to-agent and sandbox limits still apply.";
      }
      return `${actionPrefix(params.action)} visibility is restricted. Set tools.sessions.visibility=all to allow cross-agent access; use tools.agentToAgent to restrict permitted agent pairs.`;
    case "agent_to_agent_disabled":
      if (params.action === "send") {
        return "Agent-to-agent messaging is disabled. Set tools.agentToAgent.enabled=true to allow cross-agent sends.";
      }
      if (params.action === "list") {
        return "Agent-to-agent listing is disabled. Set tools.agentToAgent.enabled=true to allow cross-agent visibility.";
      }
      return `Agent-to-agent ${params.action} is disabled. Set tools.agentToAgent.enabled=true to allow cross-agent access.`;
    case "agent_to_agent_send_not_allowed":
      return "Agent-to-agent messaging denied by the requester agent tools.agentToAgent.send allowlist. Ask the operator to add this destination if intended.";
    case "agent_to_agent_not_allowed":
      return `Agent-to-agent ${params.action === "send" ? "messaging" : params.action === "list" ? "listing" : params.action} denied by tools.agentToAgent.allow.`;
    case "watch_visibility_required":
      return "watch:true requires session status visibility, not only send access. Omit watch to send without subscribing to future session changes.";
    case "channel_retrieval_only":
      return "Channel visibility authorizes cross-session retrieval, not sibling sends or status changes.";
    case "channel_visibility_restricted":
      return `${actionPrefix(params.action)} visibility is restricted to the current session and verified same-agent channel (tools.sessions.visibility=channel).`;
    case "self_visibility_restricted":
      return `${actionPrefix(params.action)} visibility is restricted to the current session (tools.sessions.visibility=self).`;
    case "tree_visibility_restricted":
      return `${actionPrefix(params.action)} visibility is restricted to the current session tree (tools.sessions.visibility=tree).`;
    case "session_ownership_lookup_failed_transient":
      return lookupFailedDenialMessage(params.action, "transient");
    case "session_ownership_lookup_failed_credentials":
      return lookupFailedDenialMessage(params.action, "credentials");
    case "session_ownership_lookup_failed_unknown":
      return lookupFailedDenialMessage(params.action, "unknown");
    default:
      throw new Error("unsupported session visibility denial");
  }
}

export function classifyLookupFailure(error: unknown): LookupFailureKind {
  if (error instanceof GatewayClientRequestError && error.retryable) {
    return "transient";
  }
  if (
    isGatewayTransportError(error) &&
    (error.kind === "timeout" || error.code === 1006 || error.code === 1013)
  ) {
    return "transient";
  }
  if (
    error instanceof GatewayCredentialsRequiredError ||
    error instanceof GatewayExplicitAuthRequiredError ||
    error instanceof GatewaySecretRefUnavailableError
  ) {
    return "credentials";
  }
  return "unknown";
}

function lookupFailureGuidance(kind: LookupFailureKind): string {
  return kind === "transient"
    ? "retry once, then ask the operator to inspect OpenClaw logs"
    : kind === "credentials"
      ? "ask the operator to check gateway configuration and credentials"
      : "ask the operator to inspect OpenClaw logs";
}

export function lookupFailedDenialSuffix(kind: LookupFailureKind): string {
  return `spawned-session ownership lookup failed${kind === "transient" ? " (transient)" : ""}; ${lookupFailureGuidance(kind)}.`;
}

export function lookupFailedDenialMessage(
  action: "history" | "send" | "status" | "list" | "search",
  kind: LookupFailureKind,
): string {
  return `${actionPrefix(action)} denied because ${lookupFailedDenialSuffix(kind)}`;
}

export function lookupFailedOperationMessage(
  action: "history" | "send" | "status" | "list" | "search",
  kind: LookupFailureKind,
): string {
  return `${actionPrefix(action)} failed because session lookup failed${kind === "transient" ? " (transient)" : ""}; ${lookupFailureGuidance(kind)}.`;
}

export type SessionOwnershipLookupFailure = {
  kind: LookupFailureKind;
  diagnostic: string;
};

export function sessionOwnershipLookupFailure(error: unknown): SessionOwnershipLookupFailure {
  return {
    kind: classifyLookupFailure(error),
    diagnostic: formatErrorMessage(error),
  };
}

export function logSessionOwnershipLookupFailure(params: {
  requesterSessionKey: string;
  failure: SessionOwnershipLookupFailure;
}): void {
  logWarn(
    `session-visibility: spawned-session ownership lookup failed for requester=${redactIdentifier(params.requesterSessionKey)}: ${params.failure.diagnostic}`,
  );
}

/** List sessions spawned by the requester through the gateway session list method. */
export async function listSpawnedSessionKeysWithResult(params: {
  requesterSessionKey: string;
  limit?: number;
  callGateway?: GatewayCaller;
}): Promise<Result<Set<string>, SessionOwnershipLookupFailure>> {
  const limit =
    typeof params.limit === "number" && Number.isFinite(params.limit)
      ? Math.max(1, Math.floor(params.limit))
      : undefined;
  try {
    const callGateway =
      params.callGateway ??
      (await import("../agents/tools/in-process-gateway.js")).bindAgentToolGatewayRequest({
        hostedOnly: true,
      });
    const list = await callGateway<{
      sessions: Array<{ key?: unknown }>;
    }>({
      method: "sessions.list",
      params: {
        includeGlobal: false,
        includeUnknown: false,
        ...(limit !== undefined ? { limit } : {}),
        spawnedBy: params.requesterSessionKey,
      },
    });
    if (!Array.isArray(list?.sessions)) {
      return err({
        kind: "unknown",
        diagnostic: "gateway sessions.list returned an invalid response",
      });
    }
    const keys = normalizeTrimmedStringList(list.sessions.map((entry) => entry?.key));
    return ok(new Set(keys));
  } catch (error) {
    return err(sessionOwnershipLookupFailure(error));
  }
}
