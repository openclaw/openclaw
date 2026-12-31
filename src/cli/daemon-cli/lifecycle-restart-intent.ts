import { setTimeout as delay } from "node:timers/promises";
import { resolveGatewayStartupTiming } from "../../commands/gateway-startup-timing.js";
import { resolveLaunchAgentLabel } from "../../daemon/launchd-label.js";
import { mergeGatewayServiceEnv } from "../../daemon/service-env-merge.js";
import { assertGatewayServiceUpdateCurrent } from "../../daemon/service-update-authority.js";
import type { GatewayService } from "../../daemon/service.js";
import { resolveSystemdServiceName } from "../../daemon/systemd-service-files.js";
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

const MAX_RETRIES = 3;

export function createServiceRestartIntent(params: {
  serviceNoun: string;
  service: GatewayService;
  intent?: GatewayRestartIntent;
  onWait?: () => void;
}) {
  let recorded = false;
  let waited = false;
  let env = process.env;
  const onWait = () => {
    if (!waited) {
      waited = true;
      params.onWait?.();
    }
  };
  const readRuntime = async (deadline: number) => {
    for (;;) {
      const runtime = await params.service.readRuntime(process.env).catch(() => null);
      const inTransition =
        (runtime?.state === "activating" && runtime.pid === undefined) ||
        runtime?.state === "deactivating";
      if (!inTransition || performance.now() >= deadline) {
        return runtime;
      }
      onWait();
      await delay(500, undefined, { signal: getAsyncWorkSignal() });
    }
  };
  const record = async (runtime: Awaited<ReturnType<typeof readRuntime>>, deadline: number) => {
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
          deadline,
          onWait,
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
      const deadline = performance.now() + resolveGatewayStartupTiming().deadlineMs;
      let runtime = await readRuntime(deadline);
      for (let retries = 0; ; retries += 1) {
        try {
          return await record(runtime, deadline);
        } catch (error) {
          if (!(error instanceof GatewayRestartPreparationError) || retries >= MAX_RETRIES) {
            throw error;
          }
          const current = await readRuntime(deadline);
          if (current?.pid === runtime?.pid && error.reason !== "intent-recording") {
            throw error;
          }
          runtime = current;
        }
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
