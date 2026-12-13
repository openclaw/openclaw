import { randomUUID } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { recordExecutionDecisionWork } from "../../audit/execution-decision-work.js";
import { SESSION_LIFECYCLE_CHANGED_ERROR_REASON } from "../../config/sessions/lifecycle.js";
import { resolveCanonicalMainSessionKey } from "../../config/sessions/main-session-key.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isGatewayClientRequestError } from "../../gateway/call.js";
import {
  createSessionVisibilityDecisionChecker,
  logSessionOwnershipLookupFailure,
  renderSessionVisibilityDenial,
  sessionOwnershipLookupDenied,
  type SessionCreatorReads,
  type SessionVisibilityDecision,
  type SessionVisibilityDecisionPresentationAction,
  resolveSessionChannelScope,
  type SessionChannelScope,
} from "../../plugin-sdk/session-visibility-internal.js";
import {
  createAgentToAgentPolicy,
  createSessionVisibilityChecker,
  resolveEffectiveSessionToolsVisibility,
  resolveSandboxSessionToolsVisibility,
  type AgentToAgentPolicy,
  type SessionAccessAction,
  type SessionToolsVisibility,
  type SessionVisibilityRow,
} from "../../plugin-sdk/session-visibility.js";
import {
  isAcpSessionKey,
  isSubagentSessionKey,
  parseAgentSessionKey,
} from "../../routing/session-key.js";
import { resolveSessionAgentId } from "../agent-scope.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import {
  callAgentToolGatewayRequest,
  type AgentToolGatewayRequestCaller,
} from "./in-process-gateway.js";
import {
  lookupRequesterSessionOwnership,
  resolveInternalSessionKey,
  resolveMainSessionAlias,
} from "./sessions-resolution.js";

export {
  createAgentToAgentPolicy,
  createSessionVisibilityRowChecker,
  resolveEffectiveSessionToolsVisibility,
} from "../../plugin-sdk/session-visibility.js";

type SessionToolAccessDenied = Extract<SessionVisibilityDecision, { allowed: false }>;
type SessionToolActionOperation =
  | "archive"
  | "create"
  | "delete"
  | "fork"
  | "patch"
  | "reset"
  | "restore"
  | "send";
type SessionToolActionFact = "committed" | "conflict" | "no-op" | "scheduled";

type DescribedSessionVisibilityRow = SessionVisibilityRow & { sessionId?: string };

function readDescribedSessionVisibilityRow(value: unknown): DescribedSessionVisibilityRow | null {
  if (!isRecord(value)) {
    return null;
  }
  const key = normalizeOptionalString(value.key);
  if (!key) {
    return null;
  }
  return {
    key,
    agentId: normalizeOptionalString(value.agentId),
    ownerSessionKey: normalizeOptionalString(value.ownerSessionKey),
    spawnedBy: normalizeOptionalString(value.spawnedBy),
    parentSessionKey: normalizeOptionalString(value.parentSessionKey),
    childOwnerSessionKeys: Array.isArray(value.childOwnerSessionKeys)
      ? value.childOwnerSessionKeys.filter((owner): owner is string => typeof owner === "string")
      : undefined,
    sessionId: normalizeOptionalString(value.sessionId),
    channelScope: resolveSessionChannelScope(value),
    // The Gateway's sharing owner gives an identified, non-admin reader "owner" only for sessions they created.
    requesterCreated: value.sharingRole === "owner",
    chatType: normalizeOptionalString(value.chatType),
  };
}

/** Read only metadata from the exact, owner-qualified session; missing facts deny. */
async function readSessionToolChannelRow(params: {
  sessionKey: string;
  agentId: string;
  callGateway?: AgentToolGatewayRequestCaller;
}): Promise<DescribedSessionVisibilityRow | undefined> {
  try {
    const described = await (params.callGateway ?? callAgentToolGatewayRequest)<{
      session?: unknown;
    }>({
      method: "sessions.describe",
      params: { key: params.sessionKey, agentId: params.agentId },
    });
    const row = readDescribedSessionVisibilityRow(described?.session);
    if (row?.key === params.sessionKey && (!row.agentId || row.agentId === params.agentId)) {
      return row;
    }
  } catch {
    // Neither lookup failure nor an older Gateway may widen this boundary.
  }
  return undefined;
}

