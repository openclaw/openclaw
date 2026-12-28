import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { z } from "zod";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { boundSessionParticipationSchema } from "../config/sessions/session-participation-source.js";
import type { GatewayOperatorRoleDefinition } from "../config/types.gateway.js";
import { GatewayOperatorRoleDefinitionSchema } from "../config/zod-schema.gateway-roles.js";
import { freezeJsonSnapshot } from "../shared/immutable-data.js";
import { userChannelAuthorizationReferenceSchema } from "../state/user-channel-authorization-reference.js";
import { operatorRecoveryPrincipalSchema } from "./openclaw-id/tunnel-principal-schema.js";

const MAX_RECOVERY_SOURCE_BYTES = 65_536;
const boundedString = z.string().min(1).max(4096);
const refs = z.strictObject({
  exact: z.array(boundedString).max(4096),
  wildcards: z.array(boundedString).max(256),
});
type RecoveryRolePolicy = Omit<GatewayOperatorRoleDefinition, "modelPolicy">;
const recoveryRolePolicySchema: z.ZodType<RecoveryRolePolicy, RecoveryRolePolicy> =
  GatewayOperatorRoleDefinitionSchema.omit({ modelPolicy: true });
const handshakeRecoverySnapshotSchema = z.strictObject({
  profileId: boundedString,
  version: z.literal(2).optional(),
  participationCeiling: boundSessionParticipationSchema.optional(),
  openclawIdPrincipal: operatorRecoveryPrincipalSchema.optional(),
  scopes: z.array(boundedString).max(64),
  assignedRole: boundedString.nullable(),
  githubLogin: boundedString.nullable(),
  rolePolicy: recoveryRolePolicySchema.optional(),
  modelPolicy: z
    .strictObject({
      models: z.array(z.strictObject({ provider: boundedString, model: boundedString })).max(4096),
      allowed: refs,
      denied: refs,
    })
    .optional(),
  grant: z.strictObject({ pluginId: boundedString, grantId: boundedString }).nullable(),
  aliasBindingIds: z.array(boundedString).max(256),
  authPolicy: z.strictObject({
    generation: z.literal(""),
    grantGeneration: boundedString,
    role: z.literal("operator"),
    authMethod: z.enum(["token", "password", "device-token", "tailscale", "trusted-proxy"]),
    authModeOverride: z.enum(["none", "token", "password", "trusted-proxy"]).optional(),
    verifiedIdentity: boundedString.optional(),
    fallbackCredentialGeneration: boundedString.optional(),
    browserOrigin: z
      .strictObject({
        requestHost: boundedString.optional(),
        origin: boundedString.optional(),
        isLocalClient: z.boolean().optional(),
        openclawIdTunnel: z.boolean().optional(),
        managedTailscaleServe: z.boolean().optional(),
      })
      .optional(),
  }),
  sharedGeneration: boundedString.optional(),
  device: z
    .strictObject({ deviceId: boundedString, key: z.string().regex(/^[a-f0-9]{64}$/) })
    .optional(),
  automationAdmin: z.boolean().optional(),
  controlUiAdmin: z.boolean(),
  localOperator: z.boolean(),
  sourceIngress: z.enum(["control-ui", "internal"]),
});
const principalRecoverySnapshotSchema = handshakeRecoverySnapshotSchema.extend({
  sourceIngress: z.literal("principal"),
  ingress: z.strictObject({
    pluginId: boundedString,
    audienceId: boundedString,
    recoveryId: boundedString,
  }),
  authPolicy: z.undefined().optional(),
  sharedGeneration: z.undefined().optional(),
  device: z.undefined().optional(),
  automationAdmin: z.undefined().optional(),
  controlUiAdmin: z.literal(false),
  localOperator: z.literal(false),
});
const operatorRunRecoverySnapshotSchema = z
  .discriminatedUnion("sourceIngress", [
    handshakeRecoverySnapshotSchema,
    principalRecoverySnapshotSchema,
  ])
  .refine((snapshot) =>
    snapshot.participationCeiling
      ? snapshot.version === 2 && snapshot.profileId === snapshot.participationCeiling.profileId
      : snapshot.version === undefined,
  );
