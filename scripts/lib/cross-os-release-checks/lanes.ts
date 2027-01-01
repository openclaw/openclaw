import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import type {
  CandidateBuild,
  Cleanup,
  CommandResult,
  GatewayHandle,
  LaneBaseParams,
  LaneResult,
  LaneState,
  PackagedUpgradeFallbackEvidence,
  ProviderConfig,
} from "./config.ts";
import {
  buildPackagedUpgradeUpdateCommand,
  buildRealUpdateEnv,
  isRecoverableWindowsPackagedUpgradeSwapCleanupFailure,
  isRecoverableWindowsPackagedUpgradeTimeoutError,
  isRecoverableWindowsPackagedUpgradeUnsettledExit,
  normalizeRequestedRef,
  parsePackagedUpgradeUpdateTimings,
  resolveDevUpdateVerificationRef,
  resolveExpectedDevUpdateRef,
  resolvePackagedUpgradeTimeouts,
  shouldRunMainChannelDevUpdate,
  shouldRunPackagedUpgradeStatusProbe,
  shouldUseManagedGatewayService,
  updateTimeoutMs,
  verifyPackagedUpgradeUpdateResult,
  verifyWindowsPackagedUpgradeFallbackInstall,
} from "./config.ts";
import {
  binDirForPrefix,
  ensureLocalNpmShim,
  installPackageSpec,
  installTarballPackage,
  readInstalledMetadata,
  readInstalledMetadataFromCliPath,
  readInstalledMetadataFromPackageRoot,
  readInstalledVersion,
  resolveInstalledPrefixDirFromCliPath,
  resolvePublishedInstallerUrl,
  runBundledPluginPostinstall,
  runInstalledBrowserOverrideImportSmoke,
  shouldRunWindowsInstalledBrowserOverrideImportSmoke,
  verifyInstalledCandidate,
  withNpmDiagnostics,
} from "./install.ts";
import {
  ensureDevUpdateGitInstall,
  resolveInstalledGatewayStopArgs,
  resolveInstallerTargetVersion,
  runInstalledAgentTurn,
  runInstalledCli,
  runInstalledModelsSet,
  runInstallerSmoke,
  runOnboardWithInstalledCli,
  startManualGatewayFromInstalledCli,
  verifyFreshShellCommand,
  verifyWindowsDevUpdateToolchain,
  waitForInstalledGateway,
  waitForInstalledGatewayToStop,
} from "./installed.ts";
import { installLaneCompanions } from "./lane-companions.ts";
import { maybeRunDiscordRoundtrip } from "./network-smokes.ts";
import { runPackagedSelfUpdateTransition } from "./packaged-self-update.ts";
import {
  canConnectToLoopbackPort,
  hasChildExited,
  reserveGatewayPortForLane,
  runCleanup,
  runCommand,
  startStaticFileServer,
  stopGateway,
} from "./process.ts";
import { logLanePhase, runTimedLanePhase } from "./reporting.ts";
import {
  exerciseManagedGatewayLifecycle,
  runAgentTurn,
  runDashboardSmoke,
  runModelsSet,
  runOnboard,
  runOpenClaw,
  startGateway,
  waitForGateway,
} from "./runtime.ts";
import { formatError, sleep, trimForSummary } from "./shared.ts";
import {
  needsCaptureProof,
  pinWindowsRelease,
  prepareWindowsCapture,
  verifyLazyStatus,
  verifyUpgrade,
} from "./windows-capture.ts";