/** Prepare the requester's channel facts once before filtering an inventory. */
export async function resolveSessionToolChannelScope(params: {
  visibility: SessionToolsVisibility;
  sessionKey: string;
  agentId: string;
  callGateway?: AgentToolGatewayRequestCaller;
}): Promise<SessionChannelScope | undefined> {
  return params.visibility === "channel"
    ? (await readSessionToolChannelRow(params))?.channelScope
    : undefined;
}

/** Render operator guidance only when a tool presents a private access decision. */
export const formatSessionToolAccessDenial = renderSessionVisibilityDenial;

function recordAdmittedSessionDecision(params: {
  action: SessionVisibilityDecisionPresentationAction | SessionToolActionOperation;
  targetAgentId: string;
  targetSessionKey: string;
  outcome: "allowed" | "denied" | "not-applicable";
  reasonCode: string;
  coverageState: "attribution-only" | "enforced" | "unknown";
  policyRefs?: string[];
  contextFieldsUsed: string[];
  missingEvidence?: string[];
  owner: "session-access" | "session-action";
  decisionBoundary: "session-tool.access" | "session-tool.result";
}): boolean {
  const caller = getGatewayToolCallerIdentity();
  if (!caller?.executionIdentityToken || !caller.receiptAuthority) {
    return false;
  }
  try {
    caller.receiptAuthority();
  } catch {
    return false;
  }
  const representedProfileId = caller.personalToolIdentityScoped
    ? caller.personalToolSelection?.operatorAuthority?.profileId
    : caller.operatorAuthority?.profileId;
  const receiptId = `${params.owner}:${randomUUID()}`;
  return recordExecutionDecisionWork({
    workVersion: 1,
    token: caller.executionIdentityToken,
    receipt: {
      schemaVersion: 1,
      receiptId,
      occurredAt: Date.now(),
      action: { family: "session", operation: params.action },
      decision: { outcome: params.outcome, reasonCode: params.reasonCode },
      enforcement: {
        coverageState: params.coverageState,
        policyRefs: params.policyRefs ?? [],
        grantRefs: [],
        contextFieldsUsed: params.contextFieldsUsed,
      },
      source: {
        owner: params.owner,
        recordRef: receiptId,
        decisionBoundary: params.decisionBoundary,
      },
      missingEvidence: params.missingEvidence ?? [],
      remediation: [],
    },
    refs: {
      ...(representedProfileId
        ? {
            representedSubject: {
              state: "present" as const,
              kind: "person" as const,
              rawPrincipalRef: representedProfileId,
            },
          }
        : {}),
      target: {
        namespace: "session",
        value: JSON.stringify([params.targetAgentId, params.targetSessionKey]),
      },
    },
  });
}

/** Queue an owner-native model-mediated session result after its final await. */
export function recordSessionToolActionFact(params: {
  operation: SessionToolActionOperation;
  fact: SessionToolActionFact;
  targetAgentId: string;
  targetSessionKey: string;
}): boolean {
  const reasonCode = `session_${params.operation.replaceAll("-", "_")}_${params.fact.replaceAll("-", "_")}`;
  return recordAdmittedSessionDecision({
    action: params.operation,
    targetAgentId: params.targetAgentId,
    targetSessionKey: params.targetSessionKey,
    outcome:
      params.fact === "conflict"
        ? "denied"
        : params.fact === "no-op"
          ? "not-applicable"
          : "allowed",
    reasonCode,
    coverageState: "attribution-only",
    contextFieldsUsed: ["targetAgentId", "sessionActionResult"],
    owner: "session-action",
    decisionBoundary: "session-tool.result",
  });
}

/** Record owner-native lifecycle conflicts without classifying presentation text. */
export async function runSessionToolActionWithConflictReceipt<T>(params: {
  operation: "archive" | "delete" | "patch" | "reset" | "restore";
  targetAgentId: string;
  targetSessionKey: string;
  run: () => Promise<T>;
}): Promise<T> {
  try {
    return await params.run();
  } catch (error) {
    if (
      isGatewayClientRequestError(error) &&
      isRecord(error.details) &&
      error.details.reason === SESSION_LIFECYCLE_CHANGED_ERROR_REASON
    ) {
      recordSessionToolActionFact({
        operation: params.operation,
        fact: "conflict",
        targetAgentId: params.targetAgentId,
        targetSessionKey: params.targetSessionKey,
      });
    }
    throw error;
  }
}

