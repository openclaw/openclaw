import {
  asFiniteNumber,
  resolveNonNegativeIntegerOption,
} from "@openclaw/normalization-core/number-coercion";
import type { ChannelAccountSnapshot, ChannelId } from "../channels/plugins/types.public.js";
import { hasActiveTransportRequest } from "../channels/status/transport-request.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeOptionalAccountId } from "../routing/account-id.js";
import { resolveChannelAccountEntry } from "../routing/account-lookup.js";
import { normalizeAccountId } from "../routing/session-key.js";

type ChannelHealthSnapshot = Omit<ChannelAccountSnapshot, "accountId">;

type HealthMonitorConfig = {
  healthMonitor?: {
    enabled?: boolean;
  };
};

type ChannelHealthMonitorConfig = HealthMonitorConfig & {
  accounts?: Record<string, HealthMonitorConfig>;
};

function resolveAccountHealthMonitorOverride(
  channelConfig: ChannelHealthMonitorConfig | undefined,
  channelId: ChannelId,
  accountId: string,
): boolean | undefined {
  if (!channelConfig?.accounts) {
    return undefined;
  }
  const direct = resolveChannelAccountEntry(channelConfig.accounts, accountId, channelId);
  if (typeof direct?.healthMonitor?.enabled === "boolean") {
    return direct.healthMonitor.enabled;
  }
  const normalizedAccountId = normalizeOptionalAccountId(accountId);
  if (!normalizedAccountId) {
    return undefined;
  }
  const match = resolveChannelAccountEntry(
    channelConfig.accounts,
    normalizedAccountId,
    channelId,
    normalizeAccountId,
  );
  if (typeof match?.healthMonitor?.enabled !== "boolean") {
    return undefined;
  }
  return match.healthMonitor.enabled;
}

export function resolveChannelHealthMonitorEnabled(
  cfg: OpenClawConfig,
  channelId: ChannelId,
  accountId: string,
): boolean {
  // SAFETY: Open-world plugin fields are optional; enabled values are checked as booleans.
  const channelConfig = cfg.channels?.[channelId] as ChannelHealthMonitorConfig | undefined;
  const accountOverride = resolveAccountHealthMonitorOverride(channelConfig, channelId, accountId);
  const channelOverride = channelConfig?.healthMonitor?.enabled;

  return accountOverride ?? (typeof channelOverride === "boolean" ? channelOverride : true);
}

export type ChannelHealthPolicy = {
  channelId: ChannelId;
  now: number;
  staleEventThresholdMs: number;
  channelConnectGraceMs: number;
};

export function isChannelAccountStopped(snapshot: ChannelHealthSnapshot | undefined): boolean {
  return (
    snapshot?.lifecycle === "stopped" ||
    (snapshot?.lifecycle === "blocked" && snapshot.running === false)
  );
}

export function resolveChannelHealthState(
  snapshot: ChannelHealthSnapshot,
  policy: ChannelHealthPolicy,
): string | undefined {
  const evaluation = evaluateChannelHealth(snapshot, policy);
  return (!evaluation.healthy || evaluation.reason === "reconnect-grace") &&
    !(snapshot.lifecycle === "blocked" && snapshot.healthState)
    ? evaluation.reason
    : snapshot.healthState;
}

const BUSY_ACTIVITY_STALE_THRESHOLD_MS = 25 * 60_000;
const CHANNEL_RECONNECT_GRACE_MS = 120_000;
export const DEFAULT_CHANNEL_STALE_EVENT_THRESHOLD_MS = 30 * 60_000;
export const DEFAULT_CHANNEL_CONNECT_GRACE_MS = 120_000;

