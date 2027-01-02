import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import { devNull } from "node:os";
import { pipeline } from "node:stream/promises";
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
  env: NodeJS.ProcessEnv;
  logPath: string;
  timeoutMs?: number;
  check?: boolean;
}) {
  return runCommand(process.execPath, [installedEntryPath(params.lane.prefixDir), ...params.args], {
    cwd: params.lane.homeDir,
    env: params.env,
    logPath: params.logPath,
    timeoutMs: params.timeoutMs,
    check: params.check ?? true,
  });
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

type ManagedGatewayParams = Pick<LaneCommandParams, "lane" | "env"> & {
  cliPath: string;
  logPrefix: string;
  candidateTgz: string;
};

async function captureWindowsRestartEvidence(params: ManagedGatewayParams) {
  const inspect = async (args: string[]) => {
    const result = await runInstalledCli({
      cliPath: params.cliPath,
      args: ["gateway", ...args],
      env: params.env,
      cwd: params.lane.homeDir,
      logPath: devNull,
      timeoutMs: 15_000,
    });
    return JSON.parse(result.stdout) as {
      service?: {
        runtime?: { pid?: number; state?: string; status?: string; lastRunResult?: string };
      };
      holders?: string[];
    };
  };
  const hash = createHash("sha256");
  const [status, locks, candidateSha256] = await Promise.all([
    inspect(["status", "--json", "--no-probe"]).catch(() => null),
    inspect(["recover-lock", "--json"]).catch(() => null),
    pipeline(createReadStream(params.candidateTgz), hash).then(
      () => hash.digest("hex"),
      () => null,
    ),
  ]);
  const runtime = status?.service?.runtime;
  const holders =
    Array.isArray(locks?.holders) && locks.holders.every((holder) => typeof holder === "string")
      ? locks.holders.map((holder) => {
          const pid = /: holder (\d+) at /u.exec(holder)?.[1];
          const age = /last renewed (\d+) s ago/u.exec(holder)?.[1];
          return {
            ageSeconds: age ? Number(age) : null,
            kind: holder.includes("Gateway owner lease:") ? "lease" : "lock",
            pid: pid ? Number(pid) : null,
          };
        })
      : null;
  const service = runtime
    ? {
        pid: Number.isSafeInteger(runtime.pid) ? runtime.pid : null,
        status: ["running", "stopped", "unknown"].includes(runtime.status ?? "")
          ? runtime.status
          : null,
        state: ["Unknown", "Disabled", "Queued", "Ready", "Running"].includes(runtime.state ?? "")
          ? runtime.state
          : null,
        lastRunResult: /^-?\d+$/u.test(runtime.lastRunResult ?? "")
          ? Number(runtime.lastRunResult)
          : null,
      }
    : null;
  await writeFile(
    `${params.logPrefix}-restart-evidence.json`,
    JSON.stringify({ candidateSha256, service, holders }),
  );
}

export async function exerciseManagedGatewayLifecycle(params: ManagedGatewayParams) {
  logLanePhase(params.lane, "gateway-ready");
  await ensureManagedGatewayReady({
    lane: params.lane,
    cliPath: params.cliPath,
    env: params.env,
    logPath: `${params.logPrefix}-ready.log`,
  });

  logLanePhase(params.lane, "gateway-restart");
  try {
    await runInstalledCli({
      cliPath: params.cliPath,
      args: ["gateway", "restart"],
      env: params.env,
      cwd: params.lane.homeDir,
      logPath: `${params.logPrefix}-restart.log`,
      timeoutMs: managedGatewayStartupCommandTimeoutMs(),
    });
  } catch (error) {
    if (process.platform === "win32") {
      await captureWindowsRestartEvidence(params).catch(() => {
        console.warn("[release-checks] Windows restart evidence unavailable");
      });
    }
    throw error;
  }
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
  params: LaneCommandParams & { force?: boolean },
): Promise<GatewayHandle> {
  const launchLogOffset = readLogFileSize(params.logPath);
  const gatewayLog = createWriteStream(params.logPath, { flags: "a" });
  const useProcessGroup = process.platform !== "win32";
  const child = spawn(
    process.execPath,
    [
      installedEntryPath(params.lane.prefixDir),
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

export async function waitForGateway(params: GatewayReadinessParams) {
  await waitForReleaseGateway(
    params,
    (args, timeoutMs) => runOpenClaw({ ...params, args, timeoutMs, check: false }),
    (logPath) => startGateway({ lane: params.lane, env: params.env, logPath }),
    true,
  );
}

export async function runModelsSet(params: LaneCommandParams & { providerConfig: ProviderConfig }) {
  for (const args of buildReleaseModelConfigCommands(params.providerConfig)) {
    await runOpenClaw({
      lane: params.lane,
      env: params.env,
      args,
      logPath: params.logPath,
      timeoutMs: 2 * 60 * 1000,
    });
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
