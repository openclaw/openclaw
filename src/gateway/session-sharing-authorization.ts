import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
} from "../../packages/gateway-protocol/src/index.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { captureMemoryExactSessionReader } from "../config/sessions/session-accessor.memory-exact-read.js";
import { sameSessionTranscriptStorePath } from "../config/sessions/transcript-store-identity.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { toAgentStoreSessionKey } from "../routing/session-key.js";
import type { SessionOperatorScope } from "../shared/session-method-scopes-base.js";
import { readParticipantPublicationAuthority } from "./github-publication-participation.js";
import { operatorRefusalText } from "./operator-refusal.js";
import { resolveGatewayOperatorRoleActor } from "./operator-role-policy.js";
import {
  authenticatedProfileUnavailableError,
  isGatewayClientProfilePending,
} from "./server-methods/gateway-client-identity.js";
import { isSyntheticGatewayCaller } from "./server-methods/gateway-personal-caller.js";
import type {
  GatewayClient,
  GatewayRequestContext,
  SessionMutationAuthorization,
} from "./server-methods/types.js";
import {
  isAgentRunStartMethod,
  isSessionArchiveMutation,
  isSessionProfileDependentMethod,
  isRequiredSessionTargetMethod,
} from "./session-method-policy.js";
import { SessionMutationAuthorizationChangedError } from "./session-mutation-authorization-error.js";
import type { SessionRowReadView } from "./session-row-prepared-read.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import {
  authorizeOwnSessionMutation,
  isGatewayAdmin,
  withSessionSharingTarget,
  type SessionSharingTarget,
} from "./session-sharing-policy.js";
import { captureSessionMutationRouting } from "./session-sharing-preparation.js";
import {
  prepareSessionSharing,
  type createSessionSharingConsumption,
  type PreparedMutationSharing,
  type PreparedSessionSharingProfiles,
} from "./session-sharing-read.js";
import {
  resolveChatSendAuthorizationParams,
  resolveSessionMutationTargets,
  resolveTalkSessionTargetInput,
  type SessionMutationTarget,
} from "./session-sharing-target-input.js";
import { resolveSessionStoreIdentity } from "./session-store-key.js";
import type { GatewaySessionStoreTarget } from "./session-utils-store.types.js";
import type { PreparedTalkSessionTarget } from "./talk/session-target.types.js";

export type SessionMutationAuthorizationParams = {
  client: GatewayClient | null;
  method: string;
  requestParams: unknown;
  context: GatewayRequestContext;
  /** Trusted prepared identity; never adopt a later target while capturing authority. */
  expectedTarget?: ExpectedSessionMutationTarget;
  /** Recorded-principal input requires an existing, unarchived physical destination. */
  assertPrincipalTargetCurrent?: (target: SessionSharingTarget | null) => void;
  /** The router's actual alternative admission, not other grants on the same client. */
  sessionScope?: SessionOperatorScope;
  /** Resolve this pending requirement against the exact existing session. */
  participationRequired?: true;
  /** Prepared against the child's original invitation, never request data. */
  participantRunAuthority?: import("../agents/admitted-run-context.js").AdmittedRunOperatorAuthority;
  /** Database access classified by the host-owned method registry. */
  databaseAdmission?: "read" | "write";
  sessionRowRead?: SessionRowReadView;
  preparedSharing?: PreparedMutationSharing;
  preparedTargets?: ReadonlyArray<{
    sessionKey: string;
    agentId?: string;
    readSource?: import("../config/sessions/session-entry-read-source.types.js").CapturedSessionEntryReadSource;
    prepareRead: () => Promise<void> | undefined;
    read: () => PreparedMutationSharing;
    followRegistration?: (
      change: import("../state/openclaw-agent-db-contract.js").AgentDatabaseRegistryChange,
    ) => void;
    bindCreation: (
      operation: import("../config/sessions/session-accessor.sqlite-entry-cache.types.js").SessionEntryCreationOperation,
    ) => void;
  }>;
  preparedTalkSessionTarget?: PreparedTalkSessionTarget;
  preparedProfiles?: PreparedSessionSharingProfiles;
};