export async function runFreshLane(params: LaneBaseParams & { build: CandidateBuild }) {
  const lane = createLaneState("fresh");
  const cleanup: Cleanup[] = [];
  try {
    const env = buildLaneEnv(lane, params.providerConfig, params.providerSecretValue);
    await runTimedLanePhase(lane, "install-candidate", () =>
      installTarballPackage({
        lane,
        env,
        tgzPath: params.build.candidateTgz,
        logPath: join(params.logsDir, "fresh-install.log"),
        restoreBundledPluginPostinstall: false,
      }),
    );
    const installed = readInstalledMetadata(lane.prefixDir);
    verifyInstalledCandidate(installed, params.build);
    await runTimedLanePhase(lane, "run-bundled-plugin-postinstall", () =>
      runBundledPluginPostinstall({
        lane,
        env,
        logPath: join(params.logsDir, "fresh-install.log"),
      }),
    );

    let browserOverrideImportStatus = "skipped";
    if (shouldRunWindowsInstalledBrowserOverrideImportSmoke()) {
      browserOverrideImportStatus = await runTimedLanePhase(
        lane,
        "windows-browser-override-import",
        () =>
          runInstalledBrowserOverrideImportSmoke({
            lane,
            env,
            prefixDir: lane.prefixDir,
            logPath: join(params.logsDir, "fresh-windows-browser-override-import.log"),
          }),
      );
    }

    await installLaneCompanions({ ...params, lane, env });

    const authoredConfigPath = join(lane.stateDir, "openclaw.json");
    const nestedPluginPath = "~/.openclaw/wiki";
    const agent = await runPackagedGatewaySmoke({
      ...params,
      lane,
      env,
      cleanup,
      beforeGatewayStart: () =>
        runTimedLanePhase(lane, "seed-nested-plugin-path", async () => {
          const config = JSON.parse(readFileSync(authoredConfigPath, "utf8"));
          config.plugins ??= {};
          config.plugins.entries ??= {};
          config.plugins.entries.wiki = {
            enabled: false,
            config: { store: { path: nestedPluginPath } },
          };
          writeFileSync(authoredConfigPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
        }),
      afterGatewayReady: () =>
        runTimedLanePhase(lane, "verify-nested-plugin-path", async () => {
          const config = JSON.parse(readFileSync(authoredConfigPath, "utf8"));
          if (config.plugins?.entries?.wiki?.config?.store?.path !== nestedPluginPath) {
            throw new Error("Fresh Gateway startup changed the authored nested plugin path.");
          }
        }),
    });

    return {
      status: "pass",
      installedVersion: installed.version,
      installedCommit: installed.commit,
      dashboardStatus: "pass",
      gatewayPort: lane.gatewayPort,
      browserOverrideImportStatus,
      agentOutput: trimForSummary(agent.stdout),
      phaseTimings: lane.phaseTimings,
    };
  } finally {
    await runCleanup(cleanup);
  }
}

export async function runUpgradeLane(
  params: LaneBaseParams & {
    baselineSpec: string;
    baselineTgz: string;
    build: CandidateBuild;
    candidateUrl: string;
  },
) {
  if (!params.baselineTgz && !params.baselineSpec) {
    throw new Error("Missing required --baseline-tgz argument for upgrade mode.");
  }
  if (!params.candidateUrl) {
    throw new Error("Missing candidate package URL for upgrade mode.");
  }
  const lane = createLaneState("upgrade");
  const cleanup: Cleanup[] = [];
  const result: LaneResult = {
    status: "pending",
    phaseTimings: lane.phaseTimings,
    updateTimings: [],
  };
  try {
    const env = buildLaneEnv(lane, params.providerConfig, params.providerSecretValue);
    await runTimedLanePhase(lane, "install-baseline", async () => {
      if (!params.baselineTgz && params.baselineSpec) {
        await installPackageSpec({
          lane,
          env,
          packageSpec: params.baselineSpec,
          logPath: join(params.logsDir, "upgrade-install-baseline.log"),
          ignoreScripts: true,
        });
      } else {
        await installTarballPackage({
          lane,
          env,
          tgzPath: params.baselineTgz,
          logPath: join(params.logsDir, "upgrade-install-baseline.log"),
          ignoreScripts: true,
          restoreBundledPluginPostinstall: false,
        });
      }
    });
    await runTimedLanePhase(lane, "run-baseline-bundled-plugin-postinstall", () =>
      runBundledPluginPostinstall({
        lane,
        env,
        logPath: join(params.logsDir, "upgrade-install-baseline.log"),
      }),
    );

    const baseline = {
      version: readInstalledVersion(lane.prefixDir),
    };

    if (baseline.version === "2026.9.2" && params.build.candidateVersion === "2026.9.3") {
      return await runPackagedSelfUpdateTransition({
        ...params,
        lane,
        env,
        baselineVersion: baseline.version,
      });
    }

    const baselineInstallDurationMs = lane.phaseTimings.find(
      (phase) => phase.name === "install-baseline",
    )!.durationMs;
    const updateTimeouts = resolvePackagedUpgradeTimeouts(baselineInstallDurationMs);
    result.updateTimeouts = { baselineInstallDurationMs, ...updateTimeouts };
    const updateCommand = buildPackagedUpgradeUpdateCommand({
      env,
      candidateUrl: params.candidateUrl,
      candidateVersion: params.build.candidateVersion,
      timeoutSeconds: updateTimeouts.stepTimeoutSeconds,
      baselineVersion: baseline.version,
    });
    const updateEnv = updateCommand.env;
    const updateArgs = updateCommand.args;
    const updateLogPath = join(params.logsDir, "upgrade-update.log");
    appendFileSync(
      updateLogPath,
      `[release-checks] update-timeouts ${JSON.stringify(result.updateTimeouts)}\n`,
    );
    const runUpdate = () =>
      withNpmDiagnostics(lane.homeDir, updateLogPath, updateEnv, () =>
        runOpenClaw({
          lane,
          env: updateEnv,
          args: updateArgs,
          logPath: updateLogPath,
          timeoutMs: updateTimeouts.wrapperTimeoutMs,
          check: false,
        }),
      );
    let updateResult: CommandResult | undefined;
    let usedWindowsPackagedUpgradeTimeoutFallback = false;
    await runTimedLanePhase(lane, "update", async () => {
      try {
        updateResult = await runUpdate();
      } catch (error) {
        if (!isRecoverableWindowsPackagedUpgradeTimeoutError(error, process.platform)) {
          throw error;
        }
        usedWindowsPackagedUpgradeTimeoutFallback = true;
        appendFileSync(
          updateLogPath,
          `\n[release-checks] Windows baseline updater timed out with process tree terminated; falling back to direct candidate install: ${formatError(error)}\n`,
        );
        updateResult = {
          exitCode: 124,
          stdout: "",
          stderr: formatError(error),
        };
      }
    });
    if (!updateResult) {
      throw new Error("Packaged update completed without a command result.");
    }
    let updateFallback: PackagedUpgradeFallbackEvidence | undefined =
      usedWindowsPackagedUpgradeTimeoutFallback
        ? { reason: "timeout", action: "direct-candidate-install" }
        : isRecoverableWindowsPackagedUpgradeSwapCleanupFailure(updateResult, process.platform)
          ? { reason: "swap-cleanup", action: "direct-candidate-install" }
          : undefined;
    const isUnsettledBaselineExit = (commandResult: CommandResult) =>
      process.platform === "win32" &&
      commandResult.exitCode === 13 &&
      isRecoverableWindowsPackagedUpgradeUnsettledExit(commandResult, {
        baselineVersion: baseline.version,
        installedVersion: readInstalledVersion(lane.prefixDir),
      });
    if (isUnsettledBaselineExit(updateResult)) {
      appendFileSync(
        updateLogPath,
        `\n[release-checks] Windows baseline ${baseline.version} updater exited 13 (known shipped liveness defect fixed in 2026.9.7); install remains at baseline; retrying the same update once.\n`,
      );
      updateResult = await runTimedLanePhase(lane, "update-retry", runUpdate);
      if (updateResult.exitCode === 0) {
        updateFallback = { reason: "unsettled-exit", action: "retry-update" };
        appendFileSync(
          updateLogPath,
          "\n[release-checks] Windows baseline updater retry succeeded; continuing normal candidate verification.\n",
        );
      } else if (isUnsettledBaselineExit(updateResult)) {
        updateFallback = { reason: "unsettled-exit", action: "direct-candidate-install" };
        appendFileSync(
          updateLogPath,
          `\n[release-checks] Windows baseline ${baseline.version} updater retry exited 13 with the same shipped liveness defect; install remains at baseline; falling back to direct candidate install.\n`,
        );
      } else {
        verifyPackagedUpgradeUpdateResult(updateResult);
      }
    }
    result.updateTimings = parsePackagedUpgradeUpdateTimings(updateResult.stdout);
    if (updateFallback) {
      result.updateFallback = updateFallback;
    }
    const usedWindowsPackagedUpgradeFallback =
      updateFallback?.action === "direct-candidate-install";
    if (usedWindowsPackagedUpgradeFallback) {
      await runTimedLanePhase(lane, "update-fallback-install", async () => {
        await installPackageSpec({
          lane,
          env,
          packageSpec: params.candidateUrl,
          logPath: join(params.logsDir, "upgrade-update-fallback-install.log"),
          ignoreScripts: true,
          retryWindowsRemoval: true,
        });
        const fallbackInstalledVersion = readInstalledVersion(lane.prefixDir);
        verifyWindowsPackagedUpgradeFallbackInstall({
          installedVersion: fallbackInstalledVersion,
          candidateVersion: params.build.candidateVersion,
        });
        appendFileSync(
          updateLogPath,
          `\n[release-checks] Windows fallback install verified candidate version ${fallbackInstalledVersion}\n`,
        );
      });
    } else {
      verifyPackagedUpgradeUpdateResult(updateResult);
    }
    const preparedRunId = usedWindowsPackagedUpgradeFallback
      ? undefined
      : readPreparedPackagedUpgradeRunId(updateResult.stdout);

    if (
      shouldRunPackagedUpgradeStatusProbe({
        platform: process.platform,
        usedWindowsPackagedUpgradeFallback,
      })
    ) {
      await runTimedLanePhase(lane, "update-status", () =>
        runOpenClaw({
          lane,
          env: updateEnv,
          args: ["update", "status", "--json"],
          logPath: join(params.logsDir, "upgrade-update-status.log"),
          timeoutMs: 2 * 60 * 1000,
        }),
      );
    }
    if (needsCaptureProof(params.build.candidateVersion)) {
      verifyUpgrade(
        params.baselineSpec,
        baseline.version,
        params.build.candidateVersion,
        usedWindowsPackagedUpgradeFallback,
      );
    }
    let installed: { version: string; commit: string } | undefined;
    if (!preparedRunId) {
      await runTimedLanePhase(lane, "run-bundled-plugin-postinstall", () =>
        runBundledPluginPostinstall({
          lane,
          env,
          logPath: join(params.logsDir, "upgrade-bundled-plugin-postinstall.log"),
        }),
      );
      installed = readInstalledMetadata(lane.prefixDir);
      verifyInstalledCandidate(installed, params.build);
      await installLaneCompanions({ ...params, lane, env });
    }

    const agent = await runPackagedGatewaySmoke({
      ...params,
      lane,
      env,
      cleanup,
      preparedRunId,
      afterGatewayReady: preparedRunId
        ? async () => {
            const activated = await runTimedLanePhase(
              lane,
              "verify-prepared-activation",
              async () => {
                const release = await verifyPreparedReleaseActivation({
                  lane,
                  env,
                  runId: preparedRunId,
                  logPath: join(params.logsDir, "upgrade-activation-status.log"),
                });
                verifyInstalledCandidate(release, params.build);
                return release;
              },
            );
            installed = activated;
            await installLaneCompanions({ ...params, lane, env, cliPath: activated.cliPath });
            return activated.cliPath;
          }
        : undefined,
    });
    if (!installed) {
      throw new Error("Packaged upgrade finished without verifying the installed candidate.");
    }

    return {
      ...result,
      status: "pass",
      baselineVersion: baseline.version,
      installedVersion: installed.version,
      installedCommit: installed.commit,
      dashboardStatus: "pass",
      gatewayPort: lane.gatewayPort,
      agentOutput: trimForSummary(agent.stdout),
    };
  } catch (error) {
    return {
      ...result,
      status: "fail",
      error: formatError(error),
    };
  } finally {
    await runCleanup(cleanup);
  }
}

function readPreparedPackagedUpgradeRunId(stdout: string) {
  let receipt: { runId?: unknown; phase?: unknown; status?: unknown };
  try {
    receipt = JSON.parse(stdout.trim()) as typeof receipt;
  } catch {
    return undefined;
  }
  return receipt?.phase === "activating" &&
    receipt.status === "running" &&
    typeof receipt.runId === "string" &&
    receipt.runId
    ? receipt.runId
    : undefined;
}

async function verifyPreparedReleaseActivation(params: {
  lane: LaneState;
  env: NodeJS.ProcessEnv;
  runId: string;
  logPath: string;
}) {
  const residentRoot = join(params.lane.stateDir, "git-install", "openclaw");
  let lastRun: { runId?: unknown; phase?: unknown; status?: unknown } | undefined;
  const deadline = performance.now() + 5 * 60_000;
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) {
      break;
    }
    const status = await runCommand(
      process.execPath,
      [join(residentRoot, "openclaw.mjs"), "update", "status", "--json"],
      {
        cwd: params.lane.homeDir,
        env: params.env,
        logPath: params.logPath,
        timeoutMs: Math.min(2 * 60_000, remaining),
        check: false,
      },
    );
    try {
      lastRun = (JSON.parse(status.stdout.trim()) as { lastRun?: typeof lastRun }).lastRun;
    } catch {
      lastRun = undefined;
    }
    if (lastRun?.runId === params.runId && lastRun.phase === "finished") {
      break;
    }
    await sleep(2_000);
  }
  if (
    lastRun?.runId !== params.runId ||
    lastRun.phase !== "finished" ||
    lastRun.status !== "succeeded"
  ) {
    throw new Error(
      `Prepared update ${params.runId} did not settle as finished/succeeded after Gateway start: ${JSON.stringify(lastRun ?? null)}`,
    );
  }
  const packageRoot = realpathSync(residentRoot);
  return {
    ...readInstalledMetadataFromPackageRoot(packageRoot),
    cliPath: join(packageRoot, "openclaw.mjs"),
  };
}

