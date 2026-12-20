import { isDeepStrictEqual } from "node:util";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { z } from "zod";
import { readGatewayLockProcessNamespace } from "./gateway-lock-payload.js";
import { decodeGatewayOwnerLease, gatewayOwnerKey } from "./gateway-owner-lease.read.js";
import { STARTUP_MIGRATION_LEASE_TTL_MS } from "./startup-migration-lease-policy.js";
import { readStateLeaseProcessOwnerStatus } from "./state-lease-process-owner.js";

export const captureGatewayOwnerSchema = z.object({
  ownerId: z.string().uuid(),
  stateDir: z.string().min(1),
  pid: z.number().int().positive(),
  startTime: z.number().int().nonnegative(),
  port: z.number().int().min(1).max(65535),
});
export type CaptureGatewayOwner = z.infer<typeof captureGatewayOwnerSchema>;
export const MAX_GATEWAY_RELEASE_CLAIMS = 64;
export const gatewayReleaseProofSchema = z.object({
  owner: captureGatewayOwnerSchema,
  afterReleaseGeneration: z.string().regex(/^[a-f0-9]{64}$/u),
  agentRelease: z
    .object({
      generation: z.string().regex(/^[a-f0-9]{64}$/u),
      claims: z
        .array(
          z.object({
            leaseId: z.string().uuid(),
            digest: z.string().regex(/^[a-f0-9]{64}$/u),
            storeId: z.string().uuid(),
            fileIdentity: z.string().regex(/^\d+:\d+$/u),
            namespace: z.string().min(1),
          }),
        )
        .min(1)
        .max(MAX_GATEWAY_RELEASE_CLAIMS),
    })
    .optional(),
});
export type GatewayReleaseProof = z.infer<typeof gatewayReleaseProofSchema>;

const leaseSchema = z.object({
  scope: z.literal(gatewayOwnerKey.scope),
  lease_key: z.literal(gatewayOwnerKey.key),
  owner: z.string(),
  created_at: z.number().int().safe(),
  expires_at: z.number().int().safe().nullable(),
  heartbeat_at: z.number().int().safe().nullable(),
  payload_json: z.string(),
});
const renewalRow = leaseSchema
  .extend({
    updated_at: z.number().int().safe(),
    expires_at: z.number().int().safe(),
    heartbeat_at: z.number().int().safe(),
  })
  .strict();

export function observeGatewayLeaseRenewal(value: unknown) {
  const row = renewalRow.safeParse(value).data;
  if (
    !row ||
    row.created_at < 0 ||
    row.created_at > row.heartbeat_at ||
    row.heartbeat_at !== row.updated_at ||
    row.heartbeat_at > Date.now() ||
    row.expires_at - row.heartbeat_at !== STARTUP_MIGRATION_LEASE_TTL_MS
  ) {
    return undefined;
  }
  return {
    fixedFields: sha256Hex(
      JSON.stringify([row.scope, row.lease_key, row.owner, row.created_at, row.payload_json]),
    ),
    heartbeatAt: row.heartbeat_at,
  };
}
export type GatewayLeaseRenewal = NonNullable<ReturnType<typeof observeGatewayLeaseRenewal>>;

export type PostgresRecoveryReconciliation = {
  sourceGeneration: string;
  release: GatewayReleaseProof;
  onlineRenewal?: {
    before: GatewayLeaseRenewal;
    after: GatewayLeaseRenewal;
    beforeContents: string;
    afterContents: string;
    runId: string;
    releaseRoot: string;
    anchorSha256: string;
    namespace: string;
  };
};

export function isForwardGatewayLeaseRenewal(
  before: GatewayLeaseRenewal | undefined,
  after: GatewayLeaseRenewal | undefined,
): boolean {
  return (
    before !== undefined &&
    after !== undefined &&
    before.fixedFields === after.fixedFields &&
    after.heartbeatAt > before.heartbeatAt &&
    after.heartbeatAt - before.heartbeatAt < STARTUP_MIGRATION_LEASE_TTL_MS
  );
}

export function matchesRecoveryGatewayLease(
  value: unknown,
  owner: CaptureGatewayOwner,
  state: "live" | "dead",
): boolean {
  const parsed = leaseSchema.safeParse(value);
  if (!parsed.success || parsed.data.owner !== owner.ownerId) {
    return false;
  }
  const row = parsed.data;
  try {
    const lease = decodeGatewayOwnerLease(
      {
        owner: row.owner,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        heartbeatAt: row.heartbeat_at,
        payloadJson: row.payload_json,
      },
      owner.port,
    );
    return (
      lease?.processNamespace != null &&
      lease.pid === owner.pid &&
      lease.startedAt === owner.startTime &&
      lease.state === state &&
      (state === "dead"
        ? readStateLeaseProcessOwnerStatus(lease) === "dead"
        : !lease.expired &&
          isDeepStrictEqual(lease.processNamespace, readGatewayLockProcessNamespace()))
    );
  } catch {
    return false;
  }
}
