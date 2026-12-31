import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { ErrorCodes, errorShape } from "../../packages/gateway-protocol/src/index.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import { createAdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { AgentSelectionRequiredError } from "../agents/agent-scope-config.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { isAbortRequestText } from "../auto-reply/reply/abort-primitives.js";
import {
  retainPreparedSessionSharingFacts,
  projectSessionSharingEntry,
} from "../config/sessions/session-accessor.sqlite-entry-cache.js";
import { SessionCanonicalKeyMigrationRequiredError } from "../config/sessions/session-canonical-key-error.js";
import { continuesAutomationStart } from "../config/sessions/session-entry-provenance.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { captureSessionEntryView } from "../config/sessions/session-entry-view.js";
import { matchesSessionParticipationSource } from "../config/sessions/session-participation-source.js";
import {
  bindSynchronousSessionSource,
  composeSessionSourceAssertion,
  releaseSessionSourceAuthorities,
} from "../config/sessions/session-source-authority.js";
import { isConfiguredSessionStoreAgentId } from "../config/sessions/targets-configured-agents.js";
import { sameSessionTranscriptStorePath } from "../config/sessions/transcript-store-identity.js";
import { observeDiagnosticsTimelinePhases } from "../infra/diagnostics-timeline.js";
import { SessionAccessRefusedError } from "../infra/operator-authority-error.js";
import { readDatabasePathIdentitySync } from "../infra/sqlite-worker-identity.js";
import { resolveSessionMethodScope } from "../shared/session-method-scopes-base.js";
import {
  waitForAgentDatabaseWriteAdmission,
  waitForAgentInputAdmission,
} from "../state/agent-database-preparation-context.js";
import {
  isUserProfileCatalogReady,
  prepareUserProfileCatalog,
  prepareUserProfileIdentity,
} from "../state/user-profile-list.js";
import type { PreparedUserProfileIdentity } from "../state/user-profiles.types.js";
import { isBrowserOperatorUiClient, isWebchatClient } from "../utils/message-channel.js";
import { sanitizeChatSendMessageInput } from "./chat-input-sanitize.js";
import {
  bindChatSendSessionAdoption,
  type ChatSendSessionAdoption,
} from "./chat-send-session-adoption.js";
import { errorShapeFromError } from "./error-shape.js";
import {
  admitSessionPrincipalScope,
  decideOperatorAdmission,
  prepareOperatorAdmission,
  refuseSessionPrincipalAccess,
} from "./operator-admission.js";
import { isOperatorRoleEnforcedFor, operatorRoleSubject } from "./operator-role-enforcement.js";
import { resolveGatewayOperatorRoleActor } from "./operator-role-policy.js";
import { retainGatewayOperatorInvocation } from "./operator-run-invocation.js";
import type { QueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import {
  restoreGatewayQueuedOperatorRecovery,
  type RestoredGatewayOperatorAuthority,
} from "./operator-run-recovery.js";
import { hasInvitedSessionWriter } from "./server-methods/sessions-sharing-permissions.js";
import type {
  GatewayClient,
  GatewayRequestContext,
  SessionMutationAuthorization,
} from "./server-methods/shared-types.js";
import {
  prepareSessionDelegatedOperatorAuthority,
  prepareSessionParticipantSystemTurnAuthority,
} from "./session-delegated-operator-source.js";
import {
  isBrowserSessionStop,
  isDirectSessionReadMethod,
  isSessionTargetMethod,
  sessionMethodDatabaseAdmission,
  sessionMutationTargetFields,
} from "./session-method-policy.js";
import { SessionMutationAuthorizationChangedError } from "./session-mutation-authorization-error.js";
import { restoreSessionOperatorSource } from "./session-operator-sources.js";
import { bindSessionParticipationSource } from "./session-participation-authorization.js";
import { resolveSessionSystemTurnProfileId } from "./session-principal-run-authority.js";
import {
  resolveRequestedSessionAgentId,
  resolveRequestedSessionReadAgentSelector,
} from "./session-request-agent.js";
import { withReadySessionRows } from "./session-row-prepared-read.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import {
  prepareSessionMutationAuthorizationRequest,
  sessionMutationTargetChanged,
  type SessionMutationAuthorizationParams,
} from "./session-sharing-authorization.js";
import { admittedSessionSend, sharingIdentity } from "./session-sharing-policy.js";
import {
  prepareSessionMutationFacts,
  SessionMutationFactsUnavailableError,
  type PreparedSessionSourceFacts,
  type SessionFactsRead,
} from "./session-sharing-preparation.js";
import { prepareSessionSharingProfiles } from "./session-sharing-read.js";
import { isSameSessionSharingSource } from "./session-sharing-source.js";
import {
  resolveDirectSessionTargets,
  resolveSessionMutationTargets,
  resolveTalkSessionTargetInput,
} from "./session-sharing-target-input.js";
import { resolveSessionMutationAuthorization } from "./session-sharing.js";
import { prepareTalkSessionTarget } from "./talk/session-target.js";

