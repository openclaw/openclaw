import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { ErrorShape } from "../../packages/gateway-protocol/src/index.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import { canReadSessionAccess } from "../config/sessions/session-access.js";
import {
  getSessionActorStorageBinding,
  runWithSessionActorStorage,
} from "../config/sessions/session-actor-storage-binding.js";
import { sessionCreatorProfileId } from "../config/sessions/session-entry-provenance.js";
import type { SessionPendingInputAuthorityFacts } from "../config/sessions/session-pending-input-authority.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createAuthorizationFactReporter } from "../logging/authorization-facts.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import { resolveSessionMethodScope } from "../shared/session-method-scopes-base.js";
import type { CreatedChatTargetAdoption } from "./chat-send-session-adoption.js";
import {
  authorizeGatewaySessionCreation,
  operatorSessionCap,
  resolveGatewayOperatorRoleActor,
} from "./operator-role-policy.js";
import type { SessionMutationAuthorization } from "./server-methods/types.js";
import { authorizeSessionSourceCreation } from "./session-create-source-access.js";
import { prepareSessionCreatorProfile } from "./session-creator.js";
import * as methods from "./session-method-policy.js";
import { SessionMutationAuthorizationChangedError } from "./session-mutation-authorization-error.js";
import { createSessionParticipationAuthorization } from "./session-participation-authorization.js";
import { resolveParticipantRunTarget } from "./session-principal-run-authority.js";
import { resolveRequestedSessionAgentId } from "./session-request-agent.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import {
  VISIBILITY_AUTHORIZED_METHODS,
  expectedSessionMutationTargetError,
  resolveRequiredSessionMutationTargets,
  createSessionCreationAuthorizationRecorder,
  assertSessionMutationProjectionCurrent,
  findPreparedSharingTarget,
  resolvePreparedTalkAuthorizationTarget,
  prepareAuthorizedSessionMutationFacts,
  prepareSessionMutationAuthorizationRequest,
  resolveSessionMutationWriteRoute,
  resolveOwnSessionProfileAuthorization,
  sessionMutationTargetChanged,
  type AuthorizedSessionMutationTarget,
  type SessionMutationAuthorizationParams,
} from "./session-sharing-authorization.js";
import * as sessionSharingDescribe from "./session-sharing-describe.js";
import {
  authorizeIncognitoSessionTarget,
  authorizeOwnSessionMutation,
  authorizeSessionAgentRun,
  authorizeSessionMutationTargetPolicy,
  hiddenSessionNotFound,
  isSessionOwnRequester,
  sharingIdentity,
  resolveIncognitoSessionSharingTarget,
  type SessionSharingTarget,
} from "./session-sharing-policy.js";
import { captureSessionMutationRouting } from "./session-sharing-preparation.js";
import {
  createSessionDirectEntryFilter,
  createSessionListEntryFilter,
  createSessionSharingInputAuthority,
  createSessionSharingConsumption,
  prepareProjectedSessionSharing,
  type PreparedSessionSharingTargetFacts,
} from "./session-sharing-read.js";
import {
  captureSessionSharingTalkAuthority,
  createAdmittedSessionSharingAuthority,
  isSameSessionSharingSource,
  resolveSessionSharingMembership,
  withPreparedSessionSharingSource,
} from "./session-sharing-source.js";
import {
  readSessionSharingStringParam,
  resolveSessionMutationGuardTarget,
  resolveProtectedSessionTargets,
  type SessionMutationTarget,
} from "./session-sharing-target-input.js";
import {
  readProjectedSessionMutationTarget,
  readSessionMutationTarget,
} from "./session-sharing-target-read.js";
import { prepareSessionSharingWorkerGrant } from "./session-sharing-worker-grant.js";
import type { PreparedTalkSessionTarget } from "./talk/session-target.types.js";

export { SessionMutationAuthorizationChangedError } from "./session-mutation-authorization-error.js";

export {
  canReceiveSessionEvent,
  prepareSessionSharing,
  prepareProjectedSessionSharing,
  createSessionDirectEntryFilter,
  createSessionListEntryFilter,
  createProfileSessionEntryFilter,
} from "./session-sharing-read.js";

export {
  allowedSessionVisibilities,
  authorizeIncognitoSessionTarget,
  authorizeResolvedSessionMutationAsync,
  isGatewayAdmin,
  isResolvedIncognitoSession,
  isSessionVisibilityAllowed,
  resolveSessionSharingRole,
  resolveSessionSharingTargetAsync,
  resolveSessionVisibility,
} from "./session-sharing-policy.js";

