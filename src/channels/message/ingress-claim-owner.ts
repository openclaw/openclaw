import { randomUUID } from "node:crypto";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { getFileLockProcessStartTime, getProcessStartTime } from "../../shared/pid-alive.ts";
import type {
  ChannelIngressQueueClaim,
  ChannelIngressQueueCorruptClaim,
} from "./ingress-queue.types.js";

export const INGRESS_CLAIM_LEASE_MS = 30 * 60 * 1000;

type IngressClaimLivenessOptions = {
  maxAgeMs?: number;
  now?: number;
  processExists?: (pid: number) => boolean;
};

function readProcessStartTime(pid: number): number | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return null;
  }
  if (process.platform === "darwin") {
    return getFileLockProcessStartTime(pid, process.env, 2000);
  }
  return getProcessStartTime(pid);
}

const INGRESS_CLAIM_PROCESS_START_TIME = readProcessStartTime(process.pid);

export const INGRESS_CLAIM_PROCESS_ID = createIngressDrainOwnerId();

const { liveIngressDrainInstanceIds, retiredClaims } = resolveGlobalSingleton(
  Symbol.for("openclaw.ingressClaimCustody"),
  () => ({ liveIngressDrainInstanceIds: new Set<string>(), retiredClaims: new Set<string>() }),
);

type IngressClaimIdentity = Pick<ChannelIngressQueueClaim<unknown>, "queueName" | "id" | "claim">;
const claimIdentity = (row: IngressClaimIdentity) =>
  JSON.stringify([row.queueName, row.id, row.claim.ownerId, row.claim.token]);

export function retainRetiredIngressClaim(row: IngressClaimIdentity): void {
  retiredClaims.add(claimIdentity(row));
}

export function processPidFromOwnerId(ownerId: string): number {
  const pid = Number.parseInt(ownerId.split(":", 1)[0] ?? "", 10);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : -1;
}

function processInstanceIdFromOwnerId(ownerId: string): string | null {
  return ownerId.split(":")[2] || null;
}

export function createIngressDrainOwnerId(): string {
  return [process.pid, INGRESS_CLAIM_PROCESS_START_TIME ?? "x", randomUUID()].join(":");
}

export function registerLiveIngressDrainInstance(ownerId: string): void {
  const instanceId = processInstanceIdFromOwnerId(ownerId);
  if (instanceId) {
    liveIngressDrainInstanceIds.add(instanceId);
  }
}

export function deregisterLiveIngressDrainInstance(ownerId: string): void {
  const instanceId = processInstanceIdFromOwnerId(ownerId);
  if (instanceId) {
    liveIngressDrainInstanceIds.delete(instanceId);
  }
}

export function isLiveLocalIngressClaim(row: IngressClaimIdentity): boolean {
  const instanceId = processInstanceIdFromOwnerId(row.claim.ownerId);
  return (
    (instanceId != null && liveIngressDrainInstanceIds.has(instanceId)) ||
    retiredClaims.has(claimIdentity(row))
  );
}

function parseOwnerStartToken(ownerId: string): number | "existence-only" | undefined {
  const parts = ownerId.split(":");
  if (parts.length === 2) {
    return "existence-only";
  }
  if (parts.length < 2) {
    return undefined;
  }
  const startField = parts[1] ?? "";
  if (startField === "x") {
    return "existence-only";
  }
  const starttime = Number(startField);
  return Number.isSafeInteger(starttime) && starttime >= 0 ? starttime : undefined;
}

function processExists(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: string }).code;
    return code !== "ESRCH" && code !== "EINVAL";
  }
}

function isFreshClaimOwner(
  claimedAt: number,
  options?: { maxAgeMs?: number; now?: number },
): boolean {
  const now = options?.now ?? Date.now();
  const maxAgeMs = options?.maxAgeMs ?? INGRESS_CLAIM_LEASE_MS;
  return now - claimedAt < maxAgeMs;
}

function isClaimOwnerProcessInstanceLive(
  ownerId: string,
  pid: number,
  options?: IngressClaimLivenessOptions,
): boolean {
  const exists = options?.processExists ?? processExists;
  if (!exists(pid)) {
    return false;
  }
  const startToken = parseOwnerStartToken(ownerId);
  if (startToken === undefined) {
    return false;
  }
  if (startToken === "existence-only") {
    return true;
  }
  const actualStart = readProcessStartTime(pid);
  return actualStart === null || actualStart === startToken;
}

export function isIngressClaimOwnedByOtherLiveProcess(
  { claim }: Pick<ChannelIngressQueueClaim<unknown>, "claim">,
  options?: IngressClaimLivenessOptions,
): boolean {
  const pid = processPidFromOwnerId(claim.ownerId);
  return (
    claim.ownerId !== INGRESS_CLAIM_PROCESS_ID &&
    pid !== process.pid &&
    isFreshClaimOwner(claim.claimedAt, options) &&
    isClaimOwnerProcessInstanceLive(claim.ownerId, pid, options)
  );
}

export function isIngressCorruptClaimOwnedByOtherLiveProcess(
  { claim }: ChannelIngressQueueCorruptClaim,
  options?: IngressClaimLivenessOptions,
): boolean {
  if (claim.ownerId === INGRESS_CLAIM_PROCESS_ID) {
    return isFreshClaimOwner(claim.claimedAt, options);
  }
  const pid = processPidFromOwnerId(claim.ownerId);
  return (
    pid !== process.pid &&
    isFreshClaimOwner(claim.claimedAt, options) &&
    isClaimOwnerProcessInstanceLive(claim.ownerId, pid, options)
  );
}