async function runPackagedGatewaySmoke(
  params: Pick<LaneBaseParams, "logsDir" | "providerConfig"> & {
    lane: LaneState;
    env: NodeJS.ProcessEnv;
    cleanup: Cleanup[];
    beforeGatewayStart?: () => Promise<void>;
    build: CandidateBuild;
    preparedRunId?: string;
    afterGatewayReady?: () => Promise<void | string>;
  },
) {
  const { lane, env, cleanup } = params;
  const gatewayHolder: { current: GatewayHandle | null } = { current: null };
  const logPath = (phase: string) => join(params.logsDir, `${lane.name}-${phase}.log`);
  const gatewayPortReservation = await reserveGatewayPortForLane(lane);
  cleanup.push(() => gatewayPortReservation.release());
  const proof = needsCaptureProof(params.build.candidateVersion);
  const ordinary =
    proof && !params.preparedRunId ? pinWindowsRelease(lane, params.build) : undefined;
  async function configure(release?: ReturnType<typeof pinWindowsRelease>) {
    const capture = release
      ? prepareWindowsCapture(lane, params.build, logPath("capture-integrity"), release)
      : undefined;
    const phase = release?.generation ? "capture-models-set" : "models-set";
    let observed = false;
    await runTimedLanePhase(lane, phase, () =>
      runModelsSet({
        lane,
        env,
        cliPath: release?.cliPath,
        providerConfig: params.providerConfig,
        logPath: logPath(phase),
        afterModelSet: () => {
          capture?.verify("after-models-set");
          observed = true;
        },
      }),
    );
    if (capture && !observed) {
      throw new Error("Missing models set reclamation check");
    }
    capture?.verify("after-model-config");
    return capture;
  }
  await runTimedLanePhase(lane, "onboard", () =>
    runOnboard({
      lane,
      env,
      providerConfig: params.providerConfig,
      logPath: logPath("onboard"),
    }),
  );
  const ordinaryCapture = await configure(ordinary);
  if (params.beforeGatewayStart) {
    await params.beforeGatewayStart();
  }
  gatewayHolder.current = await runTimedLanePhase(lane, "start-gateway", async () => {
    await gatewayPortReservation.release();
    return startGateway({ lane, env, logPath: logPath("gateway") });
  });
  cleanup.push(() => stopGateway(gatewayHolder.current));
  await runTimedLanePhase(lane, "wait-gateway", () =>
    waitForGateway({
      lane,
      env,
      gatewayHolder,
      gatewayLogPath: logPath("gateway"),
      logPath: logPath("gateway-status"),
    }),
  );
  const activatedCli = await params.afterGatewayReady?.();
  await runTimedLanePhase(lane, "dashboard", () =>
    runDashboardSmoke({ lane, logPath: logPath("dashboard") }),
  );
  const agent = await runTimedLanePhase(lane, "agent-turn", () =>
    runAgentTurn({ lane, env, label: lane.name, logPath: logPath("agent") }),
  );
  if (!proof) {
    return agent;
  }
  async function stopOwnedGateway() {
    const gateway = gatewayHolder.current;
    if (!gateway?.child.pid || hasChildExited(gateway.child)) {
      throw new Error("Expected a running packaged Gateway");
    }
    await stopGateway(gateway);
    if (!hasChildExited(gateway.child)) {
      throw new Error("Packaged Gateway did not exit");
    }
    gatewayHolder.current = null;
    if (await canConnectToLoopbackPort(lane.gatewayPort)) {
      throw new Error("Gateway port still occupied after stop");
    }
  }
  await runTimedLanePhase(lane, "capture-restart", async () => {
    ordinaryCapture?.verify("after-agent");
    await stopOwnedGateway();
    if (params.preparedRunId && !activatedCli) {
      throw new Error("Missing verified activated CLI");
    }
    const release = ordinary ?? pinWindowsRelease(lane, params.build, activatedCli || undefined);
    const capture = ordinaryCapture ?? (await configure(release));
    if (!capture) {
      throw new Error("Missing Windows capture proof");
    }
    capture.verify("before-restart");
    const { cliPath } = release;
    gatewayHolder.current = await startGateway({
      lane,
      env,
      cliPath,
      logPath: logPath("capture-restart"),
      force: false,
    });
    await waitForGateway({
      lane,
      env,
      cliPath,
      gateway: gatewayHolder.current,
      logPath: logPath("capture-status"),
    });
    const rpc = await runOpenClaw({
      lane,
      cliPath,
      env,
      logPath: logPath("capture-session-status"),
      timeoutMs: 90_000,
      args: [
        "gateway",
        "call",
        "tools.invoke",
        "--json",
        "--timeout",
        "60000",
        "--expect-url",
        `ws://127.0.0.1:${lane.gatewayPort}`,
        "--params",
        JSON.stringify({ name: "session_status" }),
      ],
    });
    verifyLazyStatus(rpc.stdout);
    capture.verify("after-restart-session-status");
    await stopOwnedGateway();
    capture.verify("after-stop");
  });
  return agent;
}

