import net from "node:net";
import os from "node:os";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { GatewayNodePairingConfig } from "../config/types.gateway.js";
import { normalizeDevicePublicKeyBase64Url } from "../infra/device-identity.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { getOrCreatePromise } from "../shared/lazy-promise.js";
import { isLoopbackAddress, isPrivateOrLoopbackAddress, isTrustedProxyAddress } from "./net.js";
import {
  isEligibleFreshNodePairingRequest,
  type FreshNodePairingEligibilityParams,
} from "./node-pairing-auto-approve.js";
import { runNodeIdentityProbe } from "./node-pairing-ssh-verify.runtime.js";

type SshVerifyConfigObject = Exclude<NonNullable<GatewayNodePairingConfig["sshVerify"]>, boolean>;

type NodePairingSshVerifyPolicy = {
  user: string;
  identity?: string;
  timeoutMs: number;
  cidrs?: string[];
};

type NodePairingSshVerifyPlan = {
  policy: NodePairingSshVerifyPolicy;
  host: string;
};

type NodePairingSshVerifyOutcome =
  | { ok: true; user: string; host: string }
  | { ok: false; reason: "probe-failed" | "identity-unreadable" | "identity-mismatch" };

const DEFAULT_TIMEOUT_MS = 7_000;
const FAILURE_COOLDOWN_MS = 60_000;
const MISMATCH_COOLDOWN_MS = 5 * 60_000;
const MAX_CONCURRENT_PROBES = 4;
const MAX_COOLDOWN_ENTRIES = 512;

function resolveProcessUser(): string | undefined {
  try {
    const user = os.userInfo().username.trim();
    if (user) {
      return user;
    }
  } catch {}
  const envUser = (process.env.USER ?? process.env.USERNAME)?.trim();
  return envUser || undefined;
}

function resolveNodePairingSshVerifyPolicy(
  raw: boolean | SshVerifyConfigObject | undefined,
): NodePairingSshVerifyPolicy | null {
  if (raw === false) {
    return null;
  }
  const cfg = typeof raw === "object" && raw !== null ? raw : {};
  const user = cfg.user?.trim() || resolveProcessUser();
  if (!user) {
    return null;
  }
  const cidrs = cfg.cidrs
    ?.map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .toSorted();
  return {
    user,
    identity: cfg.identity?.trim() || undefined,
    timeoutMs:
      typeof cfg.timeoutMs === "number" && Number.isFinite(cfg.timeoutMs) && cfg.timeoutMs > 0
        ? cfg.timeoutMs
        : resolveTimeoutMs("gateway.node-pairing-ssh-verify", DEFAULT_TIMEOUT_MS),
    cidrs: cidrs && cidrs.length > 0 ? cidrs : undefined,
  };
}

function normalizeProbeHost(reportedClientIp: string): string | null {
  const trimmed = reportedClientIp.trim();
  const host = trimmed.toLowerCase().startsWith("::ffff:") ? trimmed.slice(7) : trimmed;
  if (host.includes("%") || net.isIP(host) === 0) {
    return null;
  }
  return host;
}

export function planNodePairingSshVerify(params: {
  config: boolean | SshVerifyConfigObject | undefined;
  eligibility: FreshNodePairingEligibilityParams;
}): NodePairingSshVerifyPlan | null {
  const policy = resolveNodePairingSshVerifyPolicy(params.config);
  if (!policy) {
    return null;
  }
  if (
    !isEligibleFreshNodePairingRequest(params.eligibility) ||
    !params.eligibility.reportedClientIp
  ) {
    return null;
  }
  const inProbeScope = policy.cidrs
    ? isTrustedProxyAddress(params.eligibility.reportedClientIp, policy.cidrs)
    : isPrivateOrLoopbackAddress(params.eligibility.reportedClientIp) &&
      !isLoopbackAddress(params.eligibility.reportedClientIp);
  if (!inProbeScope) {
    return null;
  }
  const host = normalizeProbeHost(params.eligibility.reportedClientIp);
  return host ? { policy, host } : null;
}

type ParsedRemoteIdentity = { deviceId: string; publicKey: string };

function parseRemoteIdentity(stdout: string): ParsedRemoteIdentity | null {
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed) as { deviceId?: unknown; publicKey?: unknown };
      if (typeof parsed.deviceId === "string" && typeof parsed.publicKey === "string") {
        return { deviceId: parsed.deviceId.trim(), publicKey: parsed.publicKey.trim() };
      }
    } catch {}
  }
  return null;
}

const inFlightByKey = new Map<string, Promise<NodePairingSshVerifyOutcome>>();
const cooldownExpiryByKey = new Map<string, number>();

function probeKey(plan: NodePairingSshVerifyPlan, deviceId: string, publicKey: string): string {
  return JSON.stringify([
    plan.host,
    deviceId,
    publicKey,
    plan.policy.user,
    plan.policy.identity,
    plan.policy.timeoutMs,
    plan.policy.cidrs,
  ]);
}

function pruneCooldowns(nowMs: number) {
  for (const [key, expiry] of cooldownExpiryByKey) {
    if (expiry <= nowMs) {
      cooldownExpiryByKey.delete(key);
    }
  }
  pruneMapToMaxSize(cooldownExpiryByKey, MAX_COOLDOWN_ENTRIES);
}

export function startNodePairingSshVerify(params: {
  plan: NodePairingSshVerifyPlan;
  expectedDeviceId: string;
  expectedPublicKey: string;
}): { done: Promise<NodePairingSshVerifyOutcome>; alreadyInFlight: boolean } | null {
  const nowMs = Date.now();
  pruneCooldowns(nowMs);
  const key = probeKey(params.plan, params.expectedDeviceId, params.expectedPublicKey);
  const inFlight = inFlightByKey.get(key);
  if (inFlight) {
    return { done: inFlight, alreadyInFlight: true };
  }
  if ((cooldownExpiryByKey.get(key) ?? 0) > nowMs) {
    return null;
  }
  if (inFlightByKey.size >= MAX_CONCURRENT_PROBES) {
    return null;
  }

  const done = (async (): Promise<NodePairingSshVerifyOutcome> => {
    const result = await runNodeIdentityProbe({
      user: params.plan.policy.user,
      host: params.plan.host,
      identity: params.plan.policy.identity,
      timeoutMs: params.plan.policy.timeoutMs,
    });
    if (result.status !== "ok") {
      cooldownExpiryByKey.set(key, Date.now() + FAILURE_COOLDOWN_MS);
      return { ok: false, reason: "probe-failed" };
    }
    const remote = parseRemoteIdentity(result.stdout);
    if (!remote) {
      cooldownExpiryByKey.set(key, Date.now() + FAILURE_COOLDOWN_MS);
      return { ok: false, reason: "identity-unreadable" };
    }
    const expectedKey = normalizeDevicePublicKeyBase64Url(params.expectedPublicKey);
    const remoteKey = normalizeDevicePublicKeyBase64Url(remote.publicKey);
    const matches =
      Boolean(expectedKey) &&
      expectedKey === remoteKey &&
      remote.deviceId === params.expectedDeviceId;
    if (!matches) {
      cooldownExpiryByKey.set(key, Date.now() + MISMATCH_COOLDOWN_MS);
      return { ok: false, reason: "identity-mismatch" };
    }
    return { ok: true, user: params.plan.policy.user, host: params.plan.host };
  })();

  const tracked = getOrCreatePromise(inFlightByKey, key, () => done, { evictOnSettled: true });
  return { done: tracked, alreadyInFlight: false };
}
