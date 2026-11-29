import { randomUUID } from "node:crypto";
import { coerceErrorMessage } from "@openclaw/normalization-core/error-coercion";
import type {
  GatewaySuspendHandoffResult,
  GatewaySuspendPrepareResult,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  GatewayMaintenanceResidentChangedError,
  GatewayServiceStopUnsafeError,
} from "../../daemon/service-inspection-error.js";
import type { GatewayServiceState } from "../../daemon/service-types.js";
import { readSystemdGatewayStopTimeout } from "../../daemon/systemd-stop-policy.js";
import { resolveReadOnlyLocalGatewayAuth } from "../../gateway/call-device-auth.js";
import { callGatewayCli } from "../../gateway/call.js";
import { createConfiguredGatewayLocalProbe } from "../../gateway/local-http-probe.js";
import type { GatewayShutdownStatus } from "../../gateway/server-public.js";
import { classifyGatewayStaleConnectionError } from "../../gateway/stale-install.js";
import { readLegacyGatewayLockIdentity } from "../../infra/gateway-lock-legacy.js";
import { GATEWAY_SERVICE_STOP_TIMEOUT_MS } from "../../infra/gateway-shutdown-budget.js";
import { inspectPortUsage } from "../../infra/ports-inspect.js";
import { readLinuxProcessStat } from "../../shared/pid-alive.js";
import { sleep } from "../../utils/sleep.js";
import { resolveGatewayRestartProbeContext } from "../daemon-cli/restart-health-probe.js";
import { allListenersOwnedByRuntimePid } from "../daemon-cli/restart-port-ownership.js";
import { resolveUpdatedGatewayRestartPort } from "./update-command-service-plan.js";

/**
 * Let running work finish before a maintenance stop, within a bounded wait.
 * Package updates wait for an idle Gateway (the freeze prepare `gateway suspend
 * --wait` uses); immutable activation drains behind a committed handoff.
 */
