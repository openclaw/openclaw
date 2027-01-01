import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { runReleaseAgentTurn } from "./agent.ts";
import type {
  CommandResult,
  GatewayHandle,
  LaneCommandParams,
  LaneState,
  ProviderConfig,
} from "./config.ts";
import {
  CROSS_OS_DASHBOARD_FETCH_TIMEOUT_MS,
  CROSS_OS_DASHBOARD_SMOKE_TIMEOUT_MS,
  buildReleaseModelConfigCommands,
  managedGatewayStartupCommandTimeoutMs,
} from "./config.ts";
import { waitForReleaseGateway, type GatewayReadinessParams } from "./gateway-readiness.ts";
import { installedEntryPath } from "./install.ts";
import {
  buildReleaseOnboardArgs,
  ensureManagedGatewayReady,
  resolveInstalledGatewayStopArgs,
  runInstalledCli,
} from "./installed.ts";
import { readLogFileSize } from "./logs.ts";
import {
  dashboardHtmlMarkerStatus,
  readBoundedCrossOsResponseText,
  resolveDashboardAssetUrls,
  verifyDashboardAssetUrls,
} from "./network-smokes.ts";
import { captureGatewayProcess, registerActiveChildProcessTree, runCommand } from "./process.ts";
import { logLanePhase } from "./reporting.ts";
import { formatError, sleep } from "./shared.ts";

export async function runOpenClaw(params: {
  lane: LaneState;
  args: string[];
  cliPath?: string;
  env: NodeJS.ProcessEnv;
  logPath: string;
  timeoutMs?: number;
  check?: boolean;
}) {
  return runCommand(
    process.execPath,
    [params.cliPath ?? installedEntryPath(params.lane.prefixDir), ...params.args],
    {
      cwd: params.lane.homeDir,
      env: params.env,
      logPath: params.logPath,
      timeoutMs: params.timeoutMs,
      check: params.check ?? true,
    },
  );
}

export async function runOnboard(params: LaneCommandParams & { providerConfig: ProviderConfig }) {
  await runOpenClaw({
    lane: params.lane,
    env: params.env,
    args: buildReleaseOnboardArgs({
      authChoice: params.providerConfig.authChoice,
      gatewayPort: params.lane.gatewayPort,
      skipHealth: true,
    }),
    logPath: params.logPath,
    timeoutMs: 10 * 60 * 1000,
  });
}

export async function exerciseManagedGatewayLifecycle(
  params: Pick<LaneCommandParams, "lane" | "env"> & { cliPath: string; logPrefix: string },
) {
  logLanePhase(params.lane, "gateway-ready");
  await ensureManagedGatewayReady({
    lane: params.lane,
    cliPath: params.cliPath,
    env: params.env,
    logPath: `${params.logPrefix}-ready.log`,
  });

  logLanePhase(params.lane, "gateway-restart");
  await runInstalledCli({
    cliPath: params.cliPath,
    args: ["gateway", "restart"],
    env: params.env,
    cwd: params.lane.homeDir,
    logPath: `${params.logPrefix}-restart.log`,
    timeoutMs: managedGatewayStartupCommandTimeoutMs(),
  });
  await ensureManagedGatewayReady({
    lane: params.lane,
    cliPath: params.cliPath,
    env: params.env,
    logPath: `${params.logPrefix}-ready-after-restart.log`,
  });

  logLanePhase(params.lane, "gateway-stop");
  await runInstalledCli({
    cliPath: params.cliPath,
    args: await resolveInstalledGatewayStopArgs({
      cliPath: params.cliPath,
      cwd: params.lane.homeDir,
      env: params.env,
      logPath: `${params.logPrefix}-stop-help.log`,
    }),
    env: params.env,
    cwd: params.lane.homeDir,
    logPath: `${params.logPrefix}-stop.log`,
    timeoutMs: 2 * 60 * 1000,
  });

  logLanePhase(params.lane, "gateway-start");
  await runInstalledCli({
    cliPath: params.cliPath,
    args: ["gateway", "start"],
    env: params.env,
    cwd: params.lane.homeDir,
    logPath: `${params.logPrefix}-start.log`,
    timeoutMs: managedGatewayStartupCommandTimeoutMs(),
  });
  await ensureManagedGatewayReady({
    lane: params.lane,
    cliPath: params.cliPath,
    env: params.env,
    logPath: `${params.logPrefix}-ready-after-start.log`,
  });
}