export function evaluateChannelHealth(
  snapshot: ChannelHealthSnapshot,
  policy: ChannelHealthPolicy,
) {
  if (snapshot.enabled === false || snapshot.configured === false) {
    return { healthy: true, reason: "unmanaged" as const };
  }
  if (!snapshot.running && snapshot.terminalDisconnect) {
    return { healthy: false, reason: "terminal-disconnect" as const };
  }
  if (snapshot.lifecycle === "blocked") {
    return { healthy: false, reason: "blocked" as const };
  }
  if (snapshot.ingressUnavailable === true) {
    return { healthy: false, reason: "ingress-unavailable" as const };
  }
  if (snapshot.linked === false) {
    return { healthy: true, reason: "unmanaged" as const };
  }
  const lastStartAt = asFiniteNumber(snapshot.lastStartAt) ?? null;
  if (
    (snapshot.lifecycle === "starting" || snapshot.lifecycle === "recovering") &&
    lastStartAt !== null &&
    (snapshot.lastConnectedAt == null || snapshot.lastConnectedAt < lastStartAt) &&
    policy.now - lastStartAt < policy.channelConnectGraceMs
  ) {
    return { healthy: true, reason: "startup-connect-grace" as const };
  }
  if (snapshot.lifecycle === "stopped" || !snapshot.running) {
    return { healthy: false, reason: "not-running" as const };
  }
  const activeRuns = resolveNonNegativeIntegerOption(snapshot.activeRuns, 0);
  const isBusy = snapshot.busy === true || activeRuns > 0;
  const lastRunActivityAt = asFiniteNumber(snapshot.lastRunActivityAt) ?? null;
  const activeRunStartedAt = asFiniteNumber(snapshot.activeRunStartedAt) ?? null;
  const lastTransportActivityAt = asFiniteNumber(snapshot.lastTransportActivityAt) ?? null;
  const busyStateInitializedForLifecycle =
    lastStartAt == null || (lastRunActivityAt != null && lastRunActivityAt >= lastStartAt);

  if (
    isBusy &&
    busyStateInitializedForLifecycle &&
    !(snapshot.lifecycle === "recovering" && snapshot.connected === false)
  ) {
    const runActivityAge =
      lastRunActivityAt == null
        ? Number.POSITIVE_INFINITY
        : Math.max(0, policy.now - lastRunActivityAt);
    const disconnectedRunStartAge =
      snapshot.connected === false && activeRunStartedAt != null
        ? Math.max(0, policy.now - activeRunStartedAt)
        : 0;
    const busyAge = Math.max(runActivityAge, disconnectedRunStartAge);
    if (busyAge < BUSY_ACTIVITY_STALE_THRESHOLD_MS) {
      return { healthy: true, reason: "busy" as const };
    }
    return { healthy: false, reason: "stuck" as const };
  }
  if (snapshot.lifecycle === undefined && lastStartAt !== null) {
    const upDuration = policy.now - lastStartAt;
    if (upDuration < policy.channelConnectGraceMs) {
      return { healthy: true, reason: "startup-connect-grace" as const };
    }
  }
  if (hasActiveTransportRequest(snapshot, policy)) {
    return {
      healthy: true,
      reason: snapshot.connected ? ("healthy" as const) : ("startup-connect-grace" as const),
    };
  }
  if (snapshot.connected === false) {
    const lastDisconnectAt =
      snapshot.lastDisconnect && typeof snapshot.lastDisconnect !== "string"
        ? (asFiniteNumber(snapshot.lastDisconnect.at) ?? null)
        : null;
    const disconnectBelongsToLifecycle =
      lastDisconnectAt != null && (lastStartAt == null || lastDisconnectAt >= lastStartAt);
    if (
      disconnectBelongsToLifecycle &&
      Math.max(0, policy.now - lastDisconnectAt) < CHANNEL_RECONNECT_GRACE_MS
    ) {
      return { healthy: true, reason: "reconnect-grace" as const };
    }
    return { healthy: false, reason: "disconnected" as const };
  }
  const shouldCheckStaleSocket = snapshot.connected === true && lastTransportActivityAt != null;
  if (shouldCheckStaleSocket) {
    if (lastStartAt != null && lastTransportActivityAt < lastStartAt) {
      if (policy.now - lastStartAt <= policy.staleEventThresholdMs) {
        return { healthy: true, reason: "healthy" as const };
      }
      return { healthy: false, reason: "stale-socket" as const };
    }
    const eventAge = policy.now - lastTransportActivityAt;
    if (eventAge > policy.staleEventThresholdMs) {
      return { healthy: false, reason: "stale-socket" as const };
    }
  }
  return { healthy: true, reason: "healthy" as const };
}

export function resolveChannelRestartReason(
  snapshot: ChannelHealthSnapshot,
  evaluation: ReturnType<typeof evaluateChannelHealth>,
): "gave-up" | "stopped" | "stale-socket" | "stuck" | "disconnected" | "ingress-unavailable" {
  if (
    evaluation.reason === "stale-socket" ||
    evaluation.reason === "ingress-unavailable" ||
    evaluation.reason === "disconnected"
  ) {
    return evaluation.reason;
  }
  if (evaluation.reason === "not-running") {
    return snapshot.reconnectAttempts && snapshot.reconnectAttempts >= 10 ? "gave-up" : "stopped";
  }
  return "stuck";
}
