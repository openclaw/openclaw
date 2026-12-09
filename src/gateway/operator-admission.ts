import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import {
  assertAdmittedRunOperatorAuthority,
  createAdmittedRunOperatorAuthority,
  type AdmittedRunOperatorAuthority,
} from "../agents/admitted-run-context.js";
import type {
  AdmittedRunOperatorRoleFacts,
  TurnGrant,
} from "../agents/admitted-run-operator-authority.types.js";
import { isOperatorAccessProgramAllowed } from "../agents/operator-access-program.js";
import {
  intersectOperatorModelPolicy,
  prepareOperatorModelPolicy,
  restoreOperatorModelPolicySnapshot,
  type PreparedOperatorModelPolicy,
  type OperatorModelPolicySnapshot,
} from "../agents/operator-model-policy.js";
import { intersectParticipationCeilings } from "../agents/participation-ceiling.js";
import { getCommandOwnerAuthority } from "../auto-reply/command-owner-authority.js";
import {
  isConfiguredCommandOwner,
  prepareCommandOwnerAuthority,
} from "../auto-reply/command-owner-facts.js";
import type { MsgContext } from "../auto-reply/templating.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isAbortError } from "../infra/abort-signal.js";
import {
  isPairedDeviceTokenIdentityCurrent,
  listApprovedPairedDeviceRoles,
} from "../infra/device-pairing-identity.js";
import { loadPairedDevicePairingStoreRecordReadOnly } from "../infra/device-pairing-store-readonly.js";
import type { PairedDevice } from "../infra/device-pairing.types.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { GatewayDispatchUnavailableError } from "../infra/restart-recovery-errors.js";
import { getProcessGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-state.js";
import { getCanonicalGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import {
  intersectOperatorScopes,
  operatorScopeSatisfied,
} from "../shared/operator-scope-compat.js";
import { resolveUserChannelAuthorizationPolicy } from "../state/user-channel-identities.js";
import { prepareUserChannelIdentityAuthority } from "../state/user-channel-identity-operations.js";
import { UserProfileMutationUnsettledError } from "../state/user-profile-events.js";
import { profileCatalogPath } from "../state/user-profile-identity.read.js";
import {
  captureResidentUserProfileAccess,
  prepareUserProfileIdentity,
  projectUserProfileDisplay,
  readResidentUserProfileId,
  readResidentUserProfileRevision,
} from "../state/user-profile-list.js";
import { UserProfileNotFoundError } from "../state/user-profiles-schema.js";
import type {
  PreparedUserProfileIdentity,
  UserChannelIdentity,
} from "../state/user-profiles.types.js";
import { isInternalMessageChannel } from "../utils/message-channel.js";
import { resolveGatewayAuthPolicyGrant } from "./auth-policy.js";
import { resolveGatewayAuthForConfig } from "./auth-resolve.js";
import { gatewayPersonPrincipalAuthError, type ResolvedGatewayAuth } from "./auth.js";
import { prepareChannelOperatorAuthority } from "./channel-operator-authority.js";
import type { CronAuthenticatedChannelRequester } from "./cron-creator-authority-grant.types.js";
import {
  isOpenClawIdTunnelPrincipalCurrent,
  readOpenClawIdTunnelPrincipal,
  openclawIdSubjectRolePolicy,
  prepareOpenClawIdTunnelPrincipalLookup,
} from "./openclaw-id/tunnel-principal.js";
import {
  GatewayOperatorAccessDeniedError,
  resolvePreparedGatewayOperatorAccessAuthority,
} from "./operator-access-policy.js";
import { OperatorRefusalError } from "./operator-refusal.js";
import { isOperatorRoleEnforcedFor, operatorRoleSubject } from "./operator-role-enforcement.js";
import { resolveOperatorRolePolicyForAssignment } from "./operator-role-policy.js";
import type { QueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import { isOperatorScope } from "./operator-scopes.js";
import { getGatewayControlUiIngressHost } from "./remote-control-ui-ingress-host.js";
import { restoreIngressPrincipalRecovery } from "./remote-ingress-principal-recovery.js";
import type { ScheduledRequesterCeiling } from "./scheduled-requester-ceiling.types.js";
import type { GatewayClient, GatewayRequestContext } from "./server-methods/shared-types.js";
import type { GatewayAuthenticatedUserProfile } from "./server/client-identity-types.js";
import { resolveParticipantRunTarget } from "./session-principal-run-authority.js";

export type OperatorAdmissionContext = Pick<
  GatewayRequestContext,
  | "getRuntimeConfig"
  | "getCommittedRuntimeConfig"
  | "resolveGatewayContext"
  | "sharedGatewaySessionGenerationState"
>;

/**
 * Finish start admission against the selected row, using only the frozen requester facts. Work
 * without an admitted operator (an automation) brings its owner's requirement in its creation stamp.
 */
export function admitOperatorSessionTarget(
  authority: AdmittedRunOperatorAuthority | undefined,
  target: {
    agentId: string;
    sessionKey: string;
    entry?: SessionEntry;
    sandbox?: "required";
    creationSandbox?: "required";
  },
): void {
  const policy = authority?.rolePolicy;
  const invited = Boolean(
    resolveParticipantRunTarget(
      { participantRunAuthority: authority, method: "chat.send", requestParams: {} },
      target.entry
        ? { agentId: target.agentId, canonicalKey: target.sessionKey, entry: target.entry }
        : null,
    ),
  );
  const agents = policy?.agents;
  if (!invited && agents && agents !== "*" && !agents.includes(target.agentId)) {
    throw new OperatorRefusalError("agent-not-in-role");
  }
  // Source admission already binds the invitation and any independently restricted child.
  // A new row receives the creation stamp; an existing row must already carry it.
  const sandboxRequired = authority
    ? policy?.sandboxRequired && !invited
    : target.entry && target.creationSandbox === "required";
  if (sandboxRequired && target.sandbox !== "required") {
    throw new OperatorRefusalError("sandbox-required");
  }
}

/**
 * The turn's model must be one its role allows: no permitted model, or a locked model the role
 * denies, is a decision about the person, not a transient failure. Refuse the turn once so the
 * channel settles it.
 */
export function admitOperatorTurnModel<Model extends { provider: string; model: string }>(
  authority: AdmittedRunOperatorAuthority | undefined,
  selection: Model | undefined,
): asserts selection is Model {
  const policy = authority?.modelPolicy;
  if (!selection || (policy && !policy.allows(selection))) {
    throw new OperatorRefusalError("role-denies");
  }
}

type Facts = (
  | Extract<QueuedOperatorRecoverySource, { kind: "gateway" }>
  | Extract<QueuedOperatorRecoverySource, { kind: "channel" }>
  | Extract<QueuedOperatorRecoverySource, { kind: "local-owner" }>
  | {
      kind: "recorded";
      snapshot: Pick<
        AdmittedRunOperatorAuthority,
        "profileId" | "openclawIdPrincipal" | "scopes" | "gatewayAccessGrant"
      > & { assignedRole: string | null; githubLogin?: string | null };
    }
  | { kind: "live"; authority: AdmittedRunOperatorAuthority }
  // A session's person with no recorded source: a background turn admits only their role.
  | { kind: "person"; snapshot: { profileId: string } }
) & { agentId?: string; originStartGrant?: AdmittedRunOperatorAuthority["originStartGrant"] };
type PreparedOperatorAdmission = {
  config: OpenClawConfig;
  context: OperatorAdmissionContext;
  identity: PreparedUserProfileIdentity | undefined;
  paired: PairedDevice | null | undefined;
  ingress:
    | { assertCurrent: () => void; release: () => void; scopes: readonly string[] }
    | undefined;
  channel:
    | {
        isCurrent: (config: OpenClawConfig) => boolean;
        operatorProfile: {
          profileId: string;
          scopes: readonly string[];
          gatewayAccessGrant: AdmittedRunOperatorAuthority["gatewayAccessGrant"];
        };
      }
    | undefined;
  ingressAuth: ResolvedGatewayAuth;
};

function admissionError(error: unknown, facts: Facts): never {
  if (
    error instanceof UserProfileMutationUnsettledError ||
    (error instanceof GatewayDispatchUnavailableError && error.retryable) ||
    (error instanceof GatewayOperatorAccessDeniedError &&
      error.accessCause === "policy-unavailable")
  ) {
    throw new GatewayOperatorAccessUnavailableError();
  }
  if (
    isAbortError(error) &&
    ((facts.kind === "gateway" && facts.snapshot.sourceIngress === "principal") ||
      (facts.kind === "live" && facts.authority.ingress?.signal.aborted))
  ) {
    throw new OperatorRefusalError("sign-in-ended", { cause: error });
  }
  if (
    error instanceof GatewayOperatorAccessDeniedError ||
    error instanceof UserProfileNotFoundError
  ) {
    throw new OperatorRefusalError("access-ended", { cause: error });
  }
  throw error;
}

/** Load the owners needed for one start; no authority escapes this preparation. */
export async function prepareOperatorAdmission(
  facts: Facts,
  context: OperatorAdmissionContext,
): Promise<PreparedOperatorAdmission> {
  let identity: PreparedUserProfileIdentity | undefined;
  let ingress: PreparedOperatorAdmission["ingress"];
  try {
    const snapshot = facts.kind === "live" ? facts.authority : facts.snapshot;
    const readConfig = context.getCommittedRuntimeConfig ?? context.getRuntimeConfig;
    const native =
      facts.kind === "channel"
        ? await prepareUserChannelIdentityAuthority({
            authorizationId: facts.snapshot.reference.id,
            policy: resolveUserChannelAuthorizationPolicy(readConfig().gateway),
          })
        : undefined;
    const channelIdentity = native?.linked.identity;
    const link =
      native && channelIdentity
        ? await prepareChannelOperatorAuthority(readConfig(), {
            identity: channelIdentity,
            prepared: native,
          })
        : undefined;
    const channel = link?.state === "linked" ? link : undefined;
    if (facts.kind !== "live" || facts.authority.canonicalIdentity) {
      if (readResidentUserProfileRevision(snapshot.profileId, profileCatalogPath({}))) {
        captureResidentUserProfileAccess(snapshot.profileId).assertCurrent();
      }
      identity = await prepareUserProfileIdentity(snapshot.profileId);
    }
    const gateway = facts.kind === "gateway" ? facts.snapshot : undefined;
    const principal =
      facts.kind === "live"
        ? facts.authority.openclawIdPrincipal
        : facts.kind === "recorded"
          ? facts.snapshot.openclawIdPrincipal
          : gateway?.openclawIdPrincipal;
    if (principal) {
      await prepareOpenClawIdTunnelPrincipalLookup().catch(() => {
        throw new GatewayOperatorAccessUnavailableError();
      });
    }
    const device = gateway?.device ?? (facts.kind === "live" ? facts.authority.device : undefined);
    const paired = device
      ? await loadPairedDevicePairingStoreRecordReadOnly(device.deviceId).catch(() => {
          throw new GatewayOperatorAccessUnavailableError();
        })
      : undefined;
    if (gateway?.sourceIngress === "principal") {
      ingress = await restoreIngressPrincipalRecovery(
        context,
        gateway.ingress,
        gateway.profileId,
        gateway.scopes,
      );
    }
    const config = readConfig();
    const resolver = context.resolveGatewayContext
      ? getCanonicalGatewayContextResolver(context.resolveGatewayContext)
      : undefined;
    const ingressAuth =
      (resolver && getGatewayControlUiIngressHost(resolver)?.getResolvedAuth()) ||
      resolveGatewayAuthForConfig({ config });
    return {
      config,
      context,
      identity,
      ingress,
      paired,
      channel,
      ingressAuth,
    };
  } catch (error) {
    ingress?.release();
    identity?.release();
    return admissionError(error, facts);
  }
}

/** The only producer of what a turn may do; every entry kind reaches it through admission. */
export function decideTurnGrant(scopes: readonly string[]): TurnGrant {
  const owner = operatorScopeSatisfied("operator.admin", scopes);
  const sessionsWrite = operatorScopeSatisfied("operator.sessions.write", scopes);
  return Object.freeze({
    owner,
    automations: owner
      ? "manage"
      : operatorScopeSatisfied("operator.cron", scopes)
        ? "self"
        : "none",
    skillAuthoring: sessionsWrite,
    questionReplace: sessionsWrite,
    commands: owner ? "all" : "none",
  });
}

/** A process the operator runs on this host (CLI, standalone MCP, MCP owner token) is the owner. */
export const LOCAL_HOST = Object.freeze({ grant: decideTurnGrant(["operator.admin"]) });

/** Called only by the canonical local-state ingress after it owns the selected physical state. */
export async function admitLocalHostOperator(params: {
  invocation: object;
  context: OperatorAdmissionContext;
}) {
  const { readLocalStateOwnerInvocation } = await import("../cli/local-state-owner.js");
  const invocation = readLocalStateOwnerInvocation(params.invocation);
  const live = createAdmittedRunOperatorAuthority({
    profileId: GATEWAY_OWNER_PROFILE_ID,
    canonicalIdentity: null,
    scopes: ["operator.admin"],
    grant: LOCAL_HOST.grant,
    invocation: params.invocation,
    source: params.invocation,
    signal: invocation.signal,
    recoverySnapshotUnavailableReason: "no-source",
  });
  const facts = { kind: "live", authority: live } as const;
  const prepared = await prepareOperatorAdmission(facts, params.context);
  invocation.assertCurrent();
  const admitted = decideOperatorAdmission(facts, prepared);
  return { ...admitted, assertInvocationCurrent: invocation.assertCurrent };
}

/** Private retained work may narrow a fresh admission, never recreate one from stored data. */
export function intersectRetainedOperatorCeiling(
  authority: AdmittedRunOperatorAuthority,
  retained: Pick<AdmittedRunOperatorAuthority, "scopes" | "rolePolicy" | "participationCeiling"> & {
    modelConstraints: readonly OperatorModelPolicySnapshot[];
  },
): AdmittedRunOperatorAuthority {
  assertAdmittedRunOperatorAuthority(authority);
  const scopes = intersectOperatorScopes(authority.scopes, retained.scopes);
  const currentRole = authority.rolePolicy;
  const originalRole = retained.rolePolicy;
  const access = ["none", "invited", "view", "suggest", "write"] as const;
  const agents =
    originalRole?.agents === undefined || originalRole.agents === "*"
      ? (currentRole?.agents ?? "*")
      : currentRole?.agents === undefined || currentRole.agents === "*"
        ? originalRole.agents
        : originalRole.agents.filter((agent) => currentRole.agents.includes(agent));
  const rolePolicy =
    currentRole || originalRole
      ? {
          sessionAccessCap:
            access[
              Math.min(
                access.indexOf(currentRole?.sessionAccessCap ?? "write"),
                access.indexOf(originalRole?.sessionAccessCap ?? "write"),
              )
            ]!,
          sandboxRequired: Boolean(currentRole?.sandboxRequired || originalRole?.sandboxRequired),
          agents,
          accessPrograms: {
            cyber: (["daybreak_blue", "daybreak_red"] as const).filter(
              (program) =>
                isOperatorAccessProgramAllowed(authority, program) &&
                isOperatorAccessProgramAllowed(retained, program),
            ),
          },
        }
      : undefined;
  let modelPolicy = authority.modelPolicy;
  for (const constraint of retained.modelConstraints) {
    modelPolicy = intersectOperatorModelPolicy(
      modelPolicy,
      restoreOperatorModelPolicySnapshot(constraint),
    );
  }
  return createAdmittedRunOperatorAuthority({
    ...authority,
    scopes,
    grant: decideTurnGrant(scopes),
    rolePolicy,
    modelPolicy,
    participationCeiling: intersectParticipationCeilings(
      authority.participationCeiling,
      retained.participationCeiling,
    ),
  });
}

/** A request may do what its admitted run may; a bare connection gets what its scopes decide. */
export const readGatewayRequestAdmission = (client?: GatewayClient | null) => ({
  grant:
    client?.internal?.operatorRunAuthority?.grant ?? decideTurnGrant(client?.connect?.scopes ?? []),
});

/** A command sender's grant: the admitted turn's on the internal provider, an owner admitted at
 * ingress or for a session event, or a configured owner principal for one of its identifiers. */
export function readCommandSenderAdmission(
  ctx: MsgContext,
  owners: readonly string[],
  senderIds: readonly string[],
) {
  const turn = isInternalMessageChannel(ctx.Provider)
    ? (ctx.TurnGrant ?? decideTurnGrant(ctx.GatewayClientScopes ?? []))
    : undefined;
  const owner =
    turn?.owner ||
    getCommandOwnerAuthority(ctx)?.isCurrent() ||
    senderIds.some((senderId) => owners.includes(senderId));
  return { grant: decideTurnGrant(owner ? ["operator.admin"] : []) };
}

/** What channel ingress knows about a sender; admission decides what it may do. */
export type ChannelSenderFacts = Readonly<
  UserChannelIdentity & { authentication: "verified" | "asserted" }
>;

const isChannelOwner = (config: OpenClawConfig, sender: UserChannelIdentity) =>
  isConfiguredCommandOwner(config, { ...sender, channel: sender.channelId });

/** Gather a channel sender's link, operator profile and command-owner policy once, at ingress. */
export async function prepareChannelSenderAdmission(
  { authentication, ...principal }: ChannelSenderFacts,
  getConfig: () => OpenClawConfig,
) {
  const verified = authentication === "verified";
  const requester = verified ? await prepareUserChannelIdentityAuthority(principal) : undefined;
  // An asserted identifier can match a configured owner, never a personal link.
  const owner = verified || isChannelOwner(getConfig(), principal) ? principal : undefined;
  const prepared = { identity: principal, prepared: requester };
  return {
    requester,
    operatorAuthority: verified
      ? await prepareChannelOperatorAuthority(getConfig(), prepared)
      : undefined,
    commandOwnerPrincipal: owner,
    commandOwnerAuthority: owner && (await prepareCommandOwnerAuthority(getConfig(), prepared)),
  };
}

/** A verified sender in the global `commands.ownerAllowFrom` is the owner principal. */
export function decideChannelOwnerPrincipal(config: OpenClawConfig, sender: UserChannelIdentity) {
  return isChannelOwner(config, sender)
    ? {
        profileId: GATEWAY_OWNER_PROFILE_ID,
        canonicalIdentity: null,
        assignedRole: null,
        scopes: ["operator.admin"],
        gatewayAccessGrant: null,
        channelOwner: { ...sender },
      }
    : undefined;
}

/** A plugin-run ingress turn gets the grant of its sender's channel owner principal, if any. */
export const readIngressSenderAdmission = (
  config: OpenClawConfig,
  opts: { messageChannel?: string; accountId?: string; senderId?: string | null },
) => ({
  grant: decideTurnGrant(
    decideChannelOwnerPrincipal(config, {
      channelId: opts.messageChannel ?? "",
      accountId: opts.accountId ?? "",
      senderId: opts.senderId ?? "",
    })?.scopes ?? [],
  ),
});

function intersectOperatorRunModelPolicy(
  original: PreparedOperatorModelPolicy | undefined,
  current: PreparedOperatorModelPolicy | undefined,
): PreparedOperatorModelPolicy | undefined {
  return intersectOperatorModelPolicy(original, current);
}

type OperatorAdmissionDecision = {
  authority: AdmittedRunOperatorAuthority;
  authenticatedUserProfile?: GatewayAuthenticatedUserProfile;
  release: () => void;
};

export function decideOperatorAdmission(
  facts: Extract<Facts, { kind: "gateway" }>,
  prepared: PreparedOperatorAdmission,
): OperatorAdmissionDecision & { authenticatedUserProfile: GatewayAuthenticatedUserProfile };
export function decideOperatorAdmission(
  facts: Facts,
  prepared: PreparedOperatorAdmission,
): OperatorAdmissionDecision;
/** Decide once from prepared owners and committed config; the run keeps only frozen facts. */
export function decideOperatorAdmission(facts: Facts, prepared: PreparedOperatorAdmission) {
  const { config, identity, ingress, paired, channel, context } = prepared;
  const live = facts.kind === "live" ? facts.authority : undefined;
  const snapshot = facts.kind === "live" ? facts.authority : facts.snapshot;
  const gateway = facts.kind === "gateway" ? facts.snapshot : undefined;
  const principal =
    live?.openclawIdPrincipal ??
    (facts.kind === "recorded" ? facts.snapshot.openclawIdPrincipal : gateway?.openclawIdPrincipal);
  const device = gateway?.device ?? live?.device;
  const publicKey = paired && sha256Hex(paired.publicKey);
  const capturedSharedGeneration = gateway?.sharedGeneration ?? live?.sharedGeneration;
  let issuedFacts: AdmittedRunOperatorRoleFacts | undefined;
  try {
    if (live) {
      assertAdmittedRunOperatorAuthority(live);
      if (!identity) {
        issuedFacts = live.readCurrentRoleFacts?.();
      }
    }
    if (principal) {
      if (config.gateway?.openclawId?.enabled === false) {
        throw new OperatorRefusalError("sign-in-ended");
      }
      try {
        if (readOpenClawIdTunnelPrincipal(principal.peerKey) === null) {
          if (config.gateway?.openclawId?.enabled) {
            throw new GatewayOperatorAccessUnavailableError();
          }
          throw new OperatorRefusalError("sign-in-ended");
        }
        if (!isOpenClawIdTunnelPrincipalCurrent(principal)) {
          throw new OperatorRefusalError("sign-in-ended");
        }
      } catch (error) {
        if (
          error instanceof OperatorRefusalError ||
          error instanceof GatewayOperatorAccessUnavailableError
        ) {
          throw error;
        }
        // A failed membership read is not evidence that the principal was revoked.
        throw new GatewayOperatorAccessUnavailableError();
      }
    }
    const binding = live?.canonicalIdentity;
    const profile = identity?.readCurrentFacts(gateway?.aliasBindingIds).profile;
    const profileId = profile?.profileId ?? snapshot.profileId;
    const refuse = () => {
      throw new OperatorRefusalError("sign-in-ended");
    };
    if (
      (facts.kind === "local-owner" || live?.localOwner) &&
      prepared.ingressAuth.mode !== "none"
    ) {
      refuse();
    }
    if (live?.channelOwner && !isChannelOwner(config, live.channelOwner)) {
      throw new OperatorRefusalError("owner-removed");
    }
    if (profileId !== snapshot.profileId || (binding && binding.profileId !== profileId)) {
      refuse();
    }
    let scopes =
      facts.kind === "person"
        ? ["operator.admin"]
        : facts.kind === "live"
          ? facts.authority.scopes
          : facts.snapshot.scopes;
    let grant = channel
      ? channel.operatorProfile.gatewayAccessGrant
      : live
        ? live.gatewayAccessGrant
        : facts.kind === "recorded"
          ? facts.snapshot.gatewayAccessGrant
          : null;
    if (facts.kind === "channel") {
      if (
        !channel ||
        channel.operatorProfile.profileId !== snapshot.profileId ||
        !channel.isCurrent(config)
      ) {
        throw new OperatorRefusalError("access-ended");
      }
      scopes = intersectOperatorScopes(scopes, channel.operatorProfile.scopes);
    }
    const source = gateway?.authPolicy ?? live?.authPolicy;
    // Browser origin is checked at connect; saved work follows its person's access,
    // not the submitting browser (owner decision, 2026-11-20).
    const policy = source
      ? resolveGatewayAuthPolicyGrant(config, { ...source, browserOrigin: undefined })
      : undefined;
    // Proxy policy generations do not describe either ambient identity or local fallback secrets.
    const sharedGeneration =
      !principal &&
      (source?.authMethod === "trusted-proxy" ||
        (source?.authMethod === "password" &&
          (source.fallbackCredentialGeneration !== undefined ||
            policy?.methodEnabled !== undefined)))
        ? undefined
        : capturedSharedGeneration;
    if (sharedGeneration !== undefined) {
      if (!context.sharedGatewaySessionGenerationState) {
        throw new GatewayOperatorAccessUnavailableError();
      }
      if (context.sharedGatewaySessionGenerationState.requiredGeneration !== sharedGeneration) {
        refuse();
      }
    }
    if (
      !principal &&
      policy &&
      (policy.methodEnabled === false || policy.proxyUserAllowed === false)
    ) {
      refuse();
    }
    if (source?.authMethod === "password" && !principal) {
      if (
        source.fallbackCredentialGeneration !== undefined
          ? source.fallbackCredentialGeneration !== policy?.fallbackCredentialGeneration
          : policy?.fallbackCredentialGeneration !== undefined &&
            source.grantGeneration !==
              stableStringify(resolveGatewayAuthPolicyGrant(config, source))
      ) {
        refuse();
      }
    }
    if (device && live) {
      // Token sources keep their accepted token generation; tokenless pairing keeps its key.
      if (
        !isPairedDeviceTokenIdentityCurrent(paired ?? null, "operator", device, []) &&
        (!paired ||
          paired.deviceId !== device.deviceId ||
          device.key !== publicKey ||
          paired.tokens?.operator?.revokedAtMs)
      ) {
        refuse();
      }
    } else if (device && gateway) {
      const tokenCurrent = isPairedDeviceTokenIdentityCurrent(
        paired ?? null,
        "operator",
        device,
        [],
      );
      const tokenlessIdentityCurrent =
        !principal &&
        (source?.authMethod === "trusted-proxy" || source?.authMethod === "tailscale") &&
        paired &&
        paired.deviceId === device.deviceId &&
        device.key === publicKey &&
        listApprovedPairedDeviceRoles(paired).includes("operator") &&
        !paired.tokens?.operator?.revokedAtMs;
      if (!tokenCurrent && !tokenlessIdentityCurrent) {
        refuse();
      }
      scopes = intersectOperatorScopes(scopes, [
        ...(tokenCurrent
          ? (paired?.tokens?.operator?.scopes ?? [])
          : (paired?.approvedScopes ?? paired?.scopes ?? [])),
        ...(policy?.grant ?? []),
      ]);
    } else if (gateway && source?.authMethod === "tailscale") {
      // Older rows omitted tokenless device facts. An unchanged grant preserves their
      // hidden device scopes; changed grants can only narrow until these rows age out.
      if (
        source.grantGeneration !== stableStringify(resolveGatewayAuthPolicyGrant(config, source))
      ) {
        scopes = intersectOperatorScopes(scopes, policy?.grant ?? []);
      }
    } else if (gateway && source?.authMethod === "trusted-proxy" && !principal) {
      scopes = intersectOperatorScopes(scopes, policy?.grant ?? []);
    }
    if (live?.deviceScopeCeiling) {
      scopes = intersectOperatorScopes(scopes, [
        ...live.deviceScopeCeiling,
        ...(policy?.grant ?? []),
      ]);
    } else if (
      live &&
      !principal &&
      (source?.authMethod === "trusted-proxy" || source?.authMethod === "tailscale")
    ) {
      scopes = intersectOperatorScopes(scopes, policy?.grant ?? []);
    }
    if (gateway?.sourceIngress === "principal") {
      ingress?.assertCurrent();
      scopes = intersectOperatorScopes(scopes, ingress?.scopes ?? []);
    }
    if (live?.ingress) {
      const bound = live.ingress;
      const boundProfileId =
        bound.principal.kind === "owner" ? GATEWAY_OWNER_PROFILE_ID : bound.principal.profileId;
      if (bound.signal.aborted || boundProfileId !== snapshot.profileId) {
        refuse();
      }
      scopes = intersectOperatorScopes(scopes, bound.scopeCeiling);
    }
    if (
      profile &&
      (gateway?.sourceIngress === "principal" || live?.ingress) &&
      !principal &&
      profileId !== GATEWAY_OWNER_PROFILE_ID &&
      gatewayPersonPrincipalAuthError(
        prepared.ingressAuth,
        config,
        profile.emails,
        operatorRoleSubject(profile),
      )
    ) {
      throw new OperatorRefusalError("access-ended");
    }
    if (profile && facts.kind !== "channel") {
      const access =
        principal?.kind === "owner"
          ? null
          : resolvePreparedGatewayOperatorAccessAuthority(
              { ...profile, role: profile.assignedRole, isCurrent: () => true },
              config,
              { openclawIdPrincipal: principal, grant: gateway ? gateway.grant : grant },
            );
      access?.assertCurrent();
      if (access) {
        grant = access.gatewayAccessGrant;
      }
    }
    const role = structuredClone(
      profile
        ? openclawIdSubjectRolePolicy(principal, () =>
            resolveOperatorRolePolicyForAssignment(
              profileId,
              profile.assignedRole,
              config,
              profile.githubLogin ?? null,
              operatorRoleSubject(profile),
            ),
          )
        : issuedFacts?.policy,
    );
    if (role) {
      scopes = intersectOperatorScopes(scopes, role.scopes);
    } else if (facts.kind === "person" && profileId !== GATEWAY_OWNER_PROFILE_ID) {
      // Without a recorded source, a person has only what a named role gives them.
      scopes = [];
    }
    const agents = role?.agents ?? (!identity ? live?.rolePolicy?.agents : undefined);
    if (facts.agentId && agents && agents !== "*" && !agents.includes(facts.agentId)) {
      throw new OperatorRefusalError("agent-not-in-role", {
        action: `start a session for agent "${facts.agentId}"`,
      });
    }
    if (scopes.length === 0) {
      throw new OperatorRefusalError("role-denies");
    }
    const originalModels =
      live?.modelPolicy ??
      ((facts.kind === "gateway" || facts.kind === "channel" || facts.kind === "local-owner") &&
      facts.snapshot.modelPolicy
        ? restoreOperatorModelPolicySnapshot(facts.snapshot.modelPolicy)
        : undefined);
    const modelPolicy = intersectOperatorRunModelPolicy(
      originalModels,
      prepareOperatorModelPolicy({
        cfg: config,
        policy: role?.modelPolicy,
        manifestPlugins: getProcessGatewayPluginMetadataSnapshot() ?? [],
      }),
    );
    const authority = createAdmittedRunOperatorAuthority({
      profileId,
      canonicalIdentity: identity ? { profileId } : null,
      openclawIdPrincipal: principal,
      device:
        live?.device ??
        (device && paired && publicKey ? { deviceId: device.deviceId, key: publicKey } : undefined),
      deviceScopeCeiling: live?.deviceScopeCeiling,
      authPolicy: source,
      sharedGeneration: capturedSharedGeneration,
      ingress: live?.ingress,
      scopes,
      gatewayAccessGrant: grant,
      recoverySnapshot: gateway ?? live?.recoverySnapshot,
      recoverySnapshotUnavailableReason: live?.recoverySnapshotUnavailableReason,
      source: live?.source,
      channelRecoverySource:
        facts.kind === "channel"
          ? { reference: facts.snapshot.reference, modelPolicy: originalModels }
          : undefined,
      channelOwner: live?.channelOwner,
      localOwner: facts.kind === "local-owner" ? true : live?.localOwner,
      grant: decideTurnGrant(scopes),
      originStartGrant: facts.originStartGrant,
      modelPolicy,
      rolePolicy: role
        ? {
            sessionAccessCap: role.sessions.others,
            sandboxRequired: role.sandbox === "required",
            agents: role.agents,
            accessPrograms: role.accessPrograms,
          }
        : live?.rolePolicy,
      readCurrentRoleFacts: () => ({
        assignedRole: profile?.assignedRole ?? issuedFacts?.assignedRole ?? null,
        githubLogin: profile?.githubLogin ?? issuedFacts?.githubLogin ?? null,
        openclawIdAccountIds: profile?.openclawIdAccountIds ?? issuedFacts?.openclawIdAccountIds,
        policy: role,
      }),
    });
    const row = gateway
      ? readResidentUserProfileRevision(profileId, profileCatalogPath({}))
      : undefined;
    if (gateway && !row) {
      throw new GatewayOperatorAccessUnavailableError();
    }
    let authenticatedUserProfile: GatewayAuthenticatedUserProfile | undefined;
    if (row) {
      const { id, ...display } = projectUserProfileDisplay(row);
      authenticatedUserProfile = { profileId: id, ...display, updatedAt: row.updated_at };
    }
    return {
      authority,
      authenticatedUserProfile,
      release: () => identity?.release(),
    };
  } catch (error) {
    identity?.release();
    return admissionError(error, facts);
  } finally {
    ingress?.release();
  }
}

export async function admitScheduledRequesterGrant(
  config: OpenClawConfig,
  agentId: string,
  requester:
    | { kind: "channel"; requester: CronAuthenticatedChannelRequester; profileId?: string }
    | { kind: "profile"; profileId: string },
): Promise<{ grant: TurnGrant; ceiling?: ScheduledRequesterCeiling } | undefined> {
  let enforced = false;
  try {
    let facts: Extract<Facts, { kind: "person" | "recorded" }>;
    if (requester.kind === "channel") {
      const { channel, accountId, senderId } = requester.requester;
      const sender = { channelId: channel, accountId, senderId };
      const owner = decideChannelOwnerPrincipal(config, sender);
      if (owner) {
        return { grant: decideTurnGrant(owner.scopes) };
      }
      enforced = true;
      const profileId =
        requester.profileId === GATEWAY_OWNER_PROFILE_ID ? undefined : requester.profileId;
      const original = profileId ? await prepareUserChannelIdentityAuthority(sender) : undefined;
      if (
        profileId &&
        (!original || original.linked.profileId !== readResidentUserProfileId(profileId))
      ) {
        throw new OperatorRefusalError("requester-access-ended");
      }
      const linked = await prepareChannelOperatorAuthority(
        config,
        profileId ? { identity: sender, prepared: original } : sender,
      );
      if (linked.state === "unlinked") {
        return undefined;
      }
      if (linked.state === "denied") {
        throw new OperatorRefusalError(linked.refusal);
      }
      facts = { kind: "recorded", snapshot: linked.operatorProfile, agentId };
    } else {
      const { profileId } = requester;
      const subject = operatorRoleSubject(
        captureResidentUserProfileAccess(profileId).readCurrentFacts(),
      );
      enforced = isOperatorRoleEnforcedFor(config, subject);
      if (!enforced) {
        return { grant: decideTurnGrant(["operator.admin"]) };
      }
      facts = { kind: "person", snapshot: { profileId }, agentId };
    }
    const admitted = decideOperatorAdmission(
      facts,
      await prepareOperatorAdmission(facts, { getRuntimeConfig: () => config }),
    );
    admitted.release();
    const { grant, scopes, profileId } = admitted.authority;
    const policy = admitted.authority.readCurrentRoleFacts?.().policy;
    if (grant.owner) {
      return { grant };
    }
    const role = {
      sessions: policy?.sessions ?? { others: "write" as const },
      agents: "*" as const,
      scopes: policy?.scopes ?? scopes.filter(isOperatorScope),
    };
    return { grant, ceiling: { profileId, scopes, role } };
  } catch (error) {
    if (enforced) {
      throw error;
    }
    return undefined;
  }
}