export async function runInstallerFreshSuite(
  params: LaneBaseParams & { build: CandidateBuild; runDiscordRoundtrip: boolean },
) {
  const lane = createLaneState("installer-fresh");
  const cleanup: Cleanup[] = [];
  const usesManagedGateway = shouldUseManagedGatewayService();
  const manualGateway: { current: GatewayHandle | null } = { current: null };
  const managedHostLease: { current: ManagedGatewayInstallerHostLease | null } = { current: null };
  let managedHostOwned = false;
  let managedHostEnv: NodeJS.ProcessEnv | null = null;
  let managedHostCliPath = "";
  const run = async () => {
    const installerEnv = buildInstallerEnv(lane, params.providerConfig, params.providerSecretValue);
    const candidateServer = await startStaticFileServer({
      filePath: params.build.candidateTgz,
      logPath: join(params.logsDir, "installer-candidate-http-server.log"),
    });
    cleanup.push(() => candidateServer.close());
    const installTarget = candidateServer.url;
    const installerUrl = resolvePublishedInstallerUrl();

    logLanePhase(lane, "installer-run");
    await runInstallerSmoke({
      lane,
      env: installerEnv,
      installerUrl,
      installTarget,
      logPath: join(params.logsDir, "installer-fresh-install.log"),
    });

    logLanePhase(lane, "fresh-shell");
    const freshShell = await verifyFreshShellCommand({
      lane,
      env: installerEnv,
      expectedNeedle: params.build.candidateVersion,
      logPath: join(params.logsDir, "installer-fresh-shell.log"),
    });
    const installed = readInstalledMetadataFromCliPath(freshShell.cliPath);
    verifyInstalledCandidate(installed, params.build);

    let browserOverrideImportStatus = "skipped";
    if (shouldRunWindowsInstalledBrowserOverrideImportSmoke()) {
      logLanePhase(lane, "windows-browser-override-import");
      browserOverrideImportStatus = await runInstalledBrowserOverrideImportSmoke({
        lane,
        env: installerEnv,
        prefixDir: resolveInstalledPrefixDirFromCliPath(freshShell.cliPath),
        logPath: join(params.logsDir, "installer-fresh-windows-browser-override-import.log"),
      });
    }

    const env = resolveManagedGatewayInstallerEnv({
      env: installerEnv,
      enabled: usesManagedGateway,
    });
    if (usesManagedGateway) {
      const accountHome = env.HOME;
      if (!accountHome) {
        throw new Error("Managed installer service checks require the host account home.");
      }
      managedHostLease.current = acquireManagedGatewayInstallerHostLease(accountHome);
      assertManagedGatewayInstallerHostAvailable({
        accountHome,
        serviceInstalled: false,
      });
      const serviceStatus = await runInstalledCli({
        cliPath: freshShell.cliPath,
        args: ["gateway", "status", "--json", "--no-probe"],
        env,
        cwd: lane.homeDir,
        logPath: join(params.logsDir, "installer-fresh-gateway-preflight.log"),
        timeoutMs: 2 * 60 * 1000,
        check: false,
      });
      assertManagedGatewayInstallerHostAvailable({
        accountHome,
        serviceInstalled: parseManagedGatewayServiceInstalled(serviceStatus),
        pathExists: () => false,
      });
      managedHostOwned = true;
      managedHostEnv = env;
      managedHostCliPath = freshShell.cliPath;
    }

    await installLaneCompanions({ ...params, lane, env, cliPath: freshShell.cliPath });

    const gatewayPortReservation = usesManagedGateway
      ? null
      : await reserveGatewayPortForLane(lane);
    if (gatewayPortReservation) {
      cleanup.push(() => gatewayPortReservation.release());
    }

    logLanePhase(lane, "onboard");
    await runOnboardWithInstalledCli({
      lane,
      cliPath: freshShell.cliPath,
      env,
      providerConfig: params.providerConfig,
      installDaemon: usesManagedGateway,
      logPath: join(params.logsDir, "installer-fresh-onboard.log"),
      allocateGatewayPort: gatewayPortReservation === null,
    });

    if (usesManagedGateway) {
      await exerciseManagedGatewayLifecycle({
        lane,
        cliPath: freshShell.cliPath,
        env,
        logPrefix: join(params.logsDir, "installer-fresh-gateway"),
      });
    }

    if (usesManagedGateway) {
      logLanePhase(lane, "gateway-stop-managed");
      await runInstalledCli({
        cliPath: freshShell.cliPath,
        args: await resolveInstalledGatewayStopArgs({
          cliPath: freshShell.cliPath,
          cwd: lane.homeDir,
          env,
          logPath: join(params.logsDir, "installer-fresh-gateway-stop-managed-help.log"),
        }),
        env,
        cwd: lane.homeDir,
        logPath: join(params.logsDir, "installer-fresh-gateway-stop-managed.log"),
        timeoutMs: 2 * 60 * 1000,
        check: false,
      });
      await waitForInstalledGatewayToStop({
        lane,
        cliPath: freshShell.cliPath,
        env,
        logPath: join(params.logsDir, "installer-fresh-gateway-stop-managed-status.log"),
      });
    }
    logLanePhase(lane, "models-set");
    await runInstalledModelsSet({
      cliPath: freshShell.cliPath,
      env,
      providerConfig: params.providerConfig,
      cwd: lane.homeDir,
      logPath: join(params.logsDir, "installer-fresh-models-set.log"),
    });

    await gatewayPortReservation?.release();
    const { agent, discordStatus } = await runInstalledGatewaySmoke({
      ...params,
      lane,
      env,
      cliPath: freshShell.cliPath,
      gatewayHolder: manualGateway,
      cleanup: usesManagedGateway ? undefined : cleanup,
    });

    return {
      status: "pass",
      installTarget,
      installVersion: installed.version,
      cliPath: freshShell.cliPath,
      installedVersion: installed.version,
      installedCommit: installed.commit,
      gatewayPort: lane.gatewayPort,
      dashboardStatus: "pass",
      browserOverrideImportStatus,
      discordStatus,
      agentOutput: trimForSummary(agent.stdout),
    };
  };

  let result: Awaited<ReturnType<typeof run>> | undefined;
  let runError: Error | undefined;
  try {
    result = await run();
  } catch (error) {
    runError = error instanceof Error ? error : new Error(formatError(error));
  }

  let managedCleanupError: Error | undefined;
  const acquiredManagedHostLease = managedHostLease.current;
  if (acquiredManagedHostLease) {
    let hostCleanupError: Error | undefined;
    try {
      if (managedHostOwned && managedHostEnv && managedHostCliPath) {
        await cleanupManagedGatewayInstallerHost({
          accountHome: acquiredManagedHostLease.accountHome,
          cliPath: managedHostCliPath,
          env: managedHostEnv,
          lane,
          logsDir: params.logsDir,
          manualGateway: manualGateway.current,
        });
      }
    } catch (error) {
      hostCleanupError = error instanceof Error ? error : new Error(formatError(error));
    }
    let leaseReleaseError: Error | undefined;
    try {
      acquiredManagedHostLease.release();
    } catch (error) {
      leaseReleaseError = error instanceof Error ? error : new Error(formatError(error));
    }
    if (hostCleanupError && leaseReleaseError) {
      managedCleanupError = new AggregateError(
        [hostCleanupError, leaseReleaseError],
        "Managed-service cleanup and host-lease release both failed.",
        { cause: leaseReleaseError },
      );
    } else {
      managedCleanupError = hostCleanupError ?? leaseReleaseError;
    }
  }
  await runCleanup(cleanup);
  if (managedCleanupError && runError) {
    throw new AggregateError(
      [runError, managedCleanupError],
      "Installer release check and managed-service cleanup both failed.",
      { cause: managedCleanupError },
    );
  }
  if (managedCleanupError) {
    throw managedCleanupError;
  }
  if (runError) {
    throw runError;
  }
  if (!result) {
    throw new Error("Installer release check completed without a result.");
  }
  return result;
}