export function prepareSessionMutationAuthorizationRequest(
  request: SessionMutationAuthorizationParams,
) {
  const publicationAuthority = readParticipantPublicationAuthority(
    request.method,
    request.requestParams,
  );
  let params = {
    ...request,
    ...(publicationAuthority
      ? { participantRunAuthority: publicationAuthority, participationRequired: undefined }
      : {}),
  };
  params.preparedProfiles?.readCurrent();
  if (params.method === "chat.send" || params.method === "chat.videoUpload") {
    const normalized = resolveChatSendAuthorizationParams(
      params.context.getRuntimeConfig(),
      params.requestParams,
    );
    if (!normalized.ok) {
      return { ok: false as const, error: normalized.error };
    }
    params = { ...params, requestParams: normalized.value };
  }
  const requester =
    params.method === "question.request"
      ? params.client?.internal?.agentRuntimeIdentity
      : undefined;
  if (requester && isRecord(params.requestParams)) {
    // The question owner uses the admitted run, not caller-supplied correlation fields.
    params = {
      ...params,
      requestParams: {
        ...params.requestParams,
        agentId: requester.agentId,
        sessionKey: requester.sessionKey,
        runId: requester.operationalRunInstance.runId,
      },
    };
  }
  const patch =
    params.method === "sessions.patchMany" && isRecord(params.requestParams)
      ? params.requestParams.patch
      : params.requestParams;
  const requiresCommunicationAuthority =
    ["sessions.create", "sessions.patch", "sessions.patchMany"].includes(params.method) &&
    isRecord(patch) &&
    Object.hasOwn(patch, "communication");
  if (
    requiresCommunicationAuthority &&
    (!params.client || isSyntheticGatewayCaller(params.client))
  ) {
    return {
      ok: false as const,
      error: errorShape(
        ErrorCodes.FORBIDDEN,
        "Session communication settings require a direct human request.",
      ),
    };
  }
  const authorizesAgentRun = isAgentRunStartMethod(params.method, params.requestParams);
  // Progress remains bound to its captured conversation even for administrators.
  const bindsProgressLifecycle =
    params.method === "progressCard.put" || params.method === "progressCard.refresh";
  // Administrator access still needs the exact Talk target for transport ownership.
  const bindsTalkTarget =
    resolveTalkSessionTargetInput(params.method, params.requestParams, params.client?.connId) !==
    undefined;
  const adminBypass = isGatewayAdmin(params.client) && !authorizesAgentRun;
  if (
    !adminBypass &&
    isGatewayClientProfilePending(params.client) &&
    isSessionProfileDependentMethod(params.method)
  ) {
    return { ok: false as const, error: authenticatedProfileUnavailableError() };
  }
  return {
    ok: true as const,
    params,
    authorizesAgentRun,
    bindsProgressLifecycle,
    adminBypass,
    requiresSessionFacts:
      !adminBypass ||
      requiresCommunicationAuthority ||
      bindsProgressLifecycle ||
      bindsTalkTarget ||
      params.method === "chat.send" ||
      params.expectedTarget !== undefined,
    targetOwnership: {
      requireOwner:
        requiresCommunicationAuthority ||
        isSessionArchiveMutation(params.method, params.requestParams) ||
        // Restoring a removed workspace is the same creator-or-admin action as unarchiving.
        params.method === "worktrees.restore",
      ownerAction: requiresCommunicationAuthority ? "change communication settings" : undefined,
      ownerRefusalMessage:
        params.method === "worktrees.restore"
          ? operatorRefusalText("workspace-not-owned", "restore this workspace")
          : undefined,
    },
  };
}

export type AuthorizedSessionMutationTarget = SessionMutationTarget & {
  resolved: Omit<SessionSharingTarget, "entry" | "storeKeys"> | null;
  sessionId: string | null;
  lifecycleRevision?: string;
  created?: true;
  absentTarget?: Pick<GatewaySessionStoreTarget, "agentId" | "canonicalKey" | "storePath"> &
    Pick<SessionSharingTarget, "readSource">;
  projection?: import("./session-row-projection.js").SessionRowProjection;
};

export type ExpectedSessionMutationTarget = Readonly<{
  agentId: string;
  sessionKey: string;
  storePath: string;
  sessionId: string;
}>;

export type { PreparedMutationSharing } from "./session-sharing-read.js";

