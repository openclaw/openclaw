import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { ErrorCodes, errorShape } from "../../packages/gateway-protocol/src/index.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import {
  assertAdmittedRunOperatorAuthority,
  createAdmittedRunOperatorAuthority,
  type AdmittedRunOperatorAuthority,
} from "../agents/admitted-run-context.js";
import { AgentSelectionRequiredError } from "../agents/agent-scope-config.js";
import { isAbortRequestText } from "../auto-reply/reply/abort-primitives.js";
import {
  retainPreparedSessionSharingFacts,
  projectSessionSharingEntry,
} from "../config/sessions/session-accessor.sqlite-entry-cache.js";
import { SessionCanonicalKeyMigrationRequiredError } from "../config/sessions/session-canonical-key-error.js";
import {
  bindSynchronousSessionSource,
  composeSessionSourceAssertion,
  releaseSessionSourceAuthorities,
} from "../config/sessions/session-source-authority.js";
import { sameSessionTranscriptStorePath } from "../config/sessions/transcript-store-identity.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { observeDiagnosticsTimelinePhases } from "../infra/diagnostics-timeline.js";
import { readDatabasePathIdentitySync } from "../infra/sqlite-worker-identity.js";
import {
  intersectOperatorScopes,
  resolveMissingOperatorScope,
} from "../shared/operator-scope-compat.js";
import { waitForAgentInputAdmission } from "../state/agent-database-preparation-context.js";
import { resolveDatabasePath } from "../state/openclaw-state-db.paths.js";
import {
  prepareUserProfileIdentity,
  readResidentGatewayOwnerProfile,
} from "../state/user-profile-list.js";
import { sanitizeChatSendMessageInput } from "./chat-input-sanitize.js";
import {
  bindChatSendSessionAdoption,
  readPreparedTargetFacts,
  type ChatSendSessionAdoption,
} from "./chat-send-session-adoption.js";
import { errorShapeFromError } from "./error-shape.js";
import { resolveGatewayOperatorAccessAuthority } from "./operator-access-policy.js";
import { isNamedOperatorRoleEnforcementEnabled } from "./operator-role-enforcement.js";
import { resolveOperatorRolePolicyForAssignment } from "./operator-role-policy.js";
import {
  captureGatewayOperatorRunAuthority,
  intersectOperatorRunModelPolicy,
} from "./operator-run-authority.js";
import type {
  GatewayClient,
  GatewayRequestContext,
  SessionMutationAuthorization,
} from "./server-methods/shared-types.js";
import { sessionMethodDatabaseAdmission, isSessionTargetMethod } from "./session-method-policy.js";
import { SessionMutationAuthorizationChangedError } from "./session-mutation-authorization-error.js";
import { restoreSessionOperatorSource } from "./session-operator-sources.js";
import { resolveRequestedSessionAgentId } from "./session-request-agent.js";
import { withReadySessionRows } from "./session-row-prepared-read.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import {
  prepareSessionMutationAuthorizationRequest,
  sessionMutationTargetChanged,
  type SessionMutationAuthorizationParams,
} from "./session-sharing-authorization.js";
import { prepareSessionMutationFacts } from "./session-sharing-preparation.js";
import { prepareSessionSharingProfiles } from "./session-sharing-read.js";
import { isSameSessionSharingSource } from "./session-sharing-source.js";
import {
  resolveDirectSessionTargets,
  resolveSessionMutationTargets,
  resolveTalkSessionTargetInput,
} from "./session-sharing-target-input.js";
import { resolveSessionMutationAuthorization } from "./session-sharing.js";
import { prepareTalkSessionTarget } from "./talk/session-target.js";

