// Gateway service lifecycle runners, including unmanaged-process fallbacks and restart health checks.
import path from "node:path";
import { theme } from "../../../packages/terminal-core/src/theme.js";
import { resolveGatewayStartupTiming } from "../../commands/gateway-startup-timing.js";
import { resolveGatewayServiceProbeHosts } from "../../daemon/gateway-service-probe-hosts.js";
import { stopStalledGatewayStartup } from "../../daemon/schtasks-process.js";
import { mergeGatewayServiceEnv } from "../../daemon/service-env-merge.js";
import {
  resolveServiceEntrypointIndex,
  summarizeGatewayServiceLayout,
} from "../../daemon/service-layout.js";
import { hasGatewayServiceLauncherOverride } from "../../daemon/service-types.js";
import {
  assertGatewayServiceUpdateCurrent,
  assertGatewayServiceFallbackAllowed,
} from "../../daemon/service-update-authority.js";
import { resolveGatewayService, type GatewayService } from "../../daemon/service.js";
import {
  findInstalledSystemdGatewayScope,
  restartSystemdService,
  stopSystemdService,
} from "../../daemon/systemd.js";
import { isImplicitLocalGatewayTarget } from "../../gateway/call.js";
import {
  type GatewayLockIdentity,
  readActiveGatewayLockIdentity,
  readActiveGatewayLockPort,
} from "../../infra/gateway-lock.js";
import { readGatewayOwnerLease } from "../../infra/gateway-owner-lease.js";
import {
  findVerifiedGatewayListenerPidsOnPortSync,
  formatGatewayPidList,
  signalVerifiedGatewayPidSync,
} from "../../infra/gateway-processes.js";
import { captureStalledGatewayStartup } from "../../infra/gateway-startup-owner.js";
import {
  isGatewayExternallySupervised,
  resolveGatewayServiceMutationError,
} from "../../infra/gateway-supervision.js";
import { probePortUsage } from "../../infra/ports-probe.js";
import type { GatewayRestartIntent } from "../../infra/restart-intent.js";
import { readBuiltGatewayBuildId } from "../../infra/update-git-runtime.js";
import { ignoreNonCleanupCommandError } from "../../process/exec-result.js";
import { withCommandProcessScope } from "../../process/exec-spawn.js";
import { defaultRuntime } from "../../runtime.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { createNullWriter } from "../../shared/null-writer.js";
import { releaseOpenClawStateDatabaseCustody } from "../../state/openclaw-state-db-cache.js";
import {
  type GatewayReleaseChoice,
  tryAdoptInstalledPackageForGateway,
  waitForReleaseUpdateFailure,
} from "../../update/cli.js";
import { readTrial, resolvePrefix } from "../../update/store.js";
import { formatCliCommand } from "../command-format.js";
import {
  isTerminalInteractive,
  NON_INTERACTIVE_GATEWAY_STOP_MESSAGE,
} from "../terminal-interactivity.js";
import { recoverInstalledLaunchAgent } from "./launchd-recovery.js";
import {
  appendGatewayLifecycleAudit,
  createGatewayLifecycleMutationAudit,
} from "./lifecycle-audit.js";
import {
  createGatewayLifecycleContext,
  type GatewayLifecycleContext,
  resolveGatewayConfigPorts,
  resolveGatewayLifecycleContext,
} from "./lifecycle-context.js";
import {
  runServiceRestart,
  runServiceStart,
  runServiceStop,
  runServiceUninstall,
} from "./lifecycle-core.js";
import {
  assertNativeRestartFlags,
  runSafeGatewayRestart,
  resolveGatewayRestartIntentOptions,
} from "./lifecycle-safe-restart.js";
import {
  postRestartHealthAttempts,
  resolveRestartListenerHealthWait,
  runExternalSupervisorRestart,
  signalGatewayRestart,
} from "./lifecycle-unmanaged.js";
import { createDaemonActionContext } from "./response.js";
import { createGatewayRestartDeadline } from "./restart-health-deadline.js";
import {
  DEFAULT_RESTART_HEALTH_DELAY_MS,
  formatGatewayRestartFailure,
  renderGatewayPortHealthDiagnostics,
  renderRestartDiagnostics,
  terminateStaleGatewayPids,
  waitForGatewayHttpReadiness,
  waitForGatewayHealthyListener,
  waitForGatewayHealthyRestart,
} from "./restart-health.js";
import {
  assertGatewayServiceActionAllowed,
  renderGatewayServiceStartHints,
  renderGatewayServiceStopHints,
  renderGatewayServiceUninstallHints,
} from "./shared.js";
import { repairLoadedGatewayServiceForStart } from "./start-repair.js";
import type { DaemonLifecycleOptions } from "./types.js";