type SessionPrincipalRunParams = {
  context: GatewayRequestContext;
  profileId: string;
  agentId: string;
  sessionKey: string;
  sessionId?: string;
  storePath?: string;
  operation?: "activity-summary";
  sessionPrincipal?: true;
  preserveRecordedSource?: true;
  retainForRun?: true;
  restored?: RestoredGatewayOperatorAuthority;
  participationCeiling?: import("../agents/participation-ceiling.js").ParticipationCeiling;
  assertCurrent?: () => void;
};

export async function prepareSessionSystemTurnAuthority(
  params: Omit<
    SessionPrincipalRunParams,
    "profileId" | "sessionPrincipal" | "restored" | "participationCeiling"
  > & {
    operatorSource?: QueuedOperatorRecoverySource;
    requiredQueuedStartScope?: "operator.write";
  },
): Promise<(RestoredGatewayOperatorAuthority & { assertCurrent?: () => void }) | undefined> {
  const entry = await readSessionEntryReadOnlyInWorker(
    {
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      storePath: params.storePath,
      projection: "list",
    },
    params.assertCurrent,
  );
  if (!entry) {
    throw new Error("System turn session is unavailable.");
  }
  const restored = params.operatorSource
    ? await restoreGatewayQueuedOperatorRecovery({
        agentId: params.agentId,
        source: params.operatorSource,
        requiredQueuedStartScope: params.requiredQueuedStartScope,
        context: params.context,
        assertCurrent: () => params.assertCurrent?.(),
      })
    : undefined;
  const delegated = await prepareSessionParticipantSystemTurnAuthority({
    context: params.context,
    agentId: params.agentId,
    entry,
    restored,
    assertCurrent: params.assertCurrent,
  });
  if (delegated) {
    return delegated;
  }
  if (restored) {
    return prepareSessionPrincipalRunAuthority({
      ...params,
      profileId: restored.authority.profileId,
      preserveRecordedSource: true,
      restored,
    });
  }
  const profileId = resolveSessionSystemTurnProfileId(entry);
  return profileId
    ? prepareSessionPrincipalRunAuthority({ ...params, profileId, sessionPrincipal: true })
    : undefined;
}

export async function prepareSessionPrincipalRunAuthority(
  params: SessionPrincipalRunParams,
): Promise<
  RestoredGatewayOperatorAuthority & {
    assertCurrent: () => void;
    storePath: string;
    participationCeiling?: import("../agents/participation-ceiling.js").ParticipationCeiling;
  }