/** An explicit non-human assignment must not fall back to a former human creator. */
export function resolveSessionSystemTurnProfileId(
  entry: Pick<SessionEntry, "owner" | "createdActor"> | undefined,
): string | undefined {
  const actor = entry?.owner
    ? entry.owner.actor
    : entry?.createdActor?.type === "human" && entry.createdActor.source === "profile"
      ? entry.createdActor
      : undefined;
  if (actor?.type !== "human") {
    return undefined;
  }
  const profileId = actor.id?.trim();
  if (!profileId) {
    throw new Error("Session owner has no current profile identity");
  }
  return profileId;
}

/** Admit a new input as a recorded person using only that person's current grants. */
export async function prepareSessionPrincipalRunAuthority(
  params: Parameters<typeof prepareSessionPrincipalRunAccess>[0],
): Promise<{ authority: AdmittedRunOperatorAuthority; release: () => void }> {
  const source = await prepareSessionPrincipalRunAccess(params);
  let admitted: Awaited<ReturnType<typeof captureGatewayOperatorRunAuthority>>;
  try {
    admitted = await captureGatewayOperatorRunAuthority({
      client: source.client,
      context: params.context,
      sourceAuthority: source,
    });
    if (!admitted) {
      throw new Error("Session principal has no current run authority.");
    }
    const original = source.recordedOperatorAuthority;
    if (original) {
      const current = admitted.authority;
      admitted.authority = createAdmittedRunOperatorAuthority({
        ...current,
        scopes: intersectOperatorScopes(current.scopes, original.scopes),
        gatewayAccessGrant: original.gatewayAccessGrant,
        recoverySnapshot: original.recoverySnapshot,
        channelRecoverySource: original.channelRecoverySource,
        get modelPolicy() {
          return intersectOperatorRunModelPolicy(original.modelPolicy, current.modelPolicy);
        },
      });
    }
    return admitted;
  } catch (error) {
    if (admitted) {
      admitted.release();
    } else {
      source.release();
    }
    throw error;
  }
}

// A revoked or changed source throws instead of yielding stale scopes.
function currentRecordedScopes(authority: AdmittedRunOperatorAuthority): readonly string[] {
  authority.assertCurrent();
  return authority.scopes;
}

