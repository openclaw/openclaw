import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import {
  assertAdmittedRunOperatorAuthority,
  type AdmittedRunOperatorAuthority,
} from "../agents/admitted-run-context.js";
import { isMemoryScribeSelection } from "../agents/knowledge-scribe-scope.js";
import { captureOperatorModelPolicySnapshot } from "../agents/operator-model-policy.js";
import type { PreparedOperatorModelPolicy } from "../agents/operator-model-policy.types.js";
import { createRestartResumeMarker } from "../config/sessions/session-restart-resume-scope.js";
import { restartResumeSkipReason } from "../config/sessions/session-run-lifecycle-projection.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadPairedDevicePairingStoreRecordReadOnly } from "../infra/device-pairing-store-readonly.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { intersectOperatorScopes } from "../shared/operator-scope-compat.js";
import type { prepareUserProfileIdentity } from "../state/user-profile-list.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel-constants.js";
import { isBrowserOperatorUiClient } from "../utils/message-channel.js";
import { captureGatewayAuthPolicy, resolveGatewayAuthPolicyGrant } from "./auth-policy.js";
import {
  decodeQueuedOperatorRecoverySource,
  normalizeGatewayOperatorRecoverySnapshot,
  type OperatorRecoveryUnavailableReason,
  type OperatorRunRecoverySnapshot,
  type QueuedOperatorRecoverySource,
} from "./operator-run-recovery-source.codec.js";
import { isGatewayUiAdmin } from "./operator-scopes.js";
import type { GatewayClient } from "./server-methods/shared-types.js";

export function isRecoverableChatInput(
  provenance: InputProvenance | undefined,
  entry: SessionEntry | undefined,
): boolean {
  return (
    !provenance ||
    provenance.kind === "external_user" ||
    (provenance.kind === "inter_session" && entry?.createdIndependently === true)
  );
}

export function captureChatRunRecoveryStart(params: {
  runId: string;
  sessionKey: string;
  entry: SessionEntry | undefined;
  authority: AdmittedRunOperatorAuthority | undefined;
  permissionCeiling?: QueuedOperatorRecoverySource["permissionCeiling"];
  inputProvenance?: InputProvenance;
  originatingChannel: string | undefined;
  sourcePolicy?: unknown;
  memoryImport?: unknown;
}) {
  if (params.originatingChannel !== INTERNAL_MESSAGE_CHANNEL) {
    return undefined;
  }
  const memoryImport = isMemoryScribeSelection(params.memoryImport)
    ? params.memoryImport
    : undefined;
  const sessionKind = parseAgentSessionKey(params.sessionKey)?.rest.split(":", 1)[0];
  if (
    !memoryImport &&
    ((sessionKind !== "task" && !sessionKind?.startsWith("task-") && sessionKind !== "dashboard") ||
      restartResumeSkipReason(params.sessionKey, params.entry, false))
  ) {
    return undefined;
  }
  const admittedSource = captureOrdinaryOperatorRecoverySource(params.authority);
  const recoverable =
    admittedSource?.kind === "gateway" ||
    (params.inputProvenance?.kind === "inter_session" && admittedSource?.kind !== "unavailable");
  return admittedSource && recoverable
    ? {
        resumeAfterRestart: createRestartResumeMarker({
          sourceRunId: params.runId,
          admittedSource: params.permissionCeiling
            ? { ...admittedSource, permissionCeiling: params.permissionCeiling }
            : admittedSource,
          sourcePolicy: params.sourcePolicy,
          ...(memoryImport && { memoryImport }),
        }),
      }
    : undefined;
}

export function captureOwnerRelaySource(
  authority: AdmittedRunOperatorAuthority | undefined,
  caller: {
    agentId: string;
    sessionKey: string;
    workerMessageOwner?: string;
    runtimePolicySessionKey?: string;
    senderPermissionMode?: QueuedOperatorRecoverySource["permissionCeiling"];
  },
): QueuedOperatorRecoverySource {
  const ownerRelay = {
    agentId: caller.agentId,
    sessionKey: caller.sessionKey,
    ...(caller.runtimePolicySessionKey && {
      runtimePolicySessionKey: caller.runtimePolicySessionKey,
    }),
  };
  if (
    authority?.grant.owner &&
    !authority.participationCeiling &&
    authority.profileId === caller.workerMessageOwner
  ) {
    const source = captureOrdinaryOperatorRecoverySource(authority);
    if (source?.kind === "gateway" || source?.kind === "local-owner") {
      return {
        ...source,
        ownerRelay,
        ...(caller.senderPermissionMode && { permissionCeiling: caller.senderPermissionMode }),
      };
    }
  }
  return { kind: "unavailable", reason: "no-source", ownerRelay };
}