export async function runDevUpdateSuite(
  params: LaneBaseParams & {
    baselineSpec: string;
    ref: string;
    sourceSha: string;
    runDiscordRoundtrip: boolean;
  },
) {
  const lane = createLaneState("dev-update");
  const cleanup: Cleanup[] = [];
  const installTarget = await resolveInstallerTargetVersion({
    baselineSpec: params.baselineSpec,
    logsDir: params.logsDir,
    suiteName: "dev-update",
  });
  const requestedRef = resolveExpectedDevUpdateRef(params.ref);
  if (!shouldRunMainChannelDevUpdate(requestedRef)) {
    throw new Error(
      `The dev-update suite only supports main. Received ${normalizeRequestedRef(params.ref) || "<empty>"}.`,
    );
  }
  const verificationRef = resolveDevUpdateVerificationRef(params.ref, params.sourceSha);
  const manualGateway: { current: GatewayHandle | null } = { current: null };
  try {
    const env = buildInstallerEnv(lane, params.providerConfig, params.providerSecretValue);
    const installerUrl = resolvePublishedInstallerUrl();

    logLanePhase(lane, "installer-baseline");
    await runInstallerSmoke({
      lane,
      env,
      installerUrl,
      installTarget,
      logPath: join(params.logsDir, "dev-update-install.log"),
    });

    logLanePhase(lane, "fresh-shell-baseline");
    const baselineShell = await verifyFreshShellCommand({
      lane,
      env,
      expectedNeedle: installTarget,
      logPath: join(params.logsDir, "dev-update-baseline-shell.log"),
    });

    logLanePhase(lane, "update-dev");
    await runInstalledCli({
      cliPath: baselineShell.cliPath,
      args: ["update", "--channel", "dev", "--yes", "--json"],
      env: {
        ...buildRealUpdateEnv(env),
        OPENCLAW_UPDATE_DEV_TARGET_REF: verificationRef,
      },
      cwd: lane.homeDir,
      logPath: join(params.logsDir, "dev-update.log"),
      timeoutMs: updateTimeoutMs(),
    });

    logLanePhase(lane, "fresh-shell-updated");
    const updatedShell = await verifyFreshShellCommand({
      lane,
      env,
      expectedNeedle: "OpenClaw",
      logPath: join(params.logsDir, "dev-update-shell.log"),
    });

    logLanePhase(lane, "update-status");
    const verifiedShell = await ensureDevUpdateGitInstall({
      lane,
      env,
      cliPath: updatedShell.cliPath,
      logsDir: params.logsDir,
      requestedRef: verificationRef,
    });

    if (process.platform === "win32") {
      logLanePhase(lane, "windows-toolchain");
      await verifyWindowsDevUpdateToolchain({
        lane,
        env,
        logPath: join(params.logsDir, "dev-update-windows-toolchain.log"),
      });
    }

    await installLaneCompanions({ ...params, lane, env, cliPath: verifiedShell.cliPath });

    const gatewayPortReservation = await reserveGatewayPortForLane(lane);
    cleanup.push(() => gatewayPortReservation.release());
    logLanePhase(lane, "onboard");
    await runOnboardWithInstalledCli({
      lane,
      cliPath: verifiedShell.cliPath,
      env,
      providerConfig: params.providerConfig,
      installDaemon: false,
      logPath: join(params.logsDir, "dev-update-onboard.log"),
      allocateGatewayPort: false,
    });

    logLanePhase(lane, "models-set");
    await runInstalledModelsSet({
      cliPath: verifiedShell.cliPath,
      env,
      providerConfig: params.providerConfig,
      cwd: lane.homeDir,
      logPath: join(params.logsDir, "dev-update-models-set.log"),
    });

    await gatewayPortReservation.release();
    const { agent, discordStatus } = await runInstalledGatewaySmoke({
      ...params,
      lane,
      env,
      cliPath: verifiedShell.cliPath,
      gatewayHolder: manualGateway,
      cleanup,
    });

    return {
      status: "pass",
      installVersion: installTarget,
      cliPath: updatedShell.cliPath,
      gatewayPort: lane.gatewayPort,
      dashboardStatus: "pass",
      discordStatus,
      agentOutput: trimForSummary(agent.stdout),
    };
  } finally {
    await runCleanup(cleanup);
  }
}