/** Resolve a recorded person against current grants and an existing exact session. */
async function prepareSessionPrincipalRunAccess(params: {
  context: GatewayRequestContext;
  profileId: string;
  agentId: string;
  sessionKey: string;
  sessionId: string;
  storePath?: string;
  /** System turns retain the session's principal, rather than an explicit input sender. */
  sessionPrincipal?: true;
  /** Restart continuations retain a recorded original source when one exists. */
  preserveRecordedSource?: true;
  /** Host-restored interrupted requester, not session ownership or caller-supplied attribution. */
  recoveredOperatorAuthority?: AdmittedRunOperatorAuthority;
  assertCurrent?: () => void;
}) {
  params.assertCurrent?.();
  const getConfig = params.context.getCommittedRuntimeConfig ?? params.context.getRuntimeConfig;
  const preserveRecordedSource =
    params.preserveRecordedSource || params.recoveredOperatorAuthority !== undefined;
  const identity = await prepareUserProfileIdentity(params.profileId);
  const ownerProfilePath = resolveDatabasePath();
  let sharing: ReturnType<typeof resolveSessionMutationAuthorization>["authorization"];
  let recorded:
    | Pick<
        NonNullable<Awaited<ReturnType<typeof restoreSessionOperatorSource>>>,
        "authority" | "release"
      >
    | undefined;
  const release = () => {
    sharing?.release?.();
    recorded?.release();
    identity.release();
  };
  const readScopes = () => {
    const profile = identity.readCurrentProfile();
    let scopes: readonly string[] | undefined;
    // The recorded principal must itself remain the Gateway owner; this is never a fallback.
    if (params.profileId === GATEWAY_OWNER_PROFILE_ID) {
      if (readResidentGatewayOwnerProfile(ownerProfilePath)?.id !== params.profileId) {
        throw new Error("Session principal is no longer the Gateway owner.");
      }
      scopes = ["operator.admin"];
    } else {
      const cfg = getConfig();
      // Without roles a profile carries no authority of its own; only the person's recorded
      // authenticated source for this session supplies it.
      scopes =
        recorded &&
        (recorded.authority.openclawIdPrincipal?.kind === "member" ||
          recorded.authority.openclawIdPrincipal?.kind === "owner" ||
          !isNamedOperatorRoleEnforcementEnabled(cfg))
          ? currentRecordedScopes(recorded.authority)
          : resolveOperatorRolePolicyForAssignment(
              params.profileId,
              profile.assignedRole,
              cfg,
              profile.githubLogin ?? null,
            )?.scopes;
    }
    if (scopes && preserveRecordedSource && recorded) {
      // Session admission must see the original ceiling, not a later, broader role grant.
      scopes = intersectOperatorScopes(scopes, currentRecordedScopes(recorded.authority));
    }
    if (!scopes || resolveMissingOperatorScope(["operator.sessions.write"], scopes) !== null) {
      throw new Error("Session principal has no current run authority.");
    }
    return scopes;
  };
  try {
    // Fresh role-based principals keep their existing admission semantics. A
    // restart may additionally transfer the original authenticated custody;
    // source-less legacy sessions remain non-durable when roles authorize them.
    if (params.recoveredOperatorAuthority) {
      const authority = params.recoveredOperatorAuthority;
      assertAdmittedRunOperatorAuthority(authority);
      authority.assertCurrent();
      if (authority.profileId !== params.profileId) {
        throw new Error("Interrupted requester identity changed.");
      }
      recorded = { authority, release: authority.retain?.() ?? (() => {}) };
    } else if (params.profileId !== GATEWAY_OWNER_PROFILE_ID) {
      recorded = await restoreSessionOperatorSource({
        context: params.context,
        profileId: params.profileId,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        storePath: params.storePath,
        memberOnly: !preserveRecordedSource && isNamedOperatorRoleEnforcementEnabled(getConfig()),
        assertCurrent: () => params.assertCurrent?.(),
      });
    }
    const scopes = readScopes();
    const original = preserveRecordedSource ? recorded?.authority : undefined;
    // Recovery already resumed the accepted grant; a fresh authorization is a different request.
    const access = original
      ? undefined
      : resolveGatewayOperatorAccessAuthority(params.profileId, getConfig(), {
          requireLivePolicySet: true,
          openclawIdPrincipal: recorded?.authority.openclawIdPrincipal,
        });
    // A policy adapter identifies the resolved person without manufacturing a transport grant.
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
        openclawIdPrincipal: recorded?.authority.openclawIdPrincipal,
      },
    };
    const assertPrincipalCurrent = composeSessionSourceAssertion(
      [params.assertCurrent],
      (assertParent) => {
        assertParent();
        access?.signal.throwIfAborted();
        access?.assertCurrent();
        if (preserveRecordedSource) {
          recorded?.authority.assertCurrent();
        }
        // readScopes validates the retained identity before consuming its current role.
        if (resolveMissingOperatorScope(client.connect.scopes ?? [], readScopes()) !== null) {
          throw new Error("Session principal has no current run authority.");
        }
      },
      preserveRecordedSource ? undefined : { synchronousCheck: true },
    );
    const resolved = await resolveSessionMutationAuthorizationAsync({
      client,
      context: params.context,
      method: "chat.send",
      sessionScope:
        original && resolveMissingOperatorScope(["operator.write"], scopes) !== null
          ? "operator.sessions.write"
          : undefined,
      requestParams: { agentId: params.agentId, sessionKey: params.sessionKey },
      assertInvocationCurrent: assertPrincipalCurrent,
      assertPrincipalTargetCurrent: (target) => {
        if (
          !target ||
          target.agentId !== params.agentId ||
          target.entry.archivedAt !== undefined ||
          (params.sessionPrincipal &&
            resolveSessionSystemTurnProfileId(target.entry) !== params.profileId) ||
          (params.storePath !== undefined &&
            target.storePath !== params.storePath &&
            !sameSessionTranscriptStorePath(params.storePath, target.readSource?.path))
        ) {
          throw new Error("Session is unavailable for this principal.");
        }
      },
    });
    sharing = resolved.authorization;
    if (resolved.error) {
      throw new Error(resolved.error.message);
    }
    if (!sharing || sharing.admittedTarget?.sessionId !== params.sessionId) {
      throw new Error("Session is unavailable for this principal.");
    }
    const sharingSource = sharing.assertAdmittedInputCurrent ?? sharing.assertCurrent;
    // This synthetic principal's sharing owner has no caller-supplied policy callbacks.
    bindSynchronousSessionSource(sharingSource);
    const assertCurrent = composeSessionSourceAssertion(
      [assertPrincipalCurrent, sharingSource],
      undefined,
      { synchronousCheck: true },
    );
    assertCurrent();
    const signals = [access?.signal, recorded?.authority.signal].filter(
      (signal): signal is AbortSignal => signal !== undefined,
    );
    return {
      client,
      assertCurrent,
      signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
      gatewayAccessGrant: original
        ? original.gatewayAccessGrant
        : access
          ? access.gatewayAccessGrant
          : null,
      recordedOperatorAuthority: original,
      release,
    };
  } catch (error) {
    release();
    throw error;
  }
}