/** Saved v2 automation authority is usable only at scheduled admission; a saved copy loses its origin. */
export function isScheduledOnlyOperatorAuthority(
  authority: AdmittedRunOperatorAuthority | undefined,
): boolean {
  const grant = authority?.openclawIdPrincipal?.authority;
  return authority?.originStartGrant === "operator.cron" && grant !== undefined && "v" in grant;
}

/** Captures a source that will be saved and later restored outside scheduled admission. */
export function captureOrdinaryOperatorRecoverySource(
  authority: AdmittedRunOperatorAuthority | undefined,
): QueuedOperatorRecoverySource | undefined {
  return isScheduledOnlyOperatorAuthority(authority)
    ? { kind: "unavailable", reason: "no-source" }
    : captureQueuedOperatorRecoverySource(authority);
}

export function captureQueuedOperatorRecoverySource(
  authority: AdmittedRunOperatorAuthority | undefined,
): QueuedOperatorRecoverySource | undefined {
  if (!authority) {
    return undefined;
  }
  assertAdmittedRunOperatorAuthority(authority);
  let captured: QueuedOperatorRecoverySource;
  const snapshot = authority.recoverySnapshot;
  if (authority.participationCeiling && !snapshot) {
    return { kind: "unavailable", reason: "decode-failed" };
  }
  if (authority.channelOwner) {
    const { channelId, accountId, senderId } = authority.channelOwner;
    captured = { kind: "channel-owner", sender: { channelId, accountId, senderId } };
  } else if (authority.localOwner) {
    const modelPolicy = captureOperatorModelPolicySnapshot(authority.modelPolicy);
    if (authority.modelPolicy && !modelPolicy) {
      return { kind: "unavailable", reason: "model-policy" };
    }
    captured = {
      kind: "local-owner",
      snapshot: {
        profileId: GATEWAY_OWNER_PROFILE_ID,
        scopes: [...authority.scopes],
        ...(modelPolicy ? { modelPolicy } : {}),
      },
    };
  } else if (snapshot) {
    captured = {
      kind: "gateway",
      snapshot: { ...snapshot, scopes: intersectOperatorScopes(snapshot.scopes, authority.scopes) },
    };
  } else if (authority.channelRecoverySource) {
    const source = authority.channelRecoverySource;
    const modelPolicy = captureOperatorModelPolicySnapshot(source.modelPolicy);
    if (source.modelPolicy && !modelPolicy) {
      return { kind: "unavailable", reason: "channel-model-policy" };
    }
    captured = {
      kind: "channel",
      snapshot: {
        reference: source.reference,
        profileId: authority.profileId,
        scopes: [...authority.scopes],
        modelPolicy,
      },
    };
  } else {
    return {
      kind: "unavailable",
      reason: authority.recoverySnapshotUnavailableReason ?? "no-source",
    };
  }
  try {
    return decodeQueuedOperatorRecoverySource(captured);
  } catch {
    return { kind: "unavailable", reason: "decode-failed" };
  }
}

export async function captureGatewayOperatorRecoverySnapshot(params: {
  client: GatewayClient;
  authority: Pick<
    AdmittedRunOperatorAuthority,
    "profileId" | "scopes" | "gatewayAccessGrant" | "openclawIdPrincipal"
  >;
  modelPolicy: PreparedOperatorModelPolicy | undefined;
  identity: Awaited<ReturnType<typeof prepareUserProfileIdentity>>;
  config: OpenClawConfig;
}): Promise<
  {
    device?: AdmittedRunOperatorAuthority["device"];
    authPolicy?: AdmittedRunOperatorAuthority["authPolicy"];
    sharedGeneration?: string;
  } & (
    | { snapshot: OperatorRunRecoverySnapshot; unavailableReason?: undefined }
    | { snapshot?: undefined; unavailableReason: OperatorRecoveryUnavailableReason }
  )
