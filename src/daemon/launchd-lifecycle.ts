import { spawnSync } from "node:child_process";
import { isGatewayExternallySupervised } from "../infra/gateway-supervision.js";
import { formatPortDiagnostics } from "../infra/ports-format.js";
import { inspectPortUsage } from "../infra/ports-inspect.js";
import { cleanStaleGatewayProcesses } from "../infra/restart-stale-pids.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { execFileUtf8 } from "./exec-file.js";
import { parseLaunchctlJob } from "./launchctl-job.js";
import { isCurrentProcessInsideLaunchdService } from "./launchd-current-service.js";
import {
  execLaunchctl,
  formatLaunchctlResultDetail,
  isLaunchctlNotLoaded,
} from "./launchd-exec.js";
import { resolveLaunchAgentLabel } from "./launchd-label.js";
import { assertCapturedLaunchAgentStartable } from "./launchd-replacement.js";
import { scheduleDetachedLaunchdRestartHandoff } from "./launchd-restart-handoff.js";
import {
  bootstrapLaunchAgentOrThrow,
  isLaunchctlAlreadyLoaded,
  isUnsupportedGuiDomain,
  probeLaunchAgentState,
  launchAgentNeedsReloadSync,
  readLaunchAgentRuntime,
  resolveLaunchAgentGatewayContext,
  resolveLaunchAgentGuiDomain,
} from "./launchd-runtime.js";
import {
  resolveLaunchAgentPlistPath,
  rewriteLaunchAgentPlistForRestart,
} from "./launchd-service-files.js";
import {
  assertNoSystemLaunchDaemonOwnership,
  isSystemLaunchDaemonOwnershipError,
} from "./launchd-system.js";
import { formatLine } from "./output.js";
import { createGatewayLifecycleMutationReporter } from "./service-mutation.js";
import { resolveServiceManagerEnv } from "./service-process-env.js";
import { inspectLaunchdProcessMembershipSync } from "./service-process-membership.js";
import type {
  GatewayServiceControlArgs,
  GatewayServiceEnv,
  GatewayServiceRestartResult,
} from "./service-types.js";
import {
  assertGatewayServiceUpdateCurrent,
  getGatewayServiceUpdateNativeCommand,
  isUpdateOwnedGatewayServiceCommand,
} from "./service-update-authority.js";

const LAUNCHCTL_PROTECTED_PID_TIMEOUT_MS = 2_000;
function readLaunchAgentPidForCleanupSync(serviceTarget: string): number {
  const probe = spawnSync("launchctl", ["print", serviceTarget], {
    env: resolveServiceManagerEnv(),
    encoding: "utf8",
    timeout: LAUNCHCTL_PROTECTED_PID_TIMEOUT_MS,
  });
  const result = {
    stdout: probe.stdout ?? "",
    stderr: probe.error?.message ?? probe.stderr ?? "",
    code: probe.error ? 1 : (probe.status ?? 1),
  };
  if (result.code !== 0) {
    throw new Error(`launchctl print failed: ${formatLaunchctlResultDetail(result)}`);
  }
  const pid = parseLaunchctlJob(result.stdout || result.stderr || "", serviceTarget).runtime.pid;
  if (pid === undefined) {
    throw new Error("launchctl print did not report a running pid");
  }
  return pid;
}

