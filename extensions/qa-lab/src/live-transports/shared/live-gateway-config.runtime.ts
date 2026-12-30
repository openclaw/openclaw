import { setTimeout as sleep } from "node:timers/promises";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";

type GatewayConfigClient = {
  cfg?: OpenClawConfig;
  call: (method: string, params?: unknown, options?: { timeoutMs?: number }) => Promise<unknown>;
};

export async function waitForLiveQaGatewayConfigApplied(params: {
  expectedHash: string;
  cfg?: Pick<OpenClawConfig, "timeouts">;
  gateway: GatewayConfigClient;
  timeoutMs: number;
}) {
  const deadline = performance.now() + params.timeoutMs;
  const probeMs = resolveTimeoutMs(
    "plugin.qa-lab.gateway-config.probe",
    5_000,
    params.cfg ?? params.gateway.cfg,
  );
  let lastStatus:
    | {
        appliedConfigHash?: string;
        configRevisionHash?: string;
        hash?: string;
      }
    | undefined;
  let remainingMs: number;
  while ((remainingMs = deadline - performance.now()) > 0) {
    try {
      const status = (await params.gateway.call(
        "config.get",
        {},
        {
          timeoutMs: Math.min(probeMs, Math.ceil(remainingMs)),
        },
      )) as {
        appliedConfigHash?: string;
        configRevisionHash?: string;
        hash?: string;
      };
      lastStatus = {
        appliedConfigHash: status.appliedConfigHash,
        configRevisionHash: status.configRevisionHash,
        hash: status.hash,
      };
      if (
        performance.now() < deadline &&
        status.hash === params.expectedHash &&
        typeof status.configRevisionHash === "string" &&
        status.appliedConfigHash === status.configRevisionHash
      ) {
        return;
      }
    } catch {}
    remainingMs = deadline - performance.now();
    if (remainingMs > 0) {
      await sleep(Math.min(250, remainingMs));
    }
  }
  throw new Error(
    `live QA config was not applied by the active Gateway; last status: ${JSON.stringify(lastStatus ?? {})}`,
  );
}

export async function readLiveQaGatewayConfig(
  gateway: GatewayConfigClient,
  cfg?: Pick<OpenClawConfig, "timeouts">,
) {
  const snapshot = (await gateway.call(
    "config.get",
    {},
    {
      timeoutMs: resolveTimeoutMs("plugin.qa-lab.gateway-config.read", 60_000, cfg ?? gateway.cfg),
    },
  )) as {
    config?: OpenClawConfig;
    hash?: string;
  };
  if (!snapshot.config || !snapshot.hash) {
    throw new Error("live QA config patch requires config.get config and hash");
  }
  return snapshot;
}

export async function patchLiveQaGatewayConfig(params: {
  gateway: GatewayConfigClient;
  cfg?: Pick<OpenClawConfig, "timeouts">;
  patch: Record<string, unknown>;
  replacePaths?: string[];
  timeoutMs: number;
  waitForConfigRestartSettle: (options: {
    restartDelayMs: number;
    timeoutMs: number;
  }) => Promise<void>;
}) {
  const snapshot = await readLiveQaGatewayConfig(params.gateway, params.cfg);
  const patchResult =
    ((await params.gateway.call(
      "config.patch",
      {
        raw: JSON.stringify(params.patch, null, 2),
        baseHash: snapshot.hash,
        ...(params.replacePaths?.length ? { replacePaths: params.replacePaths } : {}),
        restartDelayMs: 0,
      },
      {
        timeoutMs: resolveTimeoutMs("plugin.qa-lab.gateway-config.patch", 60_000, snapshot.config),
      },
    )) as { hash?: string; noop?: boolean } | null | undefined) ?? {};
  if (patchResult.noop !== true) {
    await params.waitForConfigRestartSettle({
      restartDelayMs: 0,
      timeoutMs: params.timeoutMs,
    });
    if (!patchResult.hash) {
      throw new Error("live QA config patch returned no persisted hash");
    }
    await waitForLiveQaGatewayConfigApplied({
      expectedHash: patchResult.hash,
      cfg: snapshot.config,
      gateway: params.gateway,
      timeoutMs: params.timeoutMs,
    });
  }
}
