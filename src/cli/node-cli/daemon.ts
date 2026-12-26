import { colorize } from "../../../packages/terminal-core/src/theme.js";
import {
  anchorShellNodeExtraCaCerts,
  resolveRetainedNodeExtraCaCerts,
} from "../../bootstrap/node-startup-env.js";
import {
  resolveDaemonInstallPlanInputs,
  resolveDaemonRuntimeBinDir,
} from "../../commands/daemon-install-plan.shared.js";
import { emitNodeRuntimeWarning } from "../../commands/daemon-install-runtime-warning.js";
import {
  resolveGatewayDaemonRuntime,
  isGatewayDaemonRuntime,
} from "../../commands/daemon-runtime.js";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
import {
  normalizePathForComparison,
  resolveConfigPath,
  resolveStateDir,
} from "../../config/paths.js";
import {
  resolveNodeLaunchAgentLabel,
  resolveNodeSystemdServiceName,
  resolveNodeWindowsTaskName,
  resolveNodeServiceIdentityEnvironment,
} from "../../daemon/constants.js";
import { installDurableServiceCli } from "../../daemon/durable-service-entrypoint.js";
import { resolveNodeService } from "../../daemon/node-service.js";
import { resolveNodeProgramArguments } from "../../daemon/program-args.js";
import {
  buildPlatformRuntimeLogHints,
  buildPlatformServiceStartHints,
} from "../../daemon/runtime-hints.js";
import {
  resolvePinnedDaemonRuntimePath,
  resolveRecordedDaemonRuntime,
} from "../../daemon/runtime-paths.js";
import {
  withDaemonRuntimePinMigration,
  readDaemonRuntimePinForInstall,
} from "../../daemon/runtime-pin-state.js";
import { mergeGatewayServiceEnv } from "../../daemon/service-env-merge.js";
import { buildNodeServiceEnvironment } from "../../daemon/service-env.js";
import {
  hasEnvironmentFileSource,
  omitProcessLocalServiceEnv,
  readManagedServiceEnvKeysFromEnvironment,
} from "../../daemon/service-managed-env.js";
import type { GatewayServiceRuntime } from "../../daemon/service-runtime.js";
import { resolveManagedGatewayServiceCommand } from "../../daemon/service-types.js";
import {
  isSystemdUserServiceAvailable,
  readSystemdUserLingerStatus,
  resolveSystemdUserServiceAccount,
} from "../../daemon/systemd.js";
import { loadDeviceIdentityIfPresentAsync } from "../../infra/device-identity-async.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { resolveEnvironmentValue } from "../../infra/process-env.js";
import { loadNodeHostConfig } from "../../node-host/config.js";
import { canReuseNodeHostDeviceToken } from "../../node-host/gateway-auth.js";
import { defaultNodeHostGatewayTls } from "../../node-host/gateway-candidate-connection.js";
import { retainNodeHostCloudflareAccessEnv } from "../../node-host/gateway-cloudflare-access.js";
import { defaultRuntime } from "../../runtime.js";
import { VERSION } from "../../version.js";
import { formatCliCommand } from "../command-format.js";
import {
  assertExpectedRuntimePin,
  resolveRestoreServiceCli,
} from "../daemon-cli/install-restore-cli.js";
import {
  runServiceRestart,
  runServiceStart,
  runServiceStop,
  runServiceUninstall,
} from "../daemon-cli/lifecycle-core.js";
import { buildDaemonServiceSnapshot, installDaemonServiceAndEmit } from "../daemon-cli/response.js";
import {
  createCliStatusTextStyles,
  createDaemonInstallActionContext,
  resolveDaemonInstallBlockMessage,
  formatRuntimeStatus,
  projectDaemonServiceForJson,
  resolveRuntimeStatusColor,
} from "../daemon-cli/shared.js";
import { inspectServiceRuntimeIntent } from "../daemon-cli/status.runtime-intent.js";
import { formatInvalidConfigPort, formatInvalidPortOption } from "../error-format.js";
import { quoteCliArg, quotePowerShellArg } from "../quote-cli-arg.js";
import {
  checkNodeServiceConfig,
  classifyNodeRunLauncher,
  formatNodeStateSelectors,
  gatewayComparisonUrl,
  readInstalledGatewayEndpoint,
  relativeConfigPath,
  resolveStartupEnv,
  resolveUnsavedNodeWrapper,
} from "./daemon.install-context.js";
import { resolveNodeGatewayOptions } from "./gateway-options.js";

