import { isDeepStrictEqual } from "node:util";
import { isNativeAppUiClient } from "../../packages/gateway-protocol/src/client-info.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import {
  assertAdmittedRunOperatorAuthority,
  createAdmittedRunOperatorAuthority,
  type AdmittedRunOperatorAuthority,
} from "../agents/admitted-run-context.js";
import { bindSharedGatewayOwnerRunAuthority } from "../agents/harness/host-private-capabilities.js";
import {
  prepareOperatorModelPolicy,
  readOperatorModelPolicyMembership,
  type PreparedOperatorModelPolicy,
} from "../agents/operator-model-policy.js";
import { runtimeConfigPublication } from "../config/runtime-config-publication.js";
import { composeSessionSourceAssertion } from "../config/sessions/session-source-authority.js";
import type { GatewayOperatorRoleDefinition } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  createOperatorAuthorityInactiveError,
  isOperatorAuthorityUnavailable,
} from "../infra/operator-authority-error.js";
import { getProcessGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-state.js";
import {
  intersectOperatorScopes,
  resolveMissingOperatorScope,
  roleScopesAllow,
} from "../shared/operator-scope-compat.js";
import { onUserProfilesChanged } from "../state/user-profile-events.js";
import { prepareUserProfileIdentity } from "../state/user-profile-list.js";
import type { UserChannelAuthorizationReference } from "../state/user-profiles.types.js";
import { isBrowserOperatorUiClient, isWebchatClient } from "../utils/message-channel.js";
import { createChannelOperatorRevocation } from "./channel-operator-revocation.js";
import {
  bindGatewayDeviceRevocation,
  readGatewayDeviceCommittedSourceAuthority,
  readGatewayDeviceRevocationGuard,
  readGatewayDeviceSourceAuthority,
  readGatewayDeviceSourceIdentity,
  readGatewayDeviceReconnectSourceIdentity,
  retainGatewayDeviceRevocation,
} from "./device-revocation.js";
import { usesSharedSecretGatewayMethod } from "./gateway-owner-profile.js";
import type { AuthenticatedHttpUserProfile } from "./http-auth-user-profile.js";
import {
  isOpenClawIdTunnelPrincipalCurrent,
  openclawIdSubjectRolePolicy,
  openclawIdTunnelRolePolicy,
  type OpenClawIdTunnelPrincipal,
} from "./openclaw-id/tunnel-principal.js";
import {
  onOperatorRolePolicyChanged,
  resolveGatewayOperatorRoleActor,
  resolveOperatorRolePolicyForAssignment,
} from "./operator-role-policy.js";
import {
  isOperatorRoleSourcePolicyCurrent,
  sourceRolePolicy,
} from "./operator-role-source-policy.js";
import { captureGatewayOperatorRecoverySnapshot } from "./operator-run-recovery-source.js";
import type { GatewayClient, GatewayRequestContext } from "./server-methods/shared-types.js";

type OperatorSource = {
  owners: readonly [
    gateway: object,
    resolver: GatewayRequestContext["resolveGatewayContext"],
    config: GatewayRequestContext["getRuntimeConfig"],
    device: object | undefined,
    access: object | null | undefined,
    ingress: object | undefined,
  ];
  membership: string | undefined;
  token: object;
  references: number;
};

// Comparison records live only while captured work retains their original authority.
type OperatorSourceBucket = {
  owner: object;
  entries: Set<OperatorSource>;
};
const operatorSources = new WeakMap<object, OperatorSourceBucket>();
function getOperatorSources(owner: object): OperatorSourceBucket {
  let sources = operatorSources.get(owner);
  if (!sources) {
    sources = { owner, entries: new Set() };
    operatorSources.set(owner, sources);
  }
  return sources;
}

/** A captured transport principal keeps its source's comparison identity, not new authority. */
export function transferGatewayOperatorSourceIdentity(
  source: GatewayClient,
  target: GatewayClient,
): void {
  operatorSources.set(target, getOperatorSources(source));
}

function retainOperatorSource(
  client: GatewayClient,
  owners: OperatorSource["owners"],
  membership: string | undefined,
  callerGuard: (() => boolean) | undefined,
) {
  const clientSources = getOperatorSources(client);
  const deviceSource = readGatewayDeviceReconnectSourceIdentity(callerGuard, clientSources.owner);
  // A reconnect joins comparison records, never either request's live authority.
  const sources = deviceSource ? getOperatorSources(deviceSource).entries : clientSources.entries;
  let source =
    membership === undefined
      ? undefined
      : [...sources].find(
          (entry) =>
            entry.membership === membership &&
            entry.owners.every((owner, index) => owner === owners[index]),
        );
  if (!source) {
    source = { owners, membership, token: Object.freeze({}), references: 0 };
    sources.add(source);
  }
  const retained = source;
  const bucket = sources;
  retained.references += 1;
  return {
    token: retained.token,
    release: () => {
      if (--retained.references === 0) {
        bucket.delete(retained);
      }
    },
  };
}

function prepareRunRolePolicy(
  role: ReturnType<typeof sourceRolePolicy>,
): AdmittedRunOperatorAuthority["rolePolicy"] {
  return role
    ? {
        sessionAccessCap: role.sessions.others,
        sandboxRequired: role.sandbox === "required",
        agents: role.agents,
        accessPrograms: role.accessPrograms,
      }
    : undefined;
}

export function intersectOperatorRunModelPolicy(
  original: PreparedOperatorModelPolicy | undefined,
  current: PreparedOperatorModelPolicy | undefined,
): PreparedOperatorModelPolicy | undefined {
  return original &&
    current &&
    readOperatorModelPolicyMembership(original) !== readOperatorModelPolicyMembership(current)
    ? Object.freeze({
        models: Object.freeze(current.models.filter(original.allows)),
        allows: (ref: Parameters<typeof original.allows>[0]) =>
          original.allows(ref) && current.allows(ref),
      })
    : (current ?? original);
}

/** Keep the admission ceiling while refreshing only committed config/metadata views. */
function prepareRunModelPolicy(params: {
  cfg: OpenClawConfig;
  metadata: ReturnType<typeof getProcessGatewayPluginMetadataSnapshot>;
  initialPolicy: GatewayOperatorRoleDefinition["modelPolicy"];
  getConfig: () => OpenClawConfig;
  resolvePolicy: (cfg: OpenClawConfig) => GatewayOperatorRoleDefinition["modelPolicy"];
}) {
  let { cfg, metadata } = params;
  let publication = runtimeConfigPublication.current?.revision;
  const original = prepareOperatorModelPolicy({
    cfg,
    policy: params.initialPolicy,
    manifestPlugins: metadata ?? [],
  });
  let policy = original;
  return {
    original,
    readCurrent: () => {
      const nextConfig = params.getConfig();
      const nextMetadata = getProcessGatewayPluginMetadataSnapshot();
      const nextPublication = runtimeConfigPublication.current?.revision;
      if (nextConfig !== cfg || nextMetadata !== metadata || nextPublication !== publication) {
        const current = prepareOperatorModelPolicy({
          cfg: nextConfig,
          policy: params.resolvePolicy(nextConfig),
          manifestPlugins: nextMetadata ?? [],
        });
        policy = intersectOperatorRunModelPolicy(original, current);
        cfg = nextConfig;
        metadata = nextMetadata;
        publication = nextPublication;
      }
      return policy;
    },
  };
}

/** Bridge a prepared linked principal while retaining its exact channel admission capability. */
export function captureChannelOperatorRunAuthority(input: {
  profileId: string;
  recoveryReference?: UserChannelAuthorizationReference;
  openclawIdPrincipal?: OpenClawIdTunnelPrincipal;
  assignedRole: string | null;
  githubLogin?: string | null;
  scopes: readonly string[];
  gatewayAccessGrant: AdmittedRunOperatorAuthority["gatewayAccessGrant"];
  getRuntimeConfig: () => OpenClawConfig;
  assertCurrent: () => void;
  signal?: AbortSignal;
}): AdmittedRunOperatorAuthority {
  const params = { ...input };
  params.assertCurrent();
  const initialConfig = params.getRuntimeConfig();
  const metadata = getProcessGatewayPluginMetadataSnapshot();
  const membershipPolicy = openclawIdTunnelRolePolicy(params.openclawIdPrincipal);
  const resolveRole = (cfg: OpenClawConfig) =>
    openclawIdSubjectRolePolicy(params.openclawIdPrincipal, () =>
      resolveOperatorRolePolicyForAssignment(
        params.profileId,
        params.assignedRole,
        cfg,
        params.githubLogin ?? null,
      ),
    );
  const role = resolveRole(initialConfig);
  const modelPolicy = prepareRunModelPolicy({
    cfg: initialConfig,
    metadata,
    initialPolicy: role?.modelPolicy,
    getConfig: params.getRuntimeConfig,
    resolvePolicy: (cfg) => resolveRole(cfg)?.modelPolicy,
  });
  const revocation = createChannelOperatorRevocation(params);
  return createAdmittedRunOperatorAuthority({
    profileId: params.profileId,
    openclawIdPrincipal: params.openclawIdPrincipal,
    channelRecoverySource: params.recoveryReference
      ? { reference: params.recoveryReference, modelPolicy: modelPolicy.original }
      : undefined,
    scopes: params.scopes,
    rolePolicy: prepareRunRolePolicy(sourceRolePolicy(role)),
    gatewayAccessGrant: params.gatewayAccessGrant,
    assertCurrent: revocation.assertCurrent,
    signal: revocation.signal,
    retain: revocation.retain,
    readCurrentRoleFacts: () => ({
      assignedRole: params.assignedRole,
      githubLogin: params.githubLogin ?? null,
      ...(membershipPolicy ? { policy: resolveRole(params.getRuntimeConfig()) } : {}),
    }),
    get modelPolicy() {
      return modelPolicy.readCurrent();
    },
    onModelPolicyChanged: (listener) => {
      const releaseProfile = onUserProfilesChanged(listener);
      const releasePolicy = onOperatorRolePolicyChanged((change) => {
        if (change.kind === "config" || change.profileId === params.profileId) {
          listener();
        }
      });
      // Recheck through the channel assertion so cancellation keeps its revocation error.
      const signals = [params.signal, revocation.signal];
      for (const signal of signals) {
        signal?.addEventListener("abort", listener, { once: true });
      }
      return () => {
        releaseProfile();
        releasePolicy();
        for (const signal of signals) {
          signal?.removeEventListener("abort", listener);
        }
      };
    },
  });
}

/**
 * HTTP credential facts read here; AuthorizedGatewayHttpRequest satisfies it. Kept structural so
 * this module does not import http-auth-utils, which would close an import cycle on this branch.
 */
type GatewayHttpRequestAuthFacts = AuthenticatedHttpUserProfile & {
  authMethod?: Parameters<typeof usesSharedSecretGatewayMethod>[0];
  hasCurrentClientAuthority?: () => boolean;
};

/** A shared HTTP credential must have been attributed to the canonical owner by HTTP auth. */
export function isGatewayHttpSharedSecretOwner(request: GatewayHttpRequestAuthFacts): boolean {
  return (
    usesSharedSecretGatewayMethod(request.authMethod) &&
    request.authenticatedUserProfile?.profileId === GATEWAY_OWNER_PROFILE_ID &&
    request.openclawIdPrincipal === undefined &&
    request.hasCurrentClientAuthority !== undefined
  );
}

/** Transfers the original operator restriction into accepted work, independently of its request. */
export async function captureGatewayOperatorRunAuthority(input: {
  client: GatewayClient | null;
  /** Only HTTP ingress supplies the request returned by its credential authorizer. */
  httpRequestAuth?: GatewayHttpRequestAuthFacts;
  context: Pick<
    GatewayRequestContext,
    "getRuntimeConfig" | "getCommittedRuntimeConfig" | "resolveGatewayContext"
  >;
  hasCurrentClientAuthority?: () => boolean;
  sourceAuthority?: Readonly<{
    assertCurrent: () => void;
    signal?: AbortSignal;
    gatewayAccessGrant?: AdmittedRunOperatorAuthority["gatewayAccessGrant"];
    /** Transfer the prepared principal/session facts to this admitted lifetime. */
    release?: () => void;
  }> | null;
  /** Additional request lifetime; never replaces the authenticated access grant. */
  invocationAuthority?: Readonly<{
    assertCurrent: () => void;
    signal?: AbortSignal;
    release?: () => void;
  }>;
}): Promise<{ authority: AdmittedRunOperatorAuthority; release: () => void } | undefined> {
  const params = { ...input };
  const inherited = params.client?.internal?.operatorRunAuthority;
  if (inherited !== undefined) {
    assertAdmittedRunOperatorAuthority(inherited);
    inherited.assertCurrent();
    const scopes = intersectOperatorScopes(inherited.scopes, params.client?.connect.scopes ?? []);
    const authority = roleScopesAllow({
      role: "operator",
      requestedScopes: inherited.scopes,
      allowedScopes: scopes,
    })
      ? inherited
      : createAdmittedRunOperatorAuthority({
          ...inherited,
          scopes,
          get modelPolicy() {
            return inherited.modelPolicy;
          },
        });
    bindGatewayDeviceRevocation(authority.assertCurrent, inherited.assertCurrent);
    return { authority, release: inherited.retain?.() ?? (() => {}) };
  }
  const actor = resolveGatewayOperatorRoleActor(params.client);
  const client = params.client;
  const ingressPrincipal = client?.internal?.remoteIngressPrincipal;
  const httpRequestAuth = params.httpRequestAuth;
  const isHttpSharedSecretOwner = () =>
    client?.internal?.syntheticClient === true &&
    httpRequestAuth !== undefined &&
    client.authenticatedUserProfile === httpRequestAuth.authenticatedUserProfile &&
    isGatewayHttpSharedSecretOwner(httpRequestAuth) &&
    httpRequestAuth.hasCurrentClientAuthority?.() === true;
  // An HTTP adapter carries a host-authenticated OCID source and its current request check.
  const isHttpOwner = () =>
    client?.internal?.syntheticClient === true &&
    client.internal.openclawIdPrincipal?.kind === "owner" &&
    client.internal.openclawIdPrincipal.authority !== undefined &&
    client.authenticatedUserProfile?.profileId === GATEWAY_OWNER_PROFILE_ID &&
    params.hasCurrentClientAuthority?.() === true &&
    isOpenClawIdTunnelPrincipalCurrent(client.internal.openclawIdPrincipal);
  // An OpenClaw ID owner device whose account is linked to a personal profile (OCF-510) is
  // the owner, attributed to that person; only its real tunnel socket carries that subject.
  const isLinkedOwnerDevice = (currentActor: typeof actor) =>
    currentActor?.kind === "system" &&
    client?.internal?.openclawIdPrincipal?.kind === "owner" &&
    !client.internal.remoteIngressPrincipal &&
    !client.internal.syntheticClient &&
    Boolean(client.connId) &&
    Boolean(client.authenticatedUserProfile?.profileId) &&
    isOpenClawIdTunnelPrincipalCurrent(client.internal.openclawIdPrincipal);
  // Other owner subjects require a real socket, host-bound ingress grant, or the
  // authenticated HTTP request. Synthetic system callers alone grant nothing.
  // Ephemeral shared-secret sockets attest the owner without display attribution.
  const isAuthenticatedOwner = (currentActor: typeof actor) =>
    client?.internal !== undefined &&
    (client.internal.authenticatedOperator === true ||
      isHttpOwner() ||
      isHttpSharedSecretOwner()) &&
    (currentActor === undefined || currentActor.kind === "system") &&
    client.connect.role === "operator" &&
    (isHttpOwner() ||
      isHttpSharedSecretOwner() ||
      Boolean(client.connId) ||
      (ingressPrincipal !== undefined &&
        client.internal.remoteIngressPrincipal === ingressPrincipal &&
        ingressPrincipal.operatorRoleActor.kind === "system" &&
        ingressPrincipal.authenticatedUserProfile.profileId === GATEWAY_OWNER_PROFILE_ID)) &&
    !client.invalidated &&
    !client.connectionSignal?.aborted &&
    (!client.internal.syntheticClient || isHttpOwner() || isHttpSharedSecretOwner()) &&
    !client.internal.agentRuntimeIdentity &&
    !client.internal.agentToolCaller &&
    (client.authenticatedUserProfile?.profileId === GATEWAY_OWNER_PROFILE_ID ||
      isLinkedOwnerDevice(currentActor) ||
      (currentActor?.kind === "system" &&
        !client.authenticatedUserProfile &&
        !client.authenticatedUserId &&
        client.usesSharedGatewayAuth === true &&
        Boolean(client.sharedGatewaySessionGeneration) &&
        (client.authPolicy?.authMethod === "token" ||
          client.authPolicy?.authMethod === "password")));
  const authenticatedOwner = isAuthenticatedOwner(actor);
  if (!client || (actor?.kind !== "operator" && !authenticatedOwner)) {
    return undefined;
  }
  const openclawIdPrincipal = client.internal?.openclawIdPrincipal
    ? structuredClone(client.internal.openclawIdPrincipal)
    : undefined;
  const profileId =
    actor?.kind === "operator"
      ? actor.profileId
      : isLinkedOwnerDevice(actor) && client.authenticatedUserProfile
        ? client.authenticatedUserProfile.profileId
        : GATEWAY_OWNER_PROFILE_ID;
  const connectionId = client.connId;
  const connectionSignal = client.connectionSignal;
  const releaseDevice = retainGatewayDeviceRevocation(params.hasCurrentClientAuthority);
  const capturedAt = performance.now();
  const isSourceCurrent = readGatewayDeviceSourceAuthority(params.hasCurrentClientAuthority);
  const isDeviceCurrent = readGatewayDeviceRevocationGuard(params.hasCurrentClientAuthority);
  const isCommittedSourceCurrent = readGatewayDeviceCommittedSourceAuthority(
    params.hasCurrentClientAuthority,
  );
  const resolveGatewayContext = params.context.resolveGatewayContext;
  const gatewayContext = resolveGatewayContext?.();
  const getConfig = params.context.getCommittedRuntimeConfig ?? params.context.getRuntimeConfig;
  const isGatewayCurrent = () =>
    !resolveGatewayContext ||
    (gatewayContext !== undefined && resolveGatewayContext() === gatewayContext);
  const sourceAuthority =
    params.sourceAuthority !== undefined
      ? params.sourceAuthority
      : client.internal?.operatorAccessAuthority;
  const sourceAuthorities = [sourceAuthority, ingressPrincipal, params.invocationAuthority];
  const scopes = [...(client.connect.scopes ?? [])];
  const sourceOwners: OperatorSource["owners"] = [
    gatewayContext ?? params.context,
    resolveGatewayContext,
    getConfig,
    readGatewayDeviceSourceIdentity(params.hasCurrentClientAuthority) ??
      (params.hasCurrentClientAuthority ? {} : undefined),
    sourceAuthority,
    ingressPrincipal,
  ];
  let releaseSource: (() => void) | undefined;
  let references = 1;
  let revoked = false;
  const revocation = new AbortController();
  const subscriptions: Array<(() => void) | undefined> = [];
  let preparedProfile: Awaited<ReturnType<typeof prepareUserProfileIdentity>> | undefined;
  const assertProfileCurrent = () => {
    try {
      const profile = preparedProfile?.readCurrentProfile();
      if (!profile || profile.profileId !== profileId) {
        throw new Error("operator profile is unavailable");
      }
      return profile;
    } catch (error) {
      throw new Error("operator source identity changed; start a new request", { cause: error });
    }
  };
  const resolveAdmissionRole = (
    assignedRole: string | null,
    githubLogin: string | null,
    cfg: OpenClawConfig,
  ) =>
    openclawIdSubjectRolePolicy(openclawIdPrincipal, () =>
      resolveOperatorRolePolicyForAssignment(profileId, assignedRole, cfg, githubLogin),
    );
  const revoke = (reason: unknown) => {
    if (references > 0) {
      revoked = true;
      revocation.abort(reason);
    }
  };
  const assertSourceCurrent = composeSessionSourceAssertion(
    sourceAuthorities.map((authority) =>
      composeSessionSourceAssertion(
        [authority?.assertCurrent],
        (assertSource) => {
          authority?.signal?.throwIfAborted();
          assertSource();
          authority?.signal?.throwIfAborted();
        },
        { synchronousCheck: true },
      ),
    ),
    (assertSources) => {
      if (revoked || references === 0) {
        throw createOperatorAuthorityInactiveError(
          references === 0 ? "closure-released" : "closure-revoked",
          "before-sources",
          capturedAt,
        );
      }
      // A replacement context does not revoke admitted policy; disposal still closes effects.
      if (resolveGatewayContext && !resolveGatewayContext()) {
        throw createOperatorAuthorityInactiveError(
          "gateway-identity-retired",
          "gateway-current",
          capturedAt,
        );
      }
      assertSources();
      if (revoked || references === 0) {
        throw createOperatorAuthorityInactiveError(
          references === 0 ? "closure-released" : "closure-revoked",
          "after-sources",
          capturedAt,
        );
      }
    },
    { synchronousCheck: true },
  );
  const assertCurrent = composeSessionSourceAssertion(
    [assertSourceCurrent],
    (assertSource) => {
      try {
        assertSource();
      } catch (error) {
        if (!isOperatorAuthorityUnavailable(error)) {
          revoke(error);
        }
        throw error;
      }
    },
    { synchronousCheck: true },
  );
  const releaseHold = () => {
    let released = false;
    return () => {
      if (!released) {
        released = true;
        if (--references === 0) {
          releaseSource?.();
          releaseSource = undefined;
          for (const unsubscribe of subscriptions.splice(0)) {
            unsubscribe?.();
          }
          preparedProfile?.release();
          try {
            params.sourceAuthority?.release?.();
          } finally {
            try {
              params.invocationAuthority?.release?.();
            } finally {
              releaseDevice?.();
            }
          }
        }
      }
    };
  };
  const release = releaseHold();
  const assertAdmissionCurrent = () => {
    const currentActor = resolveGatewayOperatorRoleActor(params.client);
    const originalActorCurrent = authenticatedOwner
      ? isAuthenticatedOwner(currentActor) &&
        client.connId === connectionId &&
        client.connectionSignal === connectionSignal
      : currentActor?.kind === "operator" && currentActor.profileId === profileId;
    if (
      revoked ||
      references === 0 ||
      params.client !== client ||
      !originalActorCurrent ||
      params.hasCurrentClientAuthority?.() === false ||
      isSourceCurrent?.() === false ||
      !isGatewayCurrent() ||
      (openclawIdPrincipal && !isOpenClawIdTunnelPrincipalCurrent(openclawIdPrincipal)) ||
      !roleScopesAllow({
        role: "operator",
        requestedScopes: scopes,
        allowedScopes: client.connect.scopes ?? [],
      })
    ) {
      throw new Error("Gateway caller authority is no longer active.");
    }
  };
  try {
    for (const authority of sourceAuthorities) {
      const sourceSignal = authority?.signal;
      if (sourceSignal) {
        const onAbort = () => revoke(sourceSignal.reason);
        sourceSignal.addEventListener("abort", onAbort, { once: true });
        subscriptions.push(() => sourceSignal.removeEventListener("abort", onAbort));
      }
    }
    assertCurrent();
    assertAdmissionCurrent();
    preparedProfile = await prepareUserProfileIdentity(profileId);
    const capturedConfig = getConfig();
    const capturedProfile = assertProfileCurrent();
    const capturedRole = structuredClone(
      resolveAdmissionRole(
        capturedProfile.assignedRole,
        capturedProfile.githubLogin ?? null,
        capturedConfig,
      ),
    );
    if (capturedRole && resolveMissingOperatorScope(scopes, capturedRole.scopes) !== null) {
      throw new Error("Your operator role changed; reconnect before continuing.");
    }
    const capturedSourcePolicy = sourceRolePolicy(capturedRole);
    const modelPolicy = prepareOperatorModelPolicy({
      cfg: capturedConfig,
      policy: capturedRole?.modelPolicy,
      manifestPlugins: getProcessGatewayPluginMetadataSnapshot() ?? [],
    });
    const capturedModelMembership = readOperatorModelPolicyMembership(modelPolicy);
    const source = retainOperatorSource(
      client,
      sourceOwners,
      capturedModelMembership,
      params.hasCurrentClientAuthority,
    );
    releaseSource = source.release;
    const grant =
      sourceAuthority === null || (sourceAuthority === undefined && authenticatedOwner)
        ? null
        : sourceAuthority?.gatewayAccessGrant;
    // Pin the grant before source callbacks can mutate their original reference.
    const admission = {
      profileId,
      openclawIdPrincipal,
      scopes,
      gatewayAccessGrant: grant ? Object.freeze({ ...grant }) : grant,
      assertCurrent,
    };
    const recoverySnapshot = captureGatewayOperatorRecoverySnapshot({
      client,
      authority: admission,
      modelPolicy,
      identity: preparedProfile,
      config: getConfig(),
    });
    assertCurrent();
    assertAdmissionCurrent();
    const authority = createAdmittedRunOperatorAuthority({
      ...admission,
      recoverySnapshot,
      rolePolicy: prepareRunRolePolicy(capturedSourcePolicy),
      readCurrentRoleFacts: () => ({
        assignedRole: capturedProfile.assignedRole,
        githubLogin: capturedProfile.githubLogin ?? null,
        policy: capturedRole,
      }),
      source: source.token,
      invocation: params.invocationAuthority,
      signal: revocation.signal,
      retain: () => {
        assertCurrent();
        references += 1;
        return releaseHold();
      },
      reauthorize: () => {
        if (
          revoked ||
          references === 0 ||
          isDeviceCurrent?.() === false ||
          isCommittedSourceCurrent?.() === false ||
          (openclawIdPrincipal && !isOpenClawIdTunnelPrincipalCurrent(openclawIdPrincipal))
        ) {
          throw createOperatorAuthorityInactiveError(
            references === 0
              ? "closure-released"
              : revoked
                ? "closure-revoked"
                : "source-invalidated",
            "before-sources",
            capturedAt,
          );
        }
        const profile = assertProfileCurrent();
        const currentConfig = getConfig();
        const currentRole = resolveAdmissionRole(
          profile.assignedRole,
          profile.githubLogin ?? null,
          currentConfig,
        );
        const currentModelPolicy = prepareOperatorModelPolicy({
          cfg: currentConfig,
          policy: currentRole?.modelPolicy,
          manifestPlugins: getProcessGatewayPluginMetadataSnapshot() ?? [],
        });
        if (
          !isOperatorRoleSourcePolicyCurrent(
            capturedSourcePolicy,
            sourceRolePolicy(currentRole),
            scopes,
          ) ||
          !isDeepStrictEqual(
            capturedModelMembership,
            readOperatorModelPolicyMembership(currentModelPolicy),
          )
        ) {
          throw new Error("Your operator role changed; reconnect before continuing.");
        }
      },
      modelPolicy,
    });
    bindGatewayDeviceRevocation(authority.assertCurrent, params.hasCurrentClientAuthority);
    if (
      authenticatedOwner &&
      client.usesSharedGatewayAuth === true &&
      client.sharedGatewaySessionGeneration &&
      (isBrowserOperatorUiClient(client.connect.client) ||
        isWebchatClient(client.connect.client) ||
        isNativeAppUiClient(client.connect.client))
    ) {
      // The handshake owns the credential/generation checks, including device
      // reconnects bound to that shared credential. The profile name grants nothing.
      bindSharedGatewayOwnerRunAuthority(authority);
    }
    return { authority, release };
  } catch (error) {
    release();
    throw error;
  }
}
