import { materializeErrorStack } from "../infra/error-graph-internal.js";
import {
  getProcessCleanupBudget,
  runWithProcessCleanupBudget,
  type ProcessCleanupBudget,
} from "../process/supervisor/cleanup-budget.js";
import { measureGatewayCloseStep } from "./restart-trace.js";
import type { GatewayPostReadySidecarHandle } from "./server-startup-sidecar-scheduler.js";

export type GatewaySidecarStopOwner = ReturnType<typeof createGatewaySidecarStopOwner>;

export function createGatewaySidecarStopOwner() {
  let registered = new Set<GatewayPostReadySidecarHandle>();
  let activeStop: Promise<void> | null = null;
  let failure: Error | undefined;
  let phase: "open" | "closing" | "sealed" = "open";
  let cleanupBudget: ProcessCleanupBudget | undefined;
  const remove = (sidecar: GatewayPostReadySidecarHandle) => {
    registered.delete(sidecar);
  };
  const publish = (...sidecars: GatewayPostReadySidecarHandle[]) => {
    if (phase === "sealed") {
      throw new Error("cannot publish a Gateway sidecar after shutdown sealed its owner");
    }
    for (const sidecar of sidecars) {
      registered.add(sidecar);
    }
    if (phase === "closing") {
      void stop();
    }
    return () => sidecars.forEach(remove);
  };
  const beginClose = () => {
    cleanupBudget ??= getProcessCleanupBudget();
    if (phase === "open") {
      phase = "closing";
    }
  };
  const stop = () => {
    beginClose();
    if (activeStop) {
      return activeStop;
    }
    const stopping = Promise.resolve().then(async () => {
      const failedSidecars = new Set<GatewayPostReadySidecarHandle>();
      failure = undefined;
      try {
        for (;;) {
          const sidecars = [...registered].filter((sidecar) => !failedSidecars.has(sidecar));
          if (sidecars.length === 0) {
            break;
          }
          sidecars.forEach(remove);
          const results = await Promise.allSettled(
            sidecars.map(
              async (sidecar) =>
                await measureGatewayCloseStep(
                  `shutdown.sidecar.${sidecar.name ?? sidecar.stop.name}`,
                  () => runWithProcessCleanupBudget(cleanupBudget, () => sidecar.stop()),
                ),
            ),
          );
          const pending = sidecars.filter(
            (_sidecar, index) => results[index]?.status === "rejected",
          );
          sidecars.forEach(remove);
          if (pending.length > 0) {
            const rejected = results.find((result) => result.status === "rejected");
            failure ??=
              rejected?.reason instanceof Error
                ? rejected.reason
                : new Error(String(rejected?.reason));
            materializeErrorStack(failure);
            for (const sidecar of pending) {
              failedSidecars.add(sidecar);
            }
          }
        }
        if (failure) {
          registered = new Set([...failedSidecars, ...registered]);
          throw failure;
        }
      } finally {
        activeStop = null;
      }
    });
    activeStop = stopping;
    void stopping.catch(() => {});
    return stopping;
  };

  const sealAndJoin = async () => {
    for (let pending = activeStop; pending; pending = activeStop) {
      try {
        await pending;
      } catch (error) {
        failure ??= error instanceof Error ? error : new Error(String(error));
        materializeErrorStack(failure);
      }
    }
    phase = "sealed";
    if (failure || registered.size > 0) {
      throw failure ?? new Error("Gateway sidecar cleanup did not complete");
    }
  };

  return {
    publish,
    remove,
    snapshot: (): readonly GatewayPostReadySidecarHandle[] => [...registered],
    beginClose,
    stop,
    sealAndJoin,
    async stopAndJoin(this: void) {
      try {
        await stop();
      } finally {
        await sealAndJoin();
      }
    },
  };
}