export { findNodeServiceConfigMismatch } from "./daemon.install-context.js";

type NodeDaemonInstallOptions = Parameters<typeof resolveNodeGatewayOptions>[0] & {
  nodeId?: string;
  displayName?: string;
  shareInstalledApps?: boolean;
  commands?: string[];
  allCommands?: boolean;
  authFromEnv?: boolean;
  shellProxyUrl?: string;
  shellExtraCaCerts?: string;
  runtime?: string;
  runtimePath?: string;
  expectedRuntimePin?: string;
  restoreServiceCli?: string;
  force?: boolean;
  json?: boolean;
};

function renderNodeServiceStartHints(): string[] {
  return buildPlatformServiceStartHints({
    installHint: formatCliCommand("openclaw node install"),
    startCommand: formatCliCommand("openclaw node start"),
    launchAgentPlistPath: `~/Library/LaunchAgents/${resolveNodeLaunchAgentLabel(process.env.OPENCLAW_PROFILE)}.plist`,
    systemdServiceName: resolveNodeSystemdServiceName(process.env.OPENCLAW_PROFILE),
    windowsTaskName: resolveNodeWindowsTaskName(process.env.OPENCLAW_PROFILE),
  });
}

/**
 * User-level node services stop with the last SSH session unless lingering is enabled.
 * Diagnose this without changing the operator's login policy.
 */
async function warnIfSystemdUserLingerDisabled(warn: (message: string) => void): Promise<void> {
  if (process.platform !== "linux") {
    return;
  }
  if (!(await isSystemdUserServiceAvailable())) {
    return;
  }
  const user = resolveSystemdUserServiceAccount(process.env);
  if (!user) {
    return;
  }
  const status = await readSystemdUserLingerStatus({ env: process.env, user });
  if (!status || status.linger === "yes") {
    return;
  }
  warn(
    `Systemd lingering is disabled for ${status.user}. The node service will stop when you log out. Run: sudo loginctl enable-linger ${status.user}`,
  );
}