async function runInstalledGatewaySmoke(
  params: Pick<LaneBaseParams, "logsDir"> & {
    lane: LaneState;
    env: NodeJS.ProcessEnv;
    cliPath: string;
    gatewayHolder: { current: GatewayHandle | null };
    cleanup?: Cleanup[];
    runDiscordRoundtrip: boolean;
  },
) {
  const { lane, env, cliPath, gatewayHolder } = params;
  const logPath = (phase: string) => join(params.logsDir, `${lane.name}-${phase}.log`);
  logLanePhase(lane, "gateway-start");
  gatewayHolder.current = await startManualGatewayFromInstalledCli({
    lane,
    cliPath,
    env,
    logPath: logPath("gateway"),
  });
  params.cleanup?.push(() => stopGateway(gatewayHolder.current));
  logLanePhase(lane, "gateway-status");
  await waitForInstalledGateway({
    lane,
    cliPath,
    env,
    gatewayHolder,
    gatewayLogPath: logPath("gateway"),
    logPath: logPath("gateway-status"),
  });

  logLanePhase(lane, "dashboard");
  await runDashboardSmoke({ lane, logPath: logPath("dashboard") });

  logLanePhase(lane, "agent-turn");
  const agent = await runInstalledAgentTurn({
    cliPath,
    env,
    cwd: lane.homeDir,
    label: lane.name,
    logPath: logPath("agent"),
  });

  let discordStatus = "skipped";
  if (params.runDiscordRoundtrip && process.platform === "darwin") {
    logLanePhase(lane, "discord-roundtrip");
    discordStatus = await maybeRunDiscordRoundtrip({
      lane,
      cliPath,
      env,
      gatewayHolder,
      logPath: logPath("discord"),
    });
  }
  return { agent, discordStatus };
}

