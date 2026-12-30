import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { isGatewayClientRequestError } from "openclaw/plugin-sdk/gateway-runtime";
import { readProviderJsonResponse } from "openclaw/plugin-sdk/provider-http";
import { writeGatewayRestartIntentSync } from "openclaw/plugin-sdk/qa-runtime";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { isRecord as isPlainObject } from "openclaw/plugin-sdk/string-coerce-runtime";
import { raceWithTimeout, resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { QaSuiteInfraError } from "./errors.js";
import { discardIgnoredResponseBody } from "./ignored-response-body.js";
import { resolveQaLiveTurnTimeoutMs } from "./live-timeout.js";
import { waitForLiveQaGatewayConfigApplied } from "./live-transports/shared/live-gateway-config.runtime.js";
import { waitForQaHttpReady } from "./suite-http-readiness.js";
import { applyQaMergePatch } from "./suite-merge-patch.js";
import type {
  QaConfigSnapshot,
  QaSuiteRuntimeEnv,
  QaSuiteTimeoutEnv,
} from "./suite-runtime-types.js";

type QaGatewayMutationEnv = Pick<
  QaSuiteRuntimeEnv,
  "gateway" | "transport" | "providerMode" | "primaryModel" | "alternateModel"
> &
  QaSuiteTimeoutEnv;

async function fetchJson<T>(
  url: string,
  timeoutMs?: number,
  cfg?: QaSuiteRuntimeEnv["cfg"],
): Promise<T> {
  const { response, release } = await fetchWithSsrFGuard({
    url,
    policy: { allowPrivateNetwork: true },
    timeoutMs: timeoutMs ?? resolveTimeoutMs("plugin.qa-lab.suite-fetch-json", 15_000, cfg),
    auditContext: "qa-lab-suite-fetch-json",
  });
  try {
    if (!response.ok) {
      await discardIgnoredResponseBody(response);
      throw new Error(`request failed ${response.status}: ${url}`);
    }
    return await readProviderJsonResponse<T>(response, "qa-lab-suite-fetch-json");
  } finally {
    await release();
  }
}

async function waitForGatewayHealthy(
  env: Pick<QaSuiteRuntimeEnv, "gateway"> & QaSuiteTimeoutEnv,
  budget?: number | { defaultMs: number },
) {
  const timeoutMs =
    typeof budget === "number"
      ? budget
      : resolveTimeoutMs("plugin.qa-lab.gateway-ready", budget?.defaultMs ?? 45_000, env.cfg);
  const ready = await waitForQaHttpReady(
    `${env.gateway.baseUrl}/readyz`,
    timeoutMs,
    250,
    "qa-lab-suite-wait-for-gateway-healthy",
  );
  if (!ready) {
    throw new QaSuiteInfraError("gateway_ready_timeout", `timed out after ${timeoutMs}ms`);
  }
}

async function waitForTransportReady(
  env: Pick<QaSuiteRuntimeEnv, "gateway" | "transport"> & QaSuiteTimeoutEnv,
  budget?: number | { defaultMs: number },
) {
  const timeoutMs =
    typeof budget === "number"
      ? budget
      : resolveTimeoutMs(
          "plugin.qa-lab.transport-ready",
          env.transport.resolveReadyTimeoutMs?.(env.cfg) ?? budget?.defaultMs ?? 45_000,
          env.cfg,
        );
  try {
    await env.transport.waitReady({
      gateway: env.gateway,
      timeoutMs,
    });
  } catch (error) {
    if (error instanceof QaSuiteInfraError) {
      throw error;
    }
    throw new QaSuiteInfraError(
      "transport_ready_timeout",
      `transport did not become ready: ${formatErrorMessage(error)}`,
      { cause: error },
    );
  }
}

async function waitForConfigRestartSettle(
  env: Pick<QaSuiteRuntimeEnv, "gateway" | "transport"> & QaSuiteTimeoutEnv,
  restartDelayMs = 1_000,
  budget?: number | { mutationTimeoutMs: number; restartDeferred: boolean },
  settleBufferMs = 750,
) {
  const timeoutMs =
    typeof budget === "number"
      ? budget
      : resolveTimeoutMs(
          "plugin.qa-lab.config-restart-settle",
          budget?.mutationTimeoutMs ?? 60_000,
          env.cfg,
        );
  const deferred = typeof budget === "object" && budget.restartDeferred;
  const startedAt = performance.now();
  const deadline = startedAt + timeoutMs;
  const readyAt = deferred ? startedAt : startedAt + restartDelayMs + settleBufferMs;
  const probeTimeoutMs = deferred
    ? timeoutMs
    : resolveTimeoutMs("plugin.qa-lab.config-restart-health-probe", 1_000, env.cfg);
  let lastHealthError: unknown;

  const settle = async () => {
    for (;;) {
      const probeStart = performance.now();
      if (probeStart >= deadline) {
        return false;
      }
      try {
        await waitForGatewayHealthy(
          env,
          Math.min(probeTimeoutMs, Math.ceil(deadline - probeStart)),
        );
        if (probeStart >= readyAt) {
          const remainingMs = Math.ceil(deadline - performance.now());
          if (remainingMs <= 0) {
            return false;
          }
          await waitForTransportReady(env, remainingMs);
          return true;
        }
      } catch (error) {
        if (deferred) {
          throw error;
        }
        lastHealthError = error;
      }
      const nextProbe = probeStart < readyAt ? Math.min(readyAt, deadline) : deadline;
      const pauseMs = Math.min(250, nextProbe - performance.now());
      if (pauseMs > 0) {
        await sleep(pauseMs);
      }
    }
  };
  if ((await raceWithTimeout(settle, timeoutMs, () => false)) && performance.now() < deadline) {
    return;
  }
  throw new QaSuiteInfraError(
    "transport_ready_timeout",
    `timed out after ${timeoutMs}ms waiting for config restart readiness${
      lastHealthError ? `: ${formatErrorMessage(lastHealthError)}` : ""
    }`,
  );
}

function withoutQaConfigApplyVolatileFields(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const comparable = { ...config };
  delete comparable.meta;
  return comparable;
}

function isConfigMutationNoopForSnapshot(
  action: "config.patch" | "config.apply",
  config: Record<string, unknown>,
  raw: string,
) {
  const nextConfig: unknown = JSON.parse(raw);
  if (!isPlainObject(nextConfig)) {
    return false;
  }
  return action === "config.patch"
    ? isDeepStrictEqual(applyQaMergePatch(config, nextConfig), config)
    : isDeepStrictEqual(
        withoutQaConfigApplyVolatileFields(config),
        withoutQaConfigApplyVolatileFields(nextConfig),
      );
}

async function readConfigSnapshot(env: Pick<QaSuiteRuntimeEnv, "gateway"> & QaSuiteTimeoutEnv) {
  const snapshot = (await env.gateway.call(
    "config.get",
    {},
    { timeoutMs: resolveTimeoutMs("plugin.qa-lab.config-read", 60_000, env.cfg) },
  )) as QaConfigSnapshot;
  if (!snapshot.hash || !snapshot.config) {
    throw new Error("config.get returned no hash/config");
  }
  return {
    hash: snapshot.hash,
    config: snapshot.config,
  } satisfies { hash: string; config: Record<string, unknown> };
}

async function runConfigMutation(params: {
  env: QaGatewayMutationEnv;
  action: "config.patch" | "config.apply";
  raw: string;
  sessionKey?: string;
  deliveryContext?: {
    channel?: string;
    to?: string;
    accountId?: string;
    threadId?: string | number;
  };
  note?: string;
  restartDelayMs?: number;
  restartSettleBufferMs?: number;
  replacePaths?: readonly string[];
  skipRestartDeferral?: boolean;
}) {
  const restartDelayMs = params.restartDelayMs ?? 1_000;
  const defaultMutationTimeoutMs = resolveQaLiveTurnTimeoutMs(params.env, 180_000);
  const timeoutMs = resolveTimeoutMs(
    "plugin.qa-lab.config-mutation",
    defaultMutationTimeoutMs,
    params.env.cfg,
  );
  const snapshot = await readConfigSnapshot(params.env);
  if (
    isConfigMutationNoopForSnapshot(params.action, snapshot.config, params.raw) &&
    params.skipRestartDeferral !== true
  ) {
    return { ok: true, noop: true };
  }
  let restartTargetPid: number | undefined;
  if (params.skipRestartDeferral === true) {
    const systemInfo = await params.env.gateway.call("system.info", {}, { timeoutMs });
    const targetPid =
      typeof systemInfo === "object" && systemInfo !== null
        ? (systemInfo as { pid?: unknown }).pid
        : undefined;
    if (typeof targetPid !== "number" || !Number.isSafeInteger(targetPid) || targetPid <= 0) {
      throw new Error("qa gateway restart returned an invalid active process id");
    }
    restartTargetPid = targetPid;
  }
  const result = await params.env.gateway
    .call(
      params.action,
      {
        raw: params.raw,
        baseHash: snapshot.hash,
        ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
        ...(params.deliveryContext ? { deliveryContext: params.deliveryContext } : {}),
        ...(params.note ? { note: params.note } : {}),
        restartDelayMs,
        ...(params.replacePaths?.length ? { replacePaths: params.replacePaths } : {}),
      },
      { timeoutMs },
    )
    .catch(async (error: unknown) => {
      const cause = error instanceof Error ? error.cause : undefined;
      const details =
        isGatewayClientRequestError(cause) && cause.gatewayCode === "UNAVAILABLE"
          ? cause.details
          : undefined;
      if (
        !isPlainObject(details) ||
        !isPlainObject(details.application) ||
        details.application.status !== "deferred" ||
        !isPlainObject(details.persistedConfig) ||
        typeof details.persistedConfig.hash !== "string" ||
        !details.persistedConfig.hash ||
        params.skipRestartDeferral
      ) {
        throw error;
      }
      const { hash } = details.persistedConfig;
      await waitForLiveQaGatewayConfigApplied({
        expectedHash: hash,
        gateway: params.env.gateway,
        timeoutMs,
      });
      return { ok: true, hash };
    });
  if (params.skipRestartDeferral === true) {
    if (
      !writeGatewayRestartIntentSync({
        env: params.env.gateway.runtimeEnv,
        targetPid: restartTargetPid,
        reason: "config.patch",
        intent: { force: true, waitMs: 0 },
      })
    ) {
      throw new Error("qa gateway could not persist a forced restart intent");
    }
    await params.env.gateway.call(
      "gateway.restart.request",
      { reason: "config.patch", skipDeferral: true },
      { timeoutMs },
    );
  }
  const restart =
    isPlainObject(result) && isPlainObject(result.restart) ? result.restart : undefined;
  const scheduledDelayMs = typeof restart?.delayMs === "number" ? restart.delayMs : undefined;
  const sentinel =
    isPlainObject(result) && isPlainObject(result.sentinel) ? result.sentinel : undefined;
  const payload = isPlainObject(sentinel?.payload) ? sentinel.payload : undefined;
  const restartPending =
    (isPlainObject(result) && result.restartPending === true) ||
    (isPlainObject(payload?.stats) && payload.stats.requiresRestart === true);
  const restartDeferred =
    !params.skipRestartDeferral &&
    !restart &&
    !restartPending &&
    params.restartDelayMs !== undefined &&
    params.restartDelayMs >= defaultMutationTimeoutMs;
  await waitForConfigRestartSettle(
    params.env,
    scheduledDelayMs ?? restartDelayMs,
    { mutationTimeoutMs: timeoutMs, restartDeferred },
    params.restartSettleBufferMs,
  );
  return result;
}

async function patchConfig(
  params: Omit<Parameters<typeof runConfigMutation>[0], "action" | "raw"> & {
    patch: Record<string, unknown>;
  },
) {
  return await runConfigMutation({
    ...params,
    action: "config.patch",
    raw: JSON.stringify(params.patch, null, 2),
  });
}

async function applyConfig(
  params: Omit<
    Parameters<typeof runConfigMutation>[0],
    "action" | "raw" | "restartSettleBufferMs" | "replacePaths" | "skipRestartDeferral"
  > & { nextConfig: Record<string, unknown> },
) {
  return await runConfigMutation({
    env: params.env,
    action: "config.apply",
    raw: JSON.stringify(params.nextConfig, null, 2),
    sessionKey: params.sessionKey,
    deliveryContext: params.deliveryContext,
    note: params.note,
    restartDelayMs: params.restartDelayMs,
  });
}

async function restartGatewayWithConfigPatch(params: {
  env: QaGatewayMutationEnv;
  patch: Record<string, unknown>;
}) {
  return await patchConfig({
    env: params.env,
    patch: params.patch,
    replacePaths: ["gateway.controlUi.allowedOrigins"],
    skipRestartDeferral: true,
  });
}

export {
  applyConfig,
  fetchJson,
  patchConfig,
  readConfigSnapshot,
  restartGatewayWithConfigPatch,
  waitForConfigRestartSettle,
  waitForGatewayHealthy,
  waitForTransportReady,
};
