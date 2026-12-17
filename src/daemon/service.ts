import path from "node:path";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { captureStalledGatewayStartup } from "../infra/gateway-startup-owner.js";
import {
  assertGatewayServiceMutationAllowed,
  type SystemdUserUnitIdentity,
} from "../infra/gateway-supervision.js";
import { resolveLegacyGatewayProfileUnit } from "./constants.js";
import { assertFutureConfigActionAllowed } from "./future-config-guard.js";
import { prepareAppLauncherRepair, stageLaunchAgentBunRuntime } from "./launchd-service-files.js";
import {
  hasInstalledLaunchAgentDefinition,
  installLaunchAgent,
  isLaunchAgentEnabled,
  isLaunchAgentLoaded,
  readLaunchAgentProgramArguments,
  readLaunchAgentRuntime,
  restartLaunchAgent,
  startLaunchAgent,
  stageLaunchAgent,
  stopLaunchAgent,
  uninstallLaunchAgent,
} from "./launchd.js";
import { resolveGatewayStateDir } from "./paths.js";
import {
  assertDaemonRuntimePinCurrent,
  assertDaemonRuntimePinDefinition,
  assertDaemonRuntimePinPlan,
  commitDaemonRuntimePin,
  withDaemonRuntimePinMigration,
  readDaemonRuntimePinForInstall,
} from "./runtime-pin-state.js";
import { restartScheduledTask, startScheduledTask, stopScheduledTask } from "./schtasks-control.js";
import {
  installScheduledTask,
  stageScheduledTask,
  uninstallScheduledTask,
} from "./schtasks-install.js";
import { readScheduledTaskCommand } from "./schtasks-layout.js";
import { stopStalledGatewayStartup } from "./schtasks-process.js";
import {
  isScheduledTaskEnabled,
  isScheduledTaskInstalled,
  readScheduledTaskRuntime,
} from "./schtasks-runtime.js";
import { recoverForegroundGatewayForService } from "./service-foreground-recovery.js";
import { assertServiceInspectionFallbackAllowed } from "./service-inspection-error.js";
import { withGatewayServiceOperationLock } from "./service-operation-lock.js";
import { captureGatewayServiceRebind } from "./service-rebind.js";
import { collectGatewayServiceStartRepairIssues } from "./service-start-repair.js";
import { readGatewayServiceState } from "./service-state.js";
import type {
  GatewayService,
  GatewayServiceControlArgs,
  GatewayServiceEnv,
  GatewayServiceInstallArgs,
  GatewayServiceManageArgs,
  GatewayServiceRestartResult,
  GatewayServiceStartResult,
  GatewayServiceState,
} from "./service-types.js";
import {
  getGatewayServiceUpdateNativeCommand,
  withGatewayServiceUpdateAuthority,
} from "./service-update-authority.js";
import { readSystemdDefinitionMutationCapability } from "./systemd-definition-mutation.js";
import { isSystemdServiceAbsent } from "./systemd-scope.js";
import {
  findInstalledSystemdGatewayScope,
  installSystemdService,
  isSystemdServiceEnabled,
  readSystemdServiceExecStart,
  readSystemdServiceRuntime,
  restartSystemdService,
  startSystemdService,
  stageSystemdService,
  stopSystemdService,
  uninstallSystemdService,
} from "./systemd.js";
export { formatGatewayServiceStartRepairIssues } from "./service-start-repair.js";
export { readGatewayServiceState } from "./service-state.js";
export type {
  GatewayService,
  GatewayServiceCommandConfig,
  GatewayServiceInstallArgs,
  GatewayServiceStartRepairIssue,
  GatewayServiceState,
} from "./service-types.js";

function ignoreServiceWriteResult(
  write: (args: GatewayServiceInstallArgs) => Promise<unknown>,
): (args: GatewayServiceInstallArgs) => Promise<void> {
  return async (args) => {
    await write(args);
  };
}