async function handleSystemScopeSystemdGateway(
  action: "stop",
): Promise<{ result: "stopped"; message: string } | null>;
async function handleSystemScopeSystemdGateway(
  action: "restart",
): Promise<{ result: "restarted"; message: string } | null>;
async function handleSystemScopeSystemdGateway(
  action: "stop" | "restart",
): Promise<{ result: "stopped" | "restarted"; message: string } | null> {
  if (process.platform !== "linux") {
    return null;
  }
  const installed = await findInstalledSystemdGatewayScope(process.env).catch(() => null);
  if (installed?.scope !== "system") {
    return null;
  }
  const stdout = createNullWriter();
  const runAction = action === "stop" ? stopSystemdService : restartSystemdService;
  await runAction({
    stdout,
    env: process.env,
    onMutation: createGatewayLifecycleMutationAudit({ action }),
  });
  const result = action === "stop" ? "stopped" : "restarted";
  return {
    result,
    message: `Gateway ${result} via system-scope systemd unit ${installed.unitName}.`,
  };
}

async function stopGatewayWithoutServiceManager(
  port: number,
  lockOwnerPid: number | undefined,
  serviceContext?: Parameters<typeof resolveGatewayServiceProbeHosts>[0],
) {
  const managed = await handleSystemScopeSystemdGateway("stop");
  if (managed) {
    return managed;
  }
  const env = mergeGatewayServiceEnv(
    serviceContext?.env ?? process.env,
    serviceContext?.command ?? null,
  );
  const stalled = await captureStalledGatewayStartup(env);
  if (stalled) {
    await stopStalledGatewayStartup(stalled, assertGatewayServiceUpdateCurrent);
    appendGatewayLifecycleAudit({
      action: "stop",
      source: "cli",
      mode: "sigterm",
      pid: stalled.pid,
      env,
    });
    return {
      result: "stopped" as const,
      message: `Stopped stalled Gateway startup pid ${stalled.pid}.`,
    };
  }
  const listenerPids = findVerifiedGatewayListenerPidsOnPortSync(port, { env });
  // Listener discovery needs lsof, which minimal containers omit. The gateway
  // lock already names the verified owner of this port, so signal it instead of
  // reporting the gateway as not running while it keeps serving.
  const pids = listenerPids.length > 0 ? listenerPids : lockOwnerPid ? [lockOwnerPid] : [];
  if (pids.length === 0) {
    const probeHosts = await resolveGatewayServiceProbeHosts(serviceContext ?? {});
    const portUsage = await probePortUsage(port, probeHosts);
    if (portUsage !== "free") {
      throw new Error(
        portUsage === "busy"
          ? `Port ${port} is in use but the owning process could not be identified.`
          : `Could not determine whether port ${port} is still in use, so the gateway cannot be confirmed stopped.`,
      );
    }
    return null;
  }
  for (const pid of pids) {
    signalVerifiedGatewayPidSync(pid, "SIGTERM", { env, port });
    appendGatewayLifecycleAudit({
      action: "stop",
      source: "cli",
      mode: "sigterm",
      pid,
    });
  }
  return {
    result: "stopped" as const,
    message: `Gateway stop signal sent to unmanaged process${pids.length === 1 ? "" : "es"} on port ${port}: ${formatGatewayPidList(pids)}.`,
  };
}

async function restartUnmanaged(port: number, intent?: GatewayRestartIntent, allowSystem = true) {
  const managed = allowSystem ? await handleSystemScopeSystemdGateway("restart") : null;
  if (managed) {
    return managed;
  }
  return await signalGatewayRestart(port, {
    restartIntent: intent,
    enforceRestartConfig: true,
    processLabel: "unmanaged",
    auditSource: "cli",
  });
}

function isGatewaySignalRestartResult(
  result: Awaited<ReturnType<typeof restartUnmanaged>>,
): result is NonNullable<Awaited<ReturnType<typeof signalGatewayRestart>>> {
  return result !== null && "pid" in result && typeof result.pid === "number";
}