// docs/gateway/protocol.md gives these handlers visibility-based authorization.
// The router still prevents view/suggest-capped callers from reassigning foreign sessions.
export const VISIBILITY_AUTHORIZED_METHODS = new Set(["sessions.assignOwner"]);

export function resolveOwnSessionProfileAuthorization(params: {
  client: GatewayClient | null;
  bindsOwnProfile: boolean;
}): { profileId?: string; error: ErrorShape | null } {
  if (!params.bindsOwnProfile) {
    return { error: null };
  }
  const actor = resolveGatewayOperatorRoleActor(params.client);
  const profileId = actor?.kind === "operator" ? actor.profileId : undefined;
  if (!profileId) {
    return { error: authenticatedProfileUnavailableError() };
  }
  return {
    profileId,
    error: authorizeOwnSessionMutation({
      client: params.client,
      target: null,
      expectedProfileId: profileId,
    }),
  };
}

/**
 * Diagnostic only: the optional `cause` names which of the collapsed source checks refused
 * (adopting-effect inactive / target mismatch {field} / routing changed). The error is still
 * thrown under the same first-failing condition; only the message/details gain the sub-reason.
 */
export function sessionMutationTargetChanged(method: string, sessionKey: string, cause?: string) {
  return new SessionMutationAuthorizationChangedError(
    errorShape(
      ErrorCodes.INVALID_REQUEST,
      `session changed before ${method}; ${method === "sessions.dispatch" ? "retry dispatch" : "retry the request"}${cause ? ` [${cause}]` : ""}`,
      {
        details: {
          code: "SESSION_MUTATION_AUTHORIZATION_CHANGED",
          method,
          sessionKey,
          ...(cause ? { cause } : {}),
        },
      },
    ),
  );
}

export function expectedSessionMutationTargetError(
  expected: ExpectedSessionMutationTarget | undefined,
  target: SessionSharingTarget | null,
  method: string,
): ErrorShape | null {
  return expected &&
    (!target ||
      target.agentId !== expected.agentId ||
      target.canonicalKey !== expected.sessionKey ||
      (target.storePath !== expected.storePath &&
        !sameSessionTranscriptStorePath(target.readSource?.path, expected.storePath)) ||
      target.entry.sessionId?.trim() !== expected.sessionId)
    ? sessionMutationTargetChanged(method, expected.sessionKey).error
    : null;
}

export function prepareAuthorizedSessionMutationFacts(params: {
  expected: AuthorizedSessionMutationTarget;
  source?: import("../config/sessions/session-entry-read-source.types.js").CapturedSessionEntryReadSource;
  facts: {
    agentId: string;
    storePath: string;
    sessionKey: string;
    entry: SessionEntry | undefined;
    readSource?: import("../config/sessions/session-entry-read-source.types.js").CapturedSessionEntryReadSource;
  };
  targetChanged: () => Error;
}): Pick<PreparedMutationSharing, "target" | "storageTarget"> {
  const { expected, facts } = params;
  const original = expected.resolved;
  const expectedRoute = original
    ? {
        agentId: original.agentId,
        storePath: original.storePath,
        sessionKey: original.canonicalKey,
        storeKey: original.storeKey,
      }
    : expected.absentTarget
      ? {
          agentId: expected.absentTarget.agentId,
          storePath: expected.absentTarget.storePath,
          sessionKey: expected.absentTarget.canonicalKey,
          storeKey: expected.absentTarget.canonicalKey,
        }
      : undefined;
  const expectedReadSource = original?.readSource ?? params.source;
  // Compare qualified identities; chat retains logical global/unknown routes.
  if (
    !expectedRoute ||
    facts.agentId !== expectedRoute.agentId ||
    toAgentStoreSessionKey({ agentId: facts.agentId, requestKey: facts.sessionKey }) !==
      toAgentStoreSessionKey({
        agentId: expectedRoute.agentId,
        requestKey: expectedRoute.storeKey,
      }) ||
    (expectedReadSource
      ? facts.readSource?.databaseIdentity !== expectedReadSource.databaseIdentity ||
        facts.readSource.databaseBirthtime !== expectedReadSource.databaseBirthtime ||
        facts.readSource.agentId !== expectedReadSource.agentId
      : facts.storePath !== expectedRoute.storePath)
  ) {
    throw params.targetChanged();
  }
  // Qualified worker reads use agent store keys. Preserve the validated logical
  // route so a global request does not acquire a different session identity.
  return {
    storageTarget: {
      agentId: expectedRoute.agentId,
      canonicalKey: expectedRoute.sessionKey,
      storePath: expectedRoute.storePath,
    },
    target: facts.entry
      ? {
          ...(original ?? {
            agentId: expectedRoute.agentId,
            canonicalKey: expectedRoute.sessionKey,
            storeKey: expectedRoute.sessionKey,
            storePath: expectedRoute.storePath,
          }),
          storeKeys: [expectedRoute.storeKey],
          entry: facts.entry,
        }
      : null,
  };
}