export async function startGatewayService(
  service: GatewayService,
  args: GatewayServiceControlArgs,
  expectedPort?: number,
): Promise<GatewayServiceStartResult> {
  const state = await readGatewayServiceState(service, { env: args.env });
  const repairIssues = collectGatewayServiceStartRepairIssues(state, expectedPort);
  if (state.loadState.status === "unknown") {
    throw new Error(`Service status inspection failed: ${state.loadState.detail}`);
  }
  if (state.loadState.status === "not-loaded" && !state.installed) {
    return {
      outcome: "missing-install",
      state,
    };
  }

  if (state.loadState.status === "loaded" && state.running) {
    return {
      outcome: "already-running",
      state,
      issues: repairIssues,
    };
  }

  if (repairIssues.length > 0) {
    return {
      outcome: "repair-required",
      state,
      issues: repairIssues,
    };
  }

  const legacy =
    process.platform === "linux" && state.systemdInstallation?.kind === "user"
      ? state.systemdInstallation.user.unitName
      : undefined;
  const savedUnit = state.env.OPENCLAW_SYSTEMD_UNIT?.trim().replace(/(?:\.service)?$/, ".service");
  const installedEnv =
    legacy &&
    legacy === resolveLegacyGatewayProfileUnit(args.env?.OPENCLAW_PROFILE) &&
    legacy === resolveLegacyGatewayProfileUnit(state.env.OPENCLAW_PROFILE) &&
    legacy === savedUnit
      ? { ...state.env, OPENCLAW_SYSTEMD_UNIT: undefined }
      : state.env;
  let nextState: GatewayServiceState;
  try {
    await service.start({ ...args, installedEnv });
    nextState = await readGatewayServiceState(service, { env: args.env });
  } catch (err) {
    assertServiceInspectionFallbackAllowed(err);
    const recoveryState = await readGatewayServiceState(service, { env: args.env });
    if (!recoveryState.installed) {
      return {
        outcome: "missing-install",
        state: recoveryState,
      };
    }
    throw err;
  }

  if (nextState.loadState.status === "unknown") {
    throw new Error(`Service status inspection failed after start: ${nextState.loadState.detail}`);
  }
  const runtime = nextState.runtime;
  const failedState = normalizeLowercaseStringOrEmpty(runtime?.state) === "failed";
  const newFailedExit =
    runtime?.status === "stopped" &&
    typeof runtime.lastExitStatus === "number" &&
    runtime.lastExitStatus !== 0 &&
    runtime.lastExitStatus !== state.runtime?.lastExitStatus;
  if (failedState || newFailedExit) {
    const failure = failedState ? "state failed" : `exit ${runtime?.lastExitStatus}`;
    throw new Error(`Service failed to start (${failure}). Check the service logs and retry.`);
  }

  return {
    outcome: "started",
    state: nextState,
  };
}

export function describeGatewayServiceRestart(
  serviceNoun: string,
  result: GatewayServiceRestartResult,
): {
  scheduled: boolean;
  daemonActionResult: "restarted" | "scheduled";
  message: string;
  progressMessage: string;
} {
  if (result.outcome === "scheduled") {
    return {
      scheduled: true,
      daemonActionResult: "scheduled",
      message: `restart scheduled, ${normalizeLowercaseStringOrEmpty(serviceNoun)} will restart momentarily`,
      progressMessage: `${serviceNoun} service restart scheduled.`,
    };
  }
  return {
    scheduled: false,
    daemonActionResult: "restarted",
    message: `${serviceNoun} service restarted.`,
    progressMessage: `${serviceNoun} service restarted.`,
  };
}

type SupportedGatewayServicePlatform = "darwin" | "linux" | "win32";
type ServiceKind = "gateway" | "node";

function describeUnsupportedGatewayService(kind: ServiceKind): string {
  if (process.platform === "freebsd") {
    if (kind === "node") {
      return (
        "Node service management is not supported by this CLI on FreeBSD. " +
        "Run `openclaw node run` for a foreground node host connected to your Gateway."
      );
    }
    return (
      "Gateway service management is not supported by this CLI on FreeBSD. " +
      'For a pkg install, set openclaw_user to your onboarding account and openclaw_enable="YES" in /etc/rc.conf, ' +
      "then use `service openclaw start` (or stop/restart/status) as root. " +
      "For a foreground Gateway, run `openclaw gateway run` as your onboarding account."
    );
  }
  return `Gateway service install not supported on ${process.platform}`;
}