/** Uninstall the managed Gateway service after stopping it. */
export async function runDaemonUninstall(opts: DaemonLifecycleOptions = {}) {
  assertGatewayServiceActionAllowed("uninstall", "uninstall the gateway service");
  return await runServiceUninstall({
    serviceNoun: "Gateway",
    service: resolveGatewayService(),
    renderFailureHints: renderGatewayServiceUninstallHints,
    opts,
    stopBeforeUninstall: true,
    assertNotLoadedAfterUninstall: true,
  });
}

async function tryAdoptManagedGatewayPackage(
  service: GatewayService,
  action: "start" | "restart",
  json: boolean,
): Promise<GatewayReleaseChoice | false | undefined> {
  const command = await service
    .readCommand(process.env, { requireEffective: true })
    .catch(ignoreNonCleanupCommandError);
  if (!command || hasGatewayServiceLauncherOverride(command)) {
    return undefined;
  }
  const entry = resolveServiceEntrypointIndex(command.programArguments);
  if (
    entry === undefined ||
    !path.isAbsolute(command.programArguments[entry]!) ||
    path.resolve(command.programArguments[entry]!) !==
      path.join(resolvePrefix(), "openclaw-launcher.mjs") ||
    !(await isImplicitLocalGatewayTarget({}))
  ) {
    return undefined;
  }
  assertGatewayServiceActionAllowed(action, `${action} the gateway`);
  return await tryAdoptInstalledPackageForGateway({ json, action });
}

async function reportGatewayRelease(
  choice: GatewayReleaseChoice | undefined,
  { command, config }: GatewayLifecycleContext,
): Promise<GatewayReleaseChoice | undefined> {
  if (choice || !command || !config || hasGatewayServiceLauncherOverride(command)) {
    return choice;
  }
  if (!(await isImplicitLocalGatewayTarget({ config }).catch(ignoreNonCleanupCommandError))) {
    return undefined;
  }
  const layout = await summarizeGatewayServiceLayout(command).catch(ignoreNonCleanupCommandError);
  return layout?.packageRootReal
    ? { reason: "selected", buildId: await readBuiltGatewayBuildId(layout.packageRootReal) }
    : undefined;
}

