import { formatRecoveryCommand } from "../cli/command-format.js";
import type { DaemonStatus } from "../cli/daemon-cli/status.gather.js";
import { formatCliJsonFailure } from "../cli/failure-output.js";
import { normalizeProfileName } from "../cli/profile-name.js";
import { promptYesNo } from "../cli/prompt.js";
import { readConfigFileSnapshot } from "../config/config.js";
import { isControlUiTunnelUrl } from "../gateway/control-ui-links.js";
import { openUrlPrivately } from "../infra/browser-handoff.js";
import type { BrowserOpenResult } from "../infra/browser-open.js";
import { copyToClipboard } from "../infra/clipboard.js";
import { resolveControlUiBrowser } from "../infra/control-ui-browser.js";
import { isRemoteEnvironment } from "../infra/remote-env.js";
import { defaultRuntime, ExitError, type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { sleep } from "../utils/sleep.js";
import {
  hasVerifiedControlUiLoopbackAlias,
  issueControlUiBrowserHandoff,
  resolveControlUiHandoffTarget,
  waitForControlUiDocument,
} from "./control-ui-handoff.js";
import { gatewayProbeResultSawGateway } from "./gateway-health-auth-diagnostic.js";
import {
  detectBrowserOpenSupport,
  formatControlUiSshHint,
  formatControlUiTunnelRetry,
} from "./onboard-helpers.js";

const quietRuntime: RuntimeEnv = {
  log: () => {},
  error: () => {},
  exit: () => {},
};

const gatewayPasswordJsonKey = ["gateway", "Password"].join("");

function cli(command: string) {
  return `\`${formatRecoveryCommand(command)}\``;
}

async function resolveDashboardTarget() {
  const snapshot = await readConfigFileSnapshot();
  if (snapshot.exists && !snapshot.valid) {
    throw new Error(
      `OpenClaw config is invalid: ${snapshot.path}. Run ${cli("openclaw doctor --fix")} or ${cli("openclaw config validate")}.`,
    );
  }
  return await resolveControlUiHandoffTarget({
    config: snapshot.valid ? (snapshot.sourceConfig ?? snapshot.config) : {},
    env: process.env,
  });
}

function activeProbePortStatus(status: DaemonStatus): DaemonStatus["port"] {
  const probeUrl = status.rpc?.url ?? status.gateway?.probeUrl;
  const probePort = probeUrl
    ? (() => {
        try {
          return Number(new URL(probeUrl).port);
        } catch {
          return Number.NaN;
        }
      })()
    : Number.NaN;
  if (Number.isFinite(probePort) && status.portCli?.port === probePort) {
    return status.portCli;
  }
  return status.port;
}

function gatewayIsReady(status: DaemonStatus): boolean {
  return (
    status.rpc?.ok === true ||
    (activeProbePortStatus(status)?.status === "busy" &&
      Boolean(status.rpc && gatewayProbeResultSawGateway(status.rpc)))
  );
}

function gatewayLooksStopped(status: DaemonStatus): boolean {
  if (status.rpc && gatewayProbeResultSawGateway(status.rpc)) {
    return false;
  }
  const port = activeProbePortStatus(status);
  if (port?.status === "busy") {
    return false;
  }
  if (port?.status === "free") {
    return true;
  }
  const runtimeStatus = status.service.runtime?.status;
  if (runtimeStatus === "stopped") {
    return true;
  }
  const error = status.rpc?.error ?? "";
  return /\bECONNREFUSED\b|couldn't connect|connection refused/i.test(error);
}

function gatewayServiceIsInstalled(status: DaemonStatus): boolean {
  return Boolean(status.service.command || status.service.loadState.status === "loaded");
}

function nativeServiceTargetsGateway(status: DaemonStatus): boolean {
  return status.service.targetRole !== "diagnostic-only";
}

function readinessFailureReason(status: DaemonStatus): string {
  if (gatewayLooksStopped(status)) {
    return "Gateway is not running.";
  }
  return status.rpc?.error
    ? `Gateway check failed: ${status.rpc.error}`
    : "Gateway is not healthy.";
}

function printGatewayNotReadyHints(
  runtime: RuntimeEnv,
  reason: string,
  canStartService = true,
): void {
  runtime.log(reason);
  runtime.log(`Run ${cli("openclaw gateway status --deep")} for details.`);
  if (!canStartService) {
    runtime.log(
      "Use the owning environment or supervisor to start or repair the selected Gateway.",
    );
    return;
  }
  runtime.log(`Run ${cli("openclaw gateway start")} to start a managed gateway.`);
  runtime.log(`Run ${cli("openclaw gateway run")} for a foreground gateway.`);
}

async function ensureDashboardTargetReady(params: {
  target: Awaited<ReturnType<typeof resolveDashboardTarget>>;
  runtime: RuntimeEnv;
  yes?: boolean;
  allowRecovery?: boolean;
}) {
  const { runtime, yes, allowRecovery } = params;
  const gatherStatus = async () => {
    const { gatherDaemonStatus } = await import("../cli/daemon-cli/status.gather.js");
    return gatherDaemonStatus({
      rpc: {},
      dashboardTarget: { port: params.target.port, probeUrl: params.target.probeUrl },
      probe: true,
      requireRpc: false,
      deep: false,
    });
  };

  const initialStatus = await gatherStatus();
  if (gatewayIsReady(initialStatus)) {
    return { ready: true as const, recovered: false };
  }

  const reason = readinessFailureReason(initialStatus);
  const nativeServiceCanRecover = nativeServiceTargetsGateway(initialStatus);
  const canStartService = gatewayLooksStopped(initialStatus) && nativeServiceCanRecover;
  const shouldInstall = canStartService && !gatewayServiceIsInstalled(initialStatus);
  if (!canStartService || (shouldInstall && allowRecovery === false)) {
    printGatewayNotReadyHints(runtime, reason, canStartService);
    return { ready: false as const, reason };
  }

  const profile = normalizeProfileName(process.env.OPENCLAW_PROFILE);
  const prompt = shouldInstall
    ? profile
      ? `No background Gateway service was detected for profile "${profile}". Install and start one to open the dashboard?`
      : "No background Gateway service was detected. Install and start one to open the dashboard?"
    : "The background Gateway service is not running. Start it to open the dashboard?";
  const interactive = allowRecovery !== false && process.stdin.isTTY;
  const approved = yes || (interactive && (await promptYesNo(prompt, true)));
  if (!approved) {
    printGatewayNotReadyHints(runtime, reason);
    return { ready: false as const, reason, declined: interactive };
  }

  if (shouldInstall) {
    const { runDaemonInstall } = await import("../cli/daemon-cli/install.js");
    await runDaemonInstall({ json: false });
  } else {
    const { runDaemonStart } = await import("../cli/daemon-cli/lifecycle.js");
    await runDaemonStart({ json: false });
  }

  let recoveredStatus = await gatherStatus();
  for (let attempt = 1; attempt < 20 && !gatewayIsReady(recoveredStatus); attempt += 1) {
    await sleep(500);
    recoveredStatus = await gatherStatus();
  }
  if (gatewayIsReady(recoveredStatus)) {
    return { ready: true as const, recovered: true };
  }

  const recoveredReason = readinessFailureReason(recoveredStatus);
  const recoverable =
    gatewayLooksStopped(recoveredStatus) && nativeServiceTargetsGateway(recoveredStatus);
  printGatewayNotReadyHints(runtime, recoveredReason, recoverable);
  return {
    ready: false as const,
    reason: recoveredReason,
  };
}

function dashboardJsonFailure(runtime: RuntimeEnv, reason: string): void {
  const failure = formatCliJsonFailure(reason);
  writeRuntimeJson(runtime, { ...failure, reason }, 0);
  runtime.error(
    `${failure.error.message}\nRun ${cli("openclaw gateway status --deep")} for details, then retry ${cli("openclaw dashboard --json --browser-only")}.`,
  );
  runtime.exit(1);
}

export async function dashboardCommand(
  runtime: RuntimeEnv = defaultRuntime,
  options: {
    json?: boolean;
    browserOnly?: boolean;
    noOpen?: boolean;
    yes?: boolean;
  } = {},
) {
  if (options.browserOnly && !options.json) {
    runtime.error("--browser-only requires --json.");
    runtime.exit(1);
    return;
  }
  if (options.json) {
    try {
      const target = await resolveDashboardTarget();
      const readiness = await ensureDashboardTargetReady({
        target,
        runtime: quietRuntime,
        allowRecovery: false,
      });
      if (!readiness.ready) {
        dashboardJsonFailure(runtime, readiness.reason);
        return;
      }
      if (!(await hasVerifiedControlUiLoopbackAlias(target))) {
        dashboardJsonFailure(
          runtime,
          "Dashboard loopback listener could not be verified as the configured Gateway.",
        );
        return;
      }

      const documentSignal = getAsyncWorkSignal();
      const document = await waitForControlUiDocument({
        url: target.documentUrl,
        tlsConfig: target.tlsConfig,
        waitForPending: false,
        ...(documentSignal ? { signal: documentSignal } : {}),
      });
      if (documentSignal?.aborted) {
        return;
      }
      if (!document.ready) {
        dashboardJsonFailure(runtime, document.reason);
        return;
      }
      const browserHandoff = await issueControlUiBrowserHandoff(target.links);

      writeRuntimeJson(
        runtime,
        {
          ok: true,
          url: options.browserOnly ? target.links.httpUrl : target.dashboardUrl,
          httpUrl: target.links.httpUrl,
          wsUrl: target.links.wsUrl,
          port: target.port,
          tokenIncluded: !options.browserOnly && target.includeTokenInUrl,
          browserUrl: browserHandoff.browserUrl,
          browserBootstrapExpiresAtMs: browserHandoff.expiresAtMs,
          ...(!options.browserOnly && target.gatewayAuthHandoff
            ? { [gatewayPasswordJsonKey]: target.gatewayAuthHandoff }
            : {}),
          ...(document.tlsFingerprint ? { tlsFingerprint: document.tlsFingerprint } : {}),
        },
        0,
      );
    } catch (err) {
      if (err instanceof ExitError) {
        throw err;
      }
      const reason = err instanceof Error ? err.message : String(err);
      dashboardJsonFailure(runtime, reason || "Dashboard target resolution failed.");
    }
    return;
  }

  let initialTarget: Awaited<ReturnType<typeof resolveDashboardTarget>>;
  try {
    initialTarget = await resolveDashboardTarget();
  } catch (error) {
    runtime.error(error instanceof Error ? error.message : String(error));
    runtime.exit(1);
    return;
  }
  const readiness = await ensureDashboardTargetReady({
    target: initialTarget,
    runtime,
    yes: options.yes,
  });
  if (!readiness.ready) {
    if (!readiness.declined) {
      runtime.exit(1);
    }
    return;
  }

  const target = readiness.recovered ? await resolveDashboardTarget() : initialTarget;
  const recoveryChangedProbe = target.probeUrl !== initialTarget.probeUrl;
  if (readiness.recovered && recoveryChangedProbe) {
    const finalReadiness = await ensureDashboardTargetReady({
      target,
      runtime,
      allowRecovery: false,
    });
    if (!finalReadiness.ready) {
      runtime.exit(1);
      return;
    }
  }
  if (!(await hasVerifiedControlUiLoopbackAlias(target))) {
    runtime.error(
      "Dashboard loopback listener could not be verified as the configured Gateway; refusing to copy or open an authenticated URL.",
    );
    runtime.log(
      `Restart the Gateway, then run ${cli("openclaw gateway status --deep")} for details.`,
    );
    runtime.exit(1);
    return;
  }
  const documentSignal = getAsyncWorkSignal();
  const document = await waitForControlUiDocument({
    url: target.documentUrl,
    tlsConfig: target.tlsConfig,
    onPending: () => runtime.log("Control UI assets are preparing; waiting for the dashboard…"),
    ...(documentSignal ? { signal: documentSignal } : {}),
  });
  if (documentSignal?.aborted) {
    return;
  }
  if (!document.ready) {
    runtime.error(document.reason);
    runtime.log(`Run ${cli("openclaw gateway status --deep")} for details.`);
    runtime.exit(1);
    return;
  }
  let browserUrl: string;
  try {
    browserUrl = (await issueControlUiBrowserHandoff(target.links)).browserUrl;
  } catch (error) {
    runtime.error(
      `Could not create a one-time browser pairing link: ${error instanceof Error ? error.message : String(error)}`,
    );
    runtime.log(`Run ${cli("openclaw doctor")}, then retry ${cli("openclaw dashboard")}.`);
    runtime.exit(1);
    return;
  }
  const { port, basePath, links, tlsConfig } = target;

  runtime.log(`Dashboard URL: ${links.httpUrl}`);

  const copied = await copyToClipboard(browserUrl).catch(() => false);
  runtime.log(
    copied ? "One-time browser pairing URL copied to clipboard." : "Copy to clipboard unavailable.",
  );

  let opened: BrowserOpenResult = false;
  let hint: string | undefined;
  if (!options.noOpen) {
    const browserSupport = await detectBrowserOpenSupport({ localFile: true });
    const browser = browserSupport.ok ? await resolveControlUiBrowser() : { canOpen: false };
    if (browser.notice) {
      runtime.log(browser.notice);
    }
    if (browserSupport.ok && browser.canOpen) {
      opened = browser.openOptions
        ? await openUrlPrivately(browserUrl, browser.openOptions)
        : await openUrlPrivately(browserUrl);
    }
    const pairingUrl = copied ? "the copied one-time pairing URL" : "a fresh one-time pairing URL";
    const noConfirmedOpener = opened === "unconfirmed" || !(await detectBrowserOpenSupport()).ok;
    if (noConfirmedOpener || (!opened && (!copied || !browser.canOpen) && isRemoteEnvironment())) {
      hint = opened
        ? isControlUiTunnelUrl(links.httpUrl)
          ? formatControlUiTunnelRetry(port, `Then open ${pairingUrl}.`)
          : `If the page does not load, open ${pairingUrl} on a device that can reach the Gateway address.`
        : formatControlUiSshHint({
            port,
            basePath,
            tlsEnabled: tlsConfig?.enabled === true,
          });
    } else if (!browser.canOpen) {
      hint = copied
        ? "Automatic browser opening skipped. Open the copied one-time pairing URL in a compatible browser."
        : `Automatic browser opening skipped. Run ${cli("openclaw dashboard --json --browser-only")} for a fresh one-time pairing URL, or use ${cli("openclaw tui")}.`;
    } else {
      hint = opened
        ? undefined
        : copied
          ? "Browser launch failed. Open the one-time pairing URL copied to clipboard."
          : "Browser launch failed.";
    }
  } else {
    hint = "Browser launch disabled (--no-open).";
  }

  if (opened) {
    runtime.log(
      "Opened the one-time browser pairing URL in your browser. Keep that tab to control OpenClaw.",
    );
  }
  if (hint) {
    runtime.log(hint);
  }

  if (!copied && (!opened || hint)) {
    runtime.log(
      `${opened ? "For a fresh one-time pairing URL, run" : "One-time pairing URL not delivered. Run"} ${cli("openclaw dashboard --json --browser-only")} and open its \`browserUrl\` within ten minutes.`,
    );
    runtime.log("Treat `browserUrl` as a credential; do not share it in logs or support requests.");
  }
}
