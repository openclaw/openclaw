import {
  isDefaultInstallIdentity,
  resolveConfigPath,
  resolveGatewayPort,
  resolveStateDir,
} from "../../config/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { mergeGatewayServiceEnv } from "../../daemon/service-env-merge.js";
import type { GatewayService, GatewayServiceCommandConfig } from "../../daemon/service-types.js";
import { resolveGatewayService } from "../../daemon/service.js";
import { isImplicitLocalGatewayTarget } from "../../gateway/call.js";
import { resolveGatewayProbeAuthSafeWithSecretInputs } from "../../gateway/probe-auth.js";
import { readActiveGatewayLockIdentity } from "../../infra/gateway-lock.js";
import { readGatewayOwnerLeaseAsync } from "../../infra/gateway-owner-lease.js";
import { inspectPortUsage } from "../../infra/ports-inspect.js";
import { LOOPBACK_PORT_PROBE_HOSTS } from "../../infra/ports-probe.js";
import { parseTcpPortFromArgs } from "../../infra/tcp-port.js";
import { ignoreNonCleanupCommandError } from "../../process/exec-result.js";
import { withCommandProcessScope } from "../../process/exec-spawn.js";
import { checkGatewayServiceStartup, hasGatewayReadinessAuth } from "../gateway-start-hint.js";
import { createCliProgress } from "../progress.js";
import {
  createGatewayRestartDeadline,
  type GatewayRestartDeadline,
} from "./restart-health-deadline.js";
import { resolveGatewayRestartProbeContext } from "./restart-health-probe.js";
import { DEFAULT_RESTART_HEALTH_TIMEOUT_MS } from "./restart-health.constants.js";
import { waitForGatewayHealthyRestart, type GatewayRestartSnapshot } from "./restart-health.js";

async function inspectStoppedService(
  readRuntime: GatewayService["readRuntime"],
  port: number,
  deadline: GatewayRestartDeadline,
): Promise<GatewayRestartSnapshot | undefined> {
  const runtime = await deadline.read("diagnostic:runtime", () =>
    readRuntime(process.env, { timeoutMs: deadline.remainingMs() }),
  );
  if (runtime.status !== "stopped" || runtime.missingUnit) {
    return undefined;
  }
  const portUsage = await deadline.read("diagnostic:port", () =>
    inspectPortUsage(port, { probeHosts: LOOPBACK_PORT_PROBE_HOSTS, signal: deadline.signal }),
  );
  return portUsage.status === "free"
    ? { runtime, portUsage, healthy: false, staleGatewayPids: [], waitOutcome: "stopped-free" }
    : undefined;
}

export async function waitForGatewayDiagnosticReadiness(opts: {
  config?: OpenClawConfig;
  timeoutMs?: number;
  json?: boolean;
  deadlineMs?: number;
  url?: string;
  token?: string;
  password?: string;
  ignoreEnvUrlOverride?: boolean;
  localPortOverride?: number;
  checkServiceStart?: boolean;
  serviceMode?: "native" | "external";
  onProgress?: (phase: string) => void;
  signal?: AbortSignal;
}): Promise<
  (GatewayRestartSnapshot & { canStartService?: boolean; startupRecovery?: string }) | undefined
