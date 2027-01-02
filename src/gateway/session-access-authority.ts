import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { ErrorCodes, errorShape } from "../../packages/gateway-protocol/src/index.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import { isRuntimeToolAllowed, isToolAllowedByPolicyName } from "../agents/tool-policy-match.js";
import { getGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { parseAgentSessionKey, isIncognitoSessionKey } from "../routing/session-key.js";
import { onSessionIdentityMutation } from "../sessions/session-lifecycle-events.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { roleScopesAllow } from "../shared/operator-scope-compat.js";
import { prepareUserProfileRoleAuthority } from "../state/user-channel-identity-operations.js";
import { onUserProfilesChanged } from "../state/user-profile-events.js";
import type { GatewayMethodOwner, GatewayMethodSessionAccess } from "./methods/descriptor.js";
import { operatorRefusalText } from "./operator-refusal.js";
import {
  onOperatorRolePolicyChanged,
  resolveGatewayOperatorRoleActor,
  resolveOperatorRolePolicy,
} from "./operator-role-policy.js";
import { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import { readPluginSessionWorkAuthority } from "./plugin-session-work-authority.js";
import { resolveAuthenticatedPersonalGatewayProfileId } from "./server-methods/gateway-personal-caller.js";
import type { GatewayClient, GatewayRequestContext } from "./server-methods/types.js";
import { SessionMutationAuthorizationChangedError } from "./session-mutation-authorization-error.js";
import { resolveSessionResourceToolPolicy } from "./session-resource-tool-policy.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import { authorizeOwnSessionMutation } from "./session-sharing-policy.js";
import { prepareSessionSharing } from "./session-sharing-read.js";

type RetainedGatewaySessionAccess = {
  readonly signal: AbortSignal;
  assertCurrent: () => void;
  release: () => void;
};

export type GatewaySessionAccessAuthority = {
  readonly target: Readonly<{
    agentId: string;
    sessionKey: string;
    sessionId: string;
    lifecycleRevision?: string;
  }>;
  readonly sandboxRequired: boolean;
  assertCurrent: () => void;
  retain: () => RetainedGatewaySessionAccess;
  retainSession: () => RetainedGatewaySessionAccess;
  release: () => void;
};

export type GatewaySessionCreatorAccess = Pick<
  GatewaySessionAccessAuthority,
  "target" | "assertCurrent"
> & {
  readonly creator: Readonly<{ profileId: string; storePath: string }>;
};

function denied(message = "Session access changed; reopen the session before continuing."): never {
  throw new SessionMutationAuthorizationChangedError(
    errorShape(ErrorCodes.FORBIDDEN, message, {
      details: { code: "SESSION_ACCESS_CHANGED" },
    }),
  );
}

export class SessionAccessPreparationPendingError extends SessionMutationAuthorizationChangedError {
  constructor() {
    super(
      errorShape(
        ErrorCodes.UNAVAILABLE,
        "Session access is refreshing; retry the operation shortly.",
        {
          retryable: true,
          details: { code: "SESSION_ACCESS_REFRESHING" },
        },
      ),
    );
  }
}

export async function prepareGatewaySessionAccessAuthority(request: {
  policy: GatewayMethodSessionAccess;
  method?: string;
  methodOwner?: GatewayMethodOwner;
  pluginRegistry?: PluginRegistry;
  requestParams: unknown;
  client: GatewayClient | null;
  context: GatewayRequestContext;
  ownSessionOnly: boolean;
  hasCurrentClientAuthority?: () => boolean;
  assertInvocationCurrent?: () => void;
  assertPreparationCurrent?: () => void;
}): Promise<{
  authority: GatewaySessionAccessAuthority;
  creatorAccess?: GatewaySessionCreatorAccess;
  assertPreparationCurrent: () => void;
}> {
  const params = { ...request, policy: { ...request.policy } };
  const assertInvocationCurrent = params.assertInvocationCurrent;
  const assertPreparationSourceCurrent = params.assertPreparationCurrent ?? assertInvocationCurrent;
  assertPreparationSourceCurrent?.();
  const pluginId = params.methodOwner?.kind === "plugin" ? params.methodOwner.pluginId : undefined;
  const requiredToolName = params.policy.requiredTool?.trim();
  const toolMeta =
    pluginId &&
    requiredToolName &&
    params.pluginRegistry?.tools.some(
      (entry) =>
        entry.pluginId === pluginId &&
        (entry.declaredNames?.has(requiredToolName) ?? entry.names.includes(requiredToolName)),
    )
      ? { pluginId }
      : undefined;
  const input = params.requestParams;
  const sessionKey =
    isRecord(input) && typeof input.sessionKey === "string" ? input.sessionKey : "";
  const parsed = parseAgentSessionKey(sessionKey);
  if (
    !parsed ||
    sessionKey !== sessionKey.trim() ||
    isIncognitoSessionKey(sessionKey) ||
    (isRecord(input) && input.agentId !== undefined && input.agentId !== parsed.agentId)
  ) {
    denied("This operation requires a full, non-incognito sessionKey and its matching agentId.");
  }
  const client = params.client;
  const initialActor = resolveGatewayOperatorRoleActor(client);
  const actor = initialActor ? { ...initialActor } : undefined;
  const profileId =
    actor?.kind === "operator" ? actor.profileId : client?.authenticatedUserProfile?.profileId;
  const originalGrant = client?.internal?.operatorAccessAuthority;
  const originalRun = client?.internal?.operatorRunAuthority;
  const originalScopes = [...(client?.connect.scopes ?? [])];
  const tool = client?.internal?.agentToolCaller;
  const runtime = client?.internal?.agentRuntimeIdentity;
  const ambient = client?.internal?.syntheticClient ? getGatewayToolCallerIdentity() : undefined;
  const service = readPluginSessionWorkAuthority();
  const serviceOwner =
    service && client?.internal?.pluginRuntimeOwnerId === service.pluginId
      ? service.target
      : undefined;
  const owner =
    tool ?? runtime ?? (ambient?.operationalRunInstance ? ambient : undefined) ?? serviceOwner;
  const inherited = runtime?.sessionSpawnContext?.inheritedToolPolicy;
  const inheritedPolicy = inherited
    ? { allow: [...inherited.allow], deny: [...inherited.deny] }
    : undefined;
  if (!client || (client.internal?.syntheticClient && !owner) || (tool && !tool.assertCurrent)) {
    denied("Session resources require an authenticated operator or an admitted agent run.");
  }
  if (
    params.policy.mode === "read" &&
    (!profileId || actor?.kind === "system" || originalRun || owner)
  ) {
    denied("Open the session directly as an authenticated viewer.");
  }
  if (owner && (owner.sessionKey !== sessionKey || owner.agentId !== parsed.agentId)) {
    denied("An agent can only access resources in its own conversation.");
  }
  const assertRun = () => {
    if (serviceOwner) {
      service!.assertCurrent();
      if (service!.context !== params.context) {
        denied();
      }
    }
    tool?.assertCurrent?.();
    if (
      ambient &&
      (!ambient.operationalRunInstance ||
        ambient.agentId !== parsed.agentId ||
        ambient.sessionKey !== sessionKey ||
        (ambient.gatewayContextResolver && ambient.gatewayContextResolver() !== params.context))
    ) {
      denied();
    }
    if (runtime && params.context.validateAgentRuntimeApprovalAuthority?.(runtime) !== true) {
      denied();
    }
    const requiredTool = params.policy.requiredTool;
    if (requiredTool && owner) {
      if (ambient) {
        if (
          !ambient.assertToolAllowed ||
          !ambient.operationalRunInstance ||
          (runtime &&
            (runtime.operationalRunInstance.instanceId !==
              ambient.operationalRunInstance.instanceId ||
              runtime.operationalRunInstance.runId !== ambient.operationalRunInstance.runId))
        ) {
          denied();
        }
        ambient.assertToolAllowed(requiredTool);
      } else if (serviceOwner) {
        service!.assertToolAllowed(requiredTool);
      } else if (!inheritedPolicy) {
        denied();
      }
      if (
        inheritedPolicy &&
        (!isRuntimeToolAllowed(requiredTool, inheritedPolicy.allow) ||
          !isToolAllowedByPolicyName(requiredTool, { deny: inheritedPolicy.deny }))
      ) {
        denied();
      }
    }
  };
  assertRun();
  originalGrant?.assertCurrent();
  const projection = getSessionRowProjection(params.context);
  if (!projection) {
    denied("Session access is unavailable during Gateway startup; retry when it is ready.");
  }
  const assertIngress = () => {
    assertPreparationSourceCurrent?.();
    assertRun();
    originalGrant?.assertCurrent();
    const currentActor = resolveGatewayOperatorRoleActor(client);
    if (
      params.hasCurrentClientAuthority?.() === false ||
      currentActor?.kind !== actor?.kind ||
      (currentActor?.kind === "operator" && currentActor.profileId !== profileId) ||
      JSON.stringify(client.connect.scopes ?? []) !== JSON.stringify(originalScopes) ||
      client.internal?.operatorAccessAuthority !== originalGrant ||
      client.internal?.operatorRunAuthority !== originalRun
    ) {
      denied();
    }
  };
  const captured = await prepareGatewayOperatorRunAuthority({
    client,
    context: params.context,
    hasCurrentClientAuthority: params.hasCurrentClientAuthority,
    sourceAuthority: originalGrant ?? null,
  });
  try {
    assertIngress();
    const profile = profileId ? await prepareUserProfileRoleAuthority(profileId) : undefined;
    assertIngress();
    if (actor?.kind !== "system" && (!profile || profile.profileId !== profileId)) {
      denied("This operation requires a current authenticated profile.");
    }
    await projection.prepareMembership();
    assertIngress();
    const query = { agentId: parsed.agentId, key: sessionKey };
    const original = projection.sharingTarget(query);
    if (!original?.entry.sessionId || original.canonicalKey !== sessionKey) {
      denied("The requested session is unavailable; open an existing session first.");
    }
    const target = Object.freeze({
      agentId: original.agentId,
      sessionKey: original.canonicalKey,
      sessionId: original.entry.sessionId,
      ...(original.entry.lifecycleRevision
        ? { lifecycleRevision: original.entry.lifecycleRevision }
        : {}),
    });
    if (
      serviceOwner &&
      (target.sessionId !== serviceOwner.sessionId ||
        target.lifecycleRevision !== serviceOwner.lifecycleRevision)
    ) {
      denied();
    }
    const policyClient: GatewayClient = {
      ...client,
      connect: { ...client.connect, scopes: originalScopes },
      internal: {
        ...client.internal,
        operatorRoleActor: actor,
        ...(captured ? { operatorRunAuthority: captured.authority } : {}),
      },
    };
    const viewer: GatewayClient | undefined =
      params.policy.mode === "read" && profile
        ? {
            ...client,
            connect: policyClient.connect,
            internal: { ...client.internal, operatorRoleActor: actor },
            preparedSessionProfile: { ...profile, aliases: new Set(profile.aliases) },
          }
        : undefined;
    const resolveToolPolicy = (current: typeof original) =>
      params.policy.requiredTool
        ? resolveSessionResourceToolPolicy({
            config: params.context.getRuntimeConfig(),
            client: policyClient,
            current,
            readPreparedSessionEntry: (sourceQuery) => projection.sharingTarget(sourceQuery)?.entry,
            toolName: params.policy.requiredTool,
            toolMeta,
          })
        : undefined;
    const toolPolicy = resolveToolPolicy(original);
    const policyConfig = () =>
      viewer
        ? (params.context.getCommittedRuntimeConfig ?? params.context.getRuntimeConfig)()
        : params.context.getRuntimeConfig();
    const currentRole = (requester = policyClient) =>
      actor?.kind === "system" || profileId === GATEWAY_OWNER_PROFILE_ID
        ? undefined
        : resolveOperatorRolePolicy(requester, policyConfig());
    const sandboxRequired =
      currentRole()?.sandbox === "required" || toolPolicy?.sandboxRequired === true;
    let sessionRetired = false;
    let actorRetired = false;
    let invocationClosed = false;
    const assertSession = () => {
      if (sessionRetired) {
        denied();
      }
      if (getSessionRowProjection(params.context) !== projection) {
        sessionRetired = true;
        denied();
      }
      const state = projection.sharingTargetState(query);
      if (state.status === "pending") {
        throw new SessionAccessPreparationPendingError();
      }
      const current = state.status === "ready" ? state.target : undefined;
      if (
        !current ||
        current.storePath !== original.storePath ||
        current.generation !== original.generation ||
        current.entry.sessionId !== target.sessionId ||
        current.entry.lifecycleRevision !== target.lifecycleRevision
      ) {
        sessionRetired = true;
        denied();
      }
      return current;
    };
    const assertActor = () => {
      if (actorRetired) {
        denied();
      }
      try {
        originalGrant?.assertCurrent();
        if (profile && !profile.isCurrent()) {
          denied();
        }
        const role = currentRole();
        if (role && role.agents !== "*" && !role.agents.includes(target.agentId)) {
          denied();
        }
        const current = assertSession();
        const currentToolPolicy = resolveToolPolicy(current);
        if (
          currentToolPolicy?.sandboxRequired !== toolPolicy?.sandboxRequired ||
          currentToolPolicy?.sandboxed !== toolPolicy?.sandboxed
        ) {
          denied(operatorRefusalText("tool-policy-denies", "run this operation"));
        }
        const sharingFor = (policy: typeof role) =>
          prepareSessionSharing(
            { cfg: policyConfig(), client: policyClient },
            {
              aliases: new Set(profile?.aliases ?? []),
              sessionCap: policy?.sessions.others,
              policy,
              memberAccess: (row, identity) =>
                projection.memberAccess(row.storePath, row.storeKey, identity),
              isMember: (row, identity) =>
                projection.hasMembership(row.storePath, row.storeKey, identity),
            },
          );
        const sharing = sharingFor(role);
        if (params.policy.mode === "read") {
          if (viewer) {
            const live = currentRole(viewer);
            if (
              live &&
              !roleScopesAllow({
                role: "operator",
                requestedScopes: originalScopes,
                allowedScopes: live.scopes,
              })
            ) {
              denied();
            }
            if (live && live.agents !== "*" && !live.agents.includes(target.agentId)) {
              denied();
            }
            const access = sharingFor(live);
            if (!access.canReadTarget(current) || !access.accessForTarget(current).canRead) {
              denied();
            }
          }
          if (!sharing.canReadTarget(current) || !sharing.accessForTarget(current).canRead) {
            denied();
          }
          return;
        }
        if (
          (params.ownSessionOnly &&
            authorizeOwnSessionMutation({
              client: policyClient,
              target: current,
              expectedProfileId: profileId,
              isCreator: sharing.isCreator,
            })) ||
          sharing.authorizeTarget(
            current,
            undefined,
            params.methodOwner?.kind === "core" && params.method === "chat.imageUpload",
          )
        ) {
          denied();
        }
      } catch (error) {
        if (error instanceof SessionAccessPreparationPendingError) {
          throw error;
        }
        actorRetired = true;
        throw error;
      }
    };
    const assertAccessCurrent = (assertRequestCurrent: (() => void) | undefined) => {
      if (invocationClosed) {
        denied();
      }
      assertRequestCurrent?.();
      assertRun();
      assertActor();
    };
    const assertCurrent = () => assertAccessCurrent(assertInvocationCurrent);
    const assertPreparationCurrent = () => assertAccessCurrent(assertPreparationSourceCurrent);
    const retain = (sessionOnly: boolean): RetainedGatewaySessionAccess => {
      assertCurrent();
      if (sessionOnly && params.policy.mode === "read") {
        denied("Use retain() for viewer-bound reads. Only write access can use retainSession().");
      }
      const assert = sessionOnly ? assertSession : assertActor;
      assert();
      const releaseSource = sessionOnly ? undefined : captured?.authority.retain?.();
      const controller = new AbortController();
      const releases: Array<() => void> = [];
      let released = false;
      let preparing = false;
      const release = () => {
        if (released) {
          return;
        }
        released = true;
        for (const unsubscribe of releases.splice(0)) {
          unsubscribe();
        }
        releaseSource?.();
        controller.abort(new Error("Session access borrow released"));
      };
      const check = () => {
        if (released) {
          return;
        }
        try {
          assert();
        } catch (error) {
          if (error instanceof SessionAccessPreparationPendingError) {
            if (!preparing) {
              preparing = true;
              void Promise.resolve()
                .then(async () => {
                  if (released) {
                    return;
                  }
                  await projection.prepareMembership();
                  preparing = false;
                  if (!released) {
                    check();
                  }
                })
                .catch(() => {
                  preparing = false;
                });
            }
            return;
          }
          controller.abort(error);
          release();
        }
      };
      releases.push(
        sessionChanges.subscribe(check),
        onSessionIdentityMutation((change) => {
          if (
            change.agentId === target.agentId &&
            change.previous.sessionId === target.sessionId &&
            change.previous.sessionKeys.includes(target.sessionKey)
          ) {
            sessionRetired = true;
          }
          check();
        }),
      );
      if (!sessionOnly) {
        releases.push(onUserProfilesChanged(check), onOperatorRolePolicyChanged(check));
        const sourceSignal = originalGrant?.signal ?? captured?.authority.signal;
        if (sourceSignal) {
          sourceSignal.addEventListener("abort", check, { once: true });
          releases.push(() => sourceSignal.removeEventListener("abort", check));
        }
      }
      check();
      return {
        signal: controller.signal,
        assertCurrent: () => {
          controller.signal.throwIfAborted();
          assert();
        },
        release,
      };
    };
    assertPreparationCurrent();
    return {
      assertPreparationCurrent,
      ...(params.ownSessionOnly &&
      actor?.kind === "operator" &&
      profileId &&
      resolveAuthenticatedPersonalGatewayProfileId(client) === profileId
        ? {
            creatorAccess: Object.freeze({
              creator: Object.freeze({ profileId, storePath: original.storePath }),
              target,
              assertCurrent,
            }),
          }
        : {}),
      authority: {
        target,
        sandboxRequired,
        assertCurrent,
        retain: () => retain(false),
        retainSession: () => retain(true),
        release: () => {
          invocationClosed = true;
          captured?.release();
        },
      },
    };
  } catch (error) {
    captured?.release();
    throw error;
  }
}