export async function runNodeDaemonInstall(opts: NodeDaemonInstallOptions) {
  const { json, stdout, warnings, warn, emit, emitMessage, fail } =
    createDaemonInstallActionContext(opts.json);
  const installBlock = resolveDaemonInstallBlockMessage("node");
  if (installBlock) {
    fail(installBlock);
    return;
  }

  const config = await loadNodeHostConfig();
  let gatewayOptions;
  try {
    gatewayOptions = resolveNodeGatewayOptions(opts, config);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
    return;
  }
  const { host, port, contextPath, tls, tlsFingerprint, cloudflareAccess, gatewayTarget } =
    gatewayOptions;
  if (port === null || !Number.isFinite(port) || port <= 0 || port > 65_535) {
    fail(
      opts.port !== undefined
        ? formatInvalidPortOption("--port")
        : formatInvalidConfigPort("node.gateway.port"),
    );
    return;
  }
  if (opts.tls === false && opts.tlsFingerprint !== undefined) {
    fail("--no-tls cannot be combined with --tls-fingerprint");
    return;
  }
  const service = resolveNodeService();
  let existingServiceCommand;
  try {
    existingServiceCommand = await service.readCommand(process.env);
  } catch (error) {
    fail(`Node service inspection failed: ${formatErrorMessage(error)}`);
    return;
  }
  const existingManagedCommand = resolveManagedGatewayServiceCommand(existingServiceCommand);
  const existingLauncher = classifyNodeRunLauncher(existingManagedCommand?.programArguments);
  const unsaved: { path?: string; refusal?: string } =
    process.env.OPENCLAW_WRAPPER === undefined &&
    existingManagedCommand?.environment?.OPENCLAW_WRAPPER === undefined &&
    opts.restoreServiceCli === undefined
      ? await resolveUnsavedNodeWrapper(
          existingLauncher,
          opts.runtime !== undefined || opts.runtimePath !== undefined,
        )
      : {};
  const installEnv: NodeJS.ProcessEnv = {
    ...process.env,
    OPENCLAW_HOME: process.env.OPENCLAW_HOME,
    OPENCLAW_WRAPPER:
      process.env.OPENCLAW_WRAPPER ??
      existingManagedCommand?.environment?.OPENCLAW_WRAPPER ??
      unsaved.path,
  };
  const wrapperPath = installEnv.OPENCLAW_WRAPPER?.trim();
  const plannedUrl = gatewayTarget ? undefined : gatewayComparisonUrl({ host, port, contextPath });
  const installedEndpoint = readInstalledGatewayEndpoint(existingManagedCommand?.programArguments);
  const installedForTarget =
    plannedUrl && installedEndpoint?.url?.origin === plannedUrl.origin
      ? installedEndpoint
      : undefined;
  const savedForTarget =
    plannedUrl && config?.gateway && config.gateway.kind !== "openclaw-id"
      ? gatewayComparisonUrl(config.gateway)?.origin === plannedUrl.origin
        ? config.gateway
        : undefined
      : undefined;
  const recordedTransport =
    tls !== undefined
      ? undefined
      : installedForTarget?.tls !== undefined
        ? installedForTarget
        : savedForTarget
          ? {
              tls: savedForTarget.tls ?? Boolean(savedForTarget.tlsFingerprint),
              tlsFingerprint: savedForTarget.tlsFingerprint,
            }
          : undefined;
  let serviceTls = tls ?? recordedTransport?.tls ?? (wrapperPath ? false : undefined);
  if (serviceTls === undefined && !gatewayTarget) {
    try {
      serviceTls = defaultNodeHostGatewayTls(
        await captureRuntimeConfigAsyncReader({ skipPluginValidation: true })(),
      );
    } catch (error) {
      fail(
        `Could not read gateway.tls.enabled to choose the node's TLS mode: ${formatErrorMessage(error)}. Fix the config, or pass --tls or --no-tls.`,
      );
      return;
    }
  }
  const serviceTlsFingerprint =
    tlsFingerprint ??
    (serviceTls
      ? (recordedTransport?.tlsFingerprint ?? savedForTarget?.tlsFingerprint)
      : undefined);
  if (cloudflareAccess && serviceTls !== true) {
    fail("Cloudflare Access credentials require --tls for the node Gateway connection");
    return;
  }
  let pinSnapshot;
  try {
    pinSnapshot = await withDaemonRuntimePinMigration(
      { ...installEnv, ...resolveNodeServiceIdentityEnvironment(installEnv) },
      () =>
        readDaemonRuntimePinForInstall(
          { kind: "node", env: installEnv },
          existingServiceCommand,
          opts.runtime !== undefined || opts.runtimePath !== undefined,
        ),
    );
  } catch (error) {
    fail(`Runtime pin inspection failed: ${formatErrorMessage(error)}`);
    return;
  }
  let restoreServiceCli:
    | Awaited<ReturnType<typeof resolveRestoreServiceCli>>["serviceCli"]
    | undefined;
  let restoredRuntimePath: string | undefined;
  try {
    if (opts.expectedRuntimePin !== undefined) {
      assertExpectedRuntimePin(opts.expectedRuntimePin, pinSnapshot, "Node");
    }
    if (opts.restoreServiceCli !== undefined) {
      ({ serviceCli: restoreServiceCli, runtimePath: restoredRuntimePath } =
        await resolveRestoreServiceCli(opts.restoreServiceCli, opts, installEnv));
    }
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
    return;
  }
  let pinnedRuntimePath = opts.runtimePath ?? (opts.runtime ? undefined : pinSnapshot.pin?.path);
  const runtimeRaw =
    opts.runtime ||
    pinSnapshot.pin?.runtime ||
    resolveGatewayDaemonRuntime([pinnedRuntimePath ?? ""]);
  if (!isGatewayDaemonRuntime(runtimeRaw)) {
    fail('Invalid --runtime (use "node", "bun", or "standalone")');
    return;
  }

  try {
    if (!wrapperPath || opts.runtimePath !== undefined) {
      pinnedRuntimePath = await resolvePinnedDaemonRuntimePath(
        pinnedRuntimePath,
        runtimeRaw,
        installEnv,
      );
    }
  } catch (error) {
    fail(`Invalid runtime pin: ${formatErrorMessage(error)}`);
    return;
  }
  let loaded;
  try {
    loaded = await service.isLoaded({ env: process.env });
  } catch (err) {
    fail(`Node service check failed: ${formatErrorMessage(err)}`);
    return;
  }
  if (loaded && !opts.force) {
    await warnIfSystemdUserLingerDisabled(warn);
    emitMessage({
      ok: true,
      result: "already-installed",
      message: `Node service already ${service.loadedText}.`,
      service: buildDaemonServiceSnapshot(service, loaded),
      warnings: warnings.length ? warnings : undefined,
    });
    if (!json) {
      defaultRuntime.log(`Reinstall with: ${formatCliCommand("openclaw node install --force")}`);
    }
    return;
  }
  if (unsaved.refusal) {
    fail(unsaved.refusal);
    return;
  }
  const serviceEnv = mergeGatewayServiceEnv(process.env, existingServiceCommand);
  const serviceState = resolveStateDir(serviceEnv);
  const shellState = resolveStateDir(process.env);
  if (
    existingManagedCommand &&
    normalizePathForComparison(serviceState) !== normalizePathForComparison(shellState)
  ) {
    const keep = [
      ...formatNodeStateSelectors(serviceEnv, serviceState, resolveConfigPath(serviceEnv)).map(
        (value) => `${value} set`,
      ),
      ...["OPENCLAW_HOME", "OPENCLAW_STATE_DIR"]
        .filter((key) => process.env[key] && !serviceEnv[key])
        .map((key) => `${key} unset`),
    ];
    fail(
      `The node service uses the pairing in ${serviceState}, but this shell uses ${shellState}. The service was not changed.`,
      [
        ...(keep.length
          ? [`To keep the current pairing, reinstall the node with ${keep.join(" and ")}.`]
          : []),
        `To use ${shellState} instead, pair a node from this shell if it has none. If the Gateway uses Cloudflare Access, set its variables in this shell. Then run ${formatCliCommand("openclaw node uninstall")}. Once that succeeds, run ${formatCliCommand("openclaw node install")}.`,
      ],
    );
    return;
  }
  const configCheck = existingManagedCommand
    ? checkNodeServiceConfig(serviceEnv, existingManagedCommand, existingServiceCommand)
    : "new";
  if (typeof configCheck === "object") {
    fail(configCheck.message, configCheck.hints);
    return;
  }
  const shellConfig = resolveConfigPath(process.env);
  const freshShellEnv = resolveStartupEnv({
    ...process.env,
    OPENCLAW_CONFIG_PATH: undefined,
    OPENCLAW_PROXY_URL: undefined,
  });
  const freshShellConfig = resolveConfigPath(freshShellEnv);

  const recordedRuntime =
    opts.runtime === undefined &&
    !pinnedRuntimePath &&
    !wrapperPath &&
    (!existingLauncher || existingLauncher.kind === "standalone")
      ? await resolveRecordedDaemonRuntime(existingManagedCommand?.programArguments[0], installEnv)
      : undefined;
  const retainedRuntime = recordedRuntime?.status === "supported" ? recordedRuntime : undefined;

  // Planning validates the runtime and wrapper; the durable copy is checked and placed during install.
  const { devMode, runtime, runtimePath, cliEntrypoint, durableCliReplacement } =
    await resolveDaemonInstallPlanInputs({
      service: "node",
      env: installEnv,
      runtime: retainedRuntime?.runtime ?? runtimeRaw,
      runtimeExplicit: opts.runtime !== undefined || opts.runtimePath !== undefined,
      runtimePath: restoredRuntimePath ?? retainedRuntime?.path,
      pinnedRuntimePath,
      serviceCli: restoreServiceCli,
      wrapperPath,
      installDurableCli: true,
      warn,
    });
  const { programArguments, workingDirectory } = await resolveNodeProgramArguments({
    cliEntrypoint,
    resumeSavedTarget: gatewayTarget?.kind === "openclaw-id",
    host,
    port,
    contextPath,
    tls: serviceTls,
    tlsFingerprint: serviceTlsFingerprint,
    nodeId: opts.nodeId,
    displayName: opts.displayName,
    installedAppsSharing: opts.shareInstalledApps,
    commands: opts.commands,
    allCommands: opts.allCommands,
    dev: devMode,
    runtime,
    runtimePath,
    wrapperPath,
  });
  if (opts.authFromEnv && gatewayTarget?.kind === "openclaw-id") {
    fail("OpenClaw ID nodes use their enrolled key, not --auth-from-env");
    return;
  }
  if (opts.authFromEnv) {
    programArguments.push("--auth-from-env");
  }
  await emitNodeRuntimeWarning({
    env: installEnv,
    runtime,
    nodeProgram: programArguments[0],
    warn,
    title: "Node daemon runtime",
  });
  const shellCaEnv = anchorShellNodeExtraCaCerts(
    omitProcessLocalServiceEnv(process.env),
    opts.shellExtraCaCerts,
  );
  const installedEnv = omitProcessLocalServiceEnv(existingManagedCommand?.environment ?? {});
  const relative = relativeConfigPath(installEnv);
  const configFromDotEnv =
    !installedEnv.OPENCLAW_CONFIG_PATH?.trim() && relative === relativeConfigPath(freshShellEnv);
  const pinConfig = relative && !wrapperPath && configCheck !== "unknown" && !configFromDotEnv;
  const proxyFromFile = hasEnvironmentFileSource(
    existingManagedCommand?.environmentValueSources?.OPENCLAW_PROXY_URL,
  );
  const systemd = process.platform === "linux";
  const savedProxy = systemd ? installedEnv.OPENCLAW_PROXY_URL : undefined;
  const explicitProxy =
    systemd &&
    (opts.shellProxyUrl !== undefined ||
      (savedProxy !== undefined &&
        readManagedServiceEnvKeysFromEnvironment(installedEnv).has("OPENCLAW_PROXY_URL")));
  const currentProxyUrl = explicitProxy
    ? opts.shellProxyUrl
    : resolveEnvironmentValue(installEnv, "OPENCLAW_PROXY_URL");
  const proxyFromDotEnv =
    systemd &&
    !explicitProxy &&
    currentProxyUrl !== undefined &&
    currentProxyUrl === freshShellEnv.OPENCLAW_PROXY_URL;
  const keepProxyFile = systemd && proxyFromFile && currentProxyUrl === undefined;
  const proxyUrl = currentProxyUrl ?? savedProxy;
  const environment = buildNodeServiceEnvironment({
    env: {
      ...installEnv,
      OPENCLAW_CONFIG_PATH: pinConfig ? shellConfig : installEnv.OPENCLAW_CONFIG_PATH,
      OPENCLAW_PROXY_URL: keepProxyFile || proxyFromDotEnv ? undefined : proxyUrl,
      NODE_EXTRA_CA_CERTS: resolveRetainedNodeExtraCaCerts(shellCaEnv, installedEnv),
      NODE_USE_SYSTEM_CA:
        resolveEnvironmentValue(shellCaEnv, "NODE_USE_SYSTEM_CA") ??
        resolveEnvironmentValue(installedEnv, "NODE_USE_SYSTEM_CA"),
      ...(wrapperPath ? { OPENCLAW_WRAPPER: programArguments[0] } : {}),
    },
    execPath: restoreServiceCli?.executable,
    runtime,
    // Match the Gateway install path so supervised services keep the chosen
    // runtime toolchain on PATH for sibling binaries when needed.
    extraPathDirs: resolveDaemonRuntimeBinDir(runtimePath),
  });
  if (explicitProxy && proxyUrl?.trim()) {
    environment.OPENCLAW_SERVICE_MANAGED_ENV_KEYS = "OPENCLAW_PROXY_URL";
  }
  if (gatewayTarget?.kind === "openclaw-id") {
    // This service resumes an enrolled key, not the installing shell's WebSocket credentials.
    delete environment.OPENCLAW_GATEWAY_TOKEN;
    delete environment.OPENCLAW_GATEWAY_PASSWORD;
    delete environment.CF_ACCESS_CLIENT_ID;
    delete environment.CF_ACCESS_CLIENT_SECRET;
  } else if (!opts.authFromEnv) {
    const savedGateway = (await loadNodeHostConfig(installEnv))?.gateway;
    const identity = savedGateway
      ? await loadDeviceIdentityIfPresentAsync({ env: installEnv })
      : null;
    if (
      identity &&
      (await canReuseNodeHostDeviceToken({
        savedGateway,
        gatewayCandidates: [{ host, port, contextPath, tls: Boolean(serviceTls) }],
        deviceId: identity.deviceId,
        env: installEnv,
      }))
    ) {
      delete environment.OPENCLAW_GATEWAY_TOKEN;
      delete environment.OPENCLAW_GATEWAY_PASSWORD;
    }
  }
  if (systemd && cloudflareAccess && existingManagedCommand && serviceTls === true) {
    retainNodeHostCloudflareAccessEnv({
      value: cloudflareAccess,
      gateway: { host, port, contextPath, tlsFingerprint: serviceTlsFingerprint },
      environment,
      installed: existingManagedCommand,
    });
  }
  const installedCaSources = (["NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA"] as const).flatMap(
    (key) => {
      const source = existingManagedCommand?.environmentValueSources?.[key] ?? "inline";
      return source !== "inline" &&
        environment[key]?.trim() &&
        environment[key] === existingManagedCommand?.environment?.[key]
        ? [[key, source] as const]
        : [];
    },
  );
  const installedConfigSource =
    existingManagedCommand?.environmentValueSources?.OPENCLAW_CONFIG_PATH ?? "inline";
  const updateSelectors =
    process.platform === "win32"
      ? []
      : formatNodeStateSelectors(environment, shellState, shellConfig, freshShellConfig);
  const updateCommand = formatCliCommand("openclaw node install --force", installEnv).replace(
    "openclaw",
    "npx -y openclaw@latest",
  );
  const updateLine =
    process.platform === "win32" &&
    normalizePathForComparison(shellConfig) !== normalizePathForComparison(freshShellConfig)
      ? `& { $previous=$env:OPENCLAW_CONFIG_PATH; try { $env:OPENCLAW_CONFIG_PATH=${quotePowerShellArg(shellConfig)}; ${updateCommand} } finally { $env:OPENCLAW_CONFIG_PATH=$previous } }`
      : [...(updateSelectors.length ? ["env"] : []), ...updateSelectors, updateCommand].join(" ");
  const installationMessage = [
    `OpenClaw ${VERSION}`,
    `Runtime: ${runtime} (${programArguments[0]})`,
    `Service command: ${programArguments.map(quoteCliArg).join(" ")}`,
    `Update this node: ${updateLine}`,
  ].join("\n");

  if (!json) {
    defaultRuntime.log(installationMessage);
  }
  await installDaemonServiceAndEmit({
    serviceNoun: "Node",
    service,
    warnings,
    emit: (payload) => emit({ ...payload, message: installationMessage }),
    fail,
    install: () =>
      installDurableServiceCli({
        env: installEnv,
        replacement: durableCliReplacement,
        verify: () => service.isLoaded({ env: process.env }),
        warn,
        install: (beforeMutation, beforeRecovery) =>
          service.install({
            beforeMutation,
            beforeRecovery,
            runtimePinUpdate: {
              expected: pinSnapshot,
              pin: pinnedRuntimePath ? { runtime: runtimeRaw, path: pinnedRuntimePath } : undefined,
              ...(opts.expectedRuntimePin !== undefined
                ? {
                    requireDefinitionMatch: true as const,
                    ...(!restoreServiceCli && pinSnapshot.definition !== undefined
                      ? { requireRunning: true as const }
                      : {}),
                  }
                : {}),
            },
            env: installEnv,
            stdout,
            warn,
            programArguments,
            workingDirectory,
            environment,
            environmentValueSources: {
              ...Object.fromEntries(installedCaSources),
              ...((explicitProxy || proxyFromDotEnv) && !keepProxyFile
                ? { OPENCLAW_PROXY_URL: proxyFromFile ? "file" : "inline" }
                : {}),
              ...(installedConfigSource !== "inline" && environment.OPENCLAW_CONFIG_PATH
                ? { OPENCLAW_CONFIG_PATH: installedConfigSource }
                : {}),
              OPENCLAW_GATEWAY_TOKEN: "file",
              OPENCLAW_GATEWAY_PASSWORD: "file", // pragma: allowlist secret
              CF_ACCESS_CLIENT_ID: "file",
              CF_ACCESS_CLIENT_SECRET: "file", // pragma: allowlist secret
            },
            description: "OpenClaw Node Host",
            ...(restoreServiceCli
              ? { workingDirectory: existingManagedCommand?.workingDirectory }
              : {}),
          }),
      }),
    // Failed installation must not carry a misleading linger warning (#107033).
    onVerified: () => warnIfSystemdUserLingerDisabled(warn),
  });
}