const parentSourceSchema = z.strictObject({
  kind: z.undefined().optional(),
  version: z.literal(1),
  agentId: boundedString,
  sessionKey: boundedString,
  sessionId: boundedString.optional(),
  lifecycleRevision: boundedString.optional(),
  sourceRunId: boundedString,
  snapshot: operatorRunRecoverySnapshotSchema,
});

const sourceSchema = z
  .union([
    parentSourceSchema,
    z.strictObject({
      version: z.literal(1),
      kind: z.literal("gateway"),
      agentId: boundedString,
      sourceRunId: boundedString,
      snapshot: operatorRunRecoverySnapshotSchema,
    }),
  ])
  .refine(
    (source) =>
      !source.snapshot.participationCeiling ||
      source.agentId === source.snapshot.participationCeiling.source.agentId,
  );

const channelSnapshotSchema = z.strictObject({
  reference: userChannelAuthorizationReferenceSchema,
  profileId: boundedString,
  scopes: handshakeRecoverySnapshotSchema.shape.scopes,
  modelPolicy: handshakeRecoverySnapshotSchema.shape.modelPolicy,
});
const recoveryUnavailableReasonSchema = z.enum([
  "remote-ingress-no-source",
  "unauthenticated",
  "no-auth-method",
  "no-grant",
  "device-no-token",
  "shared-auth-no-generation",
  "model-policy",
  "channel-model-policy",
  "decode-failed",
  "no-source",
]);
export type OperatorRecoveryUnavailableReason = z.infer<typeof recoveryUnavailableReasonSchema>;

// Mode of a restricted session that sent the run's request; a resumed run keeps it.
const permissionCeiling = z.enum(["read-only", "guarded", "workspace", "full"]).optional();
// Tool policy inputs restored with a resumed run; they never decide who the requester is.
const channelRequesterFactsSchema = z.strictObject({
  // Channels report any number of aliases; only the storage bound limits the list.
  senderAliases: z.array(z.string()).min(1).optional(),
  // The direct chat the message came from.
  conversationId: boundedString.optional(),
  // Or the group it came from, with the ids that group's policy lookup needs.
  groupId: boundedString.optional(),
  groupParentId: boundedString.optional(),
  groupSpace: boundedString.optional(),
  // What was too large to save. Every rule it could select applies when the turn resumes.
  unsavedFacts: z
    .array(z.enum(["senderAliases", "chat"]))
    .min(1)
    .optional(),
});
export type ChannelRequesterFacts = z.infer<typeof channelRequesterFactsSchema>;
const queuedSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("gateway"),
    snapshot: operatorRunRecoverySnapshotSchema,
    permissionCeiling,
  }),
  z.strictObject({
    kind: z.literal("channel"),
    snapshot: channelSnapshotSchema,
    ...channelRequesterFactsSchema.shape,
    permissionCeiling,
  }),
  z.strictObject({
    kind: z.literal("local-owner"),
    snapshot: z.strictObject({
      profileId: z.literal(GATEWAY_OWNER_PROFILE_ID),
      scopes: handshakeRecoverySnapshotSchema.shape.scopes,
      modelPolicy: handshakeRecoverySnapshotSchema.shape.modelPolicy,
    }),
    permissionCeiling,
  }),
  z.strictObject({
    kind: z.literal("channel-owner"),
    sender: z.strictObject({
      channelId: boundedString,
      accountId: boundedString,
      senderId: boundedString,
    }),
    ...channelRequesterFactsSchema.shape,
    permissionCeiling,
  }),
  z.strictObject({
    kind: z.literal("unavailable"),
    reason: recoveryUnavailableReasonSchema.optional(),
    permissionCeiling,
  }),
]);

// Main builds from 2026-12-18 recorded `requesterBound: true` in these
// snapshots. Cron jobs and queued work saved then must still decode, so the
// key is dropped before strict validation.
function withoutRequesterBound(snapshot: unknown): unknown {
  if (
    !snapshot ||
    typeof snapshot !== "object" ||
    !("requesterBound" in snapshot) ||
    snapshot.requesterBound !== true
  ) {
    return snapshot;
  }
  const { requesterBound: _, ...rest } = snapshot;
  return rest;
}