function createLaneState(name: string): LaneState {
  const createdRootDir = mkdtempSync(join(tmpdir(), `openclaw-${name}-`));
  const rootDir =
    process.platform === "darwin" || process.platform === "win32"
      ? realpathSync.native(createdRootDir)
      : createdRootDir;
  const prefixDir = join(rootDir, "prefix");
  const homeDir = join(rootDir, "home");
  const stateDir = join(homeDir, ".openclaw");
  const appDataDir = process.platform === "win32" ? join(homeDir, "AppData", "Roaming") : stateDir;
  mkdirSync(prefixDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });
  if (process.platform !== "win32") {
    writeFileSync(join(homeDir, ".bashrc"), "", "utf8");
    writeFileSync(join(homeDir, ".zshrc"), "", "utf8");
  }
  return {
    name,
    rootDir,
    prefixDir,
    homeDir,
    stateDir,
    appDataDir,
    gatewayPort: 0,
    phaseTimings: [],
  };
}

function buildLaneEnv(
  lane: LaneState,
  providerMeta: ProviderConfig,
  providerSecretValue: string,
): NodeJS.ProcessEnv {
  ensureLocalNpmShim(lane);
  return {
    ...inheritLaneEnv(),
    HOME: lane.homeDir,
    USERPROFILE: lane.homeDir,
    APPDATA: lane.appDataDir,
    LOCALAPPDATA: join(lane.homeDir, "AppData", "Local"),
    OPENCLAW_HOME: lane.homeDir,
    OPENCLAW_STATE_DIR: lane.stateDir,
    OPENCLAW_CONFIG_PATH: join(lane.stateDir, "openclaw.json"),
    OPENCLAW_DISABLE_BONJOUR: "1",
    OPENCLAW_DISABLE_BUNDLED_PLUGIN_POSTINSTALL: "1",
    NPM_CONFIG_PREFIX: lane.prefixDir,
    PATH: `${binDirForPrefix(lane.prefixDir)}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
    [providerMeta.secretEnv]: providerSecretValue,
  };
}

function inheritLaneEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (process.platform === "win32" || process.platform === "darwin") {
    for (const key of Object.keys(env)) {
      const value = env[key];
      if (["TEMP", "TMP", "TMPDIR"].includes(key.toUpperCase()) && value) {
        env[key] = realpathSync.native(value);
      }
    }
  }
  return env;
}

function buildInstallerEnv(
  lane: LaneState,
  providerMeta: ProviderConfig,
  providerSecretValue: string,
): NodeJS.ProcessEnv {
  const localAppData = join(lane.homeDir, "AppData", "Local");
  mkdirSync(localAppData, { recursive: true });
  return {
    ...inheritLaneEnv(),
    HOME: lane.homeDir,
    USERPROFILE: lane.homeDir,
    APPDATA: lane.appDataDir,
    LOCALAPPDATA: localAppData,
    OPENCLAW_HOME: lane.homeDir,
    OPENCLAW_STATE_DIR: lane.stateDir,
    OPENCLAW_CONFIG_PATH: join(lane.stateDir, "openclaw.json"),
    OPENCLAW_DISABLE_BONJOUR: "1",
    OPENCLAW_NO_ONBOARD: "1",
    OPENCLAW_NO_PROMPT: "1",
    CI: "1",
    NODE_OPTIONS: "--max-old-space-size=8192",
    [providerMeta.secretEnv]: providerSecretValue,
  };
}

export function resolveManagedGatewayInstallerEnv(params: {
  env: NodeJS.ProcessEnv;
  enabled: boolean;
  accountHome?: string;
  hostEnv?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  if (!params.enabled) {
    return params.env;
  }
  const accountHome = params.accountHome ?? userInfo().homedir;
  const hostEnv = params.hostEnv ?? process.env;
  const env: NodeJS.ProcessEnv = {
    ...params.env,
    HOME: accountHome,
    USERPROFILE: accountHome,
    APPDATA: hostEnv.APPDATA,
    LOCALAPPDATA: hostEnv.LOCALAPPDATA,
  };
  const isolatedIdentityKeys = new Set([
    "OPENCLAW_HOME",
    "OPENCLAW_PROFILE",
    "OPENCLAW_STATE_DIR",
    "OPENCLAW_CONFIG_PATH",
    "OPENCLAW_WINDOWS_TASK_NAME",
    "OPENCLAW_TASK_SCRIPT_NAME",
    "OPENCLAW_TASK_SCRIPT",
    "OPENCLAW_SERVICE_KIND",
  ]);
  for (const key of Object.keys(env)) {
    if (isolatedIdentityKeys.has(key.toUpperCase())) {
      delete env[key];
    }
  }
  return env;
}

export function parseManagedGatewayServiceInstalled(result: CommandResult): boolean {
  if (result.exitCode !== 0) {
    throw new Error(`Managed gateway preflight failed with exit code ${result.exitCode}.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error("Managed gateway preflight did not return JSON status.");
  }
  const installed =
    parsed && typeof parsed === "object" && "service" in parsed
      ? (parsed.service as { loaded?: unknown }).loaded
      : undefined;
  if (typeof installed !== "boolean") {
    throw new Error("Managed gateway preflight omitted service.loaded.");
  }
  return installed;
}