/** Start the managed Gateway service, repairing stale service definitions when possible. */
export async function runDaemonStart(opts: DaemonLifecycleOptions = {}) {
  assertGatewayServiceActionAllowed("start", "start the gateway");
  const service = resolveGatewayService();
  const gatewayRelease = await tryAdoptManagedGatewayPackage(service, "start", Boolean(opts.json));
  if (gatewayRelease === false) {
    return false;
  }
  let selectedRelease = gatewayRelease;
  const expectedPort = (await resolveGatewayConfigPorts()).explicit;
  let context = await resolveGatewayLifecycleContext(service);
  const beforeServiceMutation = () => {
    assertGatewayServiceActionAllowed("start", "start the gateway");
    return releaseOpenClawStateDatabaseCustody();
  };
  await beforeServiceMutation();
  return await runServiceStart({
    getGatewayRelease: opts.json ? () => reportGatewayRelease(selectedRelease, context) : undefined,
    serviceNoun: "Gateway",
    service,
    beforeServiceMutation,
    renderStartHints: renderGatewayServiceStartHints,
    onNotLoaded:
      process.platform === "darwin"
        ? async () => {
            const recovered = await recoverInstalledLaunchAgent({ result: "started" });
            if (recovered) {
              appendGatewayLifecycleAudit({
                action: "start",
                source: "cli",
                mode: "launchd-bootstrap",
              });
            }
            return recovered;
          }
        : undefined,
    repairLoadedService: async ({ json, stdout, warn, state, issues }) => {
      const result = await repairLoadedGatewayServiceForStart({
        service,
        json,
        stdout,
        warn,
        state,
        issues,
        beforeServiceMutation,
      });
      if (result) {
        context = createGatewayLifecycleContext(service, result.lifecycle);
      }
      return result;
    },
    postStartCheck: async ({ fail, warnings, runningPid }) => {
      const { deadlineMs } = resolveGatewayStartupTiming();
      const { port } = context;
      const deadlineAt = performance.now() + deadlineMs;
      const attempts = Math.ceil(deadlineMs / DEFAULT_RESTART_HEALTH_DELAY_MS);
      const healthDeadline = createGatewayRestartDeadline({
        timeoutMs: deadlineMs,
        signal: getAsyncWorkSignal(),
      });
      const healthCheck = withCommandProcessScope(
        () =>
          waitForGatewayHealthyRestart({
            service: context.probeService,
            port,
            attempts,
            delayMs: DEFAULT_RESTART_HEALTH_DELAY_MS,
            timeoutMs: deadlineMs,
            deadline: healthDeadline,
            deadlineOutcome: "snapshot",
            watchReplacedPid: runningPid,
            requireOwnedListener: Boolean(runningPid),
            requireRunningService: Boolean(runningPid),
            env: context.env,
            config: context.config ?? {},
            supervisorKeepsAlive: process.platform === "darwin",
            signal: getAsyncWorkSignal(),
          }),
        healthDeadline.signal,
      ).finally(() => healthDeadline.dispose());
      // The old process can serve HTTP until it exits. Check HTTP on the selected generation.
      if (runningPid) {
        const observed = await healthCheck;
        if (
          observed.waitOutcome === "stopped-free" &&
          observed.staleConnection === "installation-replaced"
        ) {
          return { exitedPort: port };
        }
      }
      const [health, readiness] = await Promise.all([
        healthCheck,
        waitForGatewayHttpReadiness({
          config: context.config,
          port,
          attempts,
          deadlineAt,
          delayMs: DEFAULT_RESTART_HEALTH_DELAY_MS,
          signal: getAsyncWorkSignal(),
        }),
      ]);
      if (health.healthy && readiness.healthz === 200 && readiness.readyz === 200) {
        if (health.operatorScopeWarning) {
          warnings.push(health.operatorScopeWarning);
        }
        if (gatewayRelease?.runId) {
          const trial = await readTrial();
          if (trial?.phase === "pending") {
            const hint = `OpenClaw ${trial.version} is prepared. Run: openclaw gateway restart`;
            warnings.push(hint);
            if (opts.json) {
              selectedRelease = {
                reason: "selected",
                buildId: await readBuiltGatewayBuildId(path.join(resolvePrefix(), "openclaw")),
                hint,
              };
            }
            return { pid: health.runtime?.pid };
          }
          const failure = await waitForReleaseUpdateFailure();
          if (failure) {
            return fail(failure);
          }
        }
        return { pid: health.runtime?.pid };
      }
      warnings.push(...renderRestartDiagnostics(health));
      warnings.push(
        `Gateway HTTP readiness: /healthz=${readiness.healthz ?? "unreachable"}; ` +
          `/readyz=${readiness.readyz ?? "unreachable"}.`,
      );
      if (health.waitOutcome === "still-starting") {
        return fail(
          formatGatewayRestartFailure({
            health,
            port,
            defaultTimeoutSeconds: Math.round(deadlineMs / 1000),
          }).failMessage,
          [formatCliCommand("openclaw gateway status --deep")],
          "still-starting",
        );
      }
      // Health can fail well before the deadline; only a spent deadline is a timeout.
      const timedOut = health.healthy || health.waitOutcome === "timeout";
      return fail(
        timedOut
          ? `Gateway start timed out after ${Math.round(deadlineMs / 1000)}s waiting for /healthz and /readyz.`
          : formatGatewayRestartFailure({
              health,
              port,
              defaultTimeoutSeconds: Math.round(deadlineMs / 1000),
              action: "start",
            }).failMessage,
        [formatCliCommand("openclaw gateway status --deep"), formatCliCommand("openclaw doctor")],
      );
    },
    expectedPort,
    opts,
  });
}

