import { formatCliCommand } from "../cli/command-format.js";
import { inspectGatewayRestart } from "../cli/daemon-cli/restart-health.js";
import type { PreManagedServiceStop } from "../cli/update-cli/update-command-service-maintenance.js";
import { resolveUpdatedGatewayRestartPort } from "../cli/update-cli/update-command-service-plan.js";
import { resolveGatewayService } from "../daemon/service.js";
import { readLegacyGatewayLockIdentity } from "../infra/gateway-lock-legacy.js";
import {
  GATEWAY_OWNER_HEARTBEAT_STALE_MS,
  readLockHeartbeat,
} from "../infra/gateway-lock-payload.js";
import { readPackageVersion } from "../infra/package-json.js";
import { probePortUsage } from "../infra/ports-probe.js";
import { DoctorMaintenanceRefusalError, UpdateDoctorError } from "../infra/update-doctor-result.js";
import { createUpdateFailureFact } from "../infra/update-failure-facts.js";
import { readBuiltGatewayBuildId } from "../infra/update-git-runtime.js";
import { isPidDefinitelyDead } from "../shared/pid-alive.js";
import { sleep } from "../utils/sleep.js";

export type DoctorStaleGateway = {
  version: string;
  buildId: string;
  pid: number | undefined;
  port: number;
};

export function doctorGatewayMaintenanceError(params: {
  env: NodeJS.ProcessEnv;
  phase: "gateway-stop" | "gateway-restoration";
  code: string;
  detail: string;
  cause?: unknown;
}): UpdateDoctorError {
  const restart = formatCliCommand("openclaw gateway restart", params.env);
  const status = formatCliCommand("openclaw gateway status --deep", params.env);
  const doctor = formatCliCommand("openclaw doctor --fix", params.env);
  const next = `Run ${status}; resolve the reported failure, then ${doctor} and ${restart}.`;
  const message = `Doctor ${params.phase} failed. ${params.detail} ${next}`;
  const failureFacts = [
    { code: params.code, message: params.detail },
    { code: "stale-gateway-recovery-command", message: next },
  ].map((fact) => createUpdateFailureFact({ check: params.phase, ...fact }, params.env));
  return params.phase === "gateway-stop"
    ? new DoctorMaintenanceRefusalError(
        message,
        { kind: "data-at-risk", reason: "gateway-state-unverified" },
        { cause: params.cause, failureFacts },
      )
    : new UpdateDoctorError(message, failureFacts, { cause: params.cause });
}

/** Identify predecessor code without requiring startup before offline migrations. */
export async function inspectStaleDoctorGateway(params: {
  root: string;
  env: NodeJS.ProcessEnv;
  before: PreManagedServiceStop;
  assertCurrent?: () => void | Promise<void>;
}): Promise<DoctorStaleGateway | undefined> {
  const { before, root, env } = params;
  const legacy = await readLegacyGatewayLockIdentity(
    env,
    before.running &&
      before.serviceUpdateVerdict?.kind === "owned" &&
      before.servicePid &&
      before.servicePort &&
      before.serviceNodeRunner
      ? { pid: before.servicePid, port: before.servicePort, executable: before.serviceNodeRunner }
      : undefined,
  );
  if (!before.running && !legacy) {
    return undefined;
  }
  const serviceEnv = before.serviceEnv ?? env;
  const service = resolveGatewayService();
  const [version, buildId, serviceCommand] = await Promise.all([
    readPackageVersion(root),
    readBuiltGatewayBuildId(root),
    service.readCommand(serviceEnv).catch(() => null),
  ]);
  await params.assertCurrent?.();
  if ((!version || !buildId) && !legacy) {
    return undefined;
  }
  const port = await resolveUpdatedGatewayRestartPort({ serviceEnv, serviceCommand });
  // A live legacy lock is already positive stale evidence. RPC can be unavailable
  // until Doctor imports retained sessions, so do not require it at admission.
  const health = legacy
    ? undefined
    : await inspectGatewayRestart({
        service,
        port,
        env: serviceEnv,
        expectedVersion: version,
        expectedBuildId: buildId,
      });
  await params.assertCurrent?.();
  const stale =
    legacy ||
    health?.buildIdMismatch?.actual != null ||
    health?.versionMismatch ||
    health?.staleConnection !== undefined;
  if (!stale) {
    return undefined;
  }
  const pid = legacy?.pid ?? before.servicePid ?? health?.runtime.pid;
  if (
    before.serviceUpdateVerdict?.kind !== "owned" ||
    !before.serviceEnv ||
    !before.running ||
    (legacy && (legacy.state !== "alive" || legacy.pid !== before.servicePid))
  ) {
    throw doctorGatewayMaintenanceError({
      env,
      phase: "gateway-stop",
      code: "stale-gateway-service-unverified",
      detail: `Gateway PID ${pid ?? "unknown"} is stale, but its managed service ownership is unverified. ${before.blockMessage ?? before.serviceMutationSkipMessage ?? ""}`,
    });
  }
  if (!version || !buildId) {
    throw doctorGatewayMaintenanceError({
      env,
      phase: "gateway-stop",
      code: "stale-gateway-identity-unavailable",
      detail: "The installed candidate's build identity is unavailable.",
    });
  }
  return { version, buildId, pid, port };
}