export async function withGatewayMaintenanceDrain<T>(
  params: {
    state: GatewayServiceState;
    timeoutMs?: number;
    drainPolicy?: "interrupt-after-drain";
    /** Installation owners can retain an exact trusted control client and supervisor binding. */
    control?: {
      call: <R>(method: string, args: unknown, beforeDispatch?: () => void) => Promise<R>;
      stopTimeoutMs: number;
    };
    assertCurrent: () => void;
    warn: (message: string) => void;
  },
  stop: (guard: { prepareEffect: (beforeCommit: () => void) => Promise<void> }) => Promise<T>,
): Promise<T> {
  // Leave the remaining 15 seconds of the drain lease for the stop handoff.
  const drainBudgetMs = Math.min(params.timeoutMs ?? 30_000, 30_000);
  const explicitDrain = params.drainPolicy === "interrupt-after-drain";
  const requestId = randomUUID();
  let suspensionId: string | undefined;
  let stopped = false;
  let legacyStalePid: number | undefined;
  const finish = async () => {
    if (explicitDrain) {
      assertDrainLease();
    }
    if (legacyStalePid !== undefined) {
      if (!(await ownsLegacyListener(legacyStalePid))) {
        throw new Error("Legacy Gateway listener changed during maintenance drain");
      }
      const legacy = await readLegacyGatewayLockIdentity(params.state.env);
      assertResidentCurrent();
      if (
        legacy?.state !== "alive" ||
        legacy.pid !== legacyStalePid ||
        legacy.pid !== params.state.runtime?.pid
      ) {
        throw new Error("Legacy Gateway identity changed during maintenance drain");
      }
    }
    assertResidentCurrent();
    const result = await stop({
      prepareEffect: async (beforeCommit) => {
        assertResidentCurrent();
        beforeCommit();
        if (!explicitDrain) {
          return;
        }
        const original = assertDrainLease();
        const handoff = await call<GatewaySuspendHandoffResult>(
          "gateway.suspend.handoff",
          { suspensionId, target: processTarget, commit: true },
          beforeCommit,
        );
        assertResidentCurrent();
        if (
          handoff.status !== "committed" ||
          handoff.suspensionId !== suspensionId ||
          handoff.expiresAtMs !== original.expiresAtMs
        ) {
          throw new GatewayServiceStopUnsafeError(
            "Gateway maintenance stop requires committed shutdown support in the serving Gateway. Update it through its existing installation owner before enabling native immutable activation.",
          );
        }
        // The host now owns one-way shutdown. Resume and lease expiry cannot
        // reopen admission while the native stop waits for dispatch.
      },
    });
    stopped = true;
    return result;
  };
  let bootId: string | undefined;
  let residentChanged = false;
  const assertResidentCurrent = () => {
    params.assertCurrent();
    if (residentChanged) {
      throw new GatewayMaintenanceResidentChangedError();
    }
  };
  let residentBudget: GatewayShutdownStatus | undefined;
  let lastObservation: GatewaySuspendPrepareResult | undefined;
  let observationFailure: { error: unknown } | undefined;
  let processTarget: { pid: number; processInstanceId: string } | undefined;
  const assertSuspensionCurrent = () => {
    if (
      suspensionId &&
      (!lastObservation ||
        lastObservation.status === "busy" ||
        lastObservation.suspensionId !== suspensionId ||
        lastObservation.expiresAtMs <= Date.now())
    ) {
      throw new GatewayServiceStopUnsafeError(
        "Gateway maintenance suspension expired or changed; the Gateway was not stopped. Retry the update after lifecycle inspection is available.",
      );
    }
  };
  const assertDrainLease = () => {
    assertResidentCurrent();
    if (
      observationFailure ||
      !lastObservation ||
      lastObservation.status === "busy" ||
      lastObservation.suspensionId !== suspensionId ||
      lastObservation.expiresAtMs <= Date.now() ||
      lastObservation.writeCustody === undefined
    ) {
      throw new GatewayServiceStopUnsafeError(
        "Gateway maintenance stop refused: a current suspension lease with verified write custody is required. The Gateway was not stopped; retry the update after lifecycle inspection is available.",
      );
    }
    const held = lastObservation.writeCustody.filter(({ count }) => count > 0);
    if (held.length) {
      throw new GatewayServiceStopUnsafeError(
        `Gateway maintenance stop refused: data at risk in owner phase ${held.map(({ phase, count }) => `${phase} (${count})`).join(", ")}. The Gateway was not stopped.`,
      );
    }
    return lastObservation;
  };
  const connection = params.control
    ? undefined
    : await (async () => {
        let port: number | undefined;
        if (!explicitDrain && !params.state.running && params.state.runtime?.status === "stopped") {
          port = await resolveUpdatedGatewayRestartPort({
            serviceEnv: params.state.env,
            serviceCommand: params.state.command,
          });
          const usage = await inspectPortUsage(port, { probeHosts: ["127.0.0.1"] });
          assertResidentCurrent();
          if (usage.status === "free") {
            // No resident needs control credentials or a lifecycle drain.
            return null;
          }
        }
        const { config, auth } = await resolveGatewayRestartProbeContext(params.state.env);
        port ??= await resolveUpdatedGatewayRestartPort({
          config,
          serviceEnv: params.state.env,
          serviceCommand: params.state.command,
        });
        const target = await createConfiguredGatewayLocalProbe(config).resolveWebSocketTarget(port);
        const controlAuth = await resolveReadOnlyLocalGatewayAuth({
          auth,
          authNone: config.gateway?.auth?.mode === "none",
          env: params.state.env,
        });
        return { config, controlAuth, port, target };
      })().catch((error: unknown) => {
        observationFailure = { error };
        return undefined;
      });
  assertResidentCurrent();
  const ownsLegacyListener = async (pid: number) => {
    if (!connection?.target) {
      return false;
    }
    // The configured local probe connects to IPv4 loopback, independently of bind mode.
    const usage = await inspectPortUsage(connection.port, { probeHosts: ["127.0.0.1"] });
    assertResidentCurrent();
    return usage.status === "busy" && allListenersOwnedByRuntimePid(usage.listeners, pid);
  };
  // The resident launcher (release installs, and runtime recovery of a Gateway
  // whose Node fails admission) stays the service's main process; its direct
  // child serves the port and stops with the service.
  const isServiceResident = async (pid: number | undefined) => {
    const runtimePid = params.state.runtime?.pid;
    if (pid === undefined || runtimePid === undefined) {
      return false;
    }
    if (pid === runtimePid) {
      return true;
    }
    if (!connection) {
      return false;
    }
    const usage = await inspectPortUsage(connection.port, { probeHosts: ["127.0.0.1"] });
    assertResidentCurrent();
    if (usage.status !== "busy") {
      return false;
    }
    if (usage.listeners.every((listener) => listener.pid === undefined)) {
      // No listener names its process (no lsof or ss, or ss cannot see the owner).
      // The Gateway that answered reported its own PID; its kernel parent ties it
      // to the service.
      return readLinuxProcessStat(pid)?.parentPid === runtimePid;
    }
    return usage.listeners.every(
      (listener) => listener.pid === pid && listener.ppid === runtimePid,
    );
  };
  const call = async <R>(
    method: string,
    args?: unknown,
    beforeDispatch?: () => void,
  ): Promise<R> => {
    assertResidentCurrent();
    if (params.control) {
      const result = await params.control.call<R>(method, args, () => {
        assertResidentCurrent();
        beforeDispatch?.();
      });
      assertResidentCurrent();
      return result;
    }
    if (!connection?.target) {
      throw observationFailure
        ? observationFailure.error
        : new Error("Gateway TLS certificate unavailable");
    }
    const { config, controlAuth, port, target } = connection;
    let observedBootId: string | undefined;
    const result = await callGatewayCli<R>({
      method,
      params: args,
      config,
      ...controlAuth,
      serviceTargetUrl: target.url,
      localPortOverride: port,
      ignoreEnvUrlOverride: true,
      tlsFingerprint: target.tlsFingerprint,
      // Handoff may wait for final writes within the original 30-second drain budget.
      timeoutMs: method === "gateway.suspend.handoff" ? 30_000 : 10_000,
      onHelloOk: (hello) => {
        observedBootId = hello.server.bootId;
      },
      assertDispatchCurrent: () => {
        assertResidentCurrent();
        if (bootId !== undefined && bootId !== observedBootId) {
          residentChanged = true;
          assertResidentCurrent();
        }
        bootId = observedBootId;
        beforeDispatch?.();
      },
    });
    assertResidentCurrent();
    return result;
  };
  if (connection === null) {
    // Rollback can revisit an already-stopped unit; retain the guarded native stop.
    return await finish();
  }
  let managerTimeout: number | undefined;
  let verifiedResident = false;
  try {
    managerTimeout =
      params.control?.stopTimeoutMs ?? (await readSystemdGatewayStopTimeout(params.state));
    const resident = await call<{ pid?: number; shutdownBudget?: GatewayShutdownStatus }>(
      "status",
      { includeChannelSummary: false },
    );
    if (await isServiceResident(resident.pid)) {
      residentBudget = resident.shutdownBudget;
      verifiedResident = true;
    }
  } catch (error) {
    observationFailure = { error };
  }
  assertResidentCurrent();
  // A resident whose installation was replaced underneath it refuses every
  // connection; it can neither report readiness nor accept new work, so
  // draining it is pointless and would only burn the deadline.
  const staleResident = async () => {
    const reason = classifyGatewayStaleConnectionError(observationFailure?.error);
    if (reason === "installation-replaced") {
      return true;
    }
    if (reason !== "legacy-handler-unavailable" || !params.state.running) {
      return false;
    }
    const legacy = await readLegacyGatewayLockIdentity(params.state.env);
    assertResidentCurrent();
    if (legacy?.state !== "alive" || legacy.pid !== params.state.runtime?.pid) {
      return false;
    }
    if (!(await ownsLegacyListener(legacy.pid))) {
      return false;
    }
    legacyStalePid = legacy.pid;
    return true;
  };
  if (!explicitDrain && (await staleResident())) {
    params.warn(
      "WARNING: The running Gateway's installation was replaced before this stop; it refuses connections, so lifecycle drain is skipped and it is stopped directly.",
    );
    return await finish();
  }
  if ((managerTimeout ?? 0) < GATEWAY_SERVICE_STOP_TIMEOUT_MS) {
    params.warn(
      `Gateway service stop timeout is ${managerTimeout === undefined ? "unverified" : `${managerTimeout}ms`} after policy refresh; preserving operator overrides and using lifecycle drain before stopping.`,
    );
  }
  // Shutdown budgets bound write settlement after the stop, not active work: the
  // stop aborts running turns, so wait for them at every budget. A drain prepare
  // reports ready while turns still run, so package updates wait for idle instead;
  // a busy result holds no lease and leaves admission open for continuations.
  try {
    if (explicitDrain) {
      const identity = await call<{ pid: number; processInstanceId: string }>("system.info", {});
      if (
        !(await isServiceResident(identity.pid)) ||
        typeof identity.processInstanceId !== "string" ||
        !identity.processInstanceId.trim()
      ) {
        throw new GatewayServiceStopUnsafeError(
          "Gateway maintenance stop refused: the resident process identity could not be verified.",
        );
      }
      processTarget = { pid: identity.pid, processInstanceId: identity.processInstanceId };
      verifiedResident = true;
    }
    let deadline = performance.now() + drainBudgetMs;
    const remaining = () => Math.max(1, deadline - performance.now());
    while (true) {
      assertSuspensionCurrent();
      try {
        if (!verifiedResident) {
          const identity = await call<{ pid: number }>("system.info", {});
          if (!(await isServiceResident(identity.pid))) {
            residentChanged = true;
            assertResidentCurrent();
          }
          verifiedResident = true;
        }
        // Reobserve the original lease without acquiring another after expiry.
        lastObservation = await call<GatewaySuspendPrepareResult>(
          "gateway.suspend.prepare",
          { requestId, drain: explicitDrain, terminalPolicy: "terminate" },
          assertSuspensionCurrent,
        );
        if (lastObservation.status !== "busy" && !suspensionId) {
          suspensionId = lastObservation.suspensionId;
          // Preflight does not spend the drain budget; a slow prepare does.
          deadline =
            performance.now() +
            Math.min(drainBudgetMs, Math.max(0, lastObservation.expiresAtMs - Date.now() - 15_000));
        }
        observationFailure = undefined;
      } catch (error) {
        assertResidentCurrent();
        observationFailure = { error };
      }
      assertResidentCurrent();
      assertSuspensionCurrent();
      if (!observationFailure && lastObservation?.status === "ready") {
        return await finish();
      }
      if (!explicitDrain && (await staleResident())) {
        params.warn(
          "WARNING: The running Gateway's installation was replaced during this stop; it refuses connections, so lifecycle drain is skipped and it is stopped directly.",
        );
        return await finish();
      }
      if (performance.now() >= deadline) {
        if (explicitDrain) {
          assertDrainLease();
        }
        const custody = observationFailure ? undefined : lastObservation?.writeCustody;
        const held = custody?.filter(({ count }) => count > 0);
        if (held?.length) {
          throw new GatewayServiceStopUnsafeError(
            `Gateway maintenance stop refused: data at risk in owner phase ${held.map(({ phase, count }) => `${phase} (${count})`).join(", ")}. The update drain deadline expired; the Gateway was not stopped.`,
          );
        }
        const budget = residentBudget ? `${residentBudget.timeoutMs}ms` : "unknown";
        const work =
          lastObservation?.blockers
            .map(({ kind, count, message }) => `${kind}=${count} (${message})`)
            .join(", ") || "admitted work";
        const countWork = (kind: string, fallback: number | undefined) =>
          lastObservation
            ? (lastObservation.blockers.find((blocker) => blocker.kind === kind)?.count ?? 0)
            : (fallback ?? "unknown");
        const roots = countWork("root-request", residentBudget?.activeWork?.rootRequests);
        const cron = countWork("cron-run", residentBudget?.activeWork?.cronRuns);
        const custodyNotice =
          custody === undefined
            ? `The resident build cannot distinguish migrations/backups from ordinary work in this observation.${observationFailure ? ` Current lifecycle observation unavailable (${coerceErrorMessage(observationFailure.error)}).` : ""}`
            : "No lifecycle write custody was reported.";
        const next =
          (managerTimeout ?? 0) >= GATEWAY_SERVICE_STOP_TIMEOUT_MS
            ? `the next Gateway starts with a ${GATEWAY_SERVICE_STOP_TIMEOUT_MS / 1_000}s service stop budget`
            : `the next Gateway requires ${GATEWAY_SERVICE_STOP_TIMEOUT_MS / 1_000}s, but the effective service timeout remains ${managerTimeout === undefined ? "unknown" : `${managerTimeout}ms`}`;
        params.warn(
          `WARNING: Gateway maintenance drain deadline reached: resident shutdown budget ${budget}; latest root-request=${roots}, cron-run=${cron}; stopping with ${work}. In-flight work may be interrupted. ${custodyNotice} ${next}.`,
        );
        return await finish();
      }
      const retryAfterMs =
        lastObservation && lastObservation.status !== "ready"
          ? lastObservation.retryAfterMs
          : 1_000;
      // A busy Gateway advises 20s; poll at the drain cadence so a finished turn
      // does not wait out most of the bounded budget (6 prepares per 30s).
      await sleep(
        Math.min(explicitDrain ? retryAfterMs : Math.min(retryAfterMs, 5_000), remaining()),
      );
    }
  } finally {
    if (suspensionId && !stopped) {
      // A successful stop ends the lease with the process. On refusal or a failed
      // stop, resume only the exact resident and token this invocation prepared.
      await call("gateway.suspend.resume", { suspensionId }).catch((error: unknown) =>
        params.warn(
          `WARNING: Could not resume Gateway suspension ${suspensionId}: ${coerceErrorMessage(error)}; the Gateway reopens admission automatically when the drain lease expires.`,
        ),
      );
    }
  }
}