export async function runNodeDaemonLifecycle(
  action: "uninstall" | "start" | "restart" | "stop",
  opts: { json?: boolean } = {},
) {
  const params = {
    serviceNoun: "Node",
    service: resolveNodeService(),
    renderFailureHints: () => [
      `Run ${formatCliCommand("openclaw node status")} to inspect the service, then retry.`,
    ],
    opts,
  };
  if (action === "uninstall") {
    return await runServiceUninstall({
      ...params,
      stopBeforeUninstall: false,
      assertNotLoadedAfterUninstall: false,
    });
  }
  if (action === "stop") {
    return await runServiceStop(params);
  }
  const run = action === "start" ? runServiceStart : runServiceRestart;
  await run({ ...params, renderStartHints: renderNodeServiceStartHints });
}

export async function runNodeDaemonStatus(opts: { json?: boolean } = {}) {
  const json = Boolean(opts.json);
  const service = resolveNodeService();
  let loaded: boolean;
  try {
    loaded = await service.isLoaded({ env: process.env });
  } catch (error) {
    const message = `Node service check failed: ${formatErrorMessage(error)}`;
    if (json) {
      throw new Error(message, { cause: error });
    }
    defaultRuntime.error(message);
    defaultRuntime.exit(1);
    return;
  }
  let inspectionKnown = true;
  const [command, runtime] = await Promise.all([
    service.readCommand(process.env).catch(() => {
      inspectionKnown = false;
      return null;
    }),
    service.readRuntime(process.env).catch((err: unknown): GatewayServiceRuntime => ({
      status: "unknown",
      detail: formatErrorMessage(err),
    })),
  ]);

  if (json) {
    const runtimeIntent = await inspectServiceRuntimeIntent({
      kind: "node",
      service,
      command,
      env: process.env,
      serviceEnv: { ...process.env, ...command?.environment },
      inspectionKnown,
    });
    defaultRuntime.writeJson({
      service: projectDaemonServiceForJson(
        { ...buildDaemonServiceSnapshot(service, loaded), command, runtime, ...runtimeIntent },
        { includeDefinitionPaths: true },
      ),
    });
    return;
  }

  const { rich, label, accent, infoText, okText, warnText, errorText } =
    createCliStatusTextStyles();

  const serviceStatus = loaded ? okText(service.loadedText) : warnText(service.notLoadedText);
  defaultRuntime.log(`${label("Service:")} ${accent(service.label)} (${serviceStatus})`);

  if (command?.programArguments?.length) {
    defaultRuntime.log(`${label("Command:")} ${infoText(command.programArguments.join(" "))}`);
  }
  if (command?.sourcePath) {
    defaultRuntime.log(`${label("Service file:")} ${infoText(command.sourcePath)}`);
  }
  if (command?.workingDirectory) {
    defaultRuntime.log(`${label("Working dir:")} ${infoText(command.workingDirectory)}`);
  }

  const runtimeLine = formatRuntimeStatus(runtime);
  if (runtimeLine) {
    const runtimeColor = resolveRuntimeStatusColor(runtime?.status);
    defaultRuntime.log(`${label("Runtime:")} ${colorize(rich, runtimeColor, runtimeLine)}`);
  }

  if (!loaded) {
    defaultRuntime.log("");
    for (const hint of renderNodeServiceStartHints()) {
      defaultRuntime.log(`${warnText("Start with:")} ${infoText(hint)}`);
    }
    return;
  }

  const baseEnv = {
    ...process.env,
    ...command?.environment,
  };
  const hintEnv = {
    ...baseEnv,
    OPENCLAW_LOG_PREFIX: baseEnv.OPENCLAW_LOG_PREFIX ?? "node",
  };

  if (runtime?.missingUnit || runtime?.status === "stopped") {
    defaultRuntime.error(
      errorText(
        runtime.missingUnit ? "Service unit not found." : "Service is loaded but not running.",
      ),
    );
    for (const hint of buildPlatformRuntimeLogHints({
      env: hintEnv,
      systemdServiceName: resolveNodeSystemdServiceName(process.env.OPENCLAW_PROFILE),
      windowsTaskName: resolveNodeWindowsTaskName(process.env.OPENCLAW_PROFILE),
    })) {
      defaultRuntime.log(errorText(hint));
    }
  }
}