> {
  const { client, authority, identity } = params;
  const ocid = authority.openclawIdPrincipal?.authority !== undefined;
  const sourcePolicy =
    client.authPolicy ??
    (ocid
      ? captureGatewayAuthPolicy(params.config, { role: "operator", authMethod: "trusted-proxy" })
      : undefined);
  const authPolicy = sourcePolicy && {
    role: sourcePolicy.role,
    authMethod: sourcePolicy.authMethod,
    authModeOverride: sourcePolicy.authModeOverride,
    verifiedIdentity: sourcePolicy.verifiedIdentity,
    delegation: sourcePolicy.delegation,
    grantGeneration: sourcePolicy.grantGeneration,
    fallbackCredentialGeneration:
      sourcePolicy.authMethod === "password"
        ? resolveGatewayAuthPolicyGrant(params.config, sourcePolicy).fallbackCredentialGeneration
        : undefined,
  };
  const sharedGeneration =
    !client.internal?.remoteIngressPrincipal && client.usesSharedGatewayAuth
      ? client.sharedGatewaySessionGeneration
      : undefined;
  const sourceDevice = client.connect.device;
  const tokenDevice = client.internal?.operatorDeviceTokenIdentity;
  let device: AdmittedRunOperatorAuthority["device"];
  if (sourceDevice && tokenDevice) {
    device = tokenDevice;
  }
  const tokenlessIdentity =
    !ocid &&
    tokenDevice == null &&
    (sourcePolicy?.authMethod === "trusted-proxy" || sourcePolicy?.authMethod === "tailscale");
  if (sourceDevice && tokenlessIdentity) {
    try {
      const paired = await loadPairedDevicePairingStoreRecordReadOnly(sourceDevice.id);
      if (paired) {
        device = { deviceId: sourceDevice.id, key: sha256Hex(paired.publicKey) };
      }
    } catch {
      return { authPolicy, sharedGeneration, unavailableReason: "device-no-token" };
    }
  }
  const remote = client.internal?.remoteIngressPrincipal;
  if (remote) {
    if (!remote.recoverySource) {
      return {
        device,
        authPolicy,
        sharedGeneration,
        unavailableReason: "remote-ingress-no-source",
      };
    }
    const modelPolicy = captureOperatorModelPolicySnapshot(params.modelPolicy);
    if (params.modelPolicy && !modelPolicy) {
      return { device, authPolicy, sharedGeneration, unavailableReason: "model-policy" };
    }
    const profile = identity.readCurrentProfile();
    const snapshot = normalizeGatewayOperatorRecoverySnapshot({
      profileId: authority.profileId,
      openclawIdPrincipal: authority.openclawIdPrincipal,
      scopes: [...authority.scopes],
      assignedRole: profile.assignedRole,
      githubLogin: profile.githubLogin ?? null,
      modelPolicy,
      grant: authority.gatewayAccessGrant,
      aliasBindingIds: identity.emailBindingIds,
      sourceIngress: "principal",
      ingress: remote.recoverySource,
      controlUiAdmin: false,
      localOperator: false,
    });
    return snapshot
      ? { device, authPolicy, sharedGeneration, snapshot }
      : { device, authPolicy, sharedGeneration, unavailableReason: "decode-failed" };
  }
  if (!ocid && (!client.internal?.authenticatedOperator || client.internal.syntheticClient)) {
    return { device, authPolicy, sharedGeneration, unavailableReason: "unauthenticated" };
  }
  if (!authPolicy?.authMethod) {
    return { device, authPolicy, sharedGeneration, unavailableReason: "no-auth-method" };
  }
  if (authority.gatewayAccessGrant === undefined) {
    return { device, authPolicy, sharedGeneration, unavailableReason: "no-grant" };
  }
  if (sourceDevice && tokenDevice === undefined && !tokenlessIdentity) {
    return { device, authPolicy, sharedGeneration, unavailableReason: "device-no-token" };
  }
  if (client.usesSharedGatewayAuth && sharedGeneration === undefined) {
    return { device, authPolicy, sharedGeneration, unavailableReason: "shared-auth-no-generation" };
  }
  const modelPolicy = captureOperatorModelPolicySnapshot(params.modelPolicy);
  if (params.modelPolicy && !modelPolicy) {
    return { device, authPolicy, sharedGeneration, unavailableReason: "model-policy" };
  }
  const profile = identity.readCurrentProfile();
  const source = {
    profileId: authority.profileId,
    openclawIdPrincipal: authority.openclawIdPrincipal,
    scopes: [...authority.scopes],
    assignedRole: profile.assignedRole,
    githubLogin: profile.githubLogin ?? null,
    modelPolicy,
    grant: authority.gatewayAccessGrant,
    aliasBindingIds: identity.emailBindingIds,
    sharedGeneration,
    device: tokenDevice ?? (tokenlessIdentity ? device : undefined),
    authPolicy: {
      ...sourcePolicy,
      generation: "",
      fallbackCredentialGeneration: authPolicy.fallbackCredentialGeneration,
    },
    automationAdmin: isGatewayUiAdmin(client),
    controlUiAdmin: client.internal?.controlUiAdmin === true,
    localOperator: client.internal?.isLocalClient === true,
    sourceIngress: isBrowserOperatorUiClient(client.connect.client) ? "control-ui" : "internal",
  };
  const snapshot = normalizeGatewayOperatorRecoverySnapshot(source);
  return snapshot
    ? { device, authPolicy, sharedGeneration, snapshot }
    : { device, authPolicy, sharedGeneration, unavailableReason: "decode-failed" };
}
