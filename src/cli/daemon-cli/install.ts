import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { SUPPORTED_NODE_VERSIONS } from "../../../node-version.mjs";
import { terminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { resolveNodeStartupTlsEnvironment } from "../../bootstrap/node-startup-env.js";
import { buildGatewayInstallPlan } from "../../commands/daemon-install-helpers.js";
import {
  resolveGatewayDaemonRuntime,
  isGatewayDaemonRuntime,
} from "../../commands/daemon-runtime.js";
import { resolveGatewayInstallToken } from "../../commands/gateway-install-token.js";
import { resolveFutureConfigActionBlock } from "../../config/future-version-guard.js";
import { readConfigFileSnapshotForWrite } from "../../config/io.js";
import { replaceConfigFile } from "../../config/mutate.js";
import {
  resolveConfigPath,
  resolveGatewayPort,
  resolveIsConfigReadOnly,
  resolveStateDir,
} from "../../config/paths.js";
import type { ConfigFileSnapshot } from "../../config/types.js";
import { normalizeWindowsTaskIdentity } from "../../daemon/constants.js";
import {
  installDurableServiceCli,
  isDisposableEntrypoint,
} from "../../daemon/durable-service-entrypoint.js";
import {
  buildGatewayInstallEntrypointCandidates,
  resolveGatewayInstallEntrypoint,
} from "../../daemon/gateway-entrypoint.js";
import {
  readServiceHeapExecArgv,
  resolveGatewayHeapNodeOptions,
} from "../../daemon/gateway-heap.js";
import { hasOtherWindowsServiceBindings } from "../../daemon/inspect.js";
import { OPENCLAW_WRAPPER_ENV_KEY, resolveOpenClawWrapperPath } from "../../daemon/program-args.js";
import { isNodeRuntime } from "../../daemon/runtime-binary.js";
import {
  resolveRecordedDaemonRuntime,
  resolveReplacementServiceNode,
  resolvePinnedDaemonRuntimePath,
} from "../../daemon/runtime-paths.js";
import {
  withDaemonRuntimePinMigration,
  readDaemonRuntimePinForInstall,
} from "../../daemon/runtime-pin-state.js";
import {
  readScheduledTaskCommand,
  resolveStartupEntryPaths,
  resolveTaskName,
  resolveTaskScriptPath,
} from "../../daemon/schtasks-layout.js";
import {
  isScheduledTaskDefinitionAbsent,
  probeScheduledTaskState,
  probeScheduledTaskUpdateAccess,
} from "../../daemon/schtasks-state-probe.js";
import { readEmbeddedGatewayToken } from "../../daemon/service-audit.js";
import {
  mergeGatewayServiceEnv,
  projectWindowsServiceEnv,
} from "../../daemon/service-env-merge.js";
import {
  sanitizeServiceInspectionError,
  ServiceStartRefusalError,
} from "../../daemon/service-inspection-error.js";
import {
  gatewayServiceCommandMatchesRoot,
  resolveServiceEntrypoint,
  resolveServiceEntrypointIndex,
} from "../../daemon/service-layout.js";
import { omitProcessLocalServiceEnv } from "../../daemon/service-managed-env.js";
import { reconcileGatewayServiceDefinition } from "../../daemon/service-reconciliation.js";
import type {
  GatewayServiceDefinitionBackupReceipt,
  GatewayServiceDefinitionTransactionHooks,
} from "../../daemon/service-stage.js";
import {
  assertServiceDefinitionWritable,
  resolveManagedGatewayServiceCommand,
} from "../../daemon/service-types.js";
import {
  assertGatewayServiceUpdateCurrent,
  isUpdateOwnedGatewayServiceCommand,
} from "../../daemon/service-update-authority.js";
import {
  resolveGatewayService,
  stageGatewayBunLaunchAgent,
  stageWindowsInstallerGatewayEntrypoint,
  type GatewayServiceCommandConfig,
} from "../../daemon/service.js";
import { isNonFatalSystemdInstallProbeError } from "../../daemon/systemd-exec.js";
import { installGatewayTerminalCli } from "../../daemon/terminal-cli.js";
import { resolveGatewayAuth } from "../../gateway/auth.js";
import {
  defaultGatewayBindMode,
  isLoopbackHost,
  resolveGatewayBindHost,
} from "../../gateway/net.js";
import { isTruthyEnvValue, normalizeEnv } from "../../infra/env.js";
import { hasErrnoCode, isMissingPathError } from "../../infra/errno.js";
import {
  isDangerousHostEnvOverrideVarName,
  isDangerousHostEnvVarName,
  normalizeEnvVarKey,
} from "../../infra/host-env-security.js";
import { resolveOpenClawPackageRoot } from "../../infra/openclaw-root.js";
import { realpathViaExistingPrefix } from "../../infra/path-containment.js";
import { isPathInside } from "../../infra/path-guards.js";
import { applyProcessEnvKeys, resolveEnvironmentValue } from "../../infra/process-env.js";
import { parseTcpPort, parseTcpPortFromArgs } from "../../infra/tcp-port.js";
import { spawnCommand } from "../../process/exec-spawn.js";
import { defaultRuntime } from "../../runtime.js";
import { createLazyPromise } from "../../shared/lazy-promise.js";
import { formatCliCommand } from "../command-format.js";
import { formatInvalidConfigPort, formatInvalidPortOption } from "../error-format.js";
import { isForegroundGatewayRunArgv } from "../gateway-run-argv.js";
import { assertExpectedRuntimePin, resolveRestoreServiceCli } from "./install-restore-cli.js";
import { buildDaemonServiceSnapshot, installDaemonServiceAndEmit } from "./response.js";
import { createDaemonInstallActionContext, resolveDaemonInstallBlockMessage } from "./shared.js";
import type { DaemonInstallOptions } from "./types.js";

export function mergeInstallInvocationEnv(params: {
  env: NodeJS.ProcessEnv;
  existingServiceEnv?: Record<string, string>;
}): NodeJS.ProcessEnv {
  const platform = process.platform;
  const normalizeInstallEnvKey = (key: string) => (platform === "win32" ? key.toUpperCase() : key);
  const currentEnv: NodeJS.ProcessEnv = {};
  for (const [rawKey, rawValue] of Object.entries(
    omitProcessLocalServiceEnv(params.env, platform),
  )) {
    const key = normalizeEnvVarKey(rawKey, { portable: true });
    if (!key || isDangerousHostEnvVarName(key)) {
      continue;
    }
    currentEnv[normalizeInstallEnvKey(key)] = rawValue;
  }
  if (!params.existingServiceEnv || Object.keys(params.existingServiceEnv).length === 0) {
    return currentEnv;
  }
  const preservedServiceEnv: NodeJS.ProcessEnv = {};
  for (const [rawKey, rawValue] of Object.entries(
    omitProcessLocalServiceEnv(params.existingServiceEnv, platform),
  )) {
    if (rawValue === undefined) {
      continue;
    }
    const key = normalizeEnvVarKey(rawKey, { portable: true });
    if (!key) {
      continue;
    }
    const upper = key.toUpperCase();
    if (upper === OPENCLAW_WRAPPER_ENV_KEY) {
      const value = rawValue.trim();
      if (value) {
        preservedServiceEnv[normalizeInstallEnvKey(upper)] = value;
      }
      continue;
    }
    if (
      upper === "HOME" ||
      upper === "PATH" ||
      upper === "TMPDIR" ||
      upper === "HOMEBREW_PREFIX" ||
      upper.startsWith("OPENCLAW_")
    ) {
      continue;
    }
    if (
      isDangerousHostEnvVarName(key) ||
      (isDangerousHostEnvOverrideVarName(key) && upper !== "NODE_EXTRA_CA_CERTS")
    ) {
      continue;
    }
    const value = rawValue.trim();
    if (!value) {
      continue;
    }
    preservedServiceEnv[normalizeInstallEnvKey(key)] = value;
  }
  return {
    ...preservedServiceEnv,
    ...currentEnv,
  };
}

export async function runInstallerDisabledGatewayRefresh(previousRoot: string) {
  if (process.platform !== "win32") {
    throw new Error("Installer disabled-task refresh requires Windows.");
  }
  const npmRoot = await fs.realpath(previousRoot);
  const { loadCliDotEnv } = await import("../dotenv.js");
  loadCliDotEnv();
  const invokingEnv = projectWindowsServiceEnv(process.env);
  const taskName = resolveTaskName(invokingEnv);
  const launchers = new Map<string, string>();
  let savedScript:
    | { edit: (index: number, replacement: string) => string; outputPaths: readonly string[] }
    | undefined;
  const command = await readScheduledTaskCommand(invokingEnv, {
    requireLoaded: true,
    onLauncherContent: (content, file) => launchers.set(file, content),
    onScriptCommand: (edit, outputPaths) => {
      savedScript = { edit, outputPaths };
    },
  });
  if (command && !savedScript) {
    throw new Error("The registered action is not a managed Gateway launcher.");
  }
  const root = await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url });
  if (!root) {
    throw new Error("Could not locate the candidate Git installation.");
  }
  if (
    command &&
    !command.startupEntryPaths?.length &&
    probeScheduledTaskUpdateAccess(taskName, undefined, {
      requireCallerPrincipal: true,
    }).status !== "allowed"
  ) {
    throw new Error("The saved Gateway task principal could not be verified.");
  }
  const savedEnv = mergeGatewayServiceEnv(invokingEnv, command);
  const savedTask = normalizeOptionalString(
    resolveEnvironmentValue(command?.environment, "OPENCLAW_WINDOWS_TASK_NAME", "win32"),
  );
  if (
    savedTask &&
    normalizeWindowsTaskIdentity(savedTask) !== normalizeWindowsTaskIdentity(taskName)
  ) {
    throw new Error("The saved Gateway scope could not be verified for candidate Doctor.");
  }
  savedEnv.OPENCLAW_WINDOWS_TASK_NAME = savedTask ?? taskName;
  const blocked =
    resolveDaemonInstallBlockMessage("gateway") ??
    resolveDaemonInstallBlockMessage("gateway", savedEnv);
  if (blocked) {
    throw new Error(blocked);
  }
  for (const value of [
    savedEnv.OPENCLAW_STATE_DIR,
    savedEnv.OPENCLAW_CONFIG_PATH,
    command?.workingDirectory,
  ]) {
    if (!value || /^~(?:[\\/]|$)/u.test(value)) {
      continue;
    }
    const absolute = path.resolve(value);
    const normalized = path.normalize(value);
    const directory = value !== savedEnv.OPENCLAW_CONFIG_PATH;
    if (normalized !== absolute && !(directory && normalized === absolute + path.sep)) {
      throw new Error("The saved Gateway scope could not be verified for candidate Doctor.");
    }
  }
  const stateDir = resolveStateDir(savedEnv);
  const scope = {
    OPENCLAW_PROFILE: savedEnv.OPENCLAW_PROFILE,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: resolveConfigPath(savedEnv, stateDir),
    OPENCLAW_WINDOWS_TASK_NAME: savedEnv.OPENCLAW_WINDOWS_TASK_NAME,
    ...(resolveIsConfigReadOnly(savedEnv) ? { OPENCLAW_CONFIG_READONLY: "1" } : {}),
  };
  const outsideNpm = async (file: string) => {
    const resolved = await realpathViaExistingPrefix(file);
    return resolved && !isPathInside(npmRoot, file) && !isPathInside(npmRoot, resolved);
  };
  const caBundle = resolveEnvironmentValue(command?.environment, "NODE_EXTRA_CA_CERTS", "win32");
  if (
    caBundle &&
    (path.normalize(caBundle) !== path.resolve(caBundle) || !(await outsideNpm(caBundle)))
  ) {
    throw new Error(
      "Keep the Gateway certificate bundle outside the npm package. Set NODE_EXTRA_CA_CERTS in the saved launcher to its absolute path and retry the switch to Git.",
    );
  }
  for (const target of savedScript?.outputPaths ?? []) {
    const file = target.replace(/^%USERPROFILE%(?=[\\/])/iu, (key) => savedEnv.USERPROFILE ?? key);
    if (
      /[%!]/u.test(file) ||
      !path.isAbsolute(file) ||
      path.normalize(file) !== path.resolve(file) ||
      !(await outsideNpm(file))
    ) {
      throw new Error(
        "Choose an absolute Gateway log path outside the npm package and retry the switch to Git.",
      );
    }
  }
  for (const file of [stateDir, scope.OPENCLAW_CONFIG_PATH]) {
    if (!(await outsideNpm(file))) {
      throw new Error(
        "Keep the Gateway state and configuration outside the npm package before switching to Git.",
      );
    }
  }
  const runDoctor = () =>
    spawnCommand(
      [process.execPath, path.join(root, "openclaw.mjs"), "doctor", "--fix", "--non-interactive"],
      { env: scope, stdin: "ignore", stdout: "inherit", stderr: "inherit" },
    );
  const startup = command?.startupEntryPaths;
  const noOtherBindings = async () => {
    if (!(await hasOtherWindowsServiceBindings(invokingEnv, taskName, npmRoot, startup))) {
      return true;
    }
    defaultRuntime.log("Keeping npm because another Windows service may still need it.");
    return false;
  };
  if (!command) {
    await runDoctor();
    return (
      (await isScheduledTaskDefinitionAbsent({
        taskName,
        resolveDefinitionPaths: () => [
          resolveTaskScriptPath(invokingEnv),
          ...resolveStartupEntryPaths(invokingEnv),
        ],
      })) && noOtherBindings()
    );
  }
  if (!savedScript) {
    return false;
  }
  const task = probeScheduledTaskState(taskName);
  if (
    startup?.length
      ? task.status !== "missing"
      : task.status !== "found" || typeof task.enabled !== "boolean"
  ) {
    return false;
  }
  const disabled = task.status === "found" && !task.enabled;
  const { programArguments, sourcePath, workingDirectory } = command;
  const entryIndex = resolveServiceEntrypointIndex(programArguments);
  if (!entryIndex || !isForegroundGatewayRunArgv(programArguments.slice(entryIndex - 1))) {
    return false;
  }
  const matches = await gatewayServiceCommandMatchesRoot(npmRoot, command);
  if (matches === null || (matches && !disabled)) {
    return false;
  }
  const oldEntry = programArguments[entryIndex]!;
  const runner = programArguments[0]!;
  const nodeOptions = resolveEnvironmentValue(command.environment, "NODE_OPTIONS", "win32") ?? "";
  const replacement = await resolveGatewayInstallEntrypoint(root);
  if (
    !replacement ||
    !(await fs.stat(replacement)).isFile() ||
    readServiceHeapExecArgv(programArguments).join(" ") !==
      programArguments.slice(1, entryIndex).join(" ") ||
    resolveGatewayHeapNodeOptions(nodeOptions) !== nodeOptions ||
    [oldEntry, runner].some((value) => path.resolve(value) !== path.normalize(value))
  ) {
    return false;
  }
  if (disabled) {
    const runtime = await resolveGatewayService().readRuntime(invokingEnv, {
      requireEffective: true,
      commandInspection: { kind: "present", command },
    });
    if (runtime.status !== "stopped" || runtime.missingUnit || runtime.windowsStartupEntry) {
      defaultRuntime.log(
        "Stop the Gateway, leave its task disabled, and retry the switch to Git. Keeping npm.",
      );
      return false;
    }
  }
  if (
    disabled &&
    !sameFileIdentity(
      await fs.stat(runner, { bigint: true }),
      await fs.stat(process.execPath, { bigint: true }),
    )
  ) {
    defaultRuntime.log(
      terminalText`Keeping npm because the Gateway uses a different Node.js installation in "${path.dirname(runner)}". Leave the task disabled. If that installation is supported, put its folder first on PATH in this terminal and retry the installer.`,
    );
    return false;
  }
  const taskDirectory = task.status === "found" ? task.actions?.[0]?.workingDirectory : undefined;
  for (const file of new Set([
    replacement,
    runner,
    workingDirectory,
    taskDirectory,
    ...launchers.keys(),
  ])) {
    if (file && (isPathInside(npmRoot, file) || isPathInside(npmRoot, await fs.realpath(file)))) {
      const kind =
        file === workingDirectory || file === taskDirectory ? "working directory" : "path";
      defaultRuntime.log(
        terminalText`Keeping npm because the Gateway ${kind} "${file}" is inside the npm package. Choose a location outside the package and retry the switch to Git.`,
      );
      return false;
    }
  }
  const reportCheckout = () => {
    if (disabled) {
      defaultRuntime.log(
        terminalText`The disabled Gateway uses "${root}". Keep this checkout even if npm removal fails.`,
      );
    }
  };
  if (!matches) {
    if (path.relative(oldEntry, replacement)) {
      return false;
    }
    await runDoctor();
    if (startup?.length) {
      return (
        (await noOtherBindings()) &&
        isDeepStrictEqual(
          command,
          await readScheduledTaskCommand(invokingEnv, { requireLoaded: true }),
        )
      );
    }
    reportCheckout();
    return noOtherBindings();
  }
  const oldPhysical = await fs.realpath(oldEntry);
  if (
    !sourcePath ||
    !buildGatewayInstallEntrypointCandidates(npmRoot).some(
      (file) => !path.relative(file, oldPhysical),
    ) ||
    !(await noOtherBindings())
  ) {
    return false;
  }

  const content = savedScript.edit(entryIndex, replacement);
  await runDoctor();
  const { installDatabaseProcessRole } =
    await import("../../infra/database-engine/admission-scope.js");
  const { ensureOpenClawExecMarkerOnProcess } = await import("../../infra/openclaw-exec-env.js");
  const { loadGlobalRuntimeDotEnvFiles } = await import("../../infra/dotenv-global.js");
  const { ensureConfigReady } = await import("../program/config-guard.js");
  const { runCliWithExitFinalization } = await import("../one-shot-exit.js");
  const { withCliCommandCleanup, withCliProcessScope } =
    await import("../runtime-cleanup-scope.js");
  const { closeCliResources } = await import("../runtime-cleanup.js");
  installDatabaseProcessRole("cli-oneshot");
  ensureOpenClawExecMarkerOnProcess();
  applyProcessEnvKeys(Object.keys(scope), scope);
  loadGlobalRuntimeDotEnvFiles({ env: process.env });
  normalizeEnv();
  const env = projectWindowsServiceEnv(process.env, { OPENCLAW_TASK_SCRIPT: sourcePath });
  let mayRetire = false;
  await runCliWithExitFinalization({
    run: () =>
      withCliProcessScope(() =>
        withCliCommandCleanup(false, async (cleanup) => {
          try {
            await ensureConfigReady({
              runtime: defaultRuntime,
              commandPath: ["gateway", "install"],
              validateConfigOnly: true,
            });
            mayRetire = await stageWindowsInstallerGatewayEntrypoint({
              env,
              previousRoot: npmRoot,
              command: { ...command, sourcePath },
              launchers,
              entryIndex,
              replacement,
              content,
            });
            if (mayRetire) {
              reportCheckout();
            }
          } finally {
            try {
              await closeCliResources(cleanup);
            } finally {
              await cleanup?.pluginResources?.release();
            }
          }
        }),
      ),
    onError: (error) => {
      defaultRuntime.error(String(error));
      process.exitCode = 1;
    },
  });
  return mayRetire && !process.exitCode && noOtherBindings();
}