export function assertSessionMutationProjectionCurrent(
  expected: AuthorizedSessionMutationTarget | undefined,
  context: GatewayRequestContext,
  changed: () => Error,
): void {
  if (expected?.projection && getSessionRowProjection(context) !== expected.projection) {
    throw changed();
  }
}

/** Only an acknowledged creation may advance an absent or idless Talk admission. */
export function createSessionCreationAuthorizationRecorder(params: {
  targets: AuthorizedSessionMutationTarget[];
  talkSessionTarget: SessionMutationAuthorization["talkSessionTarget"];
  permitsGeneratedSession: boolean;
}): NonNullable<SessionMutationAuthorization["recordCreatedSession"]> {
  let createdSessionRecorded = false;
  return (created) => {
    // Only the creation owner's COMMIT notification may replace an absent snapshot.
    // Never adopt a response/reload result, or a later incarnation of the same key.
    if (createdSessionRecorded) {
      return;
    }
    let expected = params.targets.find((target) => {
      const route = target.absentTarget ?? (params.talkSessionTarget ? target.resolved : null);
      return (
        target.sessionId === null &&
        route?.agentId === created.agentId &&
        route.canonicalKey === created.sessionKey &&
        route.storePath === created.storePath
      );
    });
    if (!expected && params.permitsGeneratedSession) {
      expected = {
        sessionKey: created.sessionKey,
        agentId: created.agentId,
        resolved: null,
        sessionId: null,
      };
      params.targets.push(expected);
    }
    if (!expected) {
      return;
    }
    createdSessionRecorded = true;
    expected.resolved = {
      ...expected.resolved,
      agentId: created.agentId,
      canonicalKey: created.sessionKey,
      storeKey: created.sessionKey,
      storePath: created.storePath,
      ...(created.readSource ? { readSource: created.readSource } : {}),
    };
    expected.sessionId = created.sessionId;
    expected.lifecycleRevision = created.lifecycleRevision;
    expected.created = true;
  };
}

export function resolvePreparedTalkAuthorizationTarget(
  params: SessionMutationAuthorizationParams,
  getCfg: () => import("../config/types.openclaw.js").OpenClawConfig,
) {
  try {
    const talkInput = resolveTalkSessionTargetInput(
      params.method,
      params.requestParams,
      params.client?.connId,
    );
    const talkSessionTarget =
      talkInput?.kind === "relay" ? talkInput.target : params.preparedTalkSessionTarget;
    if (talkInput && !talkSessionTarget) {
      throw new Error("Talk session authorization requires prepared session facts");
    }
    if (talkSessionTarget) {
      talkSessionTarget.assertCurrent(getCfg());
    }
    return { error: null, talkInput, talkSessionTarget };
  } catch (error) {
    return {
      error: errorShape(
        ErrorCodes.INVALID_REQUEST,
        String(error instanceof Error ? error.message : error),
      ),
    };
  }
}

export function findPreparedSharingTarget(
  params: Pick<SessionMutationAuthorizationParams, "preparedTargets">,
  targetRef: { sessionKey?: string; key?: string; agentId?: string },
) {
  const sessionKey = normalizeOptionalString(targetRef.sessionKey ?? targetRef.key);
  const agentId = normalizeOptionalString(targetRef.agentId);
  return params.preparedTargets?.find(
    (target) => target.sessionKey === sessionKey && target.agentId === agentId,
  );
}

