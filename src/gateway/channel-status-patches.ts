import { isChannelIngressUnavailableError } from "../channels/message/ingress-unavailable.js";
import type { ChannelAccountSnapshot } from "../channels/plugins/types.core.js";
import { extractErrorCode, formatErrorMessage } from "../infra/errors.js";
import { isPluginTrustRefusalError } from "../plugins/plugin-trust.js";

type ReadyChannelStatusPatch = {
  running: true;
  connected: true;
  lifecycle: "ready";
  lastConnectedAt: number;
  lastError: null;
  terminalDisconnect: undefined;
};

type BlockedChannelStatusPatch = {
  lifecycle: "blocked";
  terminalDisconnect: true;
  lastError: string;
};

type StoppedChannelStatusPatch = {
  running: false;
  connected: false;
  lifecycle: "stopped";
};

type ReadyChannelStatusExtras = Partial<
  Omit<ChannelAccountSnapshot, keyof ReadyChannelStatusPatch>
> & {
  lastConnectedAt?: number;
};
type BlockedChannelStatusExtras = Partial<
  Omit<ChannelAccountSnapshot, keyof BlockedChannelStatusPatch>
>;
type StoppedChannelStatusExtras = Partial<
  Omit<ChannelAccountSnapshot, keyof StoppedChannelStatusPatch>
>;

export function createConnectedChannelStatusPatch(at: number = Date.now()) {
  return {
    connected: true as const,
    lastConnectedAt: at,
    lastEventAt: at,
  };
}

export function createTransportActivityStatusPatch(at: number = Date.now()) {
  return {
    lastTransportActivityAt: at,
  };
}

export function channelReadyPatch(): ReadyChannelStatusPatch;
export function channelReadyPatch<TExtras extends ReadyChannelStatusExtras>(
  extras: TExtras,
): ReadyChannelStatusPatch & TExtras;
export function channelReadyPatch(
  extras: ReadyChannelStatusExtras = {},
): ReadyChannelStatusPatch & ReadyChannelStatusExtras {
  return {
    running: true,
    connected: true,
    lifecycle: "ready",
    lastConnectedAt: Date.now(),
    lastError: null,
    terminalDisconnect: undefined,
    ...extras,
  };
}

export function channelBlockedPatch(lastError: string): BlockedChannelStatusPatch;
export function channelBlockedPatch<TExtras extends BlockedChannelStatusExtras>(
  lastError: string,
  extras: TExtras,
): BlockedChannelStatusPatch & TExtras;
export function channelBlockedPatch(
  lastError: string,
  extras: BlockedChannelStatusExtras = {},
): BlockedChannelStatusPatch & BlockedChannelStatusExtras {
  return {
    lifecycle: "blocked",
    terminalDisconnect: true,
    lastError,
    ...extras,
  };
}

export function channelStartFailurePatch(error: unknown): Omit<
  ChannelAccountSnapshot,
  "accountId"
> & {
  lastError: string;
} {
  const lastError = formatErrorMessage(error);
  const trustRefused = isPluginTrustRefusalError(error);
  return {
    lastError,
    ...(extractErrorCode(error) === "AGENT_SELECTION_REQUIRED" || trustRefused
      ? channelBlockedPatch(lastError, trustRefused ? { healthState: "plugin-trust-refused" } : {})
      : {}),
    ...(isChannelIngressUnavailableError(error) ? { ingressUnavailable: true } : {}),
  };
}

export function channelStoppedPatch(): StoppedChannelStatusPatch;
export function channelStoppedPatch<TExtras extends StoppedChannelStatusExtras>(
  extras: TExtras,
): StoppedChannelStatusPatch & TExtras;
export function channelStoppedPatch(
  extras: StoppedChannelStatusExtras = {},
): StoppedChannelStatusPatch & StoppedChannelStatusExtras {
  return {
    running: false,
    connected: false,
    lifecycle: "stopped",
    ...extras,
  };
}

export function sanitizeAbortedTaskStatusPatch(
  patch: ChannelAccountSnapshot,
  current: ChannelAccountSnapshot,
): ChannelAccountSnapshot {
  const next = { ...patch };
  delete next.running;
  delete next.restartPending;
  delete next.reconnectAttempts;
  delete next.lastStartAt;
  delete next.lastStopAt;
  delete next.lifecycle;

  if (next.connected === true) {
    delete next.connected;
    delete next.lastConnectedAt;
    delete next.lastEventAt;
    delete next.lastTransportActivityAt;
  }

  if (next.lastError === null && current.lastError) {
    delete next.lastError;
  }

  return next;
}