export async function repairLaunchAgentBootstrap(args: {
  deadline?: GatewayServiceControlArgs["deadline"];
  env?: Record<string, string | undefined>;
  warn?: (message: string) => void;
}) {
  const env = args.env ?? (process.env as Record<string, string | undefined>);
  const domain = resolveLaunchAgentGuiDomain();
  const label = resolveLaunchAgentLabel(env);
  const plistPath = resolveLaunchAgentPlistPath(env);
  const serviceTarget = `${domain}/${label}`;
  try {
    await assertNoSystemLaunchDaemonOwnership(label);
  } catch (error) {
    if (!isSystemLaunchDaemonOwnershipError(error)) {
      throw error;
    }
    return {
      ok: false as const,
      status:
        error.ownership.status === "unverifiable"
          ? ("system-launchdaemon-unverifiable" as const)
          : ("system-launchdaemon-conflict" as const),
      detail: error.message,
    };
  }
  // Rewrite first so legacy inline environment secrets move into the private
  // env file before the plist becomes world-readable for launchd.
  const warn = args.warn ?? ((message: string) => console.warn(formatLine("Warning", message)));
  await rewriteLaunchAgentPlistForRestart({ env, label, plistPath, warn });
  try {
    const bootstrap = await bootstrapLaunchAgentOrThrow({
      domain,
      serviceTarget,
      plistPath,
      actionHint: "openclaw gateway start",
      deadline: args.deadline,
    });
    if (bootstrap === "bootstrapped") {
      return { ok: true as const, status: "repaired" as const };
    }
  } catch (error) {
    if (hasCommandProcessCleanupError(error)) {
      throw error;
    }
    const boot = error instanceof Error ? error.cause : undefined;
    if (
      !boot ||
      typeof boot !== "object" ||
      !("stderr" in boot) ||
      typeof boot.stderr !== "string" ||
      !("stdout" in boot) ||
      typeof boot.stdout !== "string" ||
      !("code" in boot) ||
      typeof boot.code !== "number" ||
      !("termination" in boot)
    ) {
      throw error;
    }
    const detail = (boot.stderr || boot.stdout).trim();
    if (isUnsupportedGuiDomain(detail)) {
      return { ok: false as const, status: "gui-session-unavailable" as const, detail, domain };
    }
    if (
      boot.termination !== "exit" ||
      !isLaunchctlAlreadyLoaded({
        code: boot.code,
        termination: "exit",
        stderr: boot.stderr,
        stdout: boot.stdout,
      })
    ) {
      return {
        ok: false as const,
        status: "bootstrap-failed" as const,
        detail: detail || undefined,
      };
    }
  }

  // Service is already bootstrapped. Only kickstart if it is not actively running —
  // kickstarting a healthy running service causes unnecessary session disconnects.
  const runtime = await readLaunchAgentRuntime(env, { timeoutMs: args.deadline?.remainingMs() });
  if (runtime.status === "running") {
    return { ok: true as const, status: "already-loaded" as const };
  }

  const kick = await execLaunchctl(["kickstart", serviceTarget], args.deadline);
  if (kick.code !== 0) {
    return {
      ok: false as const,
      status: "kickstart-failed" as const,
      detail: (kick.stderr || kick.stdout).trim() || undefined,
    };
  }
  return { ok: true as const, status: "already-loaded" as const };
}
type LaunchAgentRestoreResult =
  | { loaded: true; stopped?: boolean }
  | { loaded: false; detail: string };

function writeLaunchAgentActionLine(
  stdout: NodeJS.WritableStream,
  label: string,
  value: string,
): void {
  try {
    stdout.write(`${formatLine(label, value)}\n`);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== "EPIPE") {
      throw err;
    }
  }
}

