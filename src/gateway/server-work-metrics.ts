import { areDiagnosticsEnabledForProcess } from "../infra/diagnostic-events.js";
import {
  createGatewayActiveWorkSnapshot,
  type GatewayActiveWorkInspectors,
} from "../infra/gateway-active-work.js";
import { onGatewayWorkMetricsChanged } from "../infra/gateway-work-metrics-events.js";
import {
  gatewayWorkMetricsDemand,
  hasGatewayWorkMetricsListeners,
  publishGatewayWorkMetrics,
} from "../infra/gateway-work-metrics.js";
import { runWithMainThreadTask } from "../infra/main-thread-stall.js";
import type { SubsystemLogger } from "../logging/subsystem.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { createGatewayServerActiveWorkInspectors } from "./server-active-work.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { createVisibleActiveSessionRunCounts } from "./session-active-run-counts.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";

/** Share the server's activity view with maintenance and the lifetime-owned exporter source. */
export function startGatewayActiveWork(
  runtime: {
    gatewayRequestContext: GatewayRequestContext;
    registerGatewayLifetimeSidecars: (sidecar: { stop: () => Promise<void> }) => void;
  },
  log: SubsystemLogger,
): Partial<GatewayActiveWorkInspectors> {
  const context = runtime.gatewayRequestContext;
  const inspectors = createGatewayServerActiveWorkInspectors(context);
  runtime.registerGatewayLifetimeSidecars(startGatewayWorkMetrics({ context, inspectors, log }));
  return inspectors;
}

/** Projects existing owner facts after changes; scraping never acquires session rows. */
export function startGatewayWorkMetrics(params: {
  context: Pick<GatewayRequestContext, "sessionRowProjectionOwner" | "resolveGatewayContext">;
  inspectors: Partial<GatewayActiveWorkInspectors>;
  log: SubsystemLogger;
}) {
  let stopped = false;
  let dirty = false;
  let scheduled: ReturnType<typeof setImmediate> | undefined;
  let pending: Promise<void> | undefined;
  let unsubscribeSessionChanges: (() => void) | undefined;
  const countRuns = createVisibleActiveSessionRunCounts(params.context.resolveGatewayContext);
  publishGatewayWorkMetrics(undefined);
  const needed = () => areDiagnosticsEnabledForProcess() && hasGatewayWorkMetricsListeners();

  const refresh = async () => {
    if (!needed()) {
      return;
    }
    const projection = getSessionRowProjection(params.context);
    if (!projection) {
      countRuns.clear();
      return;
    }
    await projection.withSelectionPreparation(async () => {
      do {
        await projection.prepareSelection({ yieldForCatalog: true });
        if (stopped || !needed() || projection !== getSessionRowProjection(params.context)) {
          return;
        }
      } while (projection.needsSelectionPreparation());
      const sessions = countRuns.read(projection);
      const { agentRuns, chatRuns, queuedTurns } = createGatewayActiveWorkSnapshot(
        params.inspectors,
      ).counts;
      publishGatewayWorkMetrics({ sessions, work: { agentRuns, chatRuns, queuedTurns } });
    });
  };
  const changed = () => {
    if (stopped) {
      return;
    }
    if (!needed()) {
      if (unsubscribeSessionChanges) {
        unsubscribeSessionChanges();
        unsubscribeSessionChanges = undefined;
        countRuns.clear();
        dirty = false;
        if (scheduled) {
          clearImmediate(scheduled);
          scheduled = undefined;
        }
        publishGatewayWorkMetrics(undefined);
      }
      return;
    }
    if (!unsubscribeSessionChanges) {
      const stopFacts = sessionChanges.subscribeProjection(countRuns.sessionChanged);
      const stopNotifications = sessionChanges.subscribe(changed);
      unsubscribeSessionChanges = () => {
        stopFacts();
        stopNotifications();
      };
    }
    dirty = true;
    if (scheduled || pending) {
      return;
    }
    scheduled = runInDetachedAsyncContext(() =>
      setImmediate(() => {
        scheduled = undefined;
        dirty = false;
        pending = runWithMainThreadTask("gateway:work-metrics", refresh)
          .catch((error: unknown) => {
            if (!stopped) {
              countRuns.clear();
              publishGatewayWorkMetrics(undefined);
              params.log.warn("Live work metric projection failed", { error });
            }
          })
          .finally(() => {
            pending = undefined;
            if (dirty) {
              changed();
            }
          });
      }),
    );
    scheduled.unref();
  };
  const unsubscribeWorkChanges = onGatewayWorkMetricsChanged((change) => {
    if (unsubscribeSessionChanges) {
      countRuns.workChanged(change);
    }
    changed();
  });
  gatewayWorkMetricsDemand.onChanged = changed;
  changed();
  return {
    name: "work-metrics",
    stop: async () => {
      stopped = true;
      unsubscribeSessionChanges?.();
      countRuns.clear();
      unsubscribeWorkChanges();
      gatewayWorkMetricsDemand.onChanged = () => {};
      if (scheduled) {
        clearImmediate(scheduled);
        scheduled = undefined;
      }
      publishGatewayWorkMetrics(undefined);
      await pending;
    },
  };
}