> {
  let admitted = params.restored;
  let identity: PreparedUserProfileIdentity | undefined;
  let sharing: ReturnType<typeof resolveSessionMutationAuthorization>["authorization"];
  let storePath: string | undefined;
  let withoutRole = false;
  const release = () => {
    sharing?.release?.();
    admitted?.release();
    identity?.release();
  };
  try {
    const assertCurrent = () => params.assertCurrent?.();
    assertCurrent();
    const getConfig = params.context.getCommittedRuntimeConfig ?? params.context.getRuntimeConfig;
    const recap = params.operation === "activity-summary";
    if (!admitted && !recap && params.profileId !== GATEWAY_OWNER_PROFILE_ID) {
      identity = await prepareUserProfileIdentity(params.profileId);
      const subject = operatorRoleSubject(identity.readCurrentProfile());
      const enforced = isOperatorRoleEnforcedFor(getConfig(), subject);
      withoutRole = !enforced && !subject.openclawIdMember;
      admitted = await restoreSessionOperatorSource({
        context: params.context,
        profileId: params.profileId,
        identity,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        storePath: params.storePath,
        memberOnly: !params.preserveRecordedSource && enforced && !subject.openclawIdMember,
        assertCurrent,
      });
    }
    const bindSessionScope = recap || admitted !== undefined;
    if (!admitted) {
      const { profileId, agentId, operation } = params;
      const automation =
        params.sessionPrincipal &&
        withoutRole &&
        continuesAutomationStart(await readSessionEntryReadOnlyInWorker(params, assertCurrent));
      const start = { scopes: ["operator.write"], gatewayAccessGrant: null, assignedRole: null };
      const facts = automation
        ? ({ kind: "recorded", snapshot: { profileId, ...start }, agentId } as const)
        : ({ kind: "person", operation, snapshot: { profileId }, agentId } as const);
      admitted = decideOperatorAdmission(
        facts,
        await prepareOperatorAdmission(facts, params.context),
      );
      const { authority } = admitted;
      admitted.authority = createAdmittedRunOperatorAuthority({ ...authority, roleOnly: true });
    }
    const { scopes, openclawIdPrincipal } = admitted.authority;
    const ceiling = params.participationCeiling;
    const delegatedTarget =
      Boolean(params.preserveRecordedSource && ceiling) &&
      ceiling?.sessionKey !== params.sessionKey;
    if (
      ceiling &&
      (ceiling.profileId !== params.profileId ||
        (ceiling.sessionKey !== params.sessionKey && !delegatedTarget))
    ) {
      throw new Error("Participation source does not match its original target.");
    }
    const requiredScope = ceiling ? "operator.sessions.read" : "operator.sessions.write";
    const sessionScope = admitSessionPrincipalScope(
      admitted.authority,
      requiredScope,
      params.operation,
    );
    const client: GatewayClient = {
      connect: {
        minProtocol: 1,
        maxProtocol: 1,
        client: { id: "gateway-client", version: "internal", platform: "node", mode: "backend" },
        role: "operator",
        scopes: [...scopes],
      },
      internal: {
        syntheticClient: true,
        operatorRoleActor: { kind: "operator", profileId: params.profileId },
        openclawIdPrincipal,
        ...(delegatedTarget ? { operatorRunAuthority: admitted.authority } : {}),
      },
    };
    const assertPrincipalCurrent = composeSessionSourceAssertion(
      [params.assertCurrent],
      undefined,
      {
        synchronousCheck: true,
      },
    );
    const resolved = await resolveSessionMutationAuthorizationAsync({
      client,
      context: params.context,
      method: "chat.send",
      ...(ceiling ? { participationRequired: true as const } : {}),
      sessionScope: bindSessionScope ? sessionScope : undefined,
      requestParams: { agentId: params.agentId, sessionKey: params.sessionKey },
      assertInvocationCurrent: assertPrincipalCurrent,
      assertPrincipalTargetCurrent: (target) => {
        const origin = delegatedTarget ? undefined : ceiling?.source;
        if (
          !target ||
          target.agentId !== params.agentId ||
          (target.entry.archivedAt !== undefined && !recap) ||
          (delegatedTarget && !target.entry.delegatedOperatorSource) ||
          (origin &&
            !matchesSessionParticipationSource(
              { sessionKey: params.sessionKey, source: origin },
              target,
              resolveAgentWorkspaceDir(getConfig(), params.agentId),
            )) ||
          (params.sessionPrincipal &&
            resolveSessionSystemTurnProfileId(target.entry) !== params.profileId) ||
          (params.storePath !== undefined &&
            target.storePath !== params.storePath &&
            !sameSessionTranscriptStorePath(params.storePath, target.readSource?.path))
        ) {
          throw new SessionAccessRefusedError("Session is unavailable for this principal.");
        }
        storePath = target.readSource?.path ?? target.storePath;
      },
    });
    sharing = resolved.authorization;
    if (resolved.error) {
      refuseSessionPrincipalAccess(resolved.error, params.operation);
    }
    if (
      !sharing ||
      !captureSessionEntryView(params, params.retainForRun ? [] : ["sessionId"]).matches(
        sharing.admittedTarget,
      )
    ) {
      throw new SessionAccessRefusedError("Session is unavailable for this principal.");
    }
    const sharingSource = sharing.assertAdmittedInputCurrent ?? sharing.assertCurrent;
    bindSynchronousSessionSource(sharingSource);
    const assertAccessCurrent = composeSessionSourceAssertion(
      [assertPrincipalCurrent, sharingSource],
      undefined,
      { synchronousCheck: true },
    );
    assertAccessCurrent();
    if (!storePath) {
      throw new SessionAccessRefusedError("Session is unavailable for this principal.");
    }
    if (recap || (params.retainForRun && !ceiling && sharing.participationCeiling)) {
      admitted = retainGatewayOperatorInvocation(admitted, sharing.retainForRun?.());
    }
    return {
      ...admitted,
      release,
      assertCurrent: assertAccessCurrent,
      storePath,
      participationCeiling: sharing.participationCeiling,
    };
  } catch (error) {
    release();
    throw error;
  }
}

