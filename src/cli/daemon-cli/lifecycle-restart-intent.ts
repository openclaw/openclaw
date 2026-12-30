import { setTimeout as delay } from "node:timers/promises";
import { resolveLaunchAgentLabel } from "../../daemon/launchd-label.js";
import { mergeGatewayServiceEnv } from "../../daemon/service-env-merge.js";
import { assertGatewayServiceUpdateCurrent } from "../../daemon/service-update-authority.js";
import type { GatewayService } from "../../daemon/service.js";
import { resolveSystemdServiceName } from "../../daemon/systemd-service-files.js";
import { readGatewayOwnerLease } from "../../infra/gateway-owner-lease.js";
import { StateDatabaseOfflineMaintenanceError } from "../../infra/gateway-state-owner-errors.js";
import { GatewayRestartPreparationError } from "../../infra/restart-intent-error.js";
import {
  clearGatewayRestartIntentSync,
  type GatewayRestartIntent,
  type GatewayRestartIntentLegacyProcess,
  type GatewayRestartIntentService,
  prepareGatewayRestartIntentLegacyProcess,
  writeGatewayRestartIntentSync,
  writeGatewayServiceRestartIntentSync,
} from "../../infra/restart-intent.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { releaseOpenClawStateDatabaseCustody } from "../../state/openclaw-state-db-cache.js";

const STARTUP_WAIT_MS = 60_000;
const STARTUP_POLL_MS = 500;

function isGatewayOwnerPending(env: NodeJS.ProcessEnv): boolean {
  try {
    const owner = readGatewayOwnerLease({ env });
    return !owner || owner.state === "dead";
  } catch (error) {
    return error instanceof StateDatabaseOfflineMaintenanceError;
  }
}

export function createServiceRestartIntent(params: {
  serviceNoun: string;
  service: GatewayService;
  intent?: GatewayRestartIntent;
}) {
  let recorded = false;
  let env = process.env;
  const record = async () => {
    const runtime = await params.service.readRuntime(process.env).catch(() => null);
    assertGatewayServiceUpdateCurrent();
    const nativeService = process.platform === "linux" || process.platform === "darwin";
    let service: GatewayRestartIntentService | undefined;
    let legacyProcess: GatewayRestartIntentLegacyProcess | undefined;
    if (nativeService) {
      try {
        const command = await params.service.readCommand(process.env, { requireEffective: true });
        assertGatewayServiceUpdateCurrent();
        if (!command) {
          throw new GatewayRestartPreparationError("service-command");
        }
        env = mergeGatewayServiceEnv(process.env, command);
        service =
          process.platform === "linux"
            ? {
                kind: "systemd",
                name: runtime?.systemd?.unit ?? resolveSystemdServiceName(process.env),
              }
            : { kind: "launchd", name: resolveLaunchAgentLabel(process.env) };
        legacyProcess = await prepareGatewayRestartIntentLegacyProcess({
          env,
          command,
          runtimePid: runtime?.pid,
          readRuntime: () => params.service.readRuntime(process.env),
          assertCurrent: assertGatewayServiceUpdateCurrent,
        });
      } catch {
        assertGatewayServiceUpdateCurrent();
        throw new GatewayRestartPreparationError("service-command");
      }
    }
    assertGatewayServiceUpdateCurrent();
    const options = {
      env,
      reason: "gateway.restart",
      ...(params.intent ? { intent: params.intent } : {}),
    };
    recorded = service
      ? writeGatewayServiceRestartIntentSync({
          ...options,
          service,
          legacyProcess,
          nativeStopped: runtime?.status === "stopped" && runtime.pid === undefined,
          assertCurrent: assertGatewayServiceUpdateCurrent,
        })
      : writeGatewayRestartIntentSync({ ...options, targetPid: runtime?.pid });
    await releaseOpenClawStateDatabaseCustody();
  };
  return {
    prepare: async () => {
      if (params.serviceNoun !== "Gateway" || recorded) {
        return;
      }
      const deadline = performance.now() + STARTUP_WAIT_MS;
      let lastAttempt = false;
      for (;;) {
        try {
          return await record();
        } catch (error) {
          if (
            lastAttempt ||
            !(error instanceof GatewayRestartPreparationError) ||
            (error.reason !== "serving-owner" && error.reason !== "intent-recording") ||
            performance.now() >= deadline
          ) {
            throw error;
          }
        }
        let pending = isGatewayOwnerPending(env);
        lastAttempt = !pending;
        do {
          await delay(STARTUP_POLL_MS, undefined, { signal: getAsyncWorkSignal() });
          const runtime = await params.service.readRuntime(process.env).catch(() => null);
          if (runtime?.status !== "running") {
            lastAttempt = true;
            break;
          }
          pending = isGatewayOwnerPending(env);
        } while (pending && performance.now() < deadline);
      }
    },
    clear: () => {
      if (recorded) {
        assertGatewayServiceUpdateCurrent();
        clearGatewayRestartIntentSync(env);
        recorded = false;
      }
    },
  };
}