export function assertManagedGatewayInstallerHostAvailable(params: {
  accountHome: string;
  serviceInstalled: boolean;
  pathExists?: (path: string) => boolean;
}): void {
  const pathExists = params.pathExists ?? existsSync;
  const occupiedStateDirs = [".openclaw", ".clawdbot"]
    .map((name) => join(params.accountHome, name))
    .filter((path) => pathExists(path));
  if (params.serviceInstalled || occupiedStateDirs.length > 0) {
    throw new Error(
      "Managed installer service checks require a pristine host account with no OpenClaw service or state.",
    );
  }
}

type ManagedGatewayInstallerHostLease = {
  accountHome: string;
  release: () => void;
};

export function acquireManagedGatewayInstallerHostLease(
  accountHome: string,
): ManagedGatewayInstallerHostLease {
  const lockDir = join(accountHome, ".openclaw-release-check.lock");
  try {
    mkdirSync(lockDir);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") {
      throw new Error(
        "Managed installer service checks require exclusive access to the host account; another check or stale lease is present.",
        { cause: error },
      );
    }
    throw error;
  }
  try {
    writeFileSync(
      join(lockDir, "owner.json"),
      `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`,
      "utf8",
    );
  } catch (error) {
    rmSync(lockDir, { recursive: true, force: true });
    throw error;
  }
  let released = false;
  return {
    accountHome,
    release: () => {
      if (released) {
        return;
      }
      rmSync(lockDir, { recursive: true });
      released = true;
    },
  };
}

async function cleanupManagedGatewayInstallerHost(params: {
  accountHome: string;
  cliPath: string;
  env: NodeJS.ProcessEnv;
  lane: LaneState;
  logsDir: string;
  manualGateway: GatewayHandle | null;
}): Promise<void> {
  const cleanupErrors: Error[] = [];
  try {
    await stopGateway(params.manualGateway);
  } catch (error) {
    cleanupErrors.push(error instanceof Error ? error : new Error(formatError(error)));
  }

  let serviceRemoved = false;
  try {
    const uninstallResult = await runInstalledCli({
      cliPath: params.cliPath,
      args: ["gateway", "uninstall"],
      env: params.env,
      cwd: params.lane.homeDir,
      logPath: join(params.logsDir, "installer-fresh-gateway-uninstall.log"),
      timeoutMs: 2 * 60 * 1000,
      check: false,
    });
    if (uninstallResult.exitCode === 0) {
      serviceRemoved = true;
    } else {
      const statusResult = await runInstalledCli({
        cliPath: params.cliPath,
        args: ["gateway", "status", "--json", "--no-probe"],
        env: params.env,
        cwd: params.lane.homeDir,
        logPath: join(params.logsDir, "installer-fresh-gateway-cleanup-status.log"),
        timeoutMs: 2 * 60 * 1000,
        check: false,
      });
      if (parseManagedGatewayServiceInstalled(statusResult)) {
        throw new Error(
          `Managed gateway uninstall failed with exit code ${uninstallResult.exitCode}; the service remains installed.`,
        );
      }
      serviceRemoved = true;
    }
  } catch (error) {
    cleanupErrors.push(error instanceof Error ? error : new Error(formatError(error)));
  }

  if (serviceRemoved) {
    try {
      rmSync(join(params.accountHome, ".openclaw"), { recursive: true, force: true });
      rmSync(join(params.accountHome, ".clawdbot"), { recursive: true, force: true });
    } catch (error) {
      cleanupErrors.push(error instanceof Error ? error : new Error(formatError(error)));
    }
  }

  const firstCleanupError = cleanupErrors[0];
  if (cleanupErrors.length === 1 && firstCleanupError) {
    throw firstCleanupError;
  }
  if (cleanupErrors.length > 1) {
    throw new AggregateError(cleanupErrors, "Managed-service cleanup failed.", {
      cause: cleanupErrors.at(-1),
    });
  }
}
