import { realpathSync } from "node:fs";
import path from "node:path";
import { isStandaloneRuntimeExecutable } from "../../../cli-invocation.mjs";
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
import { warnIfSystemdUserLingerDisabled } from "../../commands/systemd-linger.js";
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
import { resolveContainerHostServiceBlock } from "../../daemon/container-host.js";
import { installDurableServiceCli } from "../../daemon/durable-service-entrypoint.js";
import { resolveNodeService } from "../../daemon/node-service.js";
import {
  resolveNodeProgramArguments,
  resolveOpenClawWrapperPath,
} from "../../daemon/program-args.js";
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
import type {
  GatewayServiceCommandConfig,
  GatewayServiceCommandSnapshot,
} from "../../daemon/service-types.js";
import { resolveManagedGatewayServiceCommand } from "../../daemon/service-types.js";
import { loadDeviceIdentityIfPresentAsync } from "../../infra/device-identity-async.js";
import { loadGlobalRuntimeDotEnvFiles } from "../../infra/dotenv-global.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { resolveEnvironmentValue } from "../../infra/process-env.js";
import { loadNodeHostConfig } from "../../node-host/config.js";
import { canReuseNodeHostDeviceToken } from "../../node-host/gateway-auth.js";
import {
  defaultNodeHostGatewayTls,
  formatGatewayCandidateUrl,
} from "../../node-host/gateway-candidate-connection.js";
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
import { formatServiceCommand, quoteCliArg, quotePowerShellArg } from "../quote-cli-arg.js";
import { resolveNodeGatewayOptions } from "./gateway-options.js";

type NodeDaemonInstallOptions = Parameters<typeof resolveNodeGatewayOptions>[0] & {
  nodeId?: string;
  displayName?: string;
  shareInstalledApps?: boolean;
  commands?: string[];
  allCommands?: boolean;
  authFromEnv?: boolean;
  shellProxyUrl?: string;
  shellExtraCaCerts?: string;
  shellUseSystemCa?: string;
  runtime?: string;
  runtimePath?: string;
  expectedRuntimePin?: string;
  restoreServiceCli?: string;
  force?: boolean;
  json?: boolean;
};

type NodeDaemonOutputOptions = {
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

function readGatewayEndpoint(args: readonly string[]) {
  const run = args.findIndex((arg, index) => arg === "node" && args[index + 1] === "run");
  if (run < 0) {
    return undefined;
  }
  const endpoint: string[] = [];
  for (let index = run + 2; index < args.length; index++) {
    const arg = args[index]!;
    if (/^--(?:host|port|context-path|tls-fingerprint)=/u.test(arg)) {
      return undefined;
    }
    if (["--host", "--port", "--context-path", "--tls-fingerprint"].includes(arg)) {
      endpoint.push(arg, args[++index] ?? "");
    } else if (arg === "--tls" || arg === "--no-tls") {
      endpoint.push(arg);
    }
  }
  return endpoint.includes("--host") ? endpoint : undefined;
}

function gatewayComparisonUrl(gateway: { host?: string; port?: number; contextPath?: string }) {
  try {
    return new URL(formatGatewayCandidateUrl({ ...gateway, tls: false }));
  } catch {
    return undefined;
  }
}

function readInstalledGatewayEndpoint(installed: readonly string[] | undefined) {
  const endpoint = installed ? readGatewayEndpoint(installed) : undefined;
  if (!endpoint) {
    return undefined;
  }
  const values = new Map<string, string>();
  const selection: boolean[] = [];
  for (let index = 0; index < endpoint.length; index++) {
    const arg = endpoint[index]!;
    if (arg === "--tls" || arg === "--no-tls") {
      selection.push(arg === "--tls");
    } else {
      values.set(arg, endpoint[++index]!);
    }
  }
  const tlsFingerprint = values.get("--tls-fingerprint");
  const tls = tlsFingerprint ? true : selection.length === 1 ? selection[0] : undefined;
  return {
    url: gatewayComparisonUrl({
      host: values.get("--host"),
      port: Number(values.get("--port")),
      contextPath: values.get("--context-path"),
    }),
    tls,
    tlsFingerprint,
  };
}

function formatNodeStateSelectors(
  env: Record<string, string | undefined>,
  stateDir: string,
  configPath: string | undefined,
  defaultConfigPath?: string,
): string[] {
  // A relative selector in the state .env resolves against the install
  // shell's working directory, so matching it here does not prove the
  // retry (or the wrapper) reads the same file: keep the absolute path.
  const effectiveDefaultConfigPath =
    defaultConfigPath ??
    (process.env.OPENCLAW_CONFIG_PATH?.trim()
      ? undefined
      : (() => {
          const startupEnv = resolveStartupEnv({
            ...(env.HOME ? { HOME: env.HOME } : {}),
            ...(env.OPENCLAW_HOME ? { OPENCLAW_HOME: env.OPENCLAW_HOME } : {}),
            OPENCLAW_STATE_DIR: stateDir,
          });
          return relativeConfigPath(startupEnv)
            ? undefined
            : resolveConfigPath(startupEnv, stateDir);
        })());
  return [
    ...(env.OPENCLAW_HOME ? [`OPENCLAW_HOME=${quoteCliArg(env.OPENCLAW_HOME)}`] : []),
    ...(env.OPENCLAW_STATE_DIR ? [`OPENCLAW_STATE_DIR=${quoteCliArg(stateDir)}`] : []),
    ...(configPath &&
    (!effectiveDefaultConfigPath ||
      normalizePathForComparison(configPath) !==
        normalizePathForComparison(effectiveDefaultConfigPath))
      ? [`OPENCLAW_CONFIG_PATH=${quoteCliArg(configPath)}`]
      : []),
  ];
}

function resolveStartupEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const startupEnv: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined),
  );
  loadGlobalRuntimeDotEnvFiles({
    env: startupEnv,
    stateEnvPath: path.join(resolveStateDir(env), ".env"),
  });
  return startupEnv;
}