/** Check one prepared target without re-listing the requester's spawned sessions. */
export async function resolveSessionToolAccess(params: {
  action: Exclude<SessionAccessAction, "list">;
  displayAction?: SessionAccessAction | "search";
  requesterAgentId: string;
  requesterSessionKey: string;
  sessionReadScopeKey?: string;
  sessionReadAgentOnly?: boolean;
  mainSessionKey?: string;
  authorizationTargetSessionKey?: string;
  targetAgentId: string;
  targetSessionKey: string;
  requesterOwned: boolean;
  visibility: SessionToolsVisibility;
  a2aPolicy: AgentToAgentPolicy;
  /** Set by `resolveSessionReadToolContext` for read actions only. */
  creatorReads?: SessionCreatorReads;
  readConfig?: () => OpenClawConfig;
  sandboxed?: boolean;
  callGateway?: AgentToolGatewayRequestCaller;
}): Promise<
  SessionVisibilityDecision & {
    assertCurrent?: () => void;
    revalidateCurrent?: () => Promise<void>;
    admissionIdentities?: string[];
    admittedRequesterSessionId?: string;
    basis?: "scoped-grant" | "parent-lineage" | "live-controller";
  }
> {
  const authorizationTargetSessionKey =
    params.authorizationTargetSessionKey ?? params.targetSessionKey;
  const deny = (denial: SessionToolAccessDenied) => {
    recordAdmittedSessionDecision({
      action: params.displayAction ?? params.action,
      targetAgentId: params.targetAgentId,
      targetSessionKey: authorizationTargetSessionKey,
      outcome: "denied",
      reasonCode: denial.reasonCode,
      coverageState: denial.missingEvidence.length > 0 ? "unknown" : "enforced",
      policyRefs: denial.policyRefs,
      contextFieldsUsed: denial.contextFieldsUsed,
      missingEvidence: denial.missingEvidence,
      owner: "session-access",
      decisionBoundary: "session-tool.access",
    });
    return denial;
  };
  if (
    params.sessionReadScopeKey ||
    (params.sessionReadAgentOnly && params.targetAgentId !== params.requesterAgentId)
  ) {
    // Invocation read caps are ceilings: a grant held by the observed session
    // must not widen the auxiliary reader beyond that selected session.
    const capped = createSessionVisibilityDecisionChecker({
      action: params.action,
      defaultAgentId: params.targetAgentId,
      requesterAgentId: params.requesterAgentId,
      requesterSessionKey: params.sessionReadScopeKey ?? params.requesterSessionKey,
      sessionReadAgentOnly: params.sessionReadAgentOnly,
      visibility: params.sessionReadScopeKey ? "self" : params.visibility,
      a2aPolicy: params.a2aPolicy,
    }).check({ key: authorizationTargetSessionKey, agentId: params.targetAgentId });
    if (!capped.allowed) {
      return deny(capped);
    }
  }
  if (params.visibility === "channel") {
    // Channel visibility is a ceiling, including host-scoped grants. Do not let
    // lineage or the main-session exception substitute for route ownership.
    const isCurrent = authorizationTargetSessionKey === params.requesterSessionKey;
    const readChannelRows = async () =>
      !isCurrent && params.requesterAgentId === params.targetAgentId
        ? await Promise.all([
            readSessionToolChannelRow({
              sessionKey: params.requesterSessionKey,
              agentId: params.requesterAgentId,
              callGateway: params.callGateway,
            }),
            readSessionToolChannelRow({
              sessionKey: params.targetSessionKey,
              agentId: params.targetAgentId,
              callGateway: params.callGateway,
            }),
          ])
        : [];
    const checkChannelRows = (
      requester: DescribedSessionVisibilityRow | undefined,
      target: DescribedSessionVisibilityRow | undefined,
    ) =>
      createSessionVisibilityDecisionChecker({
        action: params.action,
        defaultAgentId: params.targetAgentId,
        requesterAgentId: params.requesterAgentId,
        requesterSessionKey: params.requesterSessionKey,
        visibility: params.visibility,
        a2aPolicy: params.a2aPolicy,
        requesterChannelScope: requester?.channelScope,
      }).check({
        key: authorizationTargetSessionKey,
        agentId: params.targetAgentId,
        channelScope: target?.channelScope,
      });
    const [requester, target] = await readChannelRows();
    const decision = checkChannelRows(requester, target);
    if (!decision.allowed) {
      return deny(decision);
    }
    if (isCurrent) {
      return decision;
    }
    return {
      allowed: true,
      ...(target?.sessionId ? { expectedSessionId: target.sessionId } : {}),
      ...(requester?.sessionId ? { admittedRequesterSessionId: requester.sessionId } : {}),
      admissionIdentities: [params.requesterSessionKey, requester?.sessionId].filter(
        (identity): identity is string => Boolean(identity),
      ),
      revalidateCurrent: async () => {
        const [currentRequester, currentTarget] = await readChannelRows();
        const current = checkChannelRows(currentRequester, currentTarget);
        if (!current.allowed) {
          const denial = deny(current);
          throw new Error(
            formatSessionToolAccessDenial(denial, {
              action: params.displayAction ?? params.action,
              targetSessionKey: params.targetSessionKey,
            }),
          );
        }
        if (target?.sessionId && currentTarget?.sessionId !== target.sessionId) {
          throw new Error(`Session "${params.targetSessionKey}" changed after access was granted.`);
        }
      },
    };
  }
  const scoped = await createSessionVisibilityChecker.resolveScopedAccessAsync({
    action: params.action,
    requesterSessionKey: params.requesterSessionKey,
    // A bare key is not globally unique under explicit ownership. Callers
    // qualify cross-agent targets so a grant cannot cross store owners.
    targetSessionKey: authorizationTargetSessionKey,
  });
  if (scoped) {
    return { allowed: true, expectedSessionId: scoped.expectedSessionId, basis: "scoped-grant" };
  }
  const createChecker = () => {
    const cfg = params.readConfig?.();
    return createSessionVisibilityDecisionChecker({
      action: params.action,
      defaultAgentId: params.targetAgentId,
      requesterAgentId: params.requesterAgentId,
      requesterSessionKey: params.requesterSessionKey,
      mainSessionKey: cfg
        ? resolveSandboxedSessionToolContext({
            cfg,
            agentSessionKey: params.requesterSessionKey,
            requesterAgentId: params.requesterAgentId,
            sandboxed: params.sandboxed,
          }).mainSessionKey
        : params.mainSessionKey,
      explicitTargetAgentOwnership: !parseAgentSessionKey(authorizationTargetSessionKey),
      visibility: cfg
        ? resolveEffectiveSessionToolsVisibility({ cfg, sandboxed: params.sandboxed === true })
        : params.visibility,
      a2aPolicy: cfg
        ? createAgentToAgentPolicy(cfg, { sandboxed: params.sandboxed })
        : params.a2aPolicy,
      creatorReads: params.creatorReads,
    });
  };
  // The pre-check assumes the best case: a row the requester owns or created.
  // The described row below decides.
  const check = (requesterOwned: boolean, requesterCreated = false) =>
    createChecker().check({
      key: authorizationTargetSessionKey,
      agentId: params.targetAgentId,
      ...(requesterOwned ? { spawnedBy: params.requesterSessionKey } : {}),
      ...(requesterCreated ? { requesterCreated } : {}),
    });
  const finish = (requesterOwned: boolean) => {
    const decision = check(requesterOwned);
    if (!decision.allowed) {
      return deny(decision);
    }
    return {
      ...decision,
      ...(params.readConfig &&
      params.action === "send" &&
      params.requesterAgentId !== params.targetAgentId
        ? {
            assertCurrent: () => {
              const current = check(requesterOwned);
              if (!current.allowed) {
                deny(current);
                throw new Error(
                  formatSessionToolAccessDenial(current, {
                    action: "send",
                    targetSessionKey: params.targetSessionKey,
                  }),
                );
              }
            },
          }
        : {}),
    };
  };
  const initial = check(false);
  // Prepare child lineage even when today's broad policy allows the send: its
  // independent grant must survive an outbound-policy change before dispatch.
  const prepareLineage =
    params.readConfig &&
    params.action === "send" &&
    params.requesterAgentId !== params.targetAgentId &&
    (isAcpSessionKey(authorizationTargetSessionKey) ||
      isSubagentSessionKey(authorizationTargetSessionKey));
  if (initial.allowed && !prepareLineage) {
    return finish(false);
  }
  const requesterOwnedAccess = check(true, true);
  // Ownership or creator proof can only widen tree visibility; do not let an operational
  // lookup failure replace a deterministic self/A2A policy denial.
  if (
    !requesterOwnedAccess.allowed &&
    requesterOwnedAccess.reasonCode !== "creator_read_shared_audience"
  ) {
    return initial.allowed ? finish(false) : deny(initial);
  }
  if (authorizationTargetSessionKey === params.targetSessionKey) {
    try {
      const described = await (params.callGateway ?? callAgentToolGatewayRequest)<{
        session?: unknown;
      }>({
        method: "sessions.describe",
        params: { key: params.targetSessionKey, agentId: params.targetAgentId },
      });
      const row = readDescribedSessionVisibilityRow(described?.session);
      if (
        row?.key === params.targetSessionKey &&
        (row.agentId ?? parseAgentSessionKey(row.key)?.agentId) === params.targetAgentId &&
        (row.childOwnerSessionKeys !== undefined ||
          (params.action === "history" && params.displayAction !== "search"))
      ) {
        // Protocol-v4 Gateways published display-only empty owner arrays after
        // recency expiry. Keep the shipped history-only lineage fallback until
        // the next protocol break; it never grants send/search/status access.
        const historyFallback =
          params.action === "history" &&
          params.displayAction !== "search" &&
          row.childOwnerSessionKeys?.length === 0;
        const access = createChecker().check(
          historyFallback ? { ...row, childOwnerSessionKeys: undefined } : row,
        );
        if (!access.allowed) {
          return deny(access);
        }
        const relationshipOwned = row.childOwnerSessionKeys?.includes(params.requesterSessionKey);
        const parentLineage =
          relationshipOwned &&
          (row.parentSessionKey ?? row.spawnedBy) === params.requesterSessionKey;
        // Do not narrow an independently authorized peer send to a temporary control grant.
        if (initial.allowed && !parentLineage) {
          return finish(false);
        }
        if (row.sessionId) {
          const basis = relationshipOwned
            ? parentLineage
              ? "parent-lineage"
              : "live-controller"
            : undefined;
          return {
            allowed: true,
            expectedSessionId: row.sessionId,
            ...(basis ? { basis } : {}),
          };
        }
      }
    } catch {
      // Older or temporarily unavailable gateways keep the existing fail-closed lookup below.
    }
  }
  if (params.requesterOwned) {
    return finish(true);
  }
  const ownership = await lookupRequesterSessionOwnership({
    requesterSessionKey: params.requesterSessionKey,
    requesterAgentId: params.requesterAgentId,
    targetSessionKey: params.targetSessionKey,
    targetAgentId: params.targetAgentId,
    callGateway: params.callGateway,
  });
  if (!ownership.ok) {
    if (initial.allowed) {
      return finish(false);
    }
    logSessionOwnershipLookupFailure({
      requesterSessionKey: params.requesterSessionKey,
      failure: ownership.error,
    });
    return deny(sessionOwnershipLookupDenied(ownership.error.kind));
  }
  if (ownership.value) {
    return finish(true);
  }
  return initial.allowed ? finish(false) : deny(initial);
}