/** Read participation in the worker while retaining its owner through authorization. */
export async function resolveSessionMutationAuthorizationAsync(
  request: Parameters<typeof resolveSessionMutationAuthorization>[0] & {
    assertInvocationCurrent?: () => void;
  },
): Promise<ReturnType<typeof resolveSessionMutationAuthorization>> {
  request.assertInvocationCurrent?.();
  const requestPreparation = prepareSessionMutationAuthorizationRequest(request);
  if (!requestPreparation.ok) {
    return { error: requestPreparation.error };
  }
  if (!requestPreparation.requiresSessionFacts) {
    return { error: null };
  }
  let params = { ...request, ...requestPreparation.params };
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
        ...resolveDirectSessionTargets(params.method, params.requestParams),
        ...(resolveSessionMutationTargets(params) ?? []),
      ];
  if (targets.length === 0 && !params.sessionScope && !isSessionTargetMethod(params.method)) {
    return resolveSessionMutationAuthorization(params);
  }
  const cfg = params.context.getRuntimeConfig();
  const chatParams =
    params.method === "chat.send" ? asOptionalRecord(params.requestParams) : undefined;
  const chatMessage =
    typeof chatParams?.message === "string"
      ? sanitizeChatSendMessageInput(chatParams.message)
      : undefined;
  // Match the chat handler's command interpretation: cancellation must not join startup.
  const stopCommand =
    chatParams?.suppressCommandInterpretation !== true &&
    chatParams?.intent === undefined &&
    chatMessage?.ok === true &&
    isAbortRequestText(chatMessage.message);
  using phases = observeDiagnosticsTimelinePhases("sessionAuthority.profiles");
  const preparedProfiles = await prepareSessionSharingProfiles(params.client);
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
    for (const target of uniqueTargets) {
      const input = resolveRequestedSessionAgentId(
        cfg,
        target.sessionKey,
        target.agentId,
        params.databaseAdmission ?? sessionMethodDatabaseAdmission(params.method),
      );
      if (!input.ok) {
        release();
        return { error: input.error };
      }
      if (params.method === "chat.send" && !stopCommand) {
        // Capture session facts after the same startup work that input preparation joins.
        await waitForAgentInputAdmission(input.agentId, {
          cfg,
          sessionKey: target.sessionKey,
          owner: params.context.agentDatabaseStartup,
        });
        request.assertInvocationCurrent?.();
      }
      const retained = await prepareSessionMutationFacts({
        cfg,
        sessionKey: target.sessionKey,
        agentId: input.agentId,
        allowMissing: true,
        followLifecycle: params.method === "chat.send",
        followTranscript: params.method === "chat.send",
        sessionAccessOnly: params.method === "chat.send" || params.method === "sessions.send",
      });
      reads.push(retained);
      const initialFacts = retained.readCurrent(cfg);
      preparedTargets.push({
        ...target,
        absent: !initialFacts.target,
        ...readPreparedTargetFacts(params, retained, initialFacts.readSource, target.sessionKey),
      });
    }
    const authorize = (
      sessionRowRead: SessionMutationAuthorizationParams["sessionRowRead"] = params.sessionRowRead,
    ) => {
      params.assertInvocationCurrent?.();
      return resolveSessionMutationAuthorization({
        ...params,
        preparedProfiles,
        preparedTargets,
        sessionRowRead,
      });
    };
    const projection =
      params.method === "sessions.describe" ? getSessionRowProjection(params.context) : undefined;
    phases.mark("sessionAuthority.policy");
    const result = projection
      ? await withReadySessionRows(
          projection,
          (currentCfg) =>
            uniqueTargets.flatMap((target) => {
              const agent = resolveRequestedSessionAgentId(
                currentCfg,
                target.sessionKey,
                target.agentId,
                "read",
              );
              return agent.ok ? [{ key: target.sessionKey, agentId: agent.agentId }] : [];
            }),
          authorize,
        )
      : authorize();
    if (!result.authorization) {
      release();
      return result;
    }
    const authorization = result.authorization;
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
        ? async ({ sessionKey, agentId, assertAdoptedEntry }) => {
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
                sessionAccessOnly: true,
              });
              if (!active) {
                retained.release();
                throw sessionMutationTargetChanged(params.method, sessionKey);
              }
              reads.push(retained);
              const facts = retained.readCurrent(currentCfg);
              if (
                !facts.target ||
                !isSameSessionSharingSource(
                  { readSource: facts.readSource, storePath: facts.target.storePath },
                  { readSource: selected.readSource, storePath: facts.target.storePath },
                ) ||
                facts.membership.size > 0 ||
                facts.target.entry.createdActor?.delegatedBy ||
                facts.target.entry.inheritedToolPolicyVersion !== undefined
              ) {
                throw sessionMutationTargetChanged(params.method, sessionKey);
              }
              Object.assign(
                selected,
                readPreparedTargetFacts(params, retained, facts.readSource, sessionKey),
              );
              selected.absent = false;
            }
            adoptCreatedChatTarget(assertAdoptedEntry);
          }
        : undefined;
    const response = {
      ...publicResult,
      authorization: {
        ...authorization,
        followRegistration: (_target, change) => {
          // The parent's retained discovery also follows its own child-store registration.
          for (const prepared of preparedTargets) {
            prepared.followRegistration?.(change);
          }
        },
        retain,
        retainForRun: () => ({
          // Published facts stay live without repeating history preparation or transport admission.
          assertCurrent: () =>
            (authorization.assertAdmittedInputCurrent ?? authorization.assertCurrent)(),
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
          const path = created.readSource?.path ?? created.storePath;
          const identity = readDatabasePathIdentitySync(path);
          const retained = retainPreparedSessionSharingFacts({
            databaseIdentity: identity.key,
            sessionKey: created.sessionKey,
            followLifecycle: params.method === "chat.send",
            followTranscript: params.method === "chat.send",
            entry: projectSessionSharingEntry(created.entry),
            membership: new Set(),
          });
          creationReleases.push(retained.release);
          const readScope =
            params.method === "chat.send" || params.method === "sessions.send"
              ? "session-access"
              : "sharing";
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
              storageTarget: {
                agentId: created.agentId,
                canonicalKey: created.sessionKey,
                storePath: created.storePath,
              },
              members: [],
              isMember: (identityId: string) => current.membership.has(identityId),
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
          } else {
            preparedTargets.push({
              sessionKey: created.sessionKey,
              agentId: created.agentId,
              storageTarget: {
                agentId: created.agentId,
                canonicalKey: created.sessionKey,
                storePath: created.storePath,
              },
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