type ChatCreation = Parameters<
  NonNullable<SessionMutationAuthorization["recordCreatedSession"]>
>[0];
const pendingChatCreations = new WeakMap<GatewayClient, Set<(created: ChatCreation) => void>>();

export async function resolveSessionMutationAuthorizationAsync({
  preparationSignal,
  ...request
}: Parameters<typeof resolveSessionMutationAuthorization>[0] & {
  assertInvocationCurrent?: () => void;
  preparationSignal?: AbortSignal;
}): Promise<ReturnType<typeof resolveSessionMutationAuthorization>> {
  preparationSignal?.throwIfAborted();
  request.assertInvocationCurrent?.();
  const requestPreparation = prepareSessionMutationAuthorizationRequest(request);
  if (!requestPreparation.ok) {
    return { error: requestPreparation.error };
  }
  if (!requestPreparation.requiresSessionFacts || request.method === "sessions.list") {
    return { error: null };
  }
  let params = { ...request, ...requestPreparation.params };
  const directTargets = resolveDirectSessionTargets(params.method, params.requestParams);
  if (params.method === "sessions.describe") {
    const projection = getSessionRowProjection(params.context);
    if (!projection) {
      return resolveSessionMutationAuthorization(params);
    }
    return withReadySessionRows(
      projection,
      (cfg) =>
        directTargets.flatMap((target) => {
          const agent = resolveRequestedSessionAgentId(
            cfg,
            target.sessionKey,
            target.agentId,
            "read",
          );
          return agent.ok ? [{ key: target.sessionKey, agentId: agent.agentId }] : [];
        }),
      (sessionRowRead) => {
        params.assertInvocationCurrent?.();
        return resolveSessionMutationAuthorization({ ...params, sessionRowRead });
      },
    );
  }
  const talk = resolveTalkSessionTargetInput(
    params.method,
    params.requestParams,
    params.client?.connId,
  );
  if (talk && !params.preparedTalkSessionTarget) {
    try {
      params = {
        ...params,
        preparedTalkSessionTarget:
          talk.kind === "relay"
            ? talk.target
            : await prepareTalkSessionTarget(params.context.getRuntimeConfig(), talk.sessionKey),
      };
    } catch (error) {
      return {
        error: errorShape(
          ErrorCodes.INVALID_REQUEST,
          String(error instanceof Error ? error.message : error),
        ),
      };
    }
    params.assertInvocationCurrent?.();
  }
  const targets = params.preparedTalkSessionTarget
    ? [
        {
          sessionKey: params.preparedTalkSessionTarget.canonicalKey,
          agentId: params.preparedTalkSessionTarget.agentId,
        },
      ]
    : [
        ...directTargets,
        ...(resolveSessionMutationTargets({
          ...params,
          ...(params.method === "session.typing" &&
          params.sessionScope === "operator.sessions.write"
            ? { participationRequired: true as const }
            : {}),
        }) ?? []),
      ];
  if (targets.length === 0 && !params.sessionScope && !isSessionTargetMethod(params.method)) {
    return resolveSessionMutationAuthorization(params);
  }
  const cfg = params.context.getRuntimeConfig();
  if (
    params.databaseAdmission === "read" &&
    params.method !== "sessions.github.options" &&
    params.method !== "sessions.github.readiness" &&
    !talk &&
    !params.preparedTalkSessionTarget &&
    !params.preparedTargets &&
    !params.preparedSharing &&
    !params.preparedProfiles &&
    !params.expectedTarget &&
    !params.participationRequired &&
    !params.participantRunAuthority &&
    params.sessionScope !== "operator.sessions.write" &&
    !requestPreparation.authorizesAgentRun &&
    (isDirectSessionReadMethod(params.method) ||
      resolveSessionMethodScope(params.method, params.requestParams) ===
        "operator.sessions.read") &&
    targets.length === directTargets.length &&
    sessionMutationTargetFields(params.method).length === 0 &&
    !params.client?.internal?.syntheticClient &&
    !params.client?.internal?.operatorRunAuthority
  ) {
    const resident = getSessionRowProjection(params.context);
    const actor = resolveGatewayOperatorRoleActor(params.client);
    const profile = sharingIdentity(params.client, actor)?.id;
    const roleProfile = actor?.kind === "operator" ? actor.profileId : undefined;
    const aliases = params.client?.preparedSessionProfile?.aliases;
    if (
      (!profile || aliases?.has(profile)) &&
      (!roleProfile || aliases?.has(roleProfile)) &&
      (targets.length === 0 ||
        (resident &&
          targets.every(({ sessionKey, agentId }) => {
            const owner = resolveRequestedSessionAgentId(cfg, sessionKey, agentId, "read");
            return (
              owner.ok &&
              resident.exactSharingTarget(cfg, { key: sessionKey, agentId: owner.agentId }) !==
                undefined
            );
          })))
    ) {
      return resolveSessionMutationAuthorization(params, targets.length > 0 ? resident : undefined);
    }
  }
  const startsSessionRun = params.method === "chat.send" || params.method === "agent";
  const sessionAccessOnly =
    params.method === "chat.send" ||
    params.method === "sessions.send" ||
    params.method === "sessions.dispatch" ||
    (params.method === "sessions.goal.update" && requestPreparation.authorizesAgentRun);
  const chatParams =
    params.method === "chat.send" ? asOptionalRecord(params.requestParams) : undefined;
  const chatMessage =
    typeof chatParams?.message === "string"
      ? sanitizeChatSendMessageInput(chatParams.message)
      : undefined;
  const stopCommand =
    !params.participationRequired &&
    chatParams?.suppressCommandInterpretation !== true &&
    chatParams?.widgetPrompt !== true &&
    chatParams?.intent === undefined &&
    chatMessage?.ok === true &&
    isAbortRequestText(chatMessage.message);
  const chatStartup =
    params.method === "chat.send" && !stopCommand ? params.context.agentDatabaseStartup : undefined;
  using phases = observeDiagnosticsTimelinePhases("sessionAuthority.profiles");
  const preparedProfiles = await prepareSessionSharingProfiles(params.client);
  preparationSignal?.throwIfAborted();
  phases.mark("sessionAuthority.targets");
  const reads: Array<{ release: () => void }> = [];
  const creationReleases: Array<() => void> = [];
  let active = true;
  let transferred = false;
  const release = () => {
    active = false;
    for (const read of reads.splice(0)) {
      read.release();
    }
    for (const stop of creationReleases.splice(0)) {
      stop();
    }
  };
  let references = 0;
  let childParticipation: Awaited<ReturnType<typeof prepareSessionDelegatedOperatorAuthority>>;
  const retain = () => {
    if (!active) {
      throw new Error("Session authorization has been released");
    }
    references += 1;
    let retained = true;
    return () => {
      if (!retained) {
        return;
      }
      retained = false;
      references -= 1;
      if (references === 0) {
        release();
      }
    };
  };
  const releaseRequest = retain();
  const readPreparedTargetFacts = (
    retained: SessionFactsRead<PreparedSessionSourceFacts>,
    readSource: PreparedSessionSourceFacts["readSource"],
    sessionKey: string,
  ) => {
    const readCurrent = () => {
      try {
        return retained.readCurrent(params.context.getRuntimeConfig());
      } catch (error) {
        if (error instanceof SessionMutationFactsUnavailableError) {
          throw sessionMutationTargetChanged(params.method, sessionKey);
        }
        throw error;
      }
    };
    let previousFacts: ReturnType<typeof readCurrent> | undefined;
    let preparedRead: import("./session-sharing-read.js").PreparedMutationSharing;
    return {
      storageTarget: retained.storageTarget,
      readSource,
      bindCreation: retained.bindCreation,
      followRegistration: retained.followRegistration,
      prepareRead: retained.prepareRead,
      read: () => {
        const facts = readCurrent();
        if (facts === previousFacts) {
          return preparedRead;
        }
        previousFacts = facts;
        return (preparedRead = {
          target: facts.target && { ...facts.target, readSource },
          storageTarget: retained.storageTarget,
          members: [],
          isMember: (identityId: string) => facts.membership.has(identityId),
          memberAccess: (identityId: string) => facts.memberAccess?.[identityId],
          assertCurrent: () => {
            readCurrent();
          },
        });
      },
    };
  };
  try {
    const uniqueTargets = targets.filter(
      (target, index) =>
        targets.findIndex(
          (candidate) =>
            candidate.sessionKey === target.sessionKey && candidate.agentId === target.agentId,
        ) === index,
    );
    const preparedTargets: (NonNullable<
      SessionMutationAuthorizationParams["preparedTargets"]
    >[number] & {
      absent?: boolean;
      storageTarget: import("./session-sharing-read.js").PreparedMutationSharing["storageTarget"];
    })[] = [];
    let invitedSessionWriter = false;
    for (const target of uniqueTargets) {
      const selector =
        params.method === "sessions.resolve"
          ? resolveRequestedSessionReadAgentSelector(cfg, target.agentId)
          : undefined;
      if (selector && !selector.ok) {
        release();
        return { error: selector.error };
      }
      const input = resolveRequestedSessionAgentId(
        cfg,
        target.sessionKey,
        selector?.value ?? target.agentId,
        params.databaseAdmission ?? sessionMethodDatabaseAdmission(params.method),
      );
      if (!input.ok) {
        release();
        return { error: input.error };
      }
      if (chatStartup?.hasPendingAgents) {
        await waitForAgentDatabaseWriteAdmission(input.agentId, {
          owner: chatStartup,
          signal: preparationSignal,
        });
        preparationSignal?.throwIfAborted();
        request.assertInvocationCurrent?.();
      }
      preparationSignal?.throwIfAborted();
      const retained = await prepareSessionMutationFacts({
        cfg,
        sessionKey: target.sessionKey,
        agentId: input.agentId,
        allowMissing: true,
        reuseAdmittedStore:
          isBrowserSessionStop(params.method, params.requestParams, params.client) &&
          isConfiguredSessionStoreAgentId(cfg, input.agentId),
        followLifecycle: params.method === "chat.send",
        followTranscript: params.method === "chat.send",
        sessionAccessOnly,
      });
      reads.push(retained);
      preparationSignal?.throwIfAborted();
      const initialFacts = retained.readCurrent(cfg);
      if (
        params.method === "chat.send" &&
        !stopCommand &&
        initialFacts.membership.size > 0 &&
        (isBrowserOperatorUiClient(params.client?.connect?.client) ||
          isWebchatClient(params.client?.connect?.client))
      ) {
        const catalog = isUserProfileCatalogReady() ? undefined : await prepareUserProfileCatalog();
        try {
          invitedSessionWriter = hasInvitedSessionWriter(
            cfg,
            catalog ? retained.readCurrent(cfg) : initialFacts,
          );
        } finally {
          catalog?.release();
        }
      }
      if (!initialFacts.target && startsSessionRun) {
        const { getSubagentRunsForChildSession } =
          await import("../agents/subagents/registry/subagent-registry-memory.js");
        for (const run of getSubagentRunsForChildSession(target.sessionKey, input.agentId)) {
          if (run.requiresCompletionAuthority) {
            throw new Error("Constrained child requires its original session source.");
          }
        }
      }
      const inherited = params.client?.internal?.operatorRunAuthority;
      if (startsSessionRun && initialFacts.target?.entry.delegatedOperatorSource) {
        childParticipation = await prepareSessionDelegatedOperatorAuthority({
          context: params.context,
          agentId: input.agentId,
          entry: initialFacts.target.entry,
          authority: inherited,
          assertCurrent: params.assertInvocationCurrent,
        });
        if (childParticipation) {
          creationReleases.push(childParticipation.release);
        }
      }
      const participantRunAuthority = startsSessionRun
        ? (childParticipation?.authority ??
          (inherited?.participationCeiling ? inherited : undefined))
        : undefined;
      if (participantRunAuthority) {
        params = {
          ...params,
          participantRunAuthority,
          participationRequired: undefined,
          assertInvocationCurrent: composeSessionSourceAssertion([
            params.assertInvocationCurrent,
            () => participantRunAuthority.signal?.throwIfAborted(),
          ]),
        };
      }
      preparedTargets.push({
        ...target,
        absent: !initialFacts.target,
        ...readPreparedTargetFacts(retained, initialFacts.readSource, target.sessionKey),
      });
    }
    for (;;) {
      const pending = preparedTargets.flatMap((target) => target.prepareRead() ?? []);
      if (pending.length === 0) {
        break;
      }
      await Promise.all(pending);
      preparationSignal?.throwIfAborted();
    }
    phases.mark("sessionAuthority.policy");
    preparationSignal?.throwIfAborted();
    params.assertInvocationCurrent?.();
    const result = resolveSessionMutationAuthorization({
      ...params,
      preparedProfiles,
      preparedTargets,
    });
    if (!result.authorization) {
      release();
      return result;
    }
    const authorization = result.authorization;
    if (childParticipation) {
      authorization.participationCeiling = childParticipation.authority.participationCeiling;
    }
    if (authorization.release) {
      creationReleases.push(authorization.release);
    }
    const admitted = authorization.admittedTarget;
    if (chatMessage?.ok && chatStartup?.hasPendingAgents && admitted) {
      await waitForAgentInputAdmission(admitted.agentId, {
        cfg,
        sessionKey: admitted.sessionKey,
        owner: chatStartup,
        signal: preparationSignal,
        rejectWhileAccessUnavailable: true,
      });
      preparationSignal?.throwIfAborted();
      params.assertInvocationCurrent?.();
    }
    const prepareWorkerGrant = authorization.prepareWorkerGrant;
    if (prepareWorkerGrant) {
      authorization.prepareWorkerGrant = async (source) => {
        const releaseAuthorization = retain();
        try {
          const grant = await prepareWorkerGrant(source);
          return {
            ...grant,
            release: () =>
              releaseSessionSourceAuthorities([{ release: releaseAuthorization }, grant]),
          };
        } catch (error) {
          await releaseSessionSourceAuthorities([{ release: releaseAuthorization }], [error]);
          throw error;
        }
      };
    }
    const findStorageTarget = (sessionKey: string, agentId?: string) =>
      preparedTargets.find(
        ({ storageTarget }) =>
          storageTarget.canonicalKey === sessionKey && storageTarget.agentId === agentId,
      );
    const { adoptCreatedChatTarget, ...publicResult } = result;
    const adoptConcurrentSessionCreation: ChatSendSessionAdoption | undefined =
      params.method === "chat.send" && adoptCreatedChatTarget
        ? async ({ sessionKey, agentId, assertAdoptedEntry, creation }) => {
            const selected = findStorageTarget(sessionKey, agentId);
            if (!active || !selected) {
              throw sessionMutationTargetChanged(params.method, sessionKey);
            }
            if (selected.absent) {
              const currentCfg = params.context.getRuntimeConfig();
              const retained = await prepareSessionMutationFacts({
                cfg: currentCfg,
                sessionKey: selected.storageTarget.canonicalKey,
                agentId: selected.storageTarget.agentId,
                allowMissing: true,
                followLifecycle: true,
                followTranscript: true,
                sessionAccessOnly,
              });
              if (!active) {
                retained.release();
                throw sessionMutationTargetChanged(params.method, sessionKey);
              }
              reads.push(retained);
              const facts = retained.readCurrent(currentCfg);
              if (
                !facts.target ||
                (creation && !creation.matches(facts.target.entry)) ||
                !isSameSessionSharingSource(
                  { readSource: facts.readSource, storePath: facts.target.storePath },
                  { readSource: selected.readSource, storePath: facts.target.storePath },
                ) ||
                facts.membership.size > 0 ||
                facts.target.entry.delegatedOperatorSource
              ) {
                throw sessionMutationTargetChanged(params.method, sessionKey);
              }
              Object.assign(
                selected,
                readPreparedTargetFacts(retained, facts.readSource, sessionKey),
              );
              selected.absent = false;
            }
            adoptCreatedChatTarget(assertAdoptedEntry);
          }
        : undefined;
    const client = params.client;
    const pending = preparedTargets[0];
    if (
      client &&
      adoptConcurrentSessionCreation &&
      pending?.absent &&
      !stopCommand &&
      !params.participationRequired
    ) {
      const listeners =
        pendingChatCreations.get(client) ?? new Set<(created: ChatCreation) => void>();
      pendingChatCreations.set(client, listeners);
      const { canonicalKey, agentId, storePath } = pending.storageTarget;
      let siblingCreation: ReturnType<typeof captureSessionEntryView> | undefined;
      const onCreated = (created: ChatCreation) => {
        if (
          created.sessionKey === canonicalKey &&
          created.agentId === agentId &&
          created.storePath === storePath
        ) {
          listeners.delete(onCreated);
          siblingCreation = captureSessionEntryView(created.entry, [
            "sessionId",
            "lifecycleRevision",
          ]);
        }
      };
      listeners.add(onCreated);
      creationReleases.push(() => {
        listeners.delete(onCreated);
      });
      adoptConcurrentSessionCreation.beforeAdmission = () =>
        siblingCreation && pending.absent
          ? adoptConcurrentSessionCreation({
              sessionKey: canonicalKey,
              agentId,
              creation: siblingCreation,
              assertAdoptedEntry: () => {},
            })
          : undefined;
    }
    const response = {
      ...publicResult,
      authorization: {
        ...authorization,
        ...(invitedSessionWriter ? { hasInvitedSessionWriter: true as const } : {}),
        followRegistration: (_target, change) => {
          for (const prepared of preparedTargets) {
            prepared.followRegistration?.(change);
          }
        },
        readTargetSharing: ({ sessionKey, agentId }) => {
          const selected = findStorageTarget(sessionKey, agentId);
          if (!selected) {
            throw sessionMutationTargetChanged(params.method, sessionKey);
          }
          authorization.assertTargetCurrent(selected);
          return selected.read();
        },
        retain,
        retainForRun: () => ({
          ...((startsSessionRun ||
            params.method === "sessions.send" ||
            params.method === "sessions.steer") &&
            authorization.admittedTarget && {
              [admittedSessionSend]: authorization.admittedTarget,
            }),
          participationCeiling: bindSessionParticipationSource(
            authorization.participationCeiling,
            () => preparedTargets[0]?.read().target,
            params.context.getRuntimeConfig,
            authorization.assertAdmittedInputCurrent ?? authorization.assertCurrent,
          ),
          participationAuthority: childParticipation?.authority,
          assertCurrent: authorization.assertAdmittedInputCurrent ?? authorization.assertCurrent,
          assertFenceCurrent: authorization.assertAdmittedInputCurrent,
          release: retain(),
        }),
        release: () => {
          if (!transferred) {
            releaseRequest();
          }
        },
        takeRelease: () => {
          transferred = true;
          return releaseRequest;
        },
        recordCreatedSession: (created) => {
          authorization.recordCreatedSession?.(created);
          if (!created.entry) {
            return;
          }
          const identity = readDatabasePathIdentitySync(
            created.readSource?.path ?? created.storePath,
          );
          const retained = retainPreparedSessionSharingFacts({
            databaseIdentity: identity.key,
            sessionKey: created.sessionKey,
            followLifecycle: params.method === "chat.send",
            followTranscript: params.method === "chat.send",
            entry: projectSessionSharingEntry(created.entry),
            membership: new Set(),
          });
          creationReleases.push(retained.release);
          const storageTarget = {
            agentId: created.agentId,
            canonicalKey: created.sessionKey,
            storePath: created.storePath,
          };
          const readScope = sessionAccessOnly ? "session-access" : "sharing";
          const read = () => {
            const current = retained.readCurrent(readScope);
            if (!active || !current?.entry) {
              throw sessionMutationTargetChanged(params.method, created.sessionKey);
            }
            return {
              target: {
                agentId: created.agentId,
                canonicalKey: created.sessionKey,
                storeKey: created.sessionKey,
                storeKeys: [created.sessionKey],
                storePath: created.storePath,
                readSource: created.readSource,
                entry: current.entry,
              },
              storageTarget,
              members: [],
              isMember: (identityId: string) => current.membership.has(identityId),
              memberAccess: (identityId: string) => current.memberAccess?.[identityId],
              assertCurrent: () => {
                if (!active || !retained.readCurrent(readScope)) {
                  throw sessionMutationTargetChanged(params.method, created.sessionKey);
                }
              },
            };
          };
          const selected = findStorageTarget(created.sessionKey, created.agentId);
          if (selected) {
            selected.prepareRead = retained.prepareRead;
            selected.read = read;
            selected.readSource = created.readSource ?? selected.readSource;
            if (client && adoptConcurrentSessionCreation) {
              pendingChatCreations.get(client)?.forEach((notify) => notify(created));
            }
          } else {
            preparedTargets.push({
              sessionKey: created.sessionKey,
              agentId: created.agentId,
              storageTarget,
              readSource: created.readSource,
              prepareRead: retained.prepareRead,
              read,
              bindCreation: () => {},
            });
          }
        },
      } satisfies SessionMutationAuthorization,
    };
    if (adoptConcurrentSessionCreation) {
      bindChatSendSessionAdoption(response.authorization, adoptConcurrentSessionCreation);
    }
    return response;
  } catch (error) {
    release();
    if (
      !talk &&
      !(error instanceof AgentSelectionRequiredError) &&
      !(error instanceof SessionCanonicalKeyMigrationRequiredError)
    ) {
      throw error;
    }
    return {
      error:
        error instanceof SessionMutationAuthorizationChangedError
          ? error.error
          : errorShapeFromError(ErrorCodes.INVALID_REQUEST, error),
    };
  }
}
