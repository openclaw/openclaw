import { setTimeout as sleep } from "node:timers/promises";
import type { ChannelAccountSnapshot } from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type { QaGatewayChild } from "../../gateway-child.js";

type ChannelStatusGateway = Pick<QaGatewayChild, "call"> & Partial<Pick<QaGatewayChild, "cfg">>;

export async function readLiveQaChannelAccounts(
  gateway: ChannelStatusGateway,
  channel: string,
  options?: { timeoutMs?: number; deadlineMs?: number; cfg?: Pick<OpenClawConfig, "timeouts"> },
): Promise<ChannelAccountSnapshot[]> {
  const cfg = options?.cfg ?? gateway.cfg;
  const requestTimeoutMs = resolveTimeoutMs("plugin.qa-lab.channel-status.request", 5_000, cfg);
  const timeoutMs = Math.min(requestTimeoutMs, options?.timeoutMs ?? requestTimeoutMs);
  const response = await gateway.call(
    "channels.status",
    {
      probe: false,
      timeoutMs: Math.min(
        resolveTimeoutMs("plugin.qa-lab.channel-status.probe", 2_000, cfg),
        timeoutMs,
      ),
    },
    {
      ...(options?.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
      timeoutMs,
    },
  );
  // SAFETY: channels.status returns the Gateway's canonical ChannelAccountSnapshot projection.
  const payload = response as { channelAccounts?: Record<string, ChannelAccountSnapshot[]> };
  return payload.channelAccounts?.[channel] ?? [];
}

export async function waitForLiveQaChannelAccount(params: {
  gateway: ChannelStatusGateway;
  channel: string;
  accountId: string;
  timeoutMs: number;
  pollMs: number;
  cfg?: Pick<OpenClawConfig, "timeouts">;
  isReady: (status: ChannelAccountSnapshot) => boolean;
  describeTimeout: (status: ChannelAccountSnapshot | undefined, probeError?: string) => string;
}) {
  const deadlineMs = Date.now() + params.timeoutMs;
  let lastStatus: ChannelAccountSnapshot | undefined;
  let lastProbeError: string | undefined;
  while (Date.now() < deadlineMs) {
    try {
      const accounts = await readLiveQaChannelAccounts(params.gateway, params.channel, {
        cfg: params.cfg,
        deadlineMs,
        timeoutMs: Math.max(1, deadlineMs - Date.now()),
      });
      lastStatus = accounts.find((entry) => entry.accountId === params.accountId);
      lastProbeError = undefined;
      if (lastStatus && params.isReady(lastStatus)) {
        return lastStatus;
      }
    } catch (error) {
      lastProbeError = formatErrorMessage(error);
    }
    await sleep(Math.min(params.pollMs, Math.max(0, deadlineMs - Date.now())));
  }
  throw new Error(params.describeTimeout(lastStatus, lastProbeError));
}