export function resolveSandboxedSessionToolContext(params: {
  cfg: OpenClawConfig;
  agentSessionKey?: string;
  requesterAgentId?: string;
  sandboxed?: boolean;
}) {
  const { mainKey, alias, scope } = resolveMainSessionAlias(params.cfg);
  const visibility = resolveSandboxSessionToolsVisibility(params.cfg);
  const requesterSessionKey = normalizeOptionalString(params.agentSessionKey);
  const requesterInternalKey = requesterSessionKey
    ? resolveInternalSessionKey({ key: requesterSessionKey, alias })
    : undefined;
  const effectiveRequesterKey = requesterInternalKey ?? alias;
  const restrictToSpawned =
    params.sandboxed === true &&
    visibility === "spawned" &&
    Boolean(requesterInternalKey) &&
    !isSubagentSessionKey(requesterInternalKey);
  const requesterAgentId =
    parseAgentSessionKey(requesterInternalKey)?.agentId ??
    (!restrictToSpawned && requesterInternalKey === alias
      ? resolveSessionAgentId({
          config: params.cfg,
          sessionKey: requesterInternalKey,
          agentId: params.requesterAgentId,
        })
      : undefined);
  const mainSessionKey =
    !restrictToSpawned && requesterAgentId
      ? resolveCanonicalMainSessionKey({
          agentId: requesterAgentId,
          mainKey,
          sessionScope: scope,
        })
      : undefined;
  return {
    mainKey,
    alias,
    visibility,
    requesterInternalKey,
    mainSessionKey,
    effectiveRequesterKey,
    restrictToSpawned,
  };
}