function relativeConfigPath(env: NodeJS.ProcessEnv): string | undefined {
  const selector = env.OPENCLAW_CONFIG_PATH?.trim();
  return selector && !path.isAbsolute(selector) && !/^~(?:[/\\]|$)/u.test(selector)
    ? selector
    : undefined;
}

function resolveServiceConfigPath(
  serviceEnv: NodeJS.ProcessEnv,
  managed: GatewayServiceCommandSnapshot,
  effective: Pick<
    GatewayServiceCommandConfig,
    "programArguments" | "workingDirectory" | "managedOverrides" | "environment"
  > | null,
): string | undefined | null {
  const startupEnv = resolveStartupEnv(serviceEnv);
  const relative = relativeConfigPath(startupEnv);
  if (!relative) {
    return resolveConfigPath(startupEnv);
  }
  const launcher = classifyNodeRunLauncher(
    effective?.programArguments?.length ? effective.programArguments : managed.programArguments,
  );
  if (
    !managed.workingDirectory ||
    effective?.managedOverrides?.launcher ||
    managed.environment?.OPENCLAW_WRAPPER?.trim() ||
    (launcher && launcher.kind !== "standalone") ||
    effective?.workingDirectory !== managed.workingDirectory
  ) {
    return undefined;
  }
  let physicalWorkingDirectory: string;
  try {
    physicalWorkingDirectory = realpathSync(managed.workingDirectory);
  } catch {
    return null;
  }
  return path.resolve(physicalWorkingDirectory, relative);
}