function createUnsupportedGatewayService(kind: ServiceKind): GatewayService {
  const unsupportedReason = describeUnsupportedGatewayService(kind);
  const rejectUnsupportedGatewayService = async (): Promise<never> => {
    throw new Error(unsupportedReason);
  };
  return {
    label: "Gateway service",
    loadedText: "available",
    notLoadedText: "not installed",
    unsupportedReason,
    stage: rejectUnsupportedGatewayService,
    install: rejectUnsupportedGatewayService,
    uninstall: rejectUnsupportedGatewayService,
    start: rejectUnsupportedGatewayService,
    stop: rejectUnsupportedGatewayService,
    restart: rejectUnsupportedGatewayService,
    isLoaded: rejectUnsupportedGatewayService,
    readCommand: async () => null,
    readRuntime: async () => ({ status: "unknown", detail: unsupportedReason }),
  };
}

const GATEWAY_SERVICE_REGISTRY: Record<SupportedGatewayServicePlatform, GatewayService> = {
  darwin: {
    label: "LaunchAgent",
    loadedText: "loaded",
    notLoadedText: "not loaded",
    stage: ignoreServiceWriteResult(stageLaunchAgent),
    install: ignoreServiceWriteResult(installLaunchAgent),
    uninstall: uninstallLaunchAgent,
    start: startLaunchAgent,
    stop: stopLaunchAgent,
    restart: restartLaunchAgent,
    isLoaded: isLaunchAgentLoaded,
    isEnabled: isLaunchAgentEnabled,
    hasInstalledDefinition: hasInstalledLaunchAgentDefinition,
    readCommand: readLaunchAgentProgramArguments,
    readRuntime: readLaunchAgentRuntime,
  },
  linux: {
    label: "systemd",
    loadedText: "enabled",
    notLoadedText: "disabled",
    stage: ignoreServiceWriteResult(stageSystemdService),
    install: ignoreServiceWriteResult(installSystemdService),
    uninstall: uninstallSystemdService,
    start: startSystemdService,
    stop: stopSystemdService,
    restart: restartSystemdService,
    isLoaded: isSystemdServiceEnabled,
    isEnabled: isSystemdServiceEnabled,
    isAbsent: ({ env, timeoutMs, strictCommandAbsent }) =>
      isSystemdServiceAbsent(env ?? process.env, { timeoutMs, strictCommandAbsent }),
    hasInstalledDefinition: async ({ env, timeoutMs }) =>
      (await findInstalledSystemdGatewayScope(env ?? process.env, { timeoutMs })) !== null,
    readDefinitionMutationCapability: ({
      env,
      environment,
      timeoutMs,
      requireLoaded,
      systemdReadBinding,
      systemdReadTarget,
    }) =>
      readSystemdDefinitionMutationCapability(env ?? process.env, {
        environment,
        timeoutMs,
        ...(systemdReadBinding ? { systemdReadBinding } : {}),
        ...(systemdReadTarget ? { systemdReadTarget } : {}),
        ...(requireLoaded ? { requireLoaded: true } : {}),
      }),
    readCommand: readSystemdServiceExecStart,
    readRuntime: readSystemdServiceRuntime,
  },
  win32: {
    label: "Scheduled Task",
    loadedText: "registered",
    notLoadedText: "missing",
    stage: ignoreServiceWriteResult(stageScheduledTask),
    install: ignoreServiceWriteResult(installScheduledTask),
    uninstall: uninstallScheduledTask,
    start: startScheduledTask,
    stop: stopScheduledTask,
    restart: restartScheduledTask,
    isLoaded: isScheduledTaskInstalled,
    isEnabled: isScheduledTaskEnabled,
    hasInstalledDefinition: (args) => isScheduledTaskInstalled({ ...args, requireEffective: true }),
    readCommand: readScheduledTaskCommand,
    readRuntime: readScheduledTaskRuntime,
  },
};