export function resolveSessionMutationAuthorization(
  request: SessionMutationAuthorizationParams,
  resident?: SessionRowProjection,
): {
  authorization?: SessionMutationAuthorization;
  adoptCreatedChatTarget?: CreatedChatTargetAdoption;
  error: ErrorShape | null;
} {
  const requestPreparation = prepareSessionMutationAuthorizationRequest(request);
  if (!requestPreparation.ok) {
    return { error: requestPreparation.error };
  }
  const { params, authorizesAgentRun, bindsProgressLifecycle, adminBypass, targetOwnership } =
    requestPreparation;
  const admission =
    params.databaseAdmission ?? methods.sessionMethodDatabaseAdmission(params.method);
  const memoryBinding = getSessionActorStorageBinding({});
  const withSelectedStorage = <T>(run: () => T): T =>
    memoryBinding ? runWithSessionActorStorage(memoryBinding, run) : run();
  const authorizesRead =
    resolveSessionMethodScope(params.method, params.requestParams) === "operator.sessions.read";
  const directRead = [
    "sessions.describe",
    "sessions.get",
    "sessions.preview",
    "chat.history",
  ].includes(params.method);
  if (!requestPreparation.requiresSessionFacts || params.method === "sessions.list") {
    return { error: null };
  }
  if (params.method === "sessions.describe") {
    return { error: sessionSharingDescribe.authorizeSessionDescribe(params) };
  }
  let cachedCfg: OpenClawConfig | undefined;
  const getCfg = (): OpenClawConfig => (cachedCfg ??= params.context.getRuntimeConfig());
  const getPolicyConfig = () => params.context.getCommittedRuntimeConfig?.() ?? getCfg();
  const consuming = createSessionSharingConsumption({
    client: params.client,
    sharing: params.preparedSharing,
    getProfiles: () => params.preparedProfiles,
  });
  const { consume: consumeSharing } = consuming;
  const preparedPolicy: typeof consuming.policy = (cfg, members, access) =>
    resident
      ? prepareProjectedSessionSharing({
          cfg,
          client: params.client,
          isMember: (target, id) => resident.hasMembership(target.storePath, target.storeKey, id),
        })
      : consuming.policy(cfg, members, access);
  const sessionCap = (cfg: OpenClawConfig) =>
    resident || consuming.sharing || consuming.profiles
      ? preparedPolicy(cfg)?.sessionCap
      : operatorSessionCap(params.client, cfg);
  const participation = createSessionParticipationAuthorization(params);
  const authorizeTargetPolicy = (
    targetRef: SessionMutationTarget,
    target: SessionSharingTarget | null,
    cfg: OpenClawConfig,
    policy: ReturnType<typeof preparedPolicy>,
    projection?: SessionRowProjection,
    members?: readonly string[],
  ) => {
    if (!target && (methods.mayCreateSessionTarget(params.method) || authorizesAgentRun)) {
      const canonicalKey = resolveSessionMutationWriteRoute(cfg, targetRef).canonicalKey;
      const sourceError = authorizeSessionSourceCreation(
        {
          cfg,
          operatorRoleActor: params.client
            ? resolveGatewayOperatorRoleActor(params.client)
            : { kind: "system" },
          requestingOperatorScopes: params.client?.connect?.scopes,
        },
        canonicalKey,
      );
      if (sourceError) {
        return params.method === "sessions.send" || params.method === "sessions.steer"
          ? hiddenSessionNotFound(canonicalKey)
          : sourceError;
      }
    }
    const participantTarget = resolveParticipantRunTarget(params, target);
    const error =
      (target && authorizesAgentRun && !participantTarget
        ? policy
          ? policy.authorizeRun(target, participation.isBoundedMethod())
          : authorizeSessionAgentRun({ cfg, client: params.client, target })
        : null) ??
      authorizeIncognitoSessionTarget({
        client: params.client,
        sessionKey: targetRef.sessionKey,
        target,
      });
    // Participation grants must preserve both main's bounded invitation and the explicit ACL.
    const participationAccessError = () => {
      if (!target || error || !target.entry.access) {
        return error;
      }
      const fallbackFilter = policy
        ? policy.entryFilter
        : createSessionListEntryFilter({ cfg, client: params.client });
      if (!fallbackFilter) {
        return null; // The established system/admin/owner boundary is unrestricted.
      }
      const identity = sharingIdentity(
        params.client,
        resolveGatewayOperatorRoleActor(params.client),
      );
      const matches = policy?.isCreator ?? prepareSessionCreatorProfile(identity?.id);
      return canReadSessionAccess(cfg, target.canonicalKey, target.entry, matches)
        ? null
        : hiddenSessionNotFound(target.canonicalKey);
    };
    if (participantTarget && participantTarget !== "child") {
      return participationAccessError();
    }
    const participating = participation.authorize({ targetRef, target, policy, error });
    if (participating) {
      return participating.error ?? participationAccessError();
    }
    if (target && !error) {
      const identity = sharingIdentity(
        params.client,
        resolveGatewayOperatorRoleActor(params.client),
      );
      const filter = policy
        ? directRead
          ? policy.directEntryFilter
          : policy.entryFilter
        : (directRead ? createSessionDirectEntryFilter : createSessionListEntryFilter)({
            cfg,
            client: params.client,
          });
      const visible = policy
        ? directRead
          ? policy.canReadDirectTarget(target)
          : policy.canReadTarget(target)
        : filter?.(
            target.canonicalKey,
            target.entry,
            resolveSessionSharingMembership(target, identity?.id, members, projection),
          ) !== false;
      if (!visible) {
        return hiddenSessionNotFound(target.canonicalKey);
      }
    }
    if (
      error ||
      !target ||
      (VISIBILITY_AUTHORIZED_METHODS.has(params.method) &&
        ((policy ? policy.sessionCap : sessionCap(cfg)) ?? "write") === "write")
    ) {
      return error;
    }
    const identity = sharingIdentity(params.client, resolveGatewayOperatorRoleActor(params.client));
    if (authorizesRead || directRead) {
      const entryFilter = policy
        ? directRead
          ? policy.directEntryFilter
          : policy.entryFilter
        : (directRead ? createSessionDirectEntryFilter : createSessionListEntryFilter)({
            cfg,
            client: params.client,
          });
      const visible = policy
        ? directRead
          ? policy.canReadDirectTarget(target)
          : policy.canReadTarget(target)
        : entryFilter?.(
            target.storeKey,
            target.entry,
            resolveSessionSharingMembership(target, identity?.id, members, projection),
          ) !== false;
      return !visible ? hiddenSessionNotFound(target.canonicalKey) : null;
    }
    return authorizeSessionMutationTargetPolicy({
      cfg,
      client: params.client,
      target,
      ...targetOwnership,
      method: params.method,
      policy,
      isMember: resolveSessionSharingMembership(target, identity?.id, members, projection),
      memberAccess:
        identity && projection?.memberAccess(target.storePath, target.storeKey, identity.id),
    });
  };
  const resolveAuthorizedTarget = (targetRef: SessionMutationTarget) => {
    if (params.preparedTargets) {
      const retained = findPreparedSharingTarget(params, targetRef);
      if (!retained) {
        return { error: sessionMutationTargetChanged(params.method, targetRef.sessionKey).error };
      }
      consuming.sharing = retained.read();
      return { target: consuming.sharing.target };
    }
    if (resident) {
      const agent = resolveRequestedSessionAgentId(
        getCfg(),
        targetRef.sessionKey,
        targetRef.agentId,
        admission,
      );
      if (!agent.ok) {
        return { error: agent.error };
      }
      const target = resident.exactSharingTarget(getCfg(), {
        key: targetRef.sessionKey,
        agentId: agent.agentId,
      });
      return target
        ? { target }
        : { error: sessionMutationTargetChanged(params.method, targetRef.sessionKey).error };
    }
    return consuming.sharing
      ? { target: (consuming.sharing.assertCurrent(), consuming.sharing.target) }
      : readSessionMutationTarget({
          ...params,
          cfg: getCfg(),
          targetRef,
        });
  };
  const preparedTalk = resolvePreparedTalkAuthorizationTarget(params, getCfg);
  if (preparedTalk.error) {
    return { error: preparedTalk.error };
  }
  const { talkInput, talkSessionTarget } = preparedTalk;
  const talkTargets = talkSessionTarget
    ? [{ sessionKey: talkSessionTarget.canonicalKey, agentId: talkSessionTarget.agentId }]
    : undefined;
  const { hidesForeignSessions, protectedTargets } = resolveProtectedSessionTargets({
    client: params.client,
    method: params.method,
    requestParams: params.requestParams,
    adminBypass,
    talkTargets,
    sessionCap: () => sessionCap(getPolicyConfig()),
  });
  for (const targetRef of protectedTargets) {
    const resolved = resolveAuthorizedTarget(targetRef);
    if ("error" in resolved) {
      return { error: resolved.error };
    }
    const target = resolved.target;
    const error = authorizeIncognitoSessionTarget({
      client: params.client,
      sessionKey: targetRef.sessionKey,
      target,
    });
    if (error) {
      return { error };
    }
    if (
      hidesForeignSessions &&
      target &&
      !(
        preparedPolicy(getPolicyConfig())?.canReadTarget(target) ??
        createSessionListEntryFilter({ cfg: getPolicyConfig(), client: params.client })?.(
          target.storeKey,
          target.entry,
          resolveSessionSharingMembership(
            target,
            sharingIdentity(params.client, resolveGatewayOperatorRoleActor(params.client))?.id,
            undefined,
            "projection" in resolved ? resolved.projection : undefined,
          ),
        ) !== false
      )
    ) {
      return { error: hiddenSessionNotFound(targetRef.sessionKey) };
    }
  }
  const bindsOwnProfile = params.sessionScope === "operator.sessions.write";
  const dictationParams =
    params.method === "talk.session.create" ? asOptionalRecord(params.requestParams) : undefined;
  const bindsDictationRecovery =
    params.method === "talk.dictation.recovery" ||
    (dictationParams?.mode === "transcription" && dictationParams.recoverDraft === true);
  const bindsLifecycle =
    bindsProgressLifecycle ||
    bindsOwnProfile ||
    bindsDictationRecovery ||
    params.participationRequired ||
    params.method === "chat.send";
  const ownProfile = resolveOwnSessionProfileAuthorization({
    client: params.client,
    bindsOwnProfile,
  });
  if (ownProfile.error) {
    return { error: ownProfile.error };
  }
  const ownSessionProfileId = ownProfile.profileId;
  const requestedCreateKey = readSessionSharingStringParam(params.requestParams, "key");
  const permitsGeneratedSession = params.method === "sessions.create" && !requestedCreateKey;
  const targetResolution = resolveRequiredSessionMutationTargets(params, talkTargets, () =>
    preparedPolicy(getPolicyConfig()),
  );
  if (targetResolution.error) {
    return { error: targetResolution.error };
  }
  const targetRefs = targetResolution.targets;
  if (!targetRefs) {
    return { error: null };
  }
  if (talkSessionTarget && authorizesAgentRun) {
    const cfg = getPolicyConfig();
    const policy = preparedPolicy(cfg);
    const error = authorizeGatewaySessionCreation(
      { cfg, client: params.client, agentId: talkSessionTarget.agentId },
      policy ? { policy: policy.policy } : undefined,
    );
    if (error) {
      return { error };
    }
  }
  const authorizedTargets: AuthorizedSessionMutationTarget[] = [];
  for (const targetRef of targetRefs) {
    const resolved = resolveAuthorizedTarget(targetRef);
    if ("error" in resolved) {
      return { error: resolved.error };
    }
    const target = resolved.target;
    if (
      bindsOwnProfile &&
      (params.method === "sessions.patch" || params.method === "sessions.patchMany") &&
      !target
    ) {
      return { error: hiddenSessionNotFound(targetRef.sessionKey) };
    }
    const cfg = getPolicyConfig();
    const policy = preparedPolicy(cfg);
    const error =
      expectedSessionMutationTargetError(params.expectedTarget, target, params.method) ??
      authorizeTargetPolicy(
        targetRef,
        target,
        cfg,
        policy,
        "projection" in resolved ? resolved.projection : undefined,
      ) ??
      authorizeOwnSessionMutation({
        client: params.client,
        target,
        expectedProfileId: participation.ceiling ? undefined : ownSessionProfileId,
        isCreator: policy?.isCreator,
      });
    if (error) {
      return { error };
    }
    authorizedTargets.push({
      ...targetRef,
      projection: "projection" in resolved ? resolved.projection : undefined,
      resolved: target
        ? {
            agentId: target.agentId,
            canonicalKey: target.canonicalKey,
            storeKey: target.storeKey,
            storePath: target.storePath,
            readSource:
              ("preparedReadSource" in resolved ? resolved.preparedReadSource : undefined) ??
              target.readSource,
          }
        : null,
      sessionId: target?.entry.sessionId?.trim() || null,
      ...(!target &&
      (methods.mayCreateSessionTarget(params.method) || (talkSessionTarget && authorizesAgentRun))
        ? {
            absentTarget: {
              ...(consuming.sharing
                ? consuming.sharing.storageTarget
                : (talkSessionTarget ?? resolveSessionMutationWriteRoute(getCfg(), targetRef))),
              readSource:
                "preparedReadSource" in resolved ? resolved.preparedReadSource : undefined,
            },
          }
        : {}),
      ...(bindsLifecycle ? { lifecycleRevision: target?.entry.lifecycleRevision } : {}),
    });
  }
  consuming.sharing = undefined;
  const targetChanged = (key: string) => sessionMutationTargetChanged(params.method, key);
  const reportChangedFacts = createAuthorizationFactReporter();
  const assertTalkTargetCurrent = captureSessionSharingTalkAuthority({
    request: params,
    input: talkInput,
    target: talkSessionTarget,
    authorizesAgentRun,
    preparedPolicy,
  });
  let committingFacts: PreparedSessionSharingTargetFacts | undefined;
  const assertTargetCurrent = (
    targetRef: SessionMutationTarget,
    expected: AuthorizedSessionMutationTarget | undefined,
    currentCfg: OpenClawConfig,
    ensuredSessionId?: string,
    supplied?: typeof committingFacts,
    currentTalkTarget?: PreparedTalkSessionTarget,
    bindSessionIdentity = true,
    adoptCreatedTarget?: Parameters<CreatedChatTargetAdoption>[0],
  ): void => {
    const prepared = committingFacts ?? supplied;
    if (!prepared && !consuming.sharing && params.preparedTargets) {
      const retained = findPreparedSharingTarget(params, targetRef);
      if (!retained) {
        throw targetChanged(targetRef.sessionKey);
      }
      return consumeSharing(retained.read, () => {
        const read = consuming.sharing!;
        return assertTargetCurrent(
          targetRef,
          expected,
          currentCfg,
          ensuredSessionId,
          { target: read.target, members: read.members.map((member) => member.identityId) },
          currentTalkTarget,
          bindSessionIdentity,
          adoptCreatedTarget,
        );
      });
    }
    if (!prepared && expected?.absentTarget && !expected.created) {
      const currentRoute = consuming.sharing
        ? consuming.sharing.storageTarget
        : currentTalkTarget &&
            currentTalkTarget.agentId === targetRef.agentId &&
            currentTalkTarget.canonicalKey === targetRef.sessionKey
          ? currentTalkTarget
          : resolveSessionMutationWriteRoute(currentCfg, targetRef);
      if (
        currentRoute.agentId !== expected.absentTarget.agentId ||
        currentRoute.canonicalKey !== expected.absentTarget.canonicalKey ||
        currentRoute.storePath !== expected.absentTarget.storePath
      ) {
        throw targetChanged(targetRef.sessionKey);
      }
    }
    assertSessionMutationProjectionCurrent(expected, params.context, () =>
      targetChanged(targetRef.sessionKey),
    );
    const currentProjection = expected?.projection ?? getSessionRowProjection(params.context);
    const projected =
      !prepared && !consuming.sharing && currentProjection
        ? readProjectedSessionMutationTarget(targetRef, currentCfg, currentProjection, admission)
        : undefined;
    if (expected?.projection && projected?.status === "unavailable") {
      throw targetChanged(targetRef.sessionKey);
    }
    const current = prepared
      ? prepared.target
      : consuming.sharing
        ? (consuming.sharing.assertCurrent(), consuming.sharing.target)
        : projected?.status === "ready"
          ? projected.target
          : isIncognitoSessionKey(targetRef.sessionKey)
            ? resolveIncognitoSessionSharingTarget({
                cfg: currentCfg,
                sessionKey: targetRef.sessionKey,
                agentId: targetRef.agentId,
              })
            : (() => {
                throw targetChanged(targetRef.sessionKey);
              })();
    params.assertPrincipalTargetCurrent?.(current);
    if (
      adoptCreatedTarget &&
      current &&
      expected?.absentTarget &&
      expected === chatTarget &&
      !expected.created &&
      expected.resolved === null &&
      current.agentId === expected.absentTarget.agentId &&
      current.canonicalKey === expected.absentTarget.canonicalKey &&
      current.storePath === expected.absentTarget.storePath
    ) {
      const senderActor = resolveGatewayOperatorRoleActor(params.client);
      const sender = sharingIdentity(params.client, senderActor);
      const creatorId = sessionCreatorProfileId(current.entry.createdActor);
      if (
        !(sender
          ? prepareSessionCreatorProfile(
              sender.id,
              params.client?.preparedSessionProfile?.aliases ?? new Set(),
            )(current.entry.createdActor)
          : isSessionOwnRequester({ cfg: currentCfg, client: params.client }, current) &&
            (creatorId === undefined || creatorId === GATEWAY_OWNER_PROFILE_ID))
      ) {
        throw targetChanged(targetRef.sessionKey);
      }
      adoptCreatedTarget(current.entry);
      const adopted: AuthorizedSessionMutationTarget = {
        ...expected,
        resolved: {
          agentId: current.agentId,
          canonicalKey: current.canonicalKey,
          storeKey: current.storeKey,
          storePath: current.storePath,
          readSource: current.readSource,
        },
        sessionId: current.entry.sessionId?.trim() || null,
        lifecycleRevision: current.entry.lifecycleRevision,
      };
      assertTargetCurrent(
        targetRef,
        adopted,
        currentCfg,
        ensuredSessionId,
        supplied,
        currentTalkTarget,
      );
      Object.assign(expected, adopted);
      return;
    }
    const ensuredTarget =
      talkSessionTarget && authorizesAgentRun && expected?.sessionId === null && ensuredSessionId
        ? {
            agentId: talkSessionTarget.agentId,
            canonicalKey: talkSessionTarget.canonicalKey,
            storeKey: talkSessionTarget.canonicalKey,
            storePath: talkSessionTarget.storePath,
          }
        : undefined;
    const expectedResolved = expected?.resolved ?? ensuredTarget;
    const expectedSessionId = expected?.sessionId ?? (ensuredTarget ? ensuredSessionId : null);
    const sameResolvedTarget =
      expected !== undefined &&
      (current === null
        ? expected.resolved === null && !ensuredSessionId
        : expectedResolved !== undefined &&
          expectedResolved !== null &&
          current.agentId === expectedResolved.agentId &&
          current.canonicalKey === expectedResolved.canonicalKey &&
          current.storeKey === expectedResolved.storeKey &&
          isSameSessionSharingSource(current, expectedResolved) &&
          ((!bindSessionIdentity && expected.lifecycleRevision !== undefined) ||
            (current.entry.sessionId?.trim() || null) === expectedSessionId) &&
          (!(bindsLifecycle || expected.created) ||
            current.entry.lifecycleRevision === expected.lifecycleRevision));
    if (!sameResolvedTarget) {
      const identityFacts = (
        target: AuthorizedSessionMutationTarget["resolved"] | undefined,
        identity:
          | Pick<AuthorizedSessionMutationTarget, "sessionId" | "lifecycleRevision">
          | undefined,
      ) => ({
        agentId: target?.agentId,
        canonicalKey: target?.canonicalKey,
        storeKey: target?.storeKey,
        storePath: target?.storePath,
        databaseIdentity: target?.readSource?.databaseIdentity,
        databaseBirthtime: target?.readSource?.databaseBirthtime,
        sessionId: identity?.sessionId,
        lifecycleRevision: identity?.lifecycleRevision,
      });
      reportChangedFacts("session-target", {
        publicationState: "committed",
        before: identityFacts(expectedResolved, expected),
        after: identityFacts(current ?? undefined, current?.entry),
      });
      throw targetChanged(targetRef.sessionKey);
    }
    if (!bindSessionIdentity) {
      return;
    }
    const policyConfig = params.context.getCommittedRuntimeConfig?.() ?? currentCfg;
    const policy = preparedPolicy(policyConfig, prepared?.members, prepared?.memberAccess);
    const ownershipError = authorizeOwnSessionMutation({
      client: params.client,
      target: current,
      expectedProfileId: participation.ceiling ? undefined : ownSessionProfileId,
      isCreator: policy?.isCreator,
    });
    if (ownershipError) {
      throw new SessionMutationAuthorizationChangedError(ownershipError);
    }
    const error = authorizeTargetPolicy(
      targetRef,
      current,
      policyConfig,
      policy,
      projected?.status === "ready" ? expected?.projection : undefined,
      prepared?.members,
    );
    if (error) {
      throw new SessionMutationAuthorizationChangedError(error);
    }
    if (bindSessionIdentity && current) {
      admittedInput.bindCurrentEffect();
    }
  };
  const chatTarget =
    params.method === "chat.send" && authorizedTargets.length === 1 && !talkSessionTarget
      ? authorizedTargets[0]
      : undefined;
  if (chatTarget) {
    params.preparedProfiles?.admit();
  }
  const admittedInput = createAdmittedSessionSharingAuthority({
    target: chatTarget,
    request: params,
    consumeSharing,
    assertTargetCurrent,
    changed: targetChanged,
    getConfig: () => params.context.getRuntimeConfig(),
    withStorage: withSelectedStorage,
  });
  const { assertAdmittedTargetCurrent, assertAdmittedInputCurrent, withCurrentSessionSource } =
    admittedInput;
  const withPreparedCurrent = <T>(
    facts: SessionPendingInputAuthorityFacts,
    consume: () => T,
    assertSourceCurrent: () => void,
    assertCurrent = (target: AuthorizedSessionMutationTarget, cfg: OpenClawConfig) =>
      assertTargetCurrent(target, target, cfg),
  ): T => {
    const expected = authorizedTargets[0]!;
    assertSourceCurrent();
    const prepared = prepareAuthorizedSessionMutationFacts({
      expected,
      facts,
      targetChanged: () => targetChanged(expected.sessionKey),
    });
    const cfg = params.context.getRuntimeConfig();
    const assertRoutingCurrent = captureSessionMutationRouting(
      cfg,
      () => targetChanged(expected.sessionKey),
      [expected],
    );
    const previous = committingFacts;
    committingFacts = {
      target: prepared.target,
      members: facts.members.map((member) => member.identityId),
    };
    try {
      return consumeSharing(
        {
          ...prepared,
          members: facts.members,
          assertCurrent: () => {
            assertSourceCurrent();
            assertRoutingCurrent(params.context.getRuntimeConfig());
          },
        },
        () => {
          assertCurrent(expected, cfg);
          return consume();
        },
      );
    } finally {
      committingFacts = previous;
    }
  };
  const recoveryTarget =
    bindsDictationRecovery && authorizedTargets.length === 1 ? authorizedTargets[0] : undefined;
  const recoveryRoute = recoveryTarget?.resolved;
  const authorization: SessionMutationAuthorization = {
    ...participation.admission,
    ...(params.preparedTargets
      ? {
          bindCreation: (target, operation) =>
            findPreparedSharingTarget(params, target)?.bindCreation(operation),
        }
      : {}),
    ...(params.method === "sessions.move" ||
    params.method === "sessions.dispatch" ||
    ((params.method === "talk.client.create" ||
      params.method === "talk.client.toolCall" ||
      params.method === "talk.session.create") &&
      !authorizedTargets.some((target) => isIncognitoSessionKey(target.sessionKey)))
      ? {
          prepareWorkerGrant: (transactionSource) =>
            withSelectedStorage(() =>
              prepareSessionSharingWorkerGrant({
                targets: authorizedTargets,
                request: params,
                sourceConfig: getCfg(),
                authorizesAgentRun,
                transactionFacts:
                  params.method === "talk.client.create" ||
                  params.method === "talk.client.toolCall" ||
                  params.method === "talk.session.create",
                transactionSource,
                consume: (expected, cfg, prepared, profiles) =>
                  consumeSharing(
                    prepared,
                    () => assertTargetCurrent(expected, expected, cfg),
                    profiles,
                  ),
              }),
            ),
        }
      : {}),
    ...(chatTarget && withCurrentSessionSource
      ? {
          withCurrent: async <T>(consume: () => T): Promise<T> => {
            const pending = params.preparedTargets?.flatMap((target) => target.prepareRead() ?? []);
            if (pending?.length) {
              await Promise.all(pending);
            }
            if (
              params.preparedTargets ||
              (chatTarget.projection &&
                chatTarget.resolved &&
                chatTarget.projection.sharingTargetState({
                  key: chatTarget.resolved.canonicalKey,
                  agentId: chatTarget.resolved.agentId,
                }).status === "ready")
            ) {
              return withSelectedStorage(() =>
                consumeSharing(undefined, () => {
                  authorization.assertCurrent();
                  return consume();
                }),
              );
            }
            return withCurrentSessionSource(consume);
          },
          withPreparedCurrent,
        }
      : {}),
    ...(assertAdmittedInputCurrent ? { assertAdmittedInputCurrent } : {}),
    ...(talkSessionTarget ? { talkSessionTarget } : {}),
    ...(recoveryRoute &&
    recoveryTarget?.sessionId &&
    !isIncognitoSessionKey(recoveryRoute.canonicalKey)
      ? {
          dictationRecoveryTarget: {
            identity: JSON.stringify([
              recoveryRoute.agentId,
              recoveryRoute.storePath,
              recoveryRoute.readSource?.databaseIdentity,
              recoveryRoute.readSource?.databaseBirthtime,
              recoveryRoute.storeKey,
              recoveryTarget.sessionId,
              recoveryTarget.lifecycleRevision,
            ]),
            assertCurrent: withPreparedSessionSharingSource({
              targets: [recoveryTarget],
              sourceConfig: getCfg(),
              request: params,
              talk: undefined,
              assertTalkTargetCurrent: () => undefined,
              assertTargetCurrent: (_selected, _expected, cfg, _ensured, prepared) =>
                withSelectedStorage(() =>
                  assertTargetCurrent(
                    recoveryTarget,
                    recoveryTarget,
                    cfg,
                    undefined,
                    prepared,
                    undefined,
                    false,
                  ),
                ),
            }),
          },
        }
      : {}),
    ...(authorizedTargets.length === 1 &&
    authorizedTargets[0]?.resolved &&
    authorizedTargets[0].sessionId
      ? {
          admittedTarget: Object.freeze({
            agentId: authorizedTargets[0].resolved.agentId,
            sessionKey: authorizedTargets[0].resolved.canonicalKey,
            sessionId: authorizedTargets[0].sessionId,
          }),
        }
      : {}),
    recordCreatedSession: createSessionCreationAuthorizationRecorder({
      targets: authorizedTargets,
      talkSessionTarget,
      permitsGeneratedSession,
    }),
    assertCurrent: withPreparedSessionSharingSource({
      targets: authorizedTargets,
      sourceConfig: getCfg(),
      request: params,
      talk: talkInput,
      assertTalkTargetCurrent,
      assertTargetCurrent,
    }),
    assertTargetCurrent: (targetRef: SessionMutationTarget & { ensuredSessionId?: string }) => {
      const currentCfg = params.context.getRuntimeConfig();
      const { target: normalizedTarget, expected } = resolveSessionMutationGuardTarget(
        params.method,
        currentCfg,
        targetRef,
        authorizedTargets,
      );
      const currentTalkTarget = assertTalkTargetCurrent(currentCfg);
      withSelectedStorage(() =>
        assertTargetCurrent(
          normalizedTarget,
          expected,
          currentCfg,
          targetRef.ensuredSessionId,
          undefined,
          currentTalkTarget,
        ),
      );
    },
  };
  authorization.admittedInputAuthority = createSessionSharingInputAuthority(
    params,
    {
      ...authorization,
      withCurrent:
        withCurrentSessionSource && assertAdmittedInputCurrent
          ? (consume) => withCurrentSessionSource(consume, assertAdmittedInputCurrent)
          : withCurrentSessionSource,
      withPreparedCurrent: assertAdmittedInputCurrent
        ? (facts, consume, assertSourceCurrent) =>
            withPreparedCurrent(facts, consume, assertSourceCurrent, assertAdmittedTargetCurrent)
        : authorization.withPreparedCurrent,
    },
    () => consuming.sharing!,
  );
  const adoptCreatedChatTarget: CreatedChatTargetAdoption | undefined = chatTarget
    ? (assertAdoptedEntry) => {
        const currentCfg = params.context.getRuntimeConfig();
        withSelectedStorage(() =>
          assertTargetCurrent(
            chatTarget,
            chatTarget,
            currentCfg,
            undefined,
            undefined,
            undefined,
            true,
            assertAdoptedEntry,
          ),
        );
      }
    : undefined;
  return {
    error: null,
    authorization,
    ...(adoptCreatedChatTarget ? { adoptCreatedChatTarget } : {}),
  };
}