function checkNodeServiceConfig(
  serviceEnv: NodeJS.ProcessEnv,
  managed: GatewayServiceCommandSnapshot,
  effective: Pick<
    GatewayServiceCommandConfig,
    "programArguments" | "workingDirectory" | "managedOverrides" | "environment"
  > | null,
): "unknown" | "same" | { message: string; hints: string[] } {
  const launchOverride = effective?.managedOverrides?.launcher;
  const launcher = classifyNodeRunLauncher(effective?.programArguments ?? managed.programArguments);
  if (
    launchOverride === "command" ||
    managed.environment?.OPENCLAW_WRAPPER?.trim() ||
    (launcher && launcher.kind !== "standalone")
  ) {
    return "unknown";
  }
  const serviceConfig = resolveServiceConfigPath(serviceEnv, managed, effective);
  const shellConfig = resolveConfigPath(process.env);
  const canonical = (file: string) => {
    const real = normalizePathForComparison(file);
    return real !== path.resolve(file)
      ? real
      : path.join(normalizePathForComparison(path.dirname(file)), path.basename(file));
  };
  if (serviceConfig === null) {
    const relative = relativeConfigPath(resolveStartupEnv(serviceEnv));
    if (
      relative &&
      managed.workingDirectory &&
      canonical(path.resolve(managed.workingDirectory, relative)) === canonical(shellConfig)
    ) {
      return "same";
    }
    return {
      message: `The node service reads its config from a relative OPENCLAW_CONFIG_PATH, but its working directory ${managed.workingDirectory} could not be confirmed. The service was not changed.`,
      hints: [
        `Verify the config file the service reads, then run the command again with OPENCLAW_CONFIG_PATH set to that verified absolute path. If the verified file is not ${relative && managed.workingDirectory ? path.resolve(managed.workingDirectory, relative) : "the file that path resolves to from the configured working directory"}, restore access to the configured working directory ${managed.workingDirectory} before retrying, or the retry will refuse again.`,
      ],
    };
  }
  if (!serviceConfig) {
    return "unknown";
  }
  if (canonical(serviceConfig) === canonical(shellConfig)) {
    return "same";
  }
  const installed = effective?.environment ?? managed.environment ?? {};
  const cloudflare =
    installed.CF_ACCESS_CLIENT_ID || installed.CF_ACCESS_CLIENT_SECRET
      ? "set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET in this shell, then "
      : "";
  const carried = (
    ["OPENCLAW_ALLOW_INSECURE_PRIVATE_WS", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA"] as const
  ).flatMap((key) => {
    const value = installed[key];
    const active =
      key === "OPENCLAW_ALLOW_INSECURE_PRIVATE_WS" ? value === "1" : Boolean(value?.trim());
    return value && active ? [`${key}=${quoteCliArg(value)}`] : [];
  });
  return {
    message: `The node service reads its config from ${serviceConfig}, but this shell uses ${shellConfig}. The service was not changed.`,
    hints: [
      `To keep the service's config, ${process.platform === "win32" ? `run $env:OPENCLAW_CONFIG_PATH = ${quotePowerShellArg(serviceConfig)} in PowerShell, or set "OPENCLAW_CONFIG_PATH=${serviceConfig}" in Command Prompt,` : `set OPENCLAW_CONFIG_PATH=${quoteCliArg(serviceConfig)}`} and run the command again. Set it the same way when you change the node's settings, such as with ${formatCliCommand("openclaw config set")}.`,
      `To use ${shellConfig} instead, ${cloudflare}run ${formatCliCommand("openclaw node uninstall")}. Once that succeeds, run ${formatCliCommand("openclaw node install")}${carried.length ? ` with ${carried.join(" ")} set, as the current service has` : ""}. If OPENCLAW_CONFIG_PATH is set in a file the service reads, such as node.systemd.env or .env in the state directory, change it there first.`,
    ],
  };
}

export async function findNodeServiceConfigMismatch(): Promise<string | undefined> {
  const command = await resolveNodeService().readCommand(process.env);
  const managed = resolveManagedGatewayServiceCommand(command);
  if (!managed) {
    return undefined;
  }
  const serviceEnv = mergeGatewayServiceEnv(process.env, command);
  if (
    normalizePathForComparison(resolveStateDir(serviceEnv)) !==
    normalizePathForComparison(resolveStateDir(process.env))
  ) {
    return undefined;
  }
  const check = checkNodeServiceConfig(serviceEnv, managed, command);
  return typeof check === "object" ? [check.message, ...check.hints].join("\n") : undefined;
}

function classifyNodeRunLauncher(
  programArguments: readonly string[] | undefined,
): { launcher: string; kind: "standalone" | "wrapper" | "unidentified" } | undefined {
  const [launcher, command, action] = programArguments ?? [];
  if (!launcher || command !== "node" || action !== "run" || !path.isAbsolute(launcher)) {
    return undefined;
  }
  try {
    return { launcher, kind: isStandaloneRuntimeExecutable(launcher) ? "standalone" : "wrapper" };
  } catch {
    return { launcher, kind: "unidentified" };
  }
}

async function resolveUnsavedNodeWrapper(
  existing: ReturnType<typeof classifyNodeRunLauncher>,
  runtimeChosen: boolean,
): Promise<{ path?: string; refusal?: string }> {
  if (!existing || existing.kind === "standalone") {
    return {};
  }
  const { launcher } = existing;
  const choose = `Set OPENCLAW_WRAPPER to the wrapper to keep using one, or to an empty value to start OpenClaw directly (on Windows a single space, such as set "OPENCLAW_WRAPPER= " in Command Prompt), then run ${formatCliCommand("openclaw node install --force")} again.`;
  if (existing.kind === "unidentified") {
    return {
      refusal: `Node service starts through ${launcher}, which could not be identified as a wrapper or an OpenClaw build. ${choose}`,
    };
  }
  try {
    return { path: await resolveOpenClawWrapperPath(launcher) };
  } catch {
    if (runtimeChosen) {
      return {};
    }
    return {
      refusal: `Node service starts through ${launcher}, which is no longer an executable file. ${choose}`,
    };
  }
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
  const containerBlock = existingManagedCommand
    ? undefined
    : await resolveContainerHostServiceBlock({
        service: "node",
        wrapperPath,
      });
  if (containerBlock) {
    fail(containerBlock.message, containerBlock.hints, "container-shares-host-manager");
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
    await warnIfSystemdUserLingerDisabled("node", warn);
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
    const serviceConfig = resolveServiceConfigPath(
      serviceEnv,
      existingManagedCommand,
      existingServiceCommand,
    );
    const keep = [
      ...formatNodeStateSelectors(serviceEnv, serviceState, serviceConfig ?? undefined).map(
        (value) => `${value} set`,
      ),
      ...["OPENCLAW_HOME", "OPENCLAW_STATE_DIR"]
        .filter((key) => process.env[key] && !serviceEnv[key])
        .map((key) => `${key} unset`),
    ];
    fail(
      `The node service uses the pairing in ${serviceState}, but this shell uses ${shellState}. The service was not changed.`,
      [
        ...(serviceConfig
          ? keep.length
            ? [`To keep the current pairing, reinstall the node with ${keep.join(" and ")}.`]
            : []
          : [
              `To keep the current pairing, first verify the config file the service reads${serviceConfig === null && existingManagedCommand.workingDirectory ? `; if it is not ${path.resolve(existingManagedCommand.workingDirectory, relativeConfigPath(resolveStartupEnv(serviceEnv)) ?? ".")}, restore access to the configured working directory ${existingManagedCommand.workingDirectory} before retrying, or the retry will refuse again` : ""}, then reinstall the node with ${[...keep, "OPENCLAW_CONFIG_PATH set to that verified absolute path"].join(" and ")}. Do not reinstall with the state settings alone, or the service's relative OPENCLAW_CONFIG_PATH would be dropped.`,
            ]),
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
  const currentSystemCa = resolveEnvironmentValue(shellCaEnv, "NODE_USE_SYSTEM_CA");
  const systemCaChoice = systemd
    ? (omitProcessLocalServiceEnv({ NODE_USE_SYSTEM_CA: opts.shellUseSystemCa })
        .NODE_USE_SYSTEM_CA ?? resolveEnvironmentValue(installedEnv, "NODE_USE_SYSTEM_CA"))
    : undefined;
  const systemCa = systemd
    ? ((currentSystemCa !== undefined && !/[\r\n]/.test(currentSystemCa)
        ? currentSystemCa
        : undefined) ?? systemCaChoice)
    : (currentSystemCa ?? resolveEnvironmentValue(installedEnv, "NODE_USE_SYSTEM_CA"));
  const environment = buildNodeServiceEnvironment({
    env: {
      ...installEnv,
      OPENCLAW_CONFIG_PATH: pinConfig ? shellConfig : installEnv.OPENCLAW_CONFIG_PATH,
      OPENCLAW_PROXY_URL: keepProxyFile || proxyFromDotEnv ? undefined : proxyUrl,
      NODE_EXTRA_CA_CERTS: resolveRetainedNodeExtraCaCerts(shellCaEnv, installedEnv),
      NODE_USE_SYSTEM_CA: systemCa,
      ...(wrapperPath ? { OPENCLAW_WRAPPER: programArguments[0] } : {}),
    },
    execPath: restoreServiceCli?.executable,
    runtime,
    extraPathDirs: resolveDaemonRuntimeBinDir(runtimePath),
  });
  if (explicitProxy && proxyUrl?.trim()) {
    environment.OPENCLAW_SERVICE_MANAGED_ENV_KEYS = "OPENCLAW_PROXY_URL";
  }
  if (gatewayTarget?.kind === "openclaw-id") {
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
  const retainsPrivateWs =
    process.env.OPENCLAW_ALLOW_INSECURE_PRIVATE_WS === undefined &&
    existingManagedCommand?.environment?.OPENCLAW_ALLOW_INSECURE_PRIVATE_WS === "1" &&
    installedForTarget !== undefined &&
    installedForTarget.url?.href === plannedUrl?.href &&
    (installedForTarget.tls ?? savedForTarget?.tls) === serviceTls;
  if (retainsPrivateWs) {
    environment.OPENCLAW_ALLOW_INSECURE_PRIVATE_WS = "1";
  }
  const installedPrivateWsSource =
    existingManagedCommand?.environmentValueSources?.OPENCLAW_ALLOW_INSECURE_PRIVATE_WS ?? "inline";
  if (cloudflareAccess && existingManagedCommand) {
    retainNodeHostCloudflareAccessEnv({
      value: cloudflareAccess,
      gateway: { host, port },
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
            : formatNodeStateSelectors(
          environment,
          shellState,
          shellConfig,
          relativeConfigPath(freshShellEnv) ? undefined : freshShellConfig,
        );
  const updateCommand = formatCliCommand("openclaw node install --force", installEnv).replace(
    "openclaw",
    "npx -y openclaw@latest",
  );
  const updateLine =
    process.platform === "win32" &&
    normalizePathForComparison(shellConfig) !== normalizePathForComparison(freshShellConfig)
      ? `& { $previous=$env:OPENCLAW_CONFIG_PATH; try { $env:OPENCLAW_CONFIG_PATH=${quotePowerShellArg(shellConfig)}; ${updateCommand} } finally { $env:OPENCLAW_CONFIG_PATH=$previous } }`
      : [...(updateSelectors.length ? ["env"] : []), ...updateSelectors, updateCommand].join(" ");
  let installationMessage: string;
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
        install: (beforeMutation, beforeRecovery, updateHint) => {
          installationMessage = [
            `OpenClaw ${VERSION}`,
            `Runtime: ${runtime} (${programArguments[0]})`,
            `Service command: ${programArguments.map(quoteCliArg).join(" ")}`,
            updateHint ?? `Update this node: ${updateLine}`,
          ].join("\n");
          if (!json) {
            defaultRuntime.log(installationMessage);
          }
          return service.install({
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
              ...(systemCaChoice !== undefined && systemCa?.trim()
                ? { NODE_USE_SYSTEM_CA: "inline" }
                : {}),
              ...Object.fromEntries(installedCaSources),
              ...((explicitProxy || proxyFromDotEnv) && !keepProxyFile
                ? { OPENCLAW_PROXY_URL: proxyFromFile ? "file" : "inline" }
                : {}),
              ...(installedConfigSource !== "inline" && environment.OPENCLAW_CONFIG_PATH
                ? { OPENCLAW_CONFIG_PATH: installedConfigSource }
                : {}),
              ...(retainsPrivateWs && installedPrivateWsSource !== "inline"
                ? { OPENCLAW_ALLOW_INSECURE_PRIVATE_WS: installedPrivateWsSource }
                : {}),
              OPENCLAW_GATEWAY_TOKEN: "file",
              OPENCLAW_GATEWAY_PASSWORD: "file", // pragma: allowlist secret
              CF_ACCESS_CLIENT_ID: "file",
              CF_ACCESS_CLIENT_SECRET: "file", // pragma: allowlist secret
            },
            ...(restoreServiceCli
              ? { workingDirectory: existingManagedCommand?.workingDirectory }
              : {}),
          });
        },
      }),
    onVerified: () => warnIfSystemdUserLingerDisabled("node", warn),
  });
}

export async function runNodeDaemonLifecycle(
  action: "uninstall" | "start" | "restart" | "stop",
  opts: NodeDaemonOutputOptions = {},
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

export async function runNodeDaemonStatus(opts: NodeDaemonOutputOptions = {}) {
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
    defaultRuntime.log(
      `${label("Command:")} ${infoText(formatServiceCommand(command.programArguments))}`,
    );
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