function guardGatewayServiceMutation<
  TArgs extends {
    env?: GatewayServiceEnv;
    installedEnv?: GatewayServiceEnv;
    definitionTransaction?: GatewayServiceInstallArgs["definitionTransaction"];
    updateUserUnit?: SystemdUserUnitIdentity;
    assertCurrent?: () => void;
    beforeMutation?: () => void | Promise<void>;
  },
  TResult,
>(
  kind: ServiceKind,
  action: string,
  prepareRuntimePins: boolean,
  mutate: (args: TArgs) => Promise<TResult>,
  readCommand?: GatewayService["readCommand"],
  readRuntimePinRevision?: (env: GatewayServiceEnv) => string,
): (args: TArgs) => Promise<TResult> {
  return async (args) => {
    if (kind === "gateway") {
      const unit = args.definitionTransaction?.systemdUserUnit ?? args.updateUserUnit;
      assertGatewayServiceMutationAllowed(action, process.env, undefined, unit);
      if (args.env && args.env !== process.env) {
        assertGatewayServiceMutationAllowed(action, args.env, undefined, unit);
      }
      if (args.installedEnv) {
        assertGatewayServiceMutationAllowed(action, args.installedEnv, undefined, unit);
      }
    }
    const assertCaller = args.assertCurrent;
    return await withGatewayServiceOperationLock(args.env ?? process.env, async (assertNative) => {
      await assertFutureConfigActionAllowed(action);
      if (prepareRuntimePins) {
        await withDaemonRuntimePinMigration(args.env ?? process.env, () => undefined);
      }
      return await withGatewayServiceUpdateAuthority(
        assertCaller,
        async (assertCurrent) => {
          await args.beforeMutation?.();
          assertCurrent();
          const result = readCommand
            ? await captureGatewayServiceRebind(
                () =>
                  readCommand(args.env ?? process.env, {
                    requireEffective: true,
                    ...(readCommand === readScheduledTaskCommand ? { requireLoaded: true } : {}),
                  }),
                assertCurrent,
                (preserveAutoStart) =>
                  mutate({
                    ...args,
                    assertCurrent,
                    ...(preserveAutoStart ? { preserveAutoStart: true } : {}),
                  }),
                readRuntimePinRevision
                  ? () => readRuntimePinRevision(args.env ?? process.env)
                  : undefined,
              )
            : await mutate({ ...args, assertCurrent });
          assertCurrent();
          return result;
        },
        {
          updateOwned: false,
          assertRecoveryCurrent: assertNative,
          nativeCommand: getGatewayServiceUpdateNativeCommand(),
        },
      );
    });
  };
}

export async function restoreAppGatewayLauncher(
  env: GatewayServiceEnv,
  options?: { serviceRuntime?: string; stdout?: GatewayServiceInstallArgs["stdout"] },
): Promise<boolean> {
  const repair =
    process.platform === "darwin" && (await prepareAppLauncherRepair(env, options?.serviceRuntime));
  if (!repair) {
    return false;
  }
  await guardGatewayServiceMutation("gateway", "restore the Gateway launcher", true, () =>
    repair(options?.stdout),
  )({ env });
  return true;
}

export function stageGatewayBunLaunchAgent(args: Parameters<typeof stageLaunchAgentBunRuntime>[0]) {
  const { env, runtimePath } = args;
  if (runtimePath === path.join(resolveGatewayStateDir(env), "runtime", "service", "bun")) {
    return restoreAppGatewayLauncher(env, { serviceRuntime: runtimePath });
  }
  return stageBunLaunchAgent(args);
}

const stageBunLaunchAgent = guardGatewayServiceMutation(
  "gateway",
  "refresh the Gateway runtime",
  true,
  stageLaunchAgentBunRuntime,
);

