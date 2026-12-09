import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { decodeRequesterOrigin, type RequesterOrigin } from "../agents/requester-origin.js";
import { boundSessionParticipationSchema } from "../config/sessions/session-participation-source.js";
import { GatewayOperatorRoleDefinitionSchema } from "../config/zod-schema.gateway-roles.js";
import {
  decodeQueuedOperatorRecoverySource,
  operatorRecoveryModelPolicySchema,
  type QueuedOperatorRecoverySource,
} from "../gateway/operator-run-recovery-source.codec.js";
import { freezeJsonSnapshot } from "../shared/immutable-data.js";

const id = z.string().min(1).max(4096);
const identity = z.strictObject({ callId: id, placementOperationId: id });
const providerIdentity = z.strictObject({ id, callId: id });
const requesterOrigin = z.custom<RequesterOrigin>((value) => {
  const decoded = decodeRequesterOrigin(value);
  return decoded !== undefined && isDeepStrictEqual(decoded, value);
});
const recoverySource = z.unknown().transform((value, ctx): QueuedOperatorRecoverySource => {
  try {
    return decodeQueuedOperatorRecoverySource(value);
  } catch {
    ctx.addIssue({ code: "custom", message: "Invalid accepted-call source" });
    return z.NEVER;
  }
});
const obligation = z.strictObject({
  id,
  kind: z.enum(["placement", "delivery", "accepted-child", "settlement", "recovery"]),
  outcome: z.enum(["pending", "completed", "failed", "uncertain"]),
});

const requesterAdmission = z.strictObject({
  kind: z.literal("inherited-requester"),
  source: z
    .strictObject({
      agentId: id.optional(),
      sessionKey: id.optional(),
      sessionId: id.optional(),
      inputId: id.optional(),
      sourceRunId: id.optional(),
      issuerProfileId: id.optional(),
      requesterOrigin: requesterOrigin.optional(),
      recovery: recoverySource,
      // This records how the host admitted the original source, never a durable credential.
      localStateOwner: z.literal(true).optional(),
    })
    .refine(
      (source) =>
        !source.localStateOwner ||
        (source.recovery.kind === "unavailable" && source.recovery.reason === "no-source"),
      "Local-state provenance requires an unavailable process-lifetime source",
    ),
  // The recorded scopes are a ceiling. A wake obtains a newly decided TurnGrant.
  scopes: z.array(id).max(64),
  grant: z.strictObject({
    owner: z.boolean(),
    automations: z.enum(["none", "self", "manage"]),
    skillAuthoring: z.boolean(),
    questionReplace: z.boolean(),
    commands: z.enum(["none", "all"]),
  }),
  rolePolicy: z
    .strictObject({
      sessionAccessCap: z.enum(["none", "invited", "view", "suggest", "write"]),
      sandboxRequired: z.boolean(),
      agents: GatewayOperatorRoleDefinitionSchema.shape.agents,
      accessPrograms: GatewayOperatorRoleDefinitionSchema.shape.accessPrograms,
    })
    .optional(),
  modelConstraints: z.array(operatorRecoveryModelPolicySchema).max(64).optional(),
  tools: z.array(id).max(4096),
  toolConstraints: z.array(z.array(id).max(4096)).max(64),
  participationCeiling: boundSessionParticipationSchema.optional(),
});
const providerAdmission = z.strictObject({
  kind: z.literal("independent-provider"),
  providerId: id,
  verifiedRequestKey: id,
  providerCallId: id,
  from: id.optional(),
  to: id.optional(),
  toolConstraints: z.array(z.array(id).max(4096)).max(64),
  delegatedInput: z
    .strictObject({
      agentId: id,
      sessionKey: id,
      sessionId: id,
      inputId: id,
      sourceRunId: id.optional(),
    })
    .optional(),
});

/** Private core facts. Reopening this record never issues an executable credential. */
const recordSchema = z.strictObject({
  version: z.literal(1),
  pluginId: id,
  serviceId: id,
  identity,
  physicalStateIdentity: id,
  provider: providerIdentity.optional(),
  admission: z.discriminatedUnion("kind", [requesterAdmission, providerAdmission]),
  target: z.strictObject({
    agentId: id,
    sessionKey: id,
    sessionId: id,
    lifecycleRevision: id.optional(),
  }),
  acceptedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative().optional(),
  predecessor: identity.optional(),
  acceptedChildren: z.array(identity).max(4096),
  obligations: z.array(obligation).max(4096),
});

export type AcceptedCallRecord = z.infer<typeof recordSchema>;
export const ACCEPTED_CALL_CORE_OWNER = "core:plugin-session-work" as const;

export function acceptedCallNamespace(pluginId: string, serviceId: string): string {
  return createHash("sha256")
    .update(JSON.stringify([pluginId, serviceId, "accepted-calls", 1]))
    .digest("hex");
}

export function acceptedCallKey(value: Pick<AcceptedCallRecord, "identity">["identity"]): string {
  return createHash("sha256")
    .update(JSON.stringify([value.callId, value.placementOperationId]))
    .digest("hex");
}

export function decodeAcceptedCallRecord(value: unknown): AcceptedCallRecord {
  const json = JSON.stringify(value);
  if (!json || Buffer.byteLength(json, "utf8") > 1_048_576) {
    throw new Error("Accepted call exceeds its private storage bound");
  }
  return freezeJsonSnapshot(recordSchema.parse(value));
}

/** An unreadable private row stays opaque; this locator can only select a refusal. */
export function readUnsupportedAcceptedCallIdentity(value: unknown) {
  const result = z.object({ identity }).safeParse(value);
  return result.success ? result.data.identity : undefined;
}

/** Opaque custody can exclude a different provider call, but can never admit one. */
export function readAcceptedCallRecordForProvider(
  value: unknown,
  provider: NonNullable<AcceptedCallRecord["provider"]>,
): AcceptedCallRecord | undefined {
  let record: AcceptedCallRecord;
  try {
    record = decodeAcceptedCallRecord(value);
  } catch (error) {
    const locator = z.object({ provider: providerIdentity }).safeParse(value);
    if (locator.success && !isDeepStrictEqual(locator.data.provider, provider)) {
      return undefined;
    }
    throw new Error(
      "Accepted call custody is unreadable by this version. Preserve the work and restore its matching application version.",
      { cause: error },
    );
  }
  return isDeepStrictEqual(record.provider, provider) ? record : undefined;
}

/** Mutable obligation state cannot make a placement retry into another admission. */
export function sameAcceptedCallAdmission(
  left: AcceptedCallRecord,
  right: AcceptedCallRecord,
): boolean {
  const { acceptedChildren: _leftChildren, obligations: _leftObligations, ...leftAdmission } = left;
  const {
    acceptedChildren: _rightChildren,
    obligations: _rightObligations,
    ...rightAdmission
  } = right;
  return isDeepStrictEqual(leftAdmission, rightAdmission);
}