export async function assertStaleDoctorGatewayStopped(params: {
  stale: DoctorStaleGateway;
  env: NodeJS.ProcessEnv;
  stopped: PreManagedServiceStop;
  stopDeadline: number;
  remainingServiceInspectionMs: () => number | undefined;
  signal: AbortSignal;
  assertCurrent?: () => void;
}): Promise<void> {
  const remainingStopMs = () =>
    Math.min(
      params.stopDeadline - performance.now(),
      params.remainingServiceInspectionMs() ?? Infinity,
    );
  let legacy = await readLegacyGatewayLockIdentity(params.env);
  if (
    process.platform === "win32" &&
    params.stopped.stopped &&
    legacy &&
    legacy.pid === params.stale.pid &&
    isPidDefinitelyDead(legacy.pid)
  ) {
    // The native stop can leave April's temp file behind. Never unlink it or
    // skip its heartbeat: give the normal reader one chance to confirm expiry.
    const heartbeat = readLockHeartbeat(legacy.path);
    const delay =
      heartbeat === undefined
        ? 0
        : Math.ceil(heartbeat + GATEWAY_OWNER_HEARTBEAT_STALE_MS - Date.now()) + 1;
    if (delay > 0 && delay <= remainingStopMs()) {
      await sleep(delay, params.signal);
      legacy = await readLegacyGatewayLockIdentity(params.env);
    }
  }
  const service = resolveGatewayService();
  let runtime = await service.readRuntime(params.env);
  while (
    params.stopped.stopped &&
    runtime.systemd &&
    (runtime.state === "deactivating" ||
      (runtime.state === "active" && runtime.pid !== undefined && runtime.pid === params.stale.pid))
  ) {
    const remaining = remainingStopMs();
    if (remaining <= 0) {
      break;
    }
    await sleep(Math.min(100, remaining / 2), params.signal);
    const timeoutMs = Math.ceil(remainingStopMs());
    if (timeoutMs <= 0) {
      break;
    }
    runtime = await service.readRuntime(params.env, { timeoutMs });
    legacy = await readLegacyGatewayLockIdentity(params.env);
  }
  const port = await probePortUsage(params.stale.port);
  params.assertCurrent?.();
  if (runtime.status !== "stopped" || (runtime.pid ?? 0) > 0 || port !== "free" || legacy) {
    const observed = `service=${runtime.status}, PID=${runtime.pid ?? "none"}, port ${params.stale.port}=${port}, legacy lock owner=${legacy?.pid ?? "none"}`;
    const stale = `Stale Gateway PID ${params.stale.pid ?? "unknown"}`;
    // Only a running service, a busy port or a live lock shows the old Gateway still runs.
    const stillRunning = runtime.status === "running" || port === "busy" || Boolean(legacy);
    const skipped =
      !params.stopped.stopped &&
      (params.stopped.serviceMutationSkipMessage ?? params.stopped.blockMessage);
    throw new Error(
      skipped
        ? `${stale} was not stopped: ${skipped} Observed: ${observed}.`
        : stillRunning
          ? `${stale} did not stop: ${observed}.`
          : `${stale} could not be confirmed stopped: ${observed}.`,
    );
  }
}