function withGatewayServiceMutationGuards(
  service: GatewayService,
  kind: ServiceKind,
): GatewayService {
  const write = (
    action: string,
    mutate: GatewayService["install"],
    readCommand?: GatewayService["readCommand"],
  ) =>
    guardGatewayServiceMutation(
      kind,
      action,
      true,
      async (args: GatewayServiceInstallArgs) => {
        const scope = { kind, env: { ...args.env } };
        const update = args.runtimePinUpdate ?? {
          expected: readDaemonRuntimePinForInstall(scope, null, true),
        };
        if (!args.runtimePinUpdate && update.expected.stored) {
          throw new Error(
            "This service has explicit runtime intent. Reinstall with --runtime-path to preserve the pin or --runtime to choose a new runtime before rewriting it.",
          );
        }
        assertDaemonRuntimePinCurrent(scope, update.expected);
        const checkDefinition = Boolean(
          update.pin ||
          update.expected.stored ||
          update.requireDefinitionMatch ||
          update.requireRunning,
        );
        if (checkDefinition) {
          const current = update.requireRunning
            ? await readGatewayServiceState(service, {
                env: args.env,
                requireEffective: true,
                requireLoadedCommand: true,
              })
            : undefined;
          const previous = current ? current.command : await service.readCommand(args.env);
          args.assertCurrent?.();
          assertDaemonRuntimePinPlan(update.expected, previous);
          assertDaemonRuntimePinCurrent(scope, update.expected);
          if (
            current &&
            (current.loadState.status !== "loaded" || !current.running || current.inspectionReason)
          ) {
            throw new Error(
              "The Gateway is paused or its running state could not be verified. Start it before choosing Use bundled runtime.",
            );
          }
        }
        await mutate(args);
        if (checkDefinition) {
          const command = await service.readCommand(args.env);
          args.assertCurrent?.();
          assertDaemonRuntimePinDefinition(
            { programArguments: args.programArguments, workingDirectory: args.workingDirectory },
            command,
          );
          commitDaemonRuntimePin(scope, update, command);
        } else {
          assertDaemonRuntimePinCurrent(scope, update.expected);
        }
      },
      readCommand,
      (env) => readDaemonRuntimePinForInstall({ kind, env }, null, true).revision,
    );
  return {
    ...service,
    stage: write(`rewrite the ${kind} service`, service.stage),
    install: write(`install or rewrite the ${kind} service`, service.install, service.readCommand),
    uninstall: guardGatewayServiceMutation(
      kind,
      `uninstall the ${kind} service`,
      true,
      async (args: GatewayServiceManageArgs & { assertCurrent?: () => void }) => {
        const scope = { kind, env: { ...args.env } };
        const expected = readDaemonRuntimePinForInstall(scope, null, true);
        const result =
          process.platform === "darwin"
            ? await uninstallLaunchAgent(args, kind)
            : await service.uninstall(args);
        if (!expected.stored) {
          return result;
        }
        const command = await service.readCommand(args.env);
        args.assertCurrent?.();
        if (command) {
          throw new Error("Service definition remains after uninstall; runtime pin retained.");
        }
        commitDaemonRuntimePin(scope, { expected }, null);
        return result;
      },
    ),
    start: guardGatewayServiceMutation(kind, `start the ${kind} service`, false, service.start),
    stop: guardGatewayServiceMutation(kind, `stop the ${kind} service`, false, async (args) => {
      const stalled = kind === "gateway" ? await captureStalledGatewayStartup(args.env) : undefined;
      await service.stop(args);
      if (stalled) {
        await stopStalledGatewayStartup(stalled, args.assertCurrent);
      }
    }),
    restart: guardGatewayServiceMutation(
      kind,
      `restart the ${kind} service`,
      false,
      async (args) => {
        if (kind === "gateway" && args.preserveDefinition) {
          await recoverForegroundGatewayForService(service, args);
        }
        await args.prepareRestart?.();
        args.assertCurrent?.();
        return await service.restart(args);
      },
    ),
  };
}

function isSupportedGatewayServicePlatform(
  platform: NodeJS.Platform,
): platform is SupportedGatewayServicePlatform {
  return Object.hasOwn(GATEWAY_SERVICE_REGISTRY, platform);
}

export function resolveGatewayService(kind: ServiceKind = "gateway"): GatewayService {
  if (isSupportedGatewayServicePlatform(process.platform)) {
    return withGatewayServiceMutationGuards(GATEWAY_SERVICE_REGISTRY[process.platform], kind);
  }
  return createUnsupportedGatewayService(kind);
}