function withoutSnapshotRequesterBound(source: unknown): unknown {
  if (!source || typeof source !== "object" || !("snapshot" in source)) {
    return source;
  }
  const snapshot = withoutRequesterBound(source.snapshot);
  return snapshot === source.snapshot ? source : { ...source, snapshot };
}

export type QueuedOperatorRecoverySource = z.infer<typeof queuedSourceSchema>;

/** Separates policy facts from the requester; ownership checks compare only the requester. */
export function splitChannelRequesterFacts(source: QueuedOperatorRecoverySource): {
  requester: QueuedOperatorRecoverySource;
  facts?: ChannelRequesterFacts;
} {
  if (source.kind !== "channel" && source.kind !== "channel-owner") {
    return { requester: source };
  }
  const {
    senderAliases,
    conversationId,
    groupId,
    groupParentId,
    groupSpace,
    unsavedFacts,
    ...requester
  } = source;
  return {
    requester,
    facts: { senderAliases, conversationId, groupId, groupParentId, groupSpace, unsavedFacts },
  };
}

function fitsStorageBound(value: unknown): boolean {
  const json = JSON.stringify(value);
  return Boolean(json) && Buffer.byteLength(json, "utf8") <= MAX_RECOVERY_SOURCE_BYTES;
}

export function decodeQueuedOperatorRecoverySource(value: unknown): QueuedOperatorRecoverySource {
  // Bounded separately, so facts never refuse a requester that fits without them.
  const {
    senderAliases,
    conversationId,
    groupId,
    groupParentId,
    groupSpace,
    unsavedFacts,
    ...requester
  } = asOptionalRecord(value) ?? {};
  const facts = { senderAliases, conversationId, groupId, groupParentId, groupSpace, unsavedFacts };
  if (!fitsStorageBound(requester) || !fitsStorageBound(facts)) {
    throw new Error("Queued operator recovery source exceeds its storage bound.");
  }
  const parsed = queuedSourceSchema.safeParse(withoutSnapshotRequesterBound(value));
  if (!parsed.success) {
    throw new Error("Queued operator recovery source is invalid; submit a new request.");
  }
  return freezeJsonSnapshot(parsed.data);
}

export type OperatorRunRecoverySnapshot = z.infer<typeof operatorRunRecoverySnapshotSchema>;

export type RestartRecoveryOperatorSource = z.infer<typeof sourceSchema>;

export function decodeGatewayOperatorRecoverySource(value: unknown): RestartRecoveryOperatorSource {
  const json = JSON.stringify(value);
  if (!json || Buffer.byteLength(json, "utf8") > MAX_RECOVERY_SOURCE_BYTES) {
    throw new Error("Restart recovery operator source exceeds its storage bound.");
  }
  const parsed = sourceSchema.safeParse(withoutSnapshotRequesterBound(value));
  if (!parsed.success) {
    throw new Error("Restart recovery operator source is invalid; start a new user turn.");
  }
  return freezeJsonSnapshot(parsed.data);
}

export function normalizeGatewayOperatorRecoverySnapshot(
  value: unknown,
): OperatorRunRecoverySnapshot | undefined {
  const json = JSON.stringify(value);
  if (!json || Buffer.byteLength(json, "utf8") > MAX_RECOVERY_SOURCE_BYTES) {
    return undefined;
  }
  const parsed = operatorRunRecoverySnapshotSchema.safeParse(
    withoutRequesterBound(JSON.parse(json)),
  );
  return parsed.success ? freezeJsonSnapshot(parsed.data) : undefined;
}

export function hasAutomationAdminDelegation(snapshot: OperatorRunRecoverySnapshot): boolean {
  return (
    snapshot.sourceIngress !== "principal" &&
    (snapshot.automationAdmin ?? snapshot.controlUiAdmin) &&
    snapshot.scopes.includes("operator.admin")
  );
}
