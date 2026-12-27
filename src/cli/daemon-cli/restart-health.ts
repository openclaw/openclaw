import type { ChildProcess } from "node:child_process";
import { resolveGatewayStartupTiming } from "../../commands/gateway-startup-timing.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveGatewayServiceProbeHosts } from "../../daemon/gateway-service-probe-hosts.js";
import type { GatewayService } from "../../daemon/service.js";
import { createGatewayCredentialPlan } from "../../gateway/credential-planner.js";
import { createConfiguredGatewayLocalProbe } from "../../gateway/local-http-probe.js";
import { classifyPortListener } from "../../infra/ports-format.js";
import { STARTUP_MIGRATION_LEASE_TTL_MS } from "../../infra/startup-migration-checkpoint.js";
import { ignoreNonCleanupCommandError } from "../../process/exec-result.js";
import { resolveCommandProcessSignal } from "../../process/exec-spawn.js";
import { isPidAlive, isPidDefinitelyDead } from "../../shared/pid-alive.js";
import { sleep } from "../../utils.js";
import {
  GatewayRestartDeadlineError,
  type GatewayRestartDeadline,
} from "./restart-health-deadline.js";
import { inspectGatewayRestart } from "./restart-health-inspect.js";
import {
  resolveGatewayRestartProbeContext,
  type GatewayRestartProbeContext,
} from "./restart-health-probe.js";
import {
  DEFAULT_RESTART_HEALTH_ATTEMPTS,
  DEFAULT_RESTART_HEALTH_DELAY_MS,
} from "./restart-health.constants.js";
import type {
  GatewayRestartResult,
  GatewayRestartSnapshot,
  GatewayRestartWaitOutcome,
} from "./restart-health.types.js";
import {
  allListenersOwnedByRuntimePid,
  listenerOwnedByRuntimePid,
} from "./restart-port-ownership.js";
export { terminateStaleGatewayPids } from "../../infra/restart-stale-pids.js";
export {
  formatGatewayRestartFailure,
  renderGatewayPortHealthDiagnostics,
  renderRestartDiagnostics,
} from "./restart-health-diagnostics.js";
export { waitForGatewayHealthyListener } from "./restart-health-external.js";
export { inspectGatewayRestart } from "./restart-health-inspect.js";
export { waitForGatewayHttpReadiness } from "./restart-health-probe.js";
export {
  DEFAULT_RESTART_HEALTH_ATTEMPTS,
  DEFAULT_RESTART_HEALTH_DELAY_MS,
} from "./restart-health.constants.js";
export type { GatewayRestartSnapshot } from "./restart-health.types.js";

const STOPPED_FREE_EARLY_EXIT_GRACE_MS = 10_000;
const WINDOWS_STOPPED_FREE_EARLY_EXIT_GRACE_MS = 90_000;

function withWaitContext(
  snapshot: GatewayRestartSnapshot,
  waitOutcome: GatewayRestartWaitOutcome,
  elapsedMs: number,
): GatewayRestartResult {
  const outcome =
    waitOutcome === "healthy" ? "ready" : waitOutcome === "still-starting" ? "starting" : "failed";
  return { ...snapshot, outcome, waitOutcome, elapsedMs };
}

export function isSameGatewayRestartGeneration(
  previous: GatewayRestartSnapshot,
  current: GatewayRestartSnapshot,
): boolean {
  return (
    previous.runtime.status === current.runtime.status &&
    previous.runtime.pid === current.runtime.pid &&
    previous.gatewayBootId === current.gatewayBootId
  );
}

type GatewayRestartWaitOptions = {
  port: number;
  attempts?: number;
  delayMs?: number;
  timeoutMs?: number;
  probeTimeoutMs?: number;
  deadlineMs?: number;
  deadline?: GatewayRestartDeadline;
  deadlineOutcome?: "throw" | "snapshot";
  phase?: string;
  env?: NodeJS.ProcessEnv;
  config?: OpenClawConfig;
  expectedVersion?: string | null;
  expectedBuildId?: string | null;
  requireRunningService?: boolean;
  requireHealthRpc?: boolean;
  requireChannelHealth?: boolean;
  requireOwnedListener?: boolean;
  allowUnattributedDiagnosticProbe?: boolean;
  waitForMissingService?: boolean;
  supervisorKeepsAlive?: boolean;
  watchReplacedPid?: number;
  probeHosts?: readonly string[];
  probeContext?: GatewayRestartProbeContext;
  onProgress?: (phase: string) => void;
  onObservation?: (snapshot: GatewayRestartSnapshot) => void;
  signal?: AbortSignal;
  assertCurrent?: () => void;
};