/** Stop the managed Gateway service or verified unmanaged listener fallback. */
export async function runDaemonStop(opts: DaemonLifecycleOptions = {}) {
  if (!isTerminalInteractive() && !opts.force) {
    const { fail } = createDaemonActionContext({ action: "stop", json: Boolean(opts.json) });
    fail(NON_INTERACTIVE_GATEWAY_STOP_MESSAGE);
    return;
  }
  assertGatewayServiceUpdateCurrent();
  assertGatewayServiceActionAllowed("stop", "stop the gateway");
  const service = resolveGatewayService();
  return await runServiceStop({
    serviceNoun: "Gateway",
    service,
    renderFailureHints: renderGatewayServiceStopHints,
    opts,
    stopWhenNotLoaded: process.platform === "darwin" && Boolean(opts.disable),
    onNotLoaded: async ({ stdout }) => {
      if (process.platform === "linux") {
        const runtime = await service.readRuntime(process.env).catch(ignoreNonCleanupCommandError);
        if (runtime?.status === "running") {
          // systemd can run a disabled unit with Restart=always. Stop it through
          // systemctl so a process-level SIGTERM cannot trigger a respawn.
          await service.stop({
            env: process.env,
            stdout,
            onMutation: createGatewayLifecycleMutationAudit({ action: "stop" }),
          });
          return { result: "stopped" };
        }
      }
      assertGatewayServiceFallbackAllowed("unmanaged stop");
      // An unmanaged run loop keeps its lock port across config edits, so use it
      // for discovery the way restart already does; otherwise a valid port
      // override makes the running gateway look like it is already stopped.
      const lock = await readActiveGatewayLockIdentity().catch(() => undefined);
      const ctx = lock
        ? null
        : await resolveGatewayLifecycleContext(service).catch(ignoreNonCleanupCommandError);
      const port = lock?.port ?? ctx?.port ?? (await resolveGatewayConfigPorts()).fallback;
      return await stopGatewayWithoutServiceManager(port, lock?.pid, ctx ?? undefined);
    },
  });
}