async function ensureLaunchAgentLoadedAfterFailure(params: {
  domain: string;
  serviceTarget: string;
  plistPath: string;
  onMutation?: (mode: "enable" | "bootstrap") => void;
  assertCurrent?: () => void;
  retryPendingTeardown?: boolean;
  preserveAutoStart?: boolean;
  deadline?: GatewayServiceControlArgs["deadline"];
}): Promise<LaunchAgentRestoreResult> {
  params.assertCurrent?.();
  const probe = await execLaunchctl(["print", params.serviceTarget], params.deadline);
  params.assertCurrent?.();
  if (probe.code === 0) {
    try {
      const { runtime } = parseLaunchctlJob(probe.stdout || probe.stderr, params.serviceTarget);
      return {
        loaded: true,
        stopped: !runtime.pid && (runtime.state === "not running" || runtime.state === "waiting"),
      };
    } catch {
      // A successful print still confirms registration when its output is unfamiliar.
      return { loaded: true };
    }
  }
  try {
    await bootstrapLaunchAgentOrThrow({
      ...params,
      actionHint: "openclaw gateway start",
    });
    return { loaded: true };
  } catch (error) {
    if (hasCommandProcessCleanupError(error)) {
      throw error;
    }
    // A failed restore is not recoverable by launchd: the label is gone, so
    // KeepAlive has nothing to respawn. Report it instead of dropping it.
    return { loaded: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

async function rethrowLaunchAgentActivationFailure(
  params: Parameters<typeof ensureLaunchAgentLoadedAfterFailure>[0],
  error: unknown,
  action: "start" | "restart",
): Promise<never> {
  if (hasCommandProcessCleanupError(error)) {
    throw error;
  }
  const restored = await ensureLaunchAgentLoadedAfterFailure(params);
  const failure = error instanceof Error ? error.message : String(error);
  const loaded = `LaunchAgent ${params.serviceTarget} is loaded`;
  const loadedMessage =
    restored.loaded && restored.stopped
      ? `${loaded}, but OpenClaw couldn't start it. Fix the error above and retry the ${action} command.`
      : `${loaded}. Run openclaw gateway status --deep to inspect startup.`;
  throw new Error(
    restored.loaded
      ? `${failure}\n${loadedMessage}`
      : [
          failure,
          `LaunchAgent ${params.serviceTarget} is not loaded and could not be restored: ${restored.detail}`,
          "The gateway is down and launchd has no job left to respawn it.",
          `Fix: run \`openclaw gateway start\`, or \`launchctl bootstrap ${params.domain} ${params.plistPath}\`.`,
        ].join("\n"),
    { cause: error },
  );
}

async function needsLaunchAgentBootstrap(
  kickstart: Awaited<ReturnType<typeof execLaunchctl>>,
  serviceTarget: string,
  assertCurrent?: () => void,
  deadline?: GatewayServiceControlArgs["deadline"],
): Promise<boolean> {
  if (kickstart.code === 0 || isLaunchctlNotLoaded(kickstart)) {
    return kickstart.code !== 0;
  }
  // Empty or generic kickstart output cannot establish whether the job exists.
  assertCurrent?.();
  const observed = await probeLaunchAgentState(serviceTarget, deadline?.remainingMs());
  assertCurrent?.();
  return observed.state === "not-loaded";
}

async function prepareLaunchAgentActivation(
  args: GatewayServiceControlArgs,
  action: "start" | "restart",
) {
  const { assertCurrent, preserveAutoStart, preserveDefinition, onRestartAttempted, deadline } =
    args;
  const serviceEnv = args.env ?? (process.env as GatewayServiceEnv);
  const domain = resolveLaunchAgentGuiDomain();
  const label = resolveLaunchAgentLabel(serviceEnv);
  const plistPath = resolveLaunchAgentPlistPath(serviceEnv);
  const serviceTarget = `${domain}/${label}`;
  const reportMutation = createGatewayLifecycleMutationReporter(args.onMutation);
  await assertNoSystemLaunchDaemonOwnership(label);
  const bootstrap = {
    domain,
    serviceTarget,
    plistPath,
    onMutation: reportMutation,
    assertCurrent,
    preserveAutoStart,
    retryPendingTeardown: preserveDefinition,
    deadline,
  };
  const finishKickstart = (result: Awaited<ReturnType<typeof execLaunchctl>>) => {
    if (result.code !== 0) {
      throw new Error(`launchctl kickstart failed: ${result.stderr || result.stdout}`.trim());
    }
    reportMutation("kickstart");
  };
  const bootstrapAndStart = async (options: {
    skipEnable?: boolean;
    retryPendingTeardown?: boolean;
    onBootstrapAttempted?: () => void;
  }) => {
    await bootstrapLaunchAgentOrThrow({
      ...bootstrap,
      actionHint: `openclaw gateway ${action}`,
      ...options,
    });
    // Loading only registers demand-only jobs. Without -k, an auto-started job stays running.
    if (action === "start" || preserveDefinition) {
      assertCurrent?.();
      finishKickstart(await execLaunchctl(["kickstart", serviceTarget], deadline));
    }
  };
  return {
    serviceEnv,
    label,
    plistPath,
    serviceTarget,
    reportMutation,
    async enable() {
      if (preserveAutoStart) {
        return false;
      }
      assertCurrent?.();
      const result = await execLaunchctl(["enable", serviceTarget], deadline);
      if (result.code === 0) {
        reportMutation("enable");
      }
      return result.code === 0;
    },
    bootstrapAndStart,
    async kickstart(skipEnable?: boolean) {
      assertCurrent?.();
      if (action === "restart") {
        onRestartAttempted?.();
      }
      const start = await execLaunchctl(
        ["kickstart", ...(action === "restart" ? ["-k"] : []), serviceTarget],
        deadline,
      );
      if (await needsLaunchAgentBootstrap(start, serviceTarget, assertCurrent, deadline)) {
        await bootstrapAndStart({ skipEnable });
      } else {
        finishKickstart(start);
      }
    },
    rethrow: (error: unknown, retryPendingTeardown = preserveDefinition) =>
      rethrowLaunchAgentActivationFailure({ ...bootstrap, retryPendingTeardown }, error, action),
  };
}

export async function startLaunchAgent(params: GatewayServiceControlArgs): Promise<void> {
  const { stdout } = params;
  if (params.expectedLaunchdDefinition !== undefined) {
    const env = params.env ?? process.env;
    if (
      isGatewayExternallySupervised(env) ||
      isGatewayExternallySupervised() ||
      isUpdateOwnedGatewayServiceCommand() ||
      getGatewayServiceUpdateNativeCommand()
    ) {
      throw new Error("Starting a captured LaunchAgent requires direct native service control.");
    }
    const domain = resolveLaunchAgentGuiDomain();
    const { label, plistPath, verifyDemandStart } = await assertCapturedLaunchAgentStartable(
      env,
      params.expectedLaunchdDefinition,
    );
    params.assertCurrent?.();
    const boot = await execFileUtf8("/bin/launchctl", ["bootstrap", domain, plistPath]);
    if (boot.termination !== "exit" || boot.code !== 0) {
      throw new Error(`launchctl bootstrap failed: ${formatLaunchctlResultDetail(boot)}`, {
        cause: boot,
      });
    }
    createGatewayLifecycleMutationReporter(params.onMutation)("launchd-bootstrap");
    await verifyDemandStart();
    writeLaunchAgentActionLine(stdout, "Bootstrapped LaunchAgent", `${domain}/${label}`);
    return;
  }
  const activation = await prepareLaunchAgentActivation(params, "start");

  // Enable is an independent mutation; audit it even if the later launch fails.
  const enabled = await activation.enable();

  try {
    await activation.kickstart(enabled);
  } catch (error) {
    await activation.rethrow(error);
  }

  writeLaunchAgentActionLine(stdout, "Started LaunchAgent", activation.serviceTarget);
}

export async function restartLaunchAgent(
  params: GatewayServiceControlArgs,
): Promise<GatewayServiceRestartResult> {
  const { preserveDefinition, stdout, warn, assertCurrent } = params;
  const activation = await prepareLaunchAgentActivation(params, "restart");
  const { serviceEnv, label, plistPath, serviceTarget, reportMutation } = activation;

  const detached = await isCurrentProcessInsideLaunchdService(label);
  try {
    if (!detached) {
      const {
        env: cleanupEnv,
        port: cleanupPort,
        probeHosts,
      } = await resolveLaunchAgentGatewayContext(serviceEnv);
      if (cleanupPort !== null) {
        assertGatewayServiceUpdateCurrent();
        await cleanStaleGatewayProcesses(cleanupPort, {
          env: cleanupEnv,
          assertCurrent: () => {
            assertGatewayServiceUpdateCurrent();
            assertCurrent?.();
          },
          // Resolve after lsof captures its listener snapshot. A KeepAlive respawn
          // during enumeration must be protected before candidate filtering/signals.
          resolveProtectedPid: () => {
            const pid = readLaunchAgentPidForCleanupSync(serviceTarget);
            assertGatewayServiceUpdateCurrent();
            return pid;
          },
        });
        const diagnostics = await inspectPortUsage(cleanupPort, {
          probeHosts,
        }).catch(() => null);
        if (diagnostics?.status === "busy") {
          const runtime = await readLaunchAgentRuntime(serviceEnv, {
            timeoutMs: params.deadline?.remainingMs(),
          });
          const managedPid = runtime.pid;
          // The resident release launcher supervises a separate Gateway listener.
          // Re-read the job after cleanup and require native membership for every
          // listener rather than trusting argv or an inherited service marker.
          const ownedByLaunchAgent =
            managedPid !== undefined &&
            diagnostics.listeners.length > 0 &&
            [...new Set(diagnostics.listeners.map((listener) => listener.pid))].every(
              (pid) =>
                pid === managedPid ||
                (pid !== undefined &&
                  inspectLaunchdProcessMembershipSync(pid, managedPid) === "inside"),
            );
          if (!ownedByLaunchAgent) {
            throw new Error(
              [
                `gateway port ${cleanupPort} is busy but is not verifiably owned by LaunchAgent ${label}`,
                ...formatPortDiagnostics(diagnostics),
              ].join("\n"),
            );
          }
        }
      }
    }
  } catch (error) {
    // Doctor owns this stop. Keep its job registered even when an unrelated
    // listener prevents restart; never adopt or signal that listener as recovery.
    if (preserveDefinition) {
      await activation.rethrow(error);
    }
    throw error;
  }
  const plistReloadNeeded =
    (!preserveDefinition &&
      (await rewriteLaunchAgentPlistForRestart({
        env: serviceEnv,
        label,
        plistPath,
        stdout,
        warn,
      }))) ||
    launchAgentNeedsReloadSync(serviceEnv, params.deadline?.remainingMs());
  assertCurrent?.();
  // Restart requests issued from inside the managed gateway process tree need a
  // detached handoff. A direct `kickstart -k` would terminate the caller before
  // it can finish the restart command.
  if (detached) {
    if (isUpdateOwnedGatewayServiceCommand()) {
      throw new Error(
        "UPDATE_NATIVE_AUTHORITY: update-owned native restart requires an external executor, not a detached service handoff.",
      );
    }
    const handoff = scheduleDetachedLaunchdRestartHandoff({
      env: serviceEnv,
      mode: plistReloadNeeded ? "reload" : "kickstart",
      waitForPid: process.pid,
    });
    if (!handoff.ok) {
      throw new Error(`launchd restart handoff failed: ${handoff.error}`);
    }
    if (!(await handoff.value)) {
      throw new Error("launchd restart handoff failed: helper failed to spawn");
    }
    reportMutation(plistReloadNeeded ? "handoff-reload" : "handoff-kickstart");
    writeLaunchAgentActionLine(stdout, "Scheduled LaunchAgent restart", serviceTarget);
    return { outcome: "scheduled" };
  }

  // Explicit restart restores activation, including a service parked by Doctor.
  try {
    await activation.enable();

    if (plistReloadNeeded) {
      assertCurrent?.();
      const bootout = await execLaunchctl(["bootout", serviceTarget], params.deadline);
      if (bootout.code !== 0 && !isLaunchctlNotLoaded(bootout)) {
        throw new Error(`launchctl bootout failed: ${formatLaunchctlResultDetail(bootout)}`);
      }
      if (bootout.code === 0) {
        reportMutation("bootout");
      }
      await activation.bootstrapAndStart({
        retryPendingTeardown: true,
        onBootstrapAttempted: params.onRestartAttempted,
      });
    } else {
      await activation.kickstart();
    }
  } catch (error) {
    await activation.rethrow(error, preserveDefinition || plistReloadNeeded);
  }
  writeLaunchAgentActionLine(stdout, "Restarted LaunchAgent", serviceTarget);
  return { outcome: "completed" };
}