/** Resolve a canonical writer target back to its retained request identity. */
export function bindSessionMutationSharingReader(
  authorization: SessionMutationAuthorization,
  params: SessionMutationAuthorizationParams,
  targets: readonly AuthorizedSessionMutationTarget[],
): void {
  if (!params.preparedTargets) {
    return;
  }
  authorization.readTargetSharing = (targetRef) => {
    const expected = targets.find(
      (target) =>
        target.resolved?.canonicalKey === targetRef.sessionKey &&
        target.resolved.agentId === targetRef.agentId,
    );
    if (!expected) {
      throw sessionMutationTargetChanged(params.method, targetRef.sessionKey);
    }
    authorization.assertTargetCurrent(expected);
    const retained = findPreparedSharingTarget(params, expected);
    if (!retained) {
      throw sessionMutationTargetChanged(params.method, targetRef.sessionKey);
    }
    return retained.read();
  };
}

export async function withCurrentSessionSharingSource<T>(params: {
  request: SessionMutationAuthorizationParams;
  target: SessionMutationTarget;
  changed: () => Error;
  consumeSharing: ReturnType<typeof createSessionSharingConsumption>["consume"];
  assertCurrent: () => void;
  consume: () => T;
}): Promise<T> {
  const { request, target } = params;
  request.preparedProfiles?.readCurrent();
  const cfg = request.context.getRuntimeConfig();
  const assertRoutingCurrent = captureSessionMutationRouting(cfg, params.changed, [target]);
  return withSessionSharingTarget(
    { cfg, sessionKey: target.sessionKey, agentId: target.agentId },
    (read) =>
      params.consumeSharing(
        {
          ...read,
          assertCurrent: () => {
            read.assertCurrent();
            assertRoutingCurrent(request.context.getRuntimeConfig());
          },
        },
        () => {
          params.assertCurrent();
          return params.consume();
        },
      ),
    request.preparedSharing?.selection,
  );
}

/** Missing rows bind to their memory namespace or configured durable write target. */
export function resolveSessionMutationWriteRoute(
  cfg: OpenClawConfig,
  target: SessionMutationTarget,
) {
  const identity = resolveSessionStoreIdentity({ cfg, ...target });
  const memory = captureMemoryExactSessionReader({
    agentId: identity.agentId,
    sessionKey: identity.canonicalKey,
  });
  return {
    ...identity,
    storePath: memory?.path ?? resolveSessionStorePathCore(cfg.session?.store, identity),
  };
}

export function resolveRequiredSessionMutationTargets(
  params: SessionMutationAuthorizationParams,
  talkTargets: SessionMutationTarget[] | undefined,
  readPolicy: () => ReturnType<typeof prepareSessionSharing> | undefined,
): { targets?: SessionMutationTarget[]; error: ErrorShape | null } {
  const targetRefs =
    talkTargets ??
    resolveSessionMutationTargets({
      participationRequired: params.participationRequired,
      hasInvitedAccessCeiling:
        (params.method === "session.typing" || params.method === "session.suggestions.add") &&
        params.sessionScope === "operator.sessions.write" &&
        Boolean(
          (
            readPolicy() ??
            prepareSessionSharing({
              cfg:
                params.context.getCommittedRuntimeConfig?.() ?? params.context.getRuntimeConfig(),
              client: params.client,
            })
          ).invitedAccessCeiling,
        ),
      sessionScope: params.sessionScope,
      client: params.client,
      method: params.method,
      requestParams: params.requestParams,
      context: params.context,
    }) ??
    (params.sessionScope === "operator.sessions.write" &&
    !isRequiredSessionTargetMethod(params.method)
      ? []
      : undefined);
  if (params.expectedTarget && targetRefs?.length !== 1) {
    return {
      error: sessionMutationTargetChanged(params.method, params.expectedTarget.sessionKey).error,
    };
  }
  if (params.participationRequired && targetRefs?.length !== 1) {
    return {
      error: errorShape(ErrorCodes.FORBIDDEN, "Participation requires one existing session."),
    };
  }
  if (!targetRefs) {
    if (isRequiredSessionTargetMethod(params.method)) {
      return {
        error: errorShape(ErrorCodes.INVALID_REQUEST, "session mutation target is unavailable", {
          details: { code: "SESSION_MUTATION_TARGET_REQUIRED", method: params.method },
        }),
      };
    }
    return { error: null };
  }
  return { targets: targetRefs, error: null };
}
