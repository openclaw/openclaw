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
import { createVisibleActiveSessionRunProjector } from "./server-methods/session-active-runs.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { tryResolveSessionCompatibilityOwnerAgentId } from "./session-request-agent.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import { createSessionRowSelection } from "./session-row-selection.js";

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
  publishGatewayWorkMetrics(undefined);
  const needed = () => areDiagnosticsEnabledForProcess() && hasGatewayWorkMetricsListeners();

  const refresh = async () => {
    if (!needed()) {
      return;
    }
    const projection = getSessionRowProjection(params.context);
    if (!projection) {
      return;
    }
    await projection.withSelectionPreparation(async () => {
      do {
        await projection.prepareSelection({ yieldForCatalog: true });
        if (stopped || !needed() || projection !== getSessionRowProjection(params.context)) {
          return;
        }
      } while (projection.needsSelectionPreparation());
      const { cfg, scope, rowContext } = projection.state;
      const projectRun = createVisibleActiveSessionRunProjector(
        rowContext.projectedAgentRuns,
        undefined,
        params.context.resolveGatewayContext,
        projection.physicalPaths,
      );
      const candidates = projection.selectEntries(
        { candidateSessionIdsOrKeys: projectRun.candidateSessionIdsOrKeys(), sortBy: null },
        true,
      );
      // Federation must pick the physical owner before archive and activity filtering.
      const selection = createSessionRowSelection(cfg, scope({}), true, () => rowContext);
      for (const row of candidates) {
        selection.add(row);
      }
      const selected = selection.read(undefined, candidates);
      const sessions = { running: 0, queued: 0 };
      for (const [key] of selected.entries(false)) {
        const row = selected.get(key)!;
        if (row.selection.isCronRun || row.selection.isPhantom) {
          continue;
        }
        const active = projectRun({
          storePath: row.storeTarget.storePath,
          requestedKey: row.key,
          canonicalKey: row.key,
          sessionId: row.entry.sessionId,
          agentId: row.agentId,
          defaultAgentId: tryResolveSessionCompatibilityOwnerAgentId(cfg, row.key),
        });
        if (active.active) {
          sessions[active.status === "queued" ? "queued" : "running"]++;
        }
      }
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
        dirty = false;
        if (scheduled) {
          clearImmediate(scheduled);
          scheduled = undefined;
        }
        publishGatewayWorkMetrics(undefined);
      }
      return;
    }
    unsubscribeSessionChanges ??= sessionChanges.subscribe(changed);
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
  const unsubscribeWorkChanges = onGatewayWorkMetricsChanged(changed);
  gatewayWorkMetricsDemand.onChanged = changed;
  changed();
  return {
    name: "work-metrics",
    stop: async () => {
      stopped = true;
      unsubscribeSessionChanges?.();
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