export async function waitForGatewayHealthyRestart(
  params: GatewayRestartWaitOptions &
    (
      | { service: Pick<GatewayService, "readCommand" | "readRuntime">; child?: never }
      | { child: Pick<ChildProcess, "pid" | "exitCode" | "signalCode">; service?: never }
    ),
): Promise<GatewayRestartResult> {
  const signal = resolveCommandProcessSignal(params.deadline?.signal ?? params.signal);
  const read = <T>(phase: string, operation: () => Promise<T>) =>
    params.deadline
      ? params.deadline.read(`${params.phase ?? "health-wait"}:${phase}`, operation)
      : operation();
  const child = params.child;
  const service: Pick<GatewayService, "readCommand" | "readRuntime"> = params.service ?? {
    readCommand: async () => null,
    readRuntime: async () => ({
      status:
        child?.pid !== undefined &&
        child.exitCode === null &&
        child.signalCode === null &&
        isPidAlive(child.pid)
          ? "running"
          : "stopped",
      pid: child?.pid,
    }),
  };
  const startedAtMs = performance.now();
  const absoluteDeadlineMs = params.deadline?.deadlineMs ?? params.deadlineMs;
  const remainingDeadlineMs =
    absoluteDeadlineMs === undefined ? undefined : Math.max(0, absoluteDeadlineMs - startedAtMs);
  const timeoutMs = params.deadline
    ? remainingDeadlineMs
    : remainingDeadlineMs === undefined
      ? params.timeoutMs
      : Math.min(params.timeoutMs ?? remainingDeadlineMs, remainingDeadlineMs);
  const attempts = params.attempts ?? DEFAULT_RESTART_HEALTH_ATTEMPTS;
  const delayMs = params.delayMs ?? DEFAULT_RESTART_HEALTH_DELAY_MS;
  const progressWindowMs = attempts * delayMs;
  const standardDeadlineMs =
    timeoutMs ??
    (params.attempts === undefined && process.platform === "win32"
      ? resolveGatewayStartupTiming().deadlineMs
      : progressWindowMs);
  const inspectionTimeoutMs = () =>
    params.deadline
      ? Math.max(1, params.deadline.remainingMs())
      : timeoutMs === undefined
        ? undefined
        : Math.max(1, timeoutMs - (performance.now() - startedAtMs));
  const updateInProgress = (params.env ?? process.env).OPENCLAW_UPDATE_IN_PROGRESS === "1";

  let snapshot: GatewayRestartSnapshot = {
    runtime: { status: "unknown" },
    portUsage: { port: params.port, status: "unknown", listeners: [], hints: [] },
    healthy: false,
    staleGatewayPids: [],
    probeError: "Gateway readiness budget exhausted.",
  };
  let consecutiveStoppedFreeCount = 0;
  const STOPPED_FREE_THRESHOLD = 6;
  const stoppedFreeGraceMs =
    process.platform === "win32"
      ? resolveTimeoutMs(
          "cli.windows-stopped-free-early-exit-grace",
          WINDOWS_STOPPED_FREE_EARLY_EXIT_GRACE_MS,
        )
      : resolveTimeoutMs("cli.stopped-free-early-exit-grace", STOPPED_FREE_EARLY_EXIT_GRACE_MS);
  const minAttemptForEarlyExit = Math.min(
    Math.ceil(stoppedFreeGraceMs / delayMs),
    Math.floor(attempts / 2),
  );
  let installationReplaced: boolean | undefined;
  let observedRunning = false;
  let observedListener = false;
  let startupPhasePid: number | undefined;
  const observedStartupPhases = new Set<string>();
  let startupProgressDeadlineMs = progressWindowMs;
  let updateStartupDeadlineMs: number | undefined;
  let observedBootId: string | undefined;
  let reportedStartupPhase: string | undefined;
  let lastProgressPhase: string | undefined;
  const expiredOutcome = (elapsedMs: number, atStartupCap: boolean): GatewayRestartWaitOutcome => {
    if (
      snapshot.runtime.status !== "running" ||
      snapshot.versionMismatch ||
      snapshot.buildIdMismatch ||
      (params.requireChannelHealth !== false && snapshot.channelProbeErrors?.length) ||
      snapshot.staleGatewayPids.length > 0
    ) {
      return "timeout";
    }
    if (snapshot.operatorScopeWarning) {
      return "connected-no-operator-scope";
    }
    if (snapshot.authenticationError) {
      return "auth-rejected";
    }
    if (snapshot.portUsage.status === "free") {
      return "still-starting";
    }
    if (snapshot.runtime.pid === undefined && snapshot.gatewayBootId === undefined) {
      return "timeout";
    }
    const ownedStartup =
      reportedStartupPhase &&
      snapshot.portUsage.status === "busy" &&
      snapshot.runtime.pid !== undefined &&
      allListenersOwnedByRuntimePid(snapshot.portUsage.listeners, snapshot.runtime.pid);
    return ownedStartup ||
      (atStartupCap &&
        startupProgressDeadlineMs > progressWindowMs &&
        elapsedMs < startupProgressDeadlineMs)
      ? "still-starting"
      : "timeout";
  };

  try {
    signal?.throwIfAborted();
    if (remainingDeadlineMs === 0) {
      await read("setup", async () => undefined);
      return withWaitContext(snapshot, "timeout", 0);
    }
    let probeContext = params.probeContext;
    let awaitingProbeCredential = false;
    const loadProbeContext = async () => {
      if (probeContext) {
        return probeContext;
      }
      const context = await read("probe-context", () =>
        resolveGatewayRestartProbeContext(params.env, undefined, signal, params.config).catch(
          () => ({ auth: undefined, config: params.config ?? {} }),
        ),
      );
      if (context.auth?.token || context.auth?.password) {
        probeContext = context;
      } else {
        const plan = createGatewayCredentialPlan({ config: context.config, env: params.env });
        awaitingProbeCredential =
          context.auth === undefined ||
          Boolean(
            (plan.localTokenCanWin && plan.localToken.refPath) ||
            (plan.localPasswordCanWin && plan.localPassword.refPath),
          );
      }
      return context;
    };
    const probeConfig = probeContext?.config ?? params.config ?? (await loadProbeContext()).config;
    const configuredProbe = createConfiguredGatewayLocalProbe(probeConfig);
    const probeHosts =
      params.probeHosts ??
      (await read("probe-hosts", async () => {
        const command = await read("service-command", () =>
          service.readCommand(params.env ?? process.env).catch(ignoreNonCleanupCommandError),
        );
        return resolveGatewayServiceProbeHosts({ env: params.env, command });
      }));

    for (let attempt = 0; ; attempt += 1) {
      awaitingProbeCredential = false;
      snapshot = await inspectGatewayRestart({
        assertCurrent: params.assertCurrent,
        service,
        port: params.port,
        env: params.env,
        expectedVersion: params.expectedVersion,
        expectedBuildId: params.expectedBuildId,
        requireChannelHealth: params.requireChannelHealth,
        requireOwnedListener: params.requireOwnedListener,
        allowUnattributedDiagnosticProbe: params.allowUnattributedDiagnosticProbe,
        loadProbeContext,
        configuredProbe,
        probeHosts,
        timeoutMs: inspectionTimeoutMs(),
        probeTimeoutMs: params.probeTimeoutMs,
        deadline: params.deadline,
        phase: params.phase ?? "health-wait",
        ...(signal ? { signal } : {}),
      });
      signal?.throwIfAborted();
      const identifiedBoot = observedBootId === undefined && snapshot.gatewayBootId !== undefined;
      observedBootId = snapshot.gatewayBootId ?? observedBootId;
      const elapsedMs = Math.max(0, performance.now() - startedAtMs);
      if (updateInProgress && snapshot.runtime.status === "running") {
        updateStartupDeadlineMs ??= Math.max(standardDeadlineMs, STARTUP_MIGRATION_LEASE_TTL_MS);
      }
      const boundedDeadlineMs = timeoutMs ?? updateStartupDeadlineMs;
      const healthy =
        snapshot.healthy &&
        (!params.requireHealthRpc || snapshot.healthRpcVerified === true) &&
        (!params.requireRunningService ||
          (snapshot.runtime.status === "running" &&
            (process.platform === "win32" || typeof snapshot.runtime.pid === "number")));
      reportedStartupPhase = snapshot.startupPhase;
      snapshot.startupPhase =
        reportedStartupPhase ??
        (healthy
          ? "healthy Gateway"
          : snapshot.runtime.status !== "running"
            ? "waiting for managed service"
            : snapshot.portUsage.status === "free"
              ? "waiting for Gateway listener"
              : "waiting for Gateway health and identity");
      params.onObservation?.(snapshot);
      if (!healthy && snapshot.runtime?.systemd?.startRefusal) {
        return withWaitContext(
          { ...snapshot, healthy: false },
          "service-definition-refused",
          elapsedMs,
        );
      }
      if (boundedDeadlineMs !== undefined && elapsedMs > boundedDeadlineMs) {
        return withWaitContext(
          { ...snapshot, healthy: false },
          expiredOutcome(elapsedMs, true),
          elapsedMs,
        );
      }
      if (healthy) {
        return withWaitContext(snapshot, "healthy", elapsedMs);
      }
      const pid = params.watchReplacedPid;
      if (pid) {
        if (
          snapshot.staleConnection === "installation-replaced" &&
          snapshot.runtime.pid === pid &&
          allListenersOwnedByRuntimePid(snapshot.portUsage.listeners, pid)
        ) {
          installationReplaced = true;
        }
        if (
          snapshot.runtime.status === "stopped" &&
          snapshot.portUsage.status === "free" &&
          isPidDefinitelyDead(pid)
        ) {
          installationReplaced ??= await read("last-shutdown", async () => {
            const { didGatewayExitForReplacedInstallation } =
              await import("../../infra/gateway-boot-lifecycle.js");
            return (
              (await didGatewayExitForReplacedInstallation(pid, params.env).catch(
                ignoreNonCleanupCommandError,
              )) === true
            );
          });
          if (installationReplaced) {
            return withWaitContext(
              { ...snapshot, staleConnection: "installation-replaced" },
              "stopped-free",
              elapsedMs,
            );
          }
        }
      }
      snapshot.healthy = false;
      if (params.requireChannelHealth !== false && snapshot.channelProbeErrors?.length) {
        return withWaitContext(snapshot, "channel-errors", elapsedMs);
      }
      if (snapshot.versionMismatch) {
        return withWaitContext(snapshot, "version-mismatch", elapsedMs);
      }
      if (snapshot.buildIdMismatch) {
        return withWaitContext(snapshot, "build-id-mismatch", elapsedMs);
      }
      if (snapshot.authenticationError && !awaitingProbeCredential) {
        return withWaitContext(snapshot, "auth-rejected", elapsedMs);
      }
      if (snapshot.operatorScopeWarning) {
        return withWaitContext(snapshot, "connected-no-operator-scope", elapsedMs);
      }
      if (snapshot.staleGatewayPids.length > 0 && snapshot.runtime.status !== "running") {
        return withWaitContext(snapshot, "stale-pids", elapsedMs);
      }
      const portHeldByForeignProcess =
        params.waitForMissingService === false &&
        (snapshot.runtime.status === "stopped" ||
          (snapshot.runtime.status === "unknown" && snapshot.runtime.missingUnit === true)) &&
        !reportedStartupPhase &&
        snapshot.portUsage.status === "busy" &&
        !snapshot.portUsage.errors?.length &&
        snapshot.portUsage.listeners.length > 0 &&
        snapshot.portUsage.listeners.every(
          (listener) =>
            classifyPortListener(listener) === "non_gateway" &&
            (snapshot.runtime.pid === undefined ||
              !listenerOwnedByRuntimePid({ listener, runtimePid: snapshot.runtime.pid })),
        );
      const missingServiceFree =
        params.waitForMissingService === false &&
        snapshot.runtime.status !== "running" &&
        snapshot.runtime.missingUnit === true &&
        snapshot.portUsage.status === "free";
      if (missingServiceFree && !reportedStartupPhase) {
        return withWaitContext(snapshot, "stopped-free", elapsedMs);
      }
      if (portHeldByForeignProcess && !params.supervisorKeepsAlive) {
        snapshot.startupPhase = "Gateway port held by another process";
        snapshot.probeError = `Gateway port ${params.port} is held by another process. Inspect it with openclaw gateway status --deep; stop the conflicting listener or choose another Gateway port.`;
        return withWaitContext(snapshot, "port-held", elapsedMs);
      }
      if (
        !missingServiceFree &&
        !reportedStartupPhase &&
        !params.supervisorKeepsAlive &&
        attempt >= minAttemptForEarlyExit &&
        snapshot.runtime.status === "stopped" &&
        snapshot.portUsage.status === "free"
      ) {
        consecutiveStoppedFreeCount += 1;
        if (consecutiveStoppedFreeCount >= STOPPED_FREE_THRESHOLD) {
          return withWaitContext(snapshot, "stopped-free", elapsedMs);
        }
      } else {
        consecutiveStoppedFreeCount = 0;
      }

      if (
        (reportedStartupPhase || snapshot.runtime.status === "running") &&
        snapshot.startupPhase !== lastProgressPhase
      ) {
        lastProgressPhase = snapshot.startupPhase;
        params.onProgress?.(snapshot.startupPhase);
      }
      const runtimePid = snapshot.runtime.pid;
      const ownsListener =
        snapshot.portUsage.status === "busy" &&
        runtimePid !== undefined &&
        snapshot.portUsage.listeners.some((listener) =>
          listenerOwnedByRuntimePid({ listener, runtimePid }),
        );
      const running = snapshot.runtime.status === "running";
      const preListenerStartup =
        running &&
        runtimePid !== undefined &&
        !observedListener &&
        snapshot.portUsage.status === "free" &&
        (startupPhasePid ??= runtimePid) === runtimePid;
      let phaseProgress = false;
      if (
        running &&
        runtimePid !== undefined &&
        reportedStartupPhase &&
        (startupPhasePid === undefined || runtimePid === startupPhasePid) &&
        allListenersOwnedByRuntimePid(snapshot.portUsage.listeners, runtimePid)
      ) {
        startupPhasePid = runtimePid;
        phaseProgress = !observedStartupPhases.has(reportedStartupPhase);
        observedStartupPhases.add(reportedStartupPhase);
      }
      const startupProgress =
        attempt > 0 &&
        ((!observedRunning && running) ||
          (!observedListener && ownsListener) ||
          identifiedBoot ||
          phaseProgress);
      const stableRunning =
        running && (snapshot.runtime.pid !== undefined || snapshot.gatewayBootId !== undefined);
      if (
        !healthy &&
        stableRunning &&
        (boundedDeadlineMs !== undefined || elapsedMs <= startupProgressDeadlineMs) &&
        (startupProgress || preListenerStartup)
      ) {
        startupProgressDeadlineMs = Math.max(
          startupProgressDeadlineMs,
          elapsedMs + progressWindowMs,
        );
      }
      observedRunning ||= running;
      observedListener ||= ownsListener;
      if (elapsedMs >= standardDeadlineMs) {
        const startupCapMs = Math.max(standardDeadlineMs, STARTUP_MIGRATION_LEASE_TTL_MS);
        const deadlineMs =
          boundedDeadlineMs !== undefined
            ? boundedDeadlineMs
            : Math.min(
                stableRunning ? startupProgressDeadlineMs : standardDeadlineMs,
                startupCapMs,
              );
        if (elapsedMs >= deadlineMs) {
          return withWaitContext(
            snapshot,
            expiredOutcome(elapsedMs, boundedDeadlineMs !== undefined || elapsedMs >= startupCapMs),
            elapsedMs,
          );
        }
      }
      await read("interval", () =>
        sleep(
          boundedDeadlineMs === undefined
            ? delayMs
            : Math.min(delayMs, Math.max(0, boundedDeadlineMs - elapsedMs)),
          signal,
        ),
      );
    }
  } catch (error) {
    if (
      params.deadlineOutcome === "snapshot" &&
      params.deadline?.timeout &&
      error instanceof GatewayRestartDeadlineError &&
      params.deadline.signal.reason === error
    ) {
      const elapsedMs = Math.max(0, performance.now() - startedAtMs);
      return withWaitContext(
        { ...snapshot, healthy: false },
        expiredOutcome(elapsedMs, true),
        elapsedMs,
      );
    }
    throw error;
  }
}