> {
  opts.signal?.throwIfAborted();
  if (!(await isImplicitLocalGatewayTarget(opts))) {
    return undefined;
  }
  const probeContext = opts.config
    ? {
        config: opts.config,
        auth: (
          await resolveGatewayProbeAuthSafeWithSecretInputs({
            cfg: opts.config,
            mode: "local",
            explicitAuth: { token: opts.token, password: opts.password },
          })
        ).auth,
      }
    : await resolveGatewayRestartProbeContext(process.env, {
        token: opts.token,
        password: opts.password,
      });
  const canProbe = hasGatewayReadinessAuth(probeContext.config, probeContext.auth);
  if (!canProbe && !opts.checkServiceStart) {
    return undefined;
  }
  const port = opts.localPortOverride ?? resolveGatewayPort(probeContext.config);
  const nativeService = resolveGatewayService();
  const inspectNativeService =
    opts.serviceMode !== "external" && isDefaultInstallIdentity(process.env);
  let nativeCommand: Promise<GatewayServiceCommandConfig | null> | undefined;
  let nativeServiceAbsent = false;
  const deadline = createGatewayRestartDeadline({
    signal: opts.signal,
    timeoutMs: Math.max(
      0,
      Math.min(
        opts.timeoutMs ?? DEFAULT_RESTART_HEALTH_TIMEOUT_MS,
        opts.deadlineMs === undefined ? Infinity : opts.deadlineMs - performance.now(),
      ),
    ),
  });
  const progress = createCliProgress({
    label: `Waiting for Gateway on port ${port} (up to ${Math.ceil(deadline.remainingMs() / 1000)}s total)…`,
    enabled:
      opts.json === false &&
      !(process.env.CI?.trim() || !process.stdout.isTTY || !process.stderr.isTTY),
    delayMs: 5_000,
    fallback: "line",
  });
  try {
    const readRuntime: GatewayService["readRuntime"] = async (env, options) => {
      const owner = await deadline.read("diagnostic:owner", async () =>
        readGatewayOwnerLeaseAsync({ env, port, signal: deadline.signal }),
      );
      if (
        owner?.state === "live" &&
        (opts.serviceMode === "external" ||
          owner.mode === "foreground" ||
          owner.supervisor?.kind === "external")
      ) {
        return { status: "running", pid: owner.pid };
      }
      const remainingReadOptions = () => ({
        ...options,
        timeoutMs: Math.max(1, Math.min(options?.timeoutMs ?? Infinity, deadline.remainingMs())),
      });
      const command = !inspectNativeService
        ? null
        : await (nativeCommand ??= (async () => {
            nativeServiceAbsent =
              (await deadline.read("diagnostic:service-absence", async () =>
                nativeService.isAbsent?.({
                  env,
                  timeoutMs: remainingReadOptions().timeoutMs,
                }),
              )) === true;
            deadline.signal.throwIfAborted();
            return nativeServiceAbsent
              ? null
              : deadline.read("diagnostic:service-command", () =>
                  nativeService.readCommand(env, {
                    ...remainingReadOptions(),
                    requireEffective: true,
                  }),
                );
          })());
      deadline.signal.throwIfAborted();
      const readNativeRuntime = () =>
        deadline.read("diagnostic:native-runtime", () =>
          nativeService.readRuntime(env, remainingReadOptions()),
        );
      const serviceEnv = mergeGatewayServiceEnv(env, command);
      const servicePort =
        parseTcpPortFromArgs(command?.programArguments) ??
        resolveGatewayPort(probeContext.config, serviceEnv);
      if (
        !command ||
        servicePort !== port ||
        resolveStateDir(serviceEnv) !== resolveStateDir(env) ||
        resolveConfigPath(serviceEnv) !== resolveConfigPath(env)
      ) {
        const legacyOwner = await deadline.read("diagnostic:legacy-owner", () =>
          readActiveGatewayLockIdentity({
            env,
            requireInspection: true,
            timeoutMs: deadline.remainingMs(),
            signal: deadline.signal,
          }),
        );
        if (legacyOwner?.port === port) {
          return { status: "running", pid: legacyOwner.pid };
        }
        return !inspectNativeService || nativeServiceAbsent || command !== null
          ? { status: "unknown", missingUnit: true }
          : readNativeRuntime();
      }
      return readNativeRuntime();
    };
    const snapshot = await withCommandProcessScope(
      () =>
        canProbe
          ? waitForGatewayHealthyRestart({
              port,
              timeoutMs: opts.timeoutMs ?? DEFAULT_RESTART_HEALTH_TIMEOUT_MS,
              deadline,
              deadlineOutcome: "snapshot",
              probeContext,
              probeHosts: LOOPBACK_PORT_PROBE_HOSTS,
              requireOwnedListener: true,
              allowUnattributedDiagnosticProbe: true,
              waitForMissingService: false,
              onProgress: opts.onProgress,
              service: { readCommand: async () => null, readRuntime },
            })
          : inspectStoppedService(readRuntime, port, deadline).catch(ignoreNonCleanupCommandError),
      deadline.signal,
    );
    opts.signal?.throwIfAborted();
    if (!snapshot) {
      return undefined;
    }
    if (snapshot.waitOutcome !== "stopped-free") {
      return snapshot;
    }
    if (snapshot.runtime.missingUnit) {
      return undefined;
    }
    const refusal = snapshot.runtime.systemd?.startRefusal;
    if (opts.checkServiceStart && refusal) {
      return { ...snapshot, startupRecovery: refusal.message };
    }
    // A shared config path can resolve differently under the service's environment.
    const command =
      opts.checkServiceStart && deadline.remainingMs() > 0 ? await nativeCommand : null;
    if (command) {
      const eligible = await deadline
        .read("diagnostic:service-start", async () => {
          if (
            !(await nativeService.isLoaded({ env: process.env, timeoutMs: deadline.remainingMs() }))
          ) {
            return false;
          }
          deadline.signal.throwIfAborted();
          return checkGatewayServiceStartup({
            command,
            configPath: resolveConfigPath(process.env),
            port,
            signal: deadline.signal,
          });
        })
        .catch(ignoreNonCleanupCommandError);
      opts.signal?.throwIfAborted();
      if (eligible === true) {
        return { ...snapshot, canStartService: true };
      }
      if (eligible) {
        return { ...snapshot, startupRecovery: eligible.recovery };
      }
    }
    // Without caller credentials this inspection exists only to supply startup advice.
    return canProbe ? snapshot : undefined;
  } finally {
    deadline.dispose();
    progress.done();
  }
}