export async function runDaemonInstall(opts: DaemonInstallOptions) {
  let definitionBackup: GatewayServiceDefinitionBackupReceipt | undefined;
  const { json, stdout, warnings, warn, emit, emitMessage, fail } =
    createDaemonInstallActionContext(opts.json, () => definitionBackup);
  const installBlock = resolveDaemonInstallBlockMessage("gateway");
  if (installBlock) {
    fail(installBlock);
    return;
  }

  const service = resolveGatewayService();
  if (
    opts.stageOnly &&
    process.platform === "darwin" &&
    opts.force &&
    opts.runtime === "bun" &&
    opts.runtimePath &&
    !opts.expectedRuntimePin &&
    !opts.restoreServiceCli
  ) {
    try {
      const staged = await stageGatewayBunLaunchAgent({
        env: process.env,
        runtimePath: opts.runtimePath,
      });
      emitMessage({
        ok: true,
        result: staged ? "installed" : "already-installed",
        message: staged
          ? "Gateway service files refreshed."
          : "Keeping the Gateway’s custom launcher and its saved settings.",
      });
    } catch (error) {
      fail(`Gateway refresh failed: ${String(error)}`);
    }
    return;
  }
  let existingServiceCommand: GatewayServiceCommandConfig | null;
  try {
    existingServiceCommand = await service.readCommand(process.env, {
      requireEffective: true,
      allowMissingDefinition: true,
    });
  } catch (error) {
    const message = sanitizeServiceInspectionError(error).message;
    fail(
      error instanceof ServiceStartRefusalError
        ? `SERVICE_DEFINITION_UNKNOWN: ${message}`
        : message,
    );
    return;
  }
  let loaded;
  try {
    loaded = await service.isLoaded({ env: process.env });
  } catch (error) {
    if (!isNonFatalSystemdInstallProbeError(error)) {
      fail(`Gateway service check failed: ${String(error)}`);
      return;
    }
    loaded = false;
  }
  if (opts.stageOnly && (process.platform !== "linux" || !loaded || !opts.force)) {
    fail(
      "File-only refresh requires --force and an enabled Linux Gateway or a saved macOS Gateway with an explicit Bun runtime path.",
    );
    return;
  }
  const existingManagedCommand = resolveManagedGatewayServiceCommand(existingServiceCommand);
  const existingServiceEnv = existingManagedCommand?.environment;
  const installEnv = mergeInstallInvocationEnv({
    env: process.env,
    existingServiceEnv,
  });
  const readForInstall = async <T extends object>(
    read: () => Promise<T>,
    snapshotOf?: (value: T) => ConfigFileSnapshot,
  ) => {
    if (!loaded || !opts.force || opts.stageOnly) {
      return await read();
    }
    const { readServiceStartupState } = await import("./service-start-maintenance.js");
    return await readServiceStartupState(read, "repair", snapshotOf);
  };
  let pinSnapshot;
  try {
    pinSnapshot = await readForInstall(() =>
      withDaemonRuntimePinMigration(installEnv, () =>
        readDaemonRuntimePinForInstall(
          { kind: "gateway", env: installEnv },
          existingServiceCommand,
          opts.runtime !== undefined || opts.runtimePath !== undefined,
        ),
      ),
    );
  } catch (error) {
    fail(`Runtime pin inspection failed: ${String(error)}`);
    return;
  }
  if (opts.expectedRuntimePin !== undefined) {
    try {
      assertExpectedRuntimePin(opts.expectedRuntimePin, pinSnapshot, "Gateway");
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
      return;
    }
  }
  let restoreServiceCli: Parameters<typeof buildGatewayInstallPlan>[0]["serviceCli"];
  let restoredRuntimePath: string | undefined;
  if (opts.restoreServiceCli !== undefined) {
    try {
      ({ serviceCli: restoreServiceCli, runtimePath: restoredRuntimePath } =
        await resolveRestoreServiceCli(opts.restoreServiceCli, opts, installEnv));
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
      return;
    }
  }
  if (opts.expectedRuntimePin !== undefined) {
    const { ensureConfigReady } = await import("../program/config-guard.js");
    await ensureConfigReady({
      runtime: defaultRuntime,
      commandPath: ["gateway", "install"],
      suppressDoctorStdout: json,
    });
  }
  let pinnedRuntimePath = opts.runtimePath ?? (opts.runtime ? undefined : pinSnapshot.pin?.path);
  const effectiveServiceEnv = mergeGatewayServiceEnv(process.env, existingServiceCommand);
  const assertWritable = async () => {
    try {
      for (const environment of [effectiveServiceEnv, installEnv]) {
        const capability = await service
          .readDefinitionMutationCapability?.({ env: process.env, environment })
          .catch(() => ({ kind: "unknown", reason: "inspection-failed" }) as const);
        if (capability) {
          assertServiceDefinitionWritable(capability);
        }
      }
      return true;
    } catch (error) {
      fail(`Gateway install blocked: ${String(error)}`);
      return false;
    }
  };
  if ((opts.force || !loaded) && !(await assertWritable())) {
    return;
  }

  const readInstallConfig = () =>
    readForInstall(readConfigFileSnapshotForWrite, (result) => result.snapshot);
  let { snapshot: configSnapshot, writeOptions: configWriteOptions } = await readInstallConfig();
  const futureBlock = resolveFutureConfigActionBlock({
    action: "install or rewrite the gateway service",
    snapshot: configSnapshot,
  });
  if (futureBlock) {
    fail(`Gateway install blocked: ${futureBlock.message}`, futureBlock.hints);
    return;
  }
  let cfg = configSnapshot.valid ? configSnapshot.sourceConfig : configSnapshot.config;
  const portOverride = parseTcpPort(opts.port);
  if (opts.port !== undefined && portOverride === null) {
    fail(formatInvalidPortOption("--port"));
    return;
  }
  const installedPort =
    loaded && !opts.force && !existingServiceCommand?.foreignServiceAccount
      ? parseTcpPortFromArgs(existingManagedCommand?.programArguments)
      : null;
  const port =
    portOverride ??
    resolveGatewayPort({ gateway: { port: cfg.gateway?.port ?? installedPort ?? undefined } });
  if (!Number.isFinite(port) || port <= 0 || port > 65_535) {
    fail(formatInvalidConfigPort("gateway.port"));
    return;
  }
  const runtimeRaw =
    opts.runtime ||
    pinSnapshot.pin?.runtime ||
    resolveGatewayDaemonRuntime([pinnedRuntimePath ?? ""]);
  if (!isGatewayDaemonRuntime(runtimeRaw)) {
    fail('Invalid --runtime (use "node", "bun", or "standalone")');
    return;
  }
  let runtime = runtimeRaw;
  let wrapperPath: string | undefined;
  if (opts.wrapper !== undefined) {
    try {
      wrapperPath = await resolveOpenClawWrapperPath(opts.wrapper);
    } catch (err) {
      fail(`Invalid --wrapper: ${String(err)}`);
      return;
    }
    if (!wrapperPath) {
      fail("Invalid --wrapper");
      return;
    }
  }
  if (!wrapperPath) {
    try {
      wrapperPath = await resolveOpenClawWrapperPath(installEnv[OPENCLAW_WRAPPER_ENV_KEY]);
    } catch (err) {
      fail(`Invalid ${OPENCLAW_WRAPPER_ENV_KEY}: ${String(err)}`);
      return;
    }
  }
  let runtimePath: string | undefined;
  try {
    if (!wrapperPath || opts.runtimePath !== undefined) {
      pinnedRuntimePath = await resolvePinnedDaemonRuntimePath(
        pinnedRuntimePath,
        runtime,
        installEnv,
      );
    }
    runtimePath = wrapperPath ? undefined : (pinnedRuntimePath ?? restoredRuntimePath);
  } catch (error) {
    fail(
      `Invalid runtime pin: ${String(error)}; reinstall with an explicit --runtime or --runtime-path to replace the saved runtime pin.`,
    );
    return;
  }
  const installBind =
    cfg.gateway?.bind ?? defaultGatewayBindMode(cfg.gateway?.tailscale?.mode ?? "off");
  const installBindHost = await resolveGatewayBindHost(installBind, cfg.gateway?.customBindHost);
  function formatNoAuthNonLoopbackInstallBlock(): string | undefined {
    const auth = resolveGatewayAuth({
      authConfig: cfg.gateway?.auth,
      env: installEnv,
      tailscaleMode: cfg.gateway?.tailscale?.mode ?? "off",
    });
    const bindCanExposeNetwork = installBind === "tailnet" || !isLoopbackHost(installBindHost);
    if (auth.mode !== "none" || !bindCanExposeNetwork) {
      return undefined;
    }
    const bindReason =
      installBind === "tailnet" && isLoopbackHost(installBindHost)
        ? `gateway.bind=tailnet currently resolves to ${installBindHost} but can later resolve to a Tailnet interface`
        : `gateway.bind=${installBind} resolves to ${installBindHost}`;
    const hints: string[] = [`${bindReason}, but gateway.auth.mode=none disables Gateway auth.`];
    const configuredSecret = normalizeOptionalString(auth.token)
      ? "token"
      : normalizeOptionalString(auth.password)
        ? "password"
        : undefined;
    if (configuredSecret) {
      hints.push(
        `This config already has gateway.auth.${configuredSecret}; run ${formatCliCommand(`openclaw config set gateway.auth.mode ${configuredSecret}`)} and then rerun ${formatCliCommand("openclaw gateway install --force")}.`,
      );
    } else {
      hints.push(
        `Configure token/password auth, use trusted-proxy auth, or set ${formatCliCommand("openclaw config set gateway.bind loopback")} before installing the managed service.`,
      );
    }
    return hints.join(" ");
  }
  const noAuthNonLoopbackBlock = formatNoAuthNonLoopbackInstallBlock();
  if (noAuthNonLoopbackBlock) {
    fail(`Gateway install blocked: ${noAuthNonLoopbackBlock}`);
    return;
  }
  let autoRefreshMessage: string | undefined;
  const recordedPath = existingManagedCommand?.programArguments[0];
  const recordedRuntime =
    runtime === "node" &&
    !wrapperPath &&
    !runtimePath &&
    (opts.runtime === undefined || isNodeRuntime(recordedPath ?? ""))
      ? await resolveRecordedDaemonRuntime(recordedPath, installEnv)
      : undefined;
  if (recordedRuntime?.status === "supported" && opts.runtime === undefined) {
    runtime = recordedRuntime.runtime;
    runtimePath = recordedRuntime.path;
  }
  if (recordedRuntime?.runtime === "node") {
    if (recordedRuntime.status !== "probe-failed" && recordedRuntime.capabilityError) {
      warn(recordedRuntime.capabilityError);
    }
    const missingRuntime =
      recordedRuntime.status === "probe-failed" &&
      (await fs.access(recordedRuntime.path, fsConstants.X_OK).then(
        () => false,
        (error: unknown) => isMissingPathError(error) || hasErrnoCode(error, "EACCES"),
      ));
    const replacement = missingRuntime
      ? `missing Gateway service Node (${recordedRuntime.path})`
      : recordedRuntime.status === "unsupported"
        ? `unsupported Gateway service Node ${recordedRuntime.version} (${recordedRuntime.path})`
        : undefined;
    if (replacement) {
      try {
        runtimePath = await resolveReplacementServiceNode(installEnv);
      } catch (error) {
        fail(`Gateway runtime selection failed: ${String(error)}`);
        return;
      }
      if (!runtimePath) {
        fail(
          `No supported Node runtime is available. Install Node ${SUPPORTED_NODE_VERSIONS}, then rerun openclaw gateway install.`,
        );
        return;
      }
      autoRefreshMessage = `Replacing ${replacement} with ${runtimePath}; refreshing the install.`;
    } else if (recordedRuntime.status === "probe-failed" && !opts.force) {
      fail(
        `${recordedRuntime.error.message} Reinstall with: ${formatCliCommand("openclaw gateway install --force")}.`,
      );
      return;
    }
  }
  const buildInstallPlan = (
    options: Pick<
      Parameters<typeof buildGatewayInstallPlan>[0],
      "runtimeExplicit" | "warn" | "installDurableCli"
    >,
  ) =>
    buildGatewayInstallPlan({
      allowUnconfigured: opts.allowUnconfigured,
      env: installEnv,
      port,
      runtime,
      runtimePath,
      pinnedRuntimePath,
      wrapperPath,
      serviceCli: restoreServiceCli,
      existingCommand: existingServiceCommand,
      existingEnvironment: existingServiceEnv,
      existingEnvironmentValueSources: existingManagedCommand?.environmentValueSources,
      config: cfg,
      ...options,
    });
  if (loaded && !opts.force) {
    async function getGatewayServiceAutoRefreshMessage(): Promise<string | undefined> {
      const allowUnconfigured = opts.allowUnconfigured;
      const autoRefreshEnv = process.env;
      const pinChanged = opts.runtime !== undefined || opts.runtimePath !== undefined;
      try {
        const currentCommand = resolveManagedGatewayServiceCommand(existingServiceCommand);
        if (!currentCommand) {
          return existingServiceCommand
            ? undefined
            : "Gateway service definition is missing; refreshing the install.";
        }
        if (pinChanged) {
          return "Gateway runtime selection changed; refreshing the install.";
        }
        const currentEntrypoint = resolveServiceEntrypoint(currentCommand);
        if (currentEntrypoint && (await isDisposableEntrypoint(currentEntrypoint))) {
          return "Gateway service runs from a temporary npx or pnpm dlx copy that can be deleted; refreshing the install.";
        }
        const getPlannedInstall = createLazyPromise(() =>
          buildInstallPlan({ warn: () => undefined }),
        );
        const currentAllowsUnconfigured =
          currentCommand.programArguments.includes("--allow-unconfigured");
        if (currentAllowsUnconfigured || allowUnconfigured) {
          const plannedInstall = await getPlannedInstall();
          if (
            currentAllowsUnconfigured !==
            plannedInstall.programArguments.includes("--allow-unconfigured")
          ) {
            return "Gateway service start-mode argument differs from the current install plan; refreshing the install.";
          }
        }
        const currentEmbeddedToken = readEmbeddedGatewayToken(currentCommand);
        if (currentEmbeddedToken) {
          const plannedInstall = await getPlannedInstall();
          const plannedEmbeddedToken = normalizeOptionalString(
            plannedInstall.environment.OPENCLAW_GATEWAY_TOKEN,
          );
          if (currentEmbeddedToken !== plannedEmbeddedToken) {
            return "Gateway service OPENCLAW_GATEWAY_TOKEN differs from the current install plan; refreshing the install.";
          }
        }
        const wrapperRequested = Boolean(
          wrapperPath || normalizeOptionalString(installEnv[OPENCLAW_WRAPPER_ENV_KEY]),
        );
        if (wrapperRequested || pinnedRuntimePath) {
          const plannedInstall = await getPlannedInstall();
          if (
            plannedInstall.programArguments.join("\u0000") !==
            currentCommand.programArguments.join("\u0000")
          ) {
            return "Gateway service command differs from the current runtime/wrapper install plan; refreshing the install.";
          }
          const plannedWrapperPath = normalizeOptionalString(
            plannedInstall.environment[OPENCLAW_WRAPPER_ENV_KEY],
          );
          const currentWrapperPath = normalizeOptionalString(
            currentCommand.environment?.[OPENCLAW_WRAPPER_ENV_KEY],
          );
          if (plannedWrapperPath !== currentWrapperPath) {
            return `Gateway service ${OPENCLAW_WRAPPER_ENV_KEY} differs from the current wrapper install plan; refreshing the install.`;
          }
        }
        const currentExecPath = currentCommand.programArguments[0]?.trim();
        if (!currentExecPath) {
          return undefined;
        }
        const currentEnvironment = currentCommand.environment ?? {};
        const currentNodeExtraCaCerts = currentEnvironment.NODE_EXTRA_CA_CERTS?.trim();
        if (
          currentNodeExtraCaCerts &&
          !resolveNodeStartupTlsEnvironment({
            env: currentEnvironment,
            execPath: currentExecPath,
          }).NODE_EXTRA_CA_CERTS
        ) {
          return "Gateway service trusts the outdated macOS CA bundle; refreshing the install.";
        }
        const expectedNodeExtraCaCerts = resolveNodeStartupTlsEnvironment({
          env: {
            ...autoRefreshEnv,
            ...currentEnvironment,
            NODE_EXTRA_CA_CERTS: undefined,
          },
          execPath: currentExecPath,
          includeDarwinDefaults: false,
        }).NODE_EXTRA_CA_CERTS;
        if (!expectedNodeExtraCaCerts) {
          return undefined;
        }
        if (currentNodeExtraCaCerts !== expectedNodeExtraCaCerts) {
          return "Gateway service is missing the nvm TLS CA bundle; refreshing the install.";
        }
        return undefined;
      } catch {
        return undefined;
      }
    }
    autoRefreshMessage ??= await getGatewayServiceAutoRefreshMessage();
    if (autoRefreshMessage) {
      if (!(await assertWritable())) {
        return;
      }
    }
  }
  if (autoRefreshMessage) {
    warn(autoRefreshMessage);
  }

  if (configSnapshot.valid && cfg.gateway?.mode === undefined) {
    const baseConfig = configSnapshot.sourceConfig ?? configSnapshot.config;
    await replaceConfigFile({
      sourceConfig: { ...baseConfig, gateway: { ...baseConfig.gateway, mode: "local" } },
      snapshot: configSnapshot,
      writeOptions: {
        baseSnapshot: configSnapshot,
        ...configWriteOptions,
        ...(isUpdateOwnedGatewayServiceCommand()
          ? {
              assertCurrent: () => {
                configWriteOptions.assertCurrent?.();
                assertGatewayServiceUpdateCurrent();
              },
            }
          : {}),
        skipRuntimeSnapshotRefresh: true,
      },
      afterWrite: { mode: "auto" },
    });
    const refreshed = await readInstallConfig();
    configSnapshot = refreshed.snapshot;
    configWriteOptions = refreshed.writeOptions;
    cfg = configSnapshot.valid ? configSnapshot.sourceConfig : configSnapshot.config;
    warn("No gateway.mode found. Set gateway.mode=local for managed gateway install.");
  }

  if (loaded && !opts.force && !autoRefreshMessage) {
    emitMessage({
      ok: true,
      result: "already-installed",
      message: `Gateway service already ${service.loadedText}.`,
      service: buildDaemonServiceSnapshot(service, loaded),
    });
    if (!json) {
      defaultRuntime.log(`Reinstall with: ${formatCliCommand("openclaw gateway install --force")}`);
    }
    return;
  }

  const tokenResolution = await resolveGatewayInstallToken({
    config: cfg,
    env: installEnv,
    explicitToken: opts.token,
    generateIfMissing: { snapshot: configSnapshot, writeOptions: configWriteOptions },
  });
  if (tokenResolution.unavailableReason) {
    fail(`Gateway install blocked: ${tokenResolution.unavailableReason}`);
    return;
  }
  for (const warning of tokenResolution.warnings) {
    warn(warning);
  }

  const {
    programArguments,
    workingDirectory,
    environment,
    environmentValueSources,
    durableCliReplacement,
  } = await buildInstallPlan({
    runtimeExplicit: opts.runtime !== undefined || opts.runtimePath !== undefined,
    installDurableCli: true,
    warn,
  });
  const install =
    (beforeMutation?: () => Promise<void>, beforeRecovery?: () => Promise<void>) =>
    async (definitionTransaction?: GatewayServiceDefinitionTransactionHooks) => {
      const write = opts.stageOnly ? service.stage : service.install;
      await write({
        beforeMutation,
        beforeRecovery,
        runtimePinUpdate: {
          expected: pinSnapshot,
          pin: pinnedRuntimePath ? { runtime, path: pinnedRuntimePath } : undefined,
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
        environmentValueSources,
        definitionTransaction,
      });
    };
  const successMessage = opts.stageOnly
    ? "Gateway service files refreshed without starting the service."
    : `Gateway service installed. Runtime readiness has not been checked; startup may still be in progress. Run ${formatCliCommand("openclaw gateway start")} to wait until it is ready.`;
  await installDaemonServiceAndEmit({
    serviceNoun: "Gateway",
    service,
    successMessage,
    onVerified: async () => {
      await installGatewayTerminalCli({
        env: installEnv,
        command: { programArguments, workingDirectory, environment },
        warn,
      });
      if (!json) {
        defaultRuntime.log(successMessage);
      }
    },
    warnings,
    emit,
    fail,
    install: () =>
      installDurableServiceCli({
        env: installEnv,
        replacement: durableCliReplacement,
        verify: () => service.isLoaded({ env: process.env }),
        warn,
        install: async (beforeMutation, beforeRecovery) => {
          if (
            isUpdateOwnedGatewayServiceCommand() ||
            isTruthyEnvValue(process.env.OPENCLAW_UPDATE_IN_PROGRESS)
          ) {
            definitionBackup = await reconcileGatewayServiceDefinition({
              env: installEnv,
              root: (await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url })) ?? undefined,
              command: existingServiceCommand,
              expectedCommand: {
                programArguments,
                workingDirectory,
                environment,
                environmentValueSources,
              },
              install: install(beforeMutation, beforeRecovery),
              warn,
            });
          } else {
            await install(beforeMutation, beforeRecovery)();
          }
        },
      }),
  });
}