export async function startGateway(
  params: LaneCommandParams & { force?: boolean; cliPath?: string },
): Promise<GatewayHandle> {
  const launchLogOffset = readLogFileSize(params.logPath);
  const gatewayLog = createWriteStream(params.logPath, { flags: "a" });
  const useProcessGroup = process.platform !== "win32";
  const child = spawn(
    process.execPath,
    [
      params.cliPath ?? installedEntryPath(params.lane.prefixDir),
      "gateway",
      "run",
      "--bind",
      "loopback",
      "--port",
      String(params.lane.gatewayPort),
      ...(params.force === false ? [] : ["--force"]),
    ],
    {
      cwd: params.lane.homeDir,
      env: params.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: useProcessGroup,
      windowsHide: true,
    },
  );
  const activeChildTree = registerActiveChildProcessTree(child);
  return captureGatewayProcess(
    child,
    gatewayLog,
    { launchLogOffset, logPath: params.logPath },
    activeChildTree.unregister,
  );
}

export async function waitForGateway(params: GatewayReadinessParams & { cliPath?: string }) {
  await waitForReleaseGateway(
    params,
    (args, timeoutMs) => runOpenClaw({ ...params, args, timeoutMs, check: false }),
    (logPath) => startGateway({ lane: params.lane, env: params.env, logPath }),
    true,
  );
}

export async function runModelsSet(
  params: LaneCommandParams & {
    providerConfig: ProviderConfig;
    cliPath?: string;
    afterModelSet?: () => void;
  },
) {
  for (const args of buildReleaseModelConfigCommands(params.providerConfig)) {
    await runOpenClaw({
      lane: params.lane,
      env: params.env,
      args,
      cliPath: params.cliPath,
      logPath: params.logPath,
      timeoutMs: 2 * 60 * 1000,
    });
    if (args[0] === "models" && args[1] === "set") {
      params.afterModelSet?.();
    }
  }
}

export async function runAgentTurn(
  params: LaneCommandParams & { label: string },
): Promise<CommandResult> {
  return runReleaseAgentTurn(params, (args, timeoutMs) =>
    runOpenClaw({
      lane: params.lane,
      env: params.env,
      args,
      logPath: params.logPath,
      timeoutMs,
    }),
  );
}

export async function runDashboardSmoke(params: Pick<LaneCommandParams, "lane" | "logPath">) {
  const dashboardUrl = `http://127.0.0.1:${params.lane.gatewayPort}/`;
  const logStream = createWriteStream(params.logPath, { flags: "a" });
  const deadline = Date.now() + CROSS_OS_DASHBOARD_SMOKE_TIMEOUT_MS;
  let attempt = 0;
  try {
    while (Date.now() < deadline) {
      attempt += 1;
      logStream.write(`${new Date().toISOString()} attempt=${attempt} url=${dashboardUrl}\n`);
      try {
        const signal = AbortSignal.timeout(CROSS_OS_DASHBOARD_FETCH_TIMEOUT_MS);
        const response = await fetch(dashboardUrl, {
          signal,
        });
        const html = await readBoundedCrossOsResponseText(response, undefined, { signal });
        const markers = dashboardHtmlMarkerStatus(html);
        const assetUrls = resolveDashboardAssetUrls(dashboardUrl, html);
        if (response.ok && markers.ready) {
          const assets = await verifyDashboardAssetUrls(assetUrls);
          if (assets.ok) {
            logStream.write(
              `${new Date().toISOString()} dashboard-ready status=${response.status} assets=${assetUrls.length}\n`,
            );
            return;
          }
          logStream.write(
            `${new Date().toISOString()} dashboard-assets-not-ready status=${response.status} assets=${assetUrls.length} failures=${assets.failures.join(" | ")}\n`,
          );
        }
        logStream.write(
          `${new Date().toISOString()} dashboard-not-ready status=${response.status} title=${markers.title} app=${markers.app} assets=${assetUrls.length}\n`,
        );
      } catch (error) {
        logStream.write(
          `${new Date().toISOString()} dashboard-fetch-error ${formatError(error)}\n`,
        );
      }
      await sleep(1_000);
    }
  } finally {
    logStream.end();
  }
  throw new Error(`Dashboard HTML did not become ready at ${dashboardUrl}.`);
}