/** Restart the Gateway service or a verified unmanaged listener, then prove health. */
export async function runDaemonRestart(opts: DaemonLifecycleOptions = {}): Promise<boolean> {
  let preserveDefinition = Boolean(opts.preserveDefinition);
  if (preserveDefinition) {
    assertGatewayServiceActionAllowed("restart", "restart the gateway");
  }
  assertNativeRestartFlags(opts);
  if (isGatewayExternallySupervised()) {
    assertGatewayServiceFallbackAllowed("external-supervisor restart");
    return await runExternalSupervisorRestart(opts);
  }
  if (opts.safe) {
    assertGatewayServiceFallbackAllowed("safe RPC restart");
    return await runSafeGatewayRestart(opts);
  }
  const jsonOutput = Boolean(opts.json);
  const service = resolveGatewayService();
  let restartedWithoutServiceManager = false;
  let unmanagedPreviousLockIdentity: GatewayLockIdentity | undefined;
  const restartIntent = resolveGatewayRestartIntentOptions(opts);
  const configPorts = await resolveGatewayConfigPorts();
  let callerConfig = configPorts.config;
  const { explicit: configuredPort } = configPorts;
  let restartContext = await resolveGatewayLifecycleContext(service, preserveDefinition);
  const gatewayRelease = await tryAdoptManagedGatewayPackage(service, "restart", jsonOutput);
  if (gatewayRelease === false) {
    return false;
  }
  // An unmanaged run loop keeps its lock port across in-process restarts, even
  // when config changes underneath it. Use that port for both the signal and
  // health proof or a valid CLI/env override looks like a failed restart.
  let unmanagedPort =
    (await readActiveGatewayLockPort().catch(() => undefined)) ??
    configuredPort ??
    restartContext.port;
  const restartHealthAttempts = postRestartHealthAttempts();
  const restartWaitMs = restartHealthAttempts * DEFAULT_RESTART_HEALTH_DELAY_MS;
  const restartWaitSeconds = Math.round(restartWaitMs / 1000);
  let unmanagedRestartWait: ReturnType<typeof resolveRestartListenerHealthWait> | undefined;
  const beforeServiceMutation = () => {
    assertGatewayServiceActionAllowed("restart", "restart the gateway");
    return releaseOpenClawStateDatabaseCustody();
  };

  return runServiceRestart({
    getGatewayRelease: jsonOutput
      ? async (outcome) => {
          if (restartedWithoutServiceManager) {
            return undefined;
          }
          return outcome === "scheduled"
            ? gatewayRelease
            : await reportGatewayRelease(gatewayRelease, restartContext);
        }
      : undefined,
    serviceNoun: "Gateway",
    service,
    renderStartHints: renderGatewayServiceStartHints,
    opts: {
      ...opts,
      ...(restartIntent ? { restartIntent } : {}),
    },
    readDriftContext: () => ({ config: callerConfig ?? {}, command: restartContext.command }),
    expectedPort: configuredPort,
    beforeServiceMutation,
    restartOwnedProcess: preserveDefinition
      ? undefined
      : async () => {
          const owner =
            process.env.OPENCLAW_UPDATE_IN_PROGRESS === "1"
              ? await (
                  await import("./service-start-maintenance.js")
                ).readServiceStartupState(readGatewayOwnerLease, "repair")
              : readGatewayOwnerLease();
          if (!owner || owner.state === "dead" || owner.mode !== "foreground") {
            return null;
          }
          assertGatewayServiceFallbackAllowed("foreground owner restart");
          if (owner.state !== "live") {
            throw new Error(
              `Cannot verify foreground Gateway owner pid ${owner.pid} on ${owner.host}`,
            );
          }
          unmanagedPort = owner.port;
          const ready = await waitForGatewayHealthyListener({
            port: owner.port,
            env: process.env,
            attempts: restartHealthAttempts,
            delayMs: DEFAULT_RESTART_HEALTH_DELAY_MS,
            signal: getAsyncWorkSignal(),
          });
          if (!ready.healthy) {
            throw new Error(
              `Foreground Gateway owner pid ${owner.pid} is still starting or unhealthy on port ${owner.port}; it was left running`,
            );
          }
          const handled = await signalGatewayRestart(owner.port, {
            restartIntent,
            enforceRestartConfig: true,
            processLabel: "foreground",
            auditSource: "cli",
            ownerLease: owner,
            env: process.env,
          });
          if (!handled) {
            throw new Error(
              `Foreground Gateway owner pid ${owner.pid} no longer listens on port ${owner.port}`,
            );
          }
          restartedWithoutServiceManager = true;
          unmanagedPreviousLockIdentity = handled.previousLockIdentity;
          unmanagedRestartWait = resolveRestartListenerHealthWait(restartIntent);
          return handled;
        },
    repairLoadedService: preserveDefinition
      ? undefined
      : async ({ json, stdout, warn, state, issues }) => {
          const result = await repairLoadedGatewayServiceForStart({
            action: "restart",
            service,
            json,
            stdout,
            warn,
            state,
            issues,
            beforeServiceMutation,
          });
          // Repair publishes its replacement definition and auth before native activation.
          if (result) {
            restartContext = createGatewayLifecycleContext(service, result.lifecycle);
            callerConfig = result.lifecycle.config;
          }
          return result;
        },
    onNotLoaded: async () => {
      assertGatewayServiceFallbackAllowed("unmanaged restart");
      if (preserveDefinition) {
        return null;
      }
      const mutationError = resolveGatewayServiceMutationError("restart the gateway");
      if (process.platform === "darwin" && !mutationError) {
        const recovered = await recoverInstalledLaunchAgent({ result: "restarted" });
        if (recovered) {
          appendGatewayLifecycleAudit({
            action: "restart",
            source: "cli",
            mode: "launchd-bootstrap",
          });
          return recovered;
        }
      }
      const handled = await restartUnmanaged(unmanagedPort, restartIntent, !mutationError);
      if (handled) {
        restartedWithoutServiceManager = true;
        if (isGatewaySignalRestartResult(handled) && handled.previousLockIdentity) {
          unmanagedPreviousLockIdentity = handled.previousLockIdentity;
          unmanagedRestartWait = resolveRestartListenerHealthWait(restartIntent);
        }
        return handled;
      }
      if (mutationError) {
        throw mutationError;
      }
      return null;
    },
    postRestartCheck: async ({
      warnings,
      fail,
      stdout,
      warn,
      activationAccepted: accepted,
      preserveDefinition: preserved,
    }) => {
      if (preserved) {
        preserveDefinition = true;
      }
      let activationAccepted = accepted;
      const reportHealthFailure = (statusLines: string[], diagnostics: string[]) => {
        if (jsonOutput) {
          warnings.push(...statusLines, ...diagnostics);
          return;
        }
        for (const line of statusLines) {
          defaultRuntime.log(theme.warn(line));
        }
        for (const line of diagnostics) {
          defaultRuntime.log(theme.muted(line));
        }
      };
      if (restartedWithoutServiceManager) {
        // Unmanaged restarts have no service-manager state to watch; prove
        // listener health and replacement of the previous lock owner.
        const health = await waitForGatewayHealthyListener({
          port: unmanagedPort,
          env: process.env,
          attempts: unmanagedRestartWait?.attempts ?? restartHealthAttempts,
          delayMs: DEFAULT_RESTART_HEALTH_DELAY_MS,
          signal: getAsyncWorkSignal(),
          ...(unmanagedPreviousLockIdentity
            ? {
                previousLockIdentity: unmanagedPreviousLockIdentity,
                waitIndefinitelyForPreviousOwner:
                  unmanagedRestartWait?.waitIndefinitelyForPreviousOwner ?? false,
              }
            : {}),
        });
        if (health.healthy) {
          return undefined;
        }

        const diagnostics = renderGatewayPortHealthDiagnostics(health);
        const waitSeconds = unmanagedRestartWait?.timeoutSeconds ?? restartWaitSeconds;
        const timeoutLine = `Timed out after ${waitSeconds}s waiting for gateway port ${unmanagedPort} to become healthy.`;
        reportHealthFailure([timeoutLine], diagnostics);

        fail(
          `Gateway restart timed out after ${waitSeconds}s waiting for health checks.`,
          [formatCliCommand("openclaw gateway status --deep"), formatCliCommand("openclaw doctor")],
          activationAccepted ? "restart-health-failed" : undefined,
        );
        throw new Error("unreachable after gateway restart health failure");
      }

      if (gatewayRelease?.runId) {
        const failure = await waitForReleaseUpdateFailure();
        if (failure) {
          fail(failure);
        }
        return { outcome: "completed" };
      }
      const waitForHealthy = async () =>
        await waitForGatewayHealthyRestart({
          service: restartContext.probeService,
          port: restartContext.port,
          attempts: restartHealthAttempts,
          delayMs: DEFAULT_RESTART_HEALTH_DELAY_MS,
          ...(process.platform === "win32" ? { timeoutMs: restartWaitMs } : {}),
          env: restartContext.env,
          config: restartContext.config ?? {},
          probeHosts: await resolveGatewayServiceProbeHosts(restartContext),
          requireOwnedListener: restartContext.env.OPENCLAW_UPDATE_IN_PROGRESS !== "1",
          supervisorKeepsAlive: process.platform === "darwin",
          signal: getAsyncWorkSignal(),
        });
      let health = await waitForHealthy();

      if (!health.healthy && health.staleGatewayPids.length > 0) {
        // On Windows service restarts can leave stale listeners behind; kill verified stale
        // Gateway pids once, restart again, then re-run the same health proof.
        const staleMsg = `Found stale gateway process(es): ${health.staleGatewayPids.join(", ")}.`;
        warnings.push(staleMsg);
        if (!jsonOutput) {
          defaultRuntime.log(theme.warn(staleMsg));
          defaultRuntime.log(theme.muted("Stopping stale process(es) and retrying restart..."));
        }

        const terminated = await terminateStaleGatewayPids(health.staleGatewayPids, {
          env: restartContext.env,
          assertCurrent: assertGatewayServiceUpdateCurrent,
        });
        const currentOwner = readGatewayOwnerLease({ env: restartContext.env });
        if (terminated.length > 0 && (!currentOwner || currentOwner.state === "dead")) {
          const retryRestart = await service.restart({
            preserveDefinition,
            env: process.env,
            stdout,
            warn,
            beforeMutation: beforeServiceMutation,
            onMutation: createGatewayLifecycleMutationAudit({ action: "restart" }),
          });
          if (retryRestart.outcome === "scheduled") {
            return retryRestart;
          }
          activationAccepted = true;
        }
        health = await waitForHealthy();
      }

      if (health.healthy) {
        if (health.operatorScopeWarning) {
          warnings.push(health.operatorScopeWarning);
        }
        return { outcome: "completed", readiness: health };
      }

      const diagnostics = renderRestartDiagnostics(health);
      const failure = formatGatewayRestartFailure({
        health,
        port: restartContext.port,
        defaultTimeoutSeconds: restartWaitSeconds,
      });
      const runningNoPortLine =
        health.waitOutcome !== "still-starting" &&
        health.runtime.status === "running" &&
        health.portUsage.status === "free"
          ? `Gateway process is running but port ${restartContext.port} is still free (startup hang/crash loop or very slow VM startup).`
          : null;
      reportHealthFailure(
        [failure.statusLine, ...(runningNoPortLine ? [runningNoPortLine] : [])],
        diagnostics,
      );

      fail(
        failure.failMessage,
        [formatCliCommand("openclaw gateway status --deep"), formatCliCommand("openclaw doctor")],
        health.waitOutcome === "still-starting"
          ? // Published updater parents recognize this envelope and continue readiness verification.
            restartContext.env.OPENCLAW_UPDATE_IN_PROGRESS === "1"
            ? "restart-health-failed"
            : "still-starting"
          : activationAccepted
            ? "restart-health-failed"
            : undefined,
      );
      throw new Error("unreachable after gateway restart failure");
    },
  });
}
