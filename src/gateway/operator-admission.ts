import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { ErrorCodes } from "../../packages/gateway-protocol/src/gateway-error-codes.js";
import type { ErrorShape } from "../../packages/gateway-protocol/src/index.js";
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
import {
  prepareOperatorModelPolicy,
  readOperatorModelPolicyMembership,
  restoreOperatorModelPolicySnapshot,
  type PreparedOperatorModelPolicy,
} from "../agents/operator-model-policy.js";
import { getCommandOwnerAuthority } from "../auto-reply/command-owner-authority.js";
import {
  isConfiguredCommandOwner,
  prepareCommandOwnerAuthority,
} from "../auto-reply/command-owner-facts.js";
import type { MsgContext } from "../auto-reply/templating.js";
import { isChannelAccountExplicitlyDisabled } from "../channels/account-config-enabled.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isAbortError } from "../infra/abort-signal.js";
import {
  isPairedDeviceTokenIdentityCurrent,
  resolveBrowserApprovalKey,
  listApprovedPairedDeviceRoles,
} from "../infra/device-pairing-identity.js";
import { loadPairedDevicePairingStoreRecordReadOnly } from "../infra/device-pairing-store-readonly.js";
import type { PairedDevice } from "../infra/device-pairing.types.js";
import {
  GatewayOperatorAccessUnavailableError,
  SessionAccessRefusedError,
} from "../infra/operator-authority-error.js";
import { GatewayDispatchUnavailableError } from "../infra/restart-recovery-errors.js";
import { getProcessGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-state.js";
import { getCanonicalGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import {
  intersectOperatorScopes,
  operatorScopeSatisfied,
} from "../shared/operator-scope-compat.js";
import { resolveUserChannelAuthorizationPolicy } from "../state/user-channel-identities.js";
import {
  listCanonicalUserChannelIdentities,
  prepareUserChannelIdentityAuthority,
} from "../state/user-channel-identity-operations.js";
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
  isOpenClawIdBrowserDevice,
  prepareDeviceTokenBindingLookup,
} from "./openclaw-id/device-token-binding.js";
import { resolveOpenClawIdOwnerAccount } from "./openclaw-id/owner-account.js";
import {
  admitRecordedOpenClawIdPrincipal,
  browserChannelGuard,
  isOpenClawIdMembershipReady,
  isOpenClawIdProfileMember,
  readOpenClawIdTunnelPrincipal,
  openclawIdSubjectRolePolicy,
  prepareOpenClawIdTunnelPrincipalLookup,
} from "./openclaw-id/tunnel-principal.js";
import {
  GatewayOperatorAccessDeniedError,
  resolveGatewayOperatorAccessAuthority,
  resolvePreparedGatewayOperatorAccessAuthority,
} from "./operator-access-policy.js";
import { matchesVerifiedIdentity } from "./operator-identity-scopes.js";
import { GatewaySecretChangedRefusal, OperatorRefusalError } from "./operator-refusal.js";
import { isOperatorRoleEnforcedFor, operatorRoleSubject } from "./operator-role-enforcement.js";
import { resolveOperatorRolePolicyForAssignment } from "./operator-role-policy.js";
import type { QueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import { isOperatorScope } from "./operator-scopes.js";
import { getGatewayControlUiIngressHost } from "./remote-control-ui-ingress-host.js";
import { restoreIngressPrincipalRecovery } from "./remote-ingress-principal-recovery.js";
import { hasDirectSenderLostAccess } from "./scheduled-direct-sender.js";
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

export function admitOperatorAgent(
  authority: AdmittedRunOperatorAuthority | undefined,
  agentId: string,
): void {
  const agents = authority?.rolePolicy?.agents;
  if (agents && agents !== "*" && !agents.includes(agentId)) {
    throw new OperatorRefusalError("agent-not-in-role");
  }
}

export function admitSessionPrincipalScope(
  authority: AdmittedRunOperatorAuthority,
  required: "operator.sessions.read" | "operator.sessions.write",
  operation?: "activity-summary",
): "operator.sessions.write" | undefined {
  if (operation === "activity-summary" && !authority.rolePolicy) {
    return undefined;
  }
  if (operatorScopeSatisfied(required, authority.scopes)) {
    return required === "operator.sessions.write" &&
      !operatorScopeSatisfied("operator.write", authority.scopes)
      ? required
      : undefined;
  }
  if (operation === "activity-summary") {
    throw new OperatorRefusalError("role-denies");
  }
  throw new SessionAccessRefusedError("Session principal has no current run authority.");
}

export function refuseSessionPrincipalAccess(
  error: ErrorShape,
  operation?: "activity-summary",
): never {
  if (
    operation === "activity-summary" &&
    (error.code === ErrorCodes.FORBIDDEN || error.code === ErrorCodes.INVALID_REQUEST)
  ) {
    throw new OperatorRefusalError("invitation-ended");
  }
  if (error.code === ErrorCodes.FORBIDDEN || error.code === ErrorCodes.INVALID_REQUEST) {
    throw new SessionAccessRefusedError(error.message);
  }
  throw new Error(error.message);
}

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
  if (!invited) {
    admitOperatorAgent(authority, target.agentId);
  }
  const sandboxRequired = authority
    ? policy?.sandboxRequired && !invited
    : target.entry && target.creationSandbox === "required";
  if (sandboxRequired && target.sandbox !== "required") {
    throw new OperatorRefusalError("sandbox-required");
  }
}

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
  | { kind: "live"; authority: AdmittedRunOperatorAuthority; held?: boolean }
  | {
      kind: "person";
      snapshot: {
        profileId: string;
        gatewayAccessGrant?: import("../plugins/gateway-access-policy.types.js").GatewayAccessGrantRef;
      };
      operation?: "activity-summary" | "automation-chat";
      scopeLimit?: readonly string[];
    }
) & { agentId?: string; originStartGrant?: AdmittedRunOperatorAuthority["originStartGrant"] };
type PreparedOperatorAdmission = {
  config: OpenClawConfig;
  context: OperatorAdmissionContext;
  identity: PreparedUserProfileIdentity | undefined;
  paired: PairedDevice | null | undefined;
  browserPeerKey: string | undefined;
  ingress:
    | { assertCurrent: () => void; release: () => void; scopes: readonly string[] }
    | undefined;
  channel:
    | {
        isCurrent: (config: OpenClawConfig) => boolean;
        identity?: UserChannelIdentity;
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

function resolveAdmissionAuth(context: OperatorAdmissionContext, config: OpenClawConfig) {
  const resolver = context.resolveGatewayContext
    ? getCanonicalGatewayContextResolver(context.resolveGatewayContext)
    : undefined;
  return (
    (resolver && getGatewayControlUiIngressHost(resolver)?.getResolvedAuth()) ||
    resolveGatewayAuthForConfig({ config })
  );
}

/** A role alone must not outlive the sign-in that was the person's only way in. */
export async function assertSignInRemains(
  identity: PreparedUserProfileIdentity,
  context: OperatorAdmissionContext,
  verifiedIdentity: string | undefined,
): Promise<void> {
  const config = (context.getCommittedRuntimeConfig ?? context.getRuntimeConfig)();
  const { profile } = identity.readCurrentFacts();
  const accounts = profile.openclawIdAccountIds;
  const auth = resolveAdmissionAuth(context, config);
  const allowUsers = auth.mode === "trusted-proxy" ? auth.trustedProxy?.allowUsers : undefined;
  const removedFromProxy =
    profile.emails.length > 0 &&
    allowUsers?.length &&
    !allowUsers.some((user) => {
      const alias = user.toLowerCase();
      return (
        profile.emails.includes(alias) &&
        (alias !== verifiedIdentity?.toLowerCase() ||
          matchesVerifiedIdentity(user, verifiedIdentity))
      );
    });
  if (
    (!removedFromProxy &&
      (!accounts?.length || profile.emails.length > 0 || profile.hasOtherIdentity)) ||
    (await listCanonicalUserChannelIdentities(profile.profileId)).some(
      ({ identity: { channelId: channel, accountId } }) =>
        !isChannelAccountExplicitlyDisabled({ cfg: config, channel, accountId }),
    )
  ) {
    return;
  }
  if (!accounts?.length) {
    throw new OperatorRefusalError("requester-access-ended");
  }
  if (config.gateway?.openclawId?.enabled) {
    await prepareOpenClawIdTunnelPrincipalLookup().catch(() => {
      throw new GatewayOperatorAccessUnavailableError();
    });
    if (!isOpenClawIdMembershipReady()) {
      throw new GatewayOperatorAccessUnavailableError();
    }
  }
  const ownerAccount = resolveOpenClawIdOwnerAccount();
  if (
    !isOpenClawIdProfileMember(accounts) &&
    (ownerAccount === undefined || !accounts.includes(ownerAccount))
  ) {
    throw new OperatorRefusalError("sign-in-ended");
  }
}

export async function assertProfileSignInRemains(
  profileId: string,
  context: OperatorAdmissionContext,
): Promise<void> {
  if (profileId === GATEWAY_OWNER_PROFILE_ID) {
    return;
  }
  const identity = await prepareUserProfileIdentity(profileId);
  try {
    await assertSignInRemains(identity, context, undefined);
  } finally {
    identity.release();
  }
}

export async function assertRoleOnlySignInRemains(
  authority: AdmittedRunOperatorAuthority | undefined,
  context: OperatorAdmissionContext,
): Promise<void> {
  if (authority?.roleOnly) {
    await assertProfileSignInRemains(
      authority.profileId,
      context.resolveGatewayContext?.() ?? context,
    );
  }
}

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
    if (link?.state === "denied" && link.refusal === "access-check-unavailable") {
      throw new GatewayOperatorAccessUnavailableError();
    }
    const channel = link?.state === "linked" ? { ...link, identity: channelIdentity } : undefined;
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
    if (principal && !browserChannelGuard(principal)) {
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
    const browserPeerKey =
      principal && gateway && paired && isOpenClawIdBrowserDevice(paired)
        ? await prepareDeviceTokenBindingLookup()
            .then((lookup) => lookup(paired.deviceId, "operator"))
            .catch(() => {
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
    return {
      config,
      context,
      identity,
      ingress,
      paired,
      browserPeerKey,
      channel,
      ingressAuth: resolveAdmissionAuth(context, config),
    };
  } catch (error) {
    ingress?.release();
    identity?.release();
    return admissionError(error, facts);
  }
}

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

export const LOCAL_HOST = Object.freeze({ grant: decideTurnGrant(["operator.admin"]) });

export const readGatewayRequestAdmission = (client?: GatewayClient | null) => ({
  grant:
    client?.internal?.operatorRunAuthority?.grant ?? decideTurnGrant(client?.connect?.scopes ?? []),
  scopes: client?.connect?.scopes ?? [],
});

export function admitGatewayPortalOpen(
  authority: { grant: TurnGrant; scopes: readonly string[] },
  target:
    | { kind: "configured-permanent" }
    | { kind: "gateway-host"; isToolAllowed: () => boolean }
    | { kind: "attached-environment"; hasSessionToolCaller: boolean },
): "owner" | "session" | "configured-permanent" {
  if (target.kind === "configured-permanent") {
    return "configured-permanent";
  }
  const owner = authority.grant.owner && operatorScopeSatisfied("operator.admin", authority.scopes);
  if (target.kind === "attached-environment") {
    if (!target.hasSessionToolCaller) {
      throw new OperatorRefusalError("portal-session-required", {
        action: "open an attached-environment portal",
      });
    }
    return owner ? "owner" : "session";
  }
  if (!owner) {
    throw new OperatorRefusalError("owner-only", { action: "open a Gateway-host portal" });
  }
  if (!target.isToolAllowed()) {
    throw new OperatorRefusalError("gateway-tool-policy-denies", {
      action: "open a Gateway-host portal",
    });
  }
  return "owner";
}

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

export type ChannelSenderFacts = Readonly<
  UserChannelIdentity & { authentication: "verified" | "asserted" }
>;

export const isChannelOwner = (config: OpenClawConfig, sender: Partial<UserChannelIdentity>) =>
  isConfiguredCommandOwner(config, { ...sender, channel: sender.channelId });

export async function prepareChannelSenderAdmission(
  { authentication, ...principal }: ChannelSenderFacts,
  getConfig: () => OpenClawConfig,
) {
  const verified = authentication === "verified";
  const requester = verified ? await prepareUserChannelIdentityAuthority(principal) : undefined;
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
export function decideOperatorAdmission(facts: Facts, prepared: PreparedOperatorAdmission) {
  const { config, identity, ingress, paired, channel, context } = prepared;
  const live = facts.kind === "live" ? facts.authority : undefined;
  const snapshot = facts.kind === "live" ? facts.authority : facts.snapshot;
  const gateway = facts.kind === "gateway" ? facts.snapshot : undefined;
  let principal =
    live?.openclawIdPrincipal ??
    (facts.kind === "recorded" ? facts.snapshot.openclawIdPrincipal : gateway?.openclawIdPrincipal);
  const device = gateway?.device ?? live?.device;
  const source = gateway?.authPolicy ?? live?.authPolicy;
  const browserKey =
    paired &&
    (source?.authMethod === "token"
      ? resolveBrowserApprovalKey(paired)
      : sha256Hex(paired.publicKey));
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
        if (
          !browserChannelGuard(principal) &&
          readOpenClawIdTunnelPrincipal(principal.peerKey) === null
        ) {
          if (config.gateway?.openclawId?.enabled) {
            throw new GatewayOperatorAccessUnavailableError();
          }
          throw new OperatorRefusalError("sign-in-ended");
        }
        // The turn was admitted on its live channel; work it starts depends only on the grant.
        const admitted = admitRecordedOpenClawIdPrincipal(principal);
        if (admitted === null) {
          throw new GatewayOperatorAccessUnavailableError();
        }
        if (!admitted) {
          throw new OperatorRefusalError("sign-in-ended");
        }
        principal = admitted;
      } catch (error) {
        if (
          error instanceof OperatorRefusalError ||
          error instanceof GatewayOperatorAccessUnavailableError
        ) {
          throw error;
        }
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
          : ((facts.kind === "person" ? facts.snapshot.gatewayAccessGrant : undefined) ?? null);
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
    const policy = source
      ? resolveGatewayAuthPolicyGrant(config, { ...source, browserOrigin: undefined })
      : undefined;
    const sharedGeneration =
      !principal &&
      (source?.authMethod === "trusted-proxy" ||
        (source?.authMethod === "password" &&
          (source.fallbackCredentialGeneration !== undefined ||
            policy?.methodEnabled !== undefined)))
        ? undefined
        : capturedSharedGeneration;
    let secretChanged = false;
    if (sharedGeneration !== undefined) {
      if (!context.sharedGatewaySessionGenerationState) {
        throw new GatewayOperatorAccessUnavailableError();
      }
      if (context.sharedGatewaySessionGenerationState.requiredGeneration !== sharedGeneration) {
        secretChanged =
          !principal &&
          (prepared.ingressAuth.mode === "token" || prepared.ingressAuth.mode === "password");
        if (!secretChanged) {
          refuse();
        }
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
    if (device && secretChanged) {
      if (
        !paired ||
        paired.deviceId !== device.deviceId ||
        !listApprovedPairedDeviceRoles(paired).includes("operator") ||
        paired.tokens?.operator?.revokedAtMs
      ) {
        refuse();
      }
    } else if (device && live) {
      if (
        !isPairedDeviceTokenIdentityCurrent(paired ?? null, "operator", device, []) &&
        (!paired ||
          paired.deviceId !== device.deviceId ||
          device.key !== browserKey ||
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
        (source?.authMethod === "trusted-proxy" ||
          source?.authMethod === "tailscale" ||
          source?.authMethod === "token") &&
        paired &&
        paired.deviceId === device.deviceId &&
        device.key === browserKey &&
        listApprovedPairedDeviceRoles(paired).includes("operator") &&
        !paired.tokens?.operator?.revokedAtMs;
      const listedBrowserApproved =
        principal &&
        prepared.browserPeerKey === principal.peerKey &&
        paired &&
        paired.deviceId === device.deviceId &&
        listApprovedPairedDeviceRoles(paired).includes("operator");
      if (!tokenCurrent && !tokenlessIdentityCurrent && !listedBrowserApproved) {
        refuse();
      }
      const token = paired?.tokens?.operator;
      const tokenScopes = token?.scopes ?? [];
      scopes = intersectOperatorScopes(scopes, [
        ...(tokenCurrent
          ? intersectOperatorScopes(tokenScopes, token?.person?.deviceScopes ?? tokenScopes)
          : (paired?.approvedScopes ?? paired?.scopes ?? [])),
        ...(policy?.grant ?? []),
      ]);
    } else if (gateway && source?.authMethod === "tailscale") {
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
      scopes = facts.operation === "automation-chat" && profile ? ["operator.write"] : [];
    }
    if (facts.kind === "person" && facts.scopeLimit) {
      scopes = intersectOperatorScopes(scopes, facts.scopeLimit);
    }
    const agents = role?.agents ?? (!identity ? live?.rolePolicy?.agents : undefined);
    if (facts.agentId && agents && agents !== "*" && !agents.includes(facts.agentId)) {
      throw new OperatorRefusalError("agent-not-in-role", {
        action: `start a session for agent "${facts.agentId}"`,
      });
    }
    const recapOnly =
      facts.kind === "person" && facts.operation === "activity-summary" && profile && !role;
    if (scopes.length === 0 && !recapOnly) {
      throw new OperatorRefusalError("role-denies");
    }
    if (secretChanged) {
      throw new GatewaySecretChangedRefusal();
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
      openclawIdDeviceId: live?.openclawIdDeviceId,
      device:
        live?.device ??
        (device && paired && browserKey
          ? { deviceId: device.deviceId, key: browserKey }
          : undefined),
      deviceScopeCeiling: live?.deviceScopeCeiling,
      authPolicy: source,
      roleOnly: facts.kind === "person" || live?.roleOnly,
      sharedGeneration: capturedSharedGeneration,
      ingress: live?.ingress,
      scopes,
      gatewayAccessGrant: grant,
      recoverySnapshot: gateway ?? live?.recoverySnapshot,
      recoverySnapshotUnavailableReason: live?.recoverySnapshotUnavailableReason,
      source: live?.source,
      ...(facts.kind === "live" &&
        facts.held && {
          invocation: facts.authority.invocation,
          signal: facts.authority.signal,
          retain: facts.authority.retain,
        }),
      channelRecoverySource:
        facts.kind === "channel"
          ? {
              reference: facts.snapshot.reference,
              modelPolicy: originalModels,
              ...(channel?.identity && { sender: channel.identity }),
            }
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

function limitScheduledRequester(
  profileId: string,
  limit: readonly string[],
  gatewayAccessGrant: AdmittedRunOperatorAuthority["gatewayAccessGrant"],
) {
  const scopes = limit.filter(isOperatorScope);
  return {
    grant: decideTurnGrant(scopes),
    gatewayAccessGrant,
    principal: { kind: "profile" as const, profileId },
    ceiling: {
      profileId,
      scopes,
      role: { sessions: { others: "write" as const }, agents: "*" as const, scopes },
    },
  };
}

function resolveScheduledAccess(
  profileId: string,
  config: OpenClawConfig,
  startScope: "operator.cron" | "operator.write" | null,
  grant?: import("../plugins/gateway-access-policy.types.js").GatewayAccessGrantRef,
) {
  try {
    return resolveGatewayOperatorAccessAuthority(profileId, config, {
      grant,
      requireLivePolicySet: grant !== undefined,
    });
  } catch (error) {
    if (
      error instanceof GatewayOperatorAccessDeniedError &&
      (error.accessCause === "grant-revoked" || error.accessCause === "access-record-inactive")
    ) {
      throw new OperatorRefusalError("requester-access-ended", {
        action: "run this automation",
        cause: error,
      });
    }
    if (startScope) {
      throw error;
    }
    return null;
  }
}

export async function admitScheduledRequesterGrant(
  config: OpenClawConfig,
  agentId: string,
  requester:
    | {
        kind: "channel";
        requester: CronAuthenticatedChannelRequester;
        profileId?: string;
        scopeLimit?: readonly string[];
      }
    | { kind: "profile"; profileId: string; scopeLimit?: readonly string[] },
  recoveryGrant?: import("../plugins/gateway-access-policy.types.js").GatewayAccessGrantRef,
  startScope: "operator.cron" | "operator.write" | null = "operator.cron",
): Promise<
  | {
      grant: TurnGrant;
      gatewayAccessGrant: AdmittedRunOperatorAuthority["gatewayAccessGrant"];
      modelPolicy?: AdmittedRunOperatorAuthority["modelPolicy"];
      principal: { kind: "profile"; profileId: string } | { kind: "channel-owner" };
      ceiling?: ScheduledRequesterCeiling;
      rolePolicy?: AdmittedRunOperatorAuthority["rolePolicy"];
      sandboxRequired?: true;
    }
  | undefined
> {
  let enforced = false;
  try {
    let facts: Extract<Facts, { kind: "person" | "recorded" }>;
    if (requester.kind === "channel") {
      const { channel, accountId, senderId } = requester.requester;
      const sender = { channelId: channel, accountId, senderId };
      const owner = decideChannelOwnerPrincipal(config, sender);
      if (owner) {
        if (requester.scopeLimit) {
          return limitScheduledRequester(
            requester.profileId ?? owner.profileId,
            requester.scopeLimit,
            null,
          );
        }
        return {
          grant: decideTurnGrant(owner.scopes),
          gatewayAccessGrant: null,
          principal: { kind: "channel-owner" },
        };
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
        {},
        recoveryGrant,
      );
      if (linked.state === "unlinked") {
        if (await hasDirectSenderLostAccess(config, requester.requester)) {
          throw new OperatorRefusalError("channel-access-ended", { action: "run this automation" });
        }
        return undefined;
      }
      if (linked.state === "denied") {
        throw new OperatorRefusalError(linked.refusal);
      }
      facts = { kind: "recorded", snapshot: linked.operatorProfile, agentId };
    } else {
      const { profileId } = requester;
      const unsavedOwner =
        profileId === GATEWAY_OWNER_PROFILE_ID && !readResidentUserProfileId(profileId);
      const current = unsavedOwner
        ? { profileId }
        : captureResidentUserProfileAccess(profileId).readCurrentFacts();
      enforced = !unsavedOwner && isOperatorRoleEnforcedFor(config, operatorRoleSubject(current));
      const access =
        enforced && startScope
          ? null
          : resolveScheduledAccess(current.profileId, config, startScope, recoveryGrant);
      if (!enforced) {
        const gatewayAccessGrant = startScope && access ? access.gatewayAccessGrant : null;
        return requester.scopeLimit
          ? limitScheduledRequester(current.profileId, requester.scopeLimit, gatewayAccessGrant)
          : {
              grant: decideTurnGrant(["operator.admin"]),
              gatewayAccessGrant,
              principal: { kind: "profile", profileId: current.profileId },
            };
      }
      facts = {
        kind: "person",
        snapshot: { profileId, gatewayAccessGrant: recoveryGrant },
        agentId,
      };
    }
    const admitted = decideOperatorAdmission(
      facts,
      await prepareOperatorAdmission(facts, { getRuntimeConfig: () => config }),
    );
    admitted.release();
    if (
      admitted.authority.rolePolicy &&
      !operatorScopeSatisfied(startScope ?? "operator.cron", admitted.authority.scopes)
    ) {
      throw new OperatorRefusalError("role-denies", { action: "run this automation" });
    }
    const { profileId, gatewayAccessGrant } = admitted.authority;
    const limit = requester.scopeLimit ?? admitted.authority.scopes;
    const scopes = intersectOperatorScopes(admitted.authority.scopes, limit);
    const grant = decideTurnGrant(scopes);
    const access = {
      grant,
      gatewayAccessGrant,
      modelPolicy: admitted.authority.modelPolicy,
      principal: { kind: "profile" as const, profileId },
      rolePolicy: admitted.authority.rolePolicy,
      ...(admitted.authority.rolePolicy?.sandboxRequired ? { sandboxRequired: true as const } : {}),
    };
    const policy = admitted.authority.readCurrentRoleFacts?.().policy;
    if (grant.owner) {
      return access;
    }
    const role = {
      sessions: policy?.sessions ?? { others: "write" as const },
      agents: "*" as const,
      scopes: intersectOperatorScopes(policy?.scopes ?? scopes, limit).filter(isOperatorScope),
    };
    return { ...access, ceiling: { profileId, scopes, role } };
  } catch (error) {
    if (requester.kind === "profile") {
      throw error;
    }
    if (enforced) {
      throw error;
    }
    return undefined;
  }
}

export async function admitScheduledHostRequester(params: {
  config: OpenClawConfig;
  agentId: string | undefined;
  requester: Parameters<typeof admitScheduledRequesterGrant>[2];
  sandboxed?: boolean;
  requireOwner?: boolean;
  assertCurrent: () => void;
}) {
  const action = "run this automation";
  if (!params.agentId) {
    throw new OperatorRefusalError("agent-not-in-role", { action });
  }
  const admission = await admitScheduledRequesterGrant(
    params.config,
    params.agentId,
    params.requester,
  );
  params.assertCurrent();
  if (!admission) {
    throw new OperatorRefusalError("requester-access-ended", { action });
  }
  const scopes = admission.ceiling?.scopes ?? ["operator.admin"];
  if (!operatorScopeSatisfied("operator.write", scopes)) {
    throw new OperatorRefusalError("role-denies", { action });
  }
  if (admission.sandboxRequired && !params.sandboxed) {
    throw new OperatorRefusalError("automation-host-sandbox-required", { action });
  }
  if (params.requireOwner && !scopes.includes("operator.admin")) {
    throw new OperatorRefusalError("requester-access-ended", { action });
  }
  const profileId =
    admission.principal.kind === "profile" ? admission.principal.profileId : undefined;
  return { ...admission, scopes, profileId };
}
