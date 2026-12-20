import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { readGatewayLockProcessNamespace } from "./gateway-lock-payload.js";
import { decodeGatewayOwnerLease, gatewayOwnerKey } from "./gateway-owner-lease.read.js";
import { readStateLeaseProcessOwnerStatus } from "./state-lease-process-owner.js";

export const captureGatewayOwnerSchema = z.object({
  ownerId: z.string().uuid(),
  stateDir: z.string().min(1),
  pid: z.number().int().positive(),
  startTime: z.number().int().nonnegative(),
  port: z.number().int().min(1).max(65535),
});
export type CaptureGatewayOwner = z.infer<typeof captureGatewayOwnerSchema>;
export const gatewayReleaseProofSchema = z.object({
  owner: captureGatewayOwnerSchema,
  afterReleaseGeneration: z.string().regex(/^[a-f0-9]{64}$/u),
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
