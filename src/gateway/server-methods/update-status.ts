import { performance } from "node:perf_hooks";
import {
  validateUpdateHoldParams,
  validateUpdateRunsGetParams,
  validateUpdateRunsListParams,
  validateUpdateStatusParams,
  type UpdateHoldResult,
  type UpdateRunRecord as PublicUpdateRunRecord,
  type UpdateStatusResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { areDiagnosticsEnabledForProcess } from "../../infra/diagnostic-events.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  OcmUpdateCapabilitiesUnsupportedError,
  resolveOcmUpdateManager,
} from "../../infra/ocm-update-client.js";
import type { RestartSentinelPayload } from "../../infra/restart-sentinel.js";
import { normalizeUpdateChannel } from "../../infra/update-channels.js";
import { currentUpdateCheckLifecycle } from "../../infra/update-check-lifecycle.js";
import { buildUpdateRunDebugReport } from "../../infra/update-run-debug-report.js";
import {
  getUpdateRunAsync,
  getUpdateRunWithReconciliationAsync,
  getUpdateRunStatusAsync,
  listUpdateRunsAsync,
  reconcileAbandonedUpdateRunsAsync,
} from "../../infra/update-run-ledger.js";
import { toPublicUpdateRun } from "../../infra/update-run-record.js";
import { getUpdateEffectiveChannel } from "../../infra/update-startup.js";
import {
  getGatewayUpdateSchedule,
  refreshGatewayUpdateStatus,
} from "../../infra/update-status-schedule.js";
import { getUpdateAvailable, getUpdateSchedule } from "../../infra/update-status-state.js";
import { resolveExternalSupervisorGuidance } from "../../plugins/supervisor-guidance-runtime.js";
import {
  getGatewayRestartDrainSignal,
  getGatewaySuspendAdmissionPhase,
  tryBeginGatewayRootWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { createStageTimingTracker } from "../../shared/stage-timing.js";
import { formatControlPlaneActor, resolveControlPlaneActor } from "../control-plane-audit.js";
import { projectUpdateSchedule } from "../events.js";
import {
  getLatestUpdateRestartSentinel,
  prepareLatestUpdateRestartSentinel,
} from "../server-update-sentinel.js";
import type { GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

export const updateStatusHandlers: GatewayRequestHandlers = {
  "update.status": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateUpdateStatusParams, "update.status", respond)) {
      return;
    }
    const warn = (stage: string, error: unknown) =>
      context?.logGateway?.warn(`update.status ${stage} failed: ${formatErrorMessage(error)}`);
    const lifecycle = currentUpdateCheckLifecycle();
    const startedAt = areDiagnosticsEnabledForProcess() ? performance.now() : undefined;
    const timing =
      startedAt === undefined ? undefined : createStageTimingTracker(() => performance.now());
    let phase = "sentinel";
    const mark = (next: string) => {
      timing?.mark(phase);
      phase = next;
    };
    try {
      const immutable = lifecycle.installStatus?.status.installKind === "immutable";
      let manager = immutable
        ? null
        : await resolveOcmUpdateManager().catch((error: unknown) => {
            if (!(error instanceof OcmUpdateCapabilitiesUnsupportedError)) {
              throw error;
            }
            context?.logGateway?.warn(error.message);
            return null;
          });
      const managedRun = manager ? await manager.status() : null;
      if (manager && !manager.canStart && !managedRun) {
        manager = null;
      }
      let sentinel: RestartSentinelPayload | null;
      try {
        sentinel = manager ? null : await prepareLatestUpdateRestartSentinel(undefined, lifecycle);
      } catch (err) {
        warn("sentinel refresh", err);
        sentinel = getLatestUpdateRestartSentinel();
      }
      mark("checkout");
      const config = context?.getRuntimeConfig?.();
      if (!manager && (params.refreshCheckout === true || immutable) && context?.getRuntimeConfig) {
        try {
          await refreshGatewayUpdateStatus(context.getRuntimeConfig);
        } catch (err) {
          warn("update discovery", err);
          if (params.refreshCheckout === true) {
            respond(false, undefined, {
              code: "UNAVAILABLE",
              message: "Could not check the latest update. Try again.",
            });
            return;
          }
        }
      }
      mark("history");
      let runs = manager
        ? {
            activeRun: managedRun?.status === "running" ? managedRun : undefined,
            lastRun: managedRun?.status !== "running" ? (managedRun ?? undefined) : undefined,
          }
        : await getUpdateRunStatusAsync();
      mark("reconciliation");
      if (!manager && runs.activeRun) {
        let reconciled = false;
        try {
          reconciled = (await reconcileAbandonedUpdateRunsAsync()).length > 0;
        } catch (error) {
          warn("reconciliation", error);
        }
        if (reconciled) {
          runs = await getUpdateRunStatusAsync();
        }
      }
      const { activeRun, lastRun } = runs;
      const campaign = lifecycle.campaign;
      const campaignRunId = campaign?.getRunId();
      const campaignRun =
        !campaignRunId || lastRun?.runId === campaignRunId
          ? lastRun
          : activeRun?.runId === campaignRunId
            ? activeRun
            : await getUpdateRunAsync(campaignRunId).catch((error: unknown) => {
                warn("campaign run lookup", error);
                return undefined;
              });
      if (lifecycle.isCurrent() && !lifecycle.signal.aborted) {
        campaign?.reconcileRun(campaignRun);
      }
      mark("identity");
      let currentConfig = context?.getRuntimeConfig?.() ?? config;
      let effectiveChannel =
        normalizeUpdateChannel(currentConfig?.update?.channel) ??
        (currentConfig ? undefined : normalizeUpdateChannel(getUpdateSchedule()?.channel));
      if (!effectiveChannel) {
        try {
          effectiveChannel = await getUpdateEffectiveChannel();
        } catch (err) {
          warn("install identity", err);
        }
        currentConfig = context?.getRuntimeConfig?.() ?? currentConfig;
        effectiveChannel =
          normalizeUpdateChannel(currentConfig?.update?.channel) ?? effectiveChannel;
      }
      const schedule = currentConfig
        ? effectiveChannel
          ? getGatewayUpdateSchedule(currentConfig, effectiveChannel)
          : undefined
        : getUpdateSchedule();
      mark("response");
      const externalSupervisorGuidance = params.includeSupervisorGuidance
        ? await resolveExternalSupervisorGuidance("update", { config: currentConfig })
        : undefined;
      const result: UpdateStatusResult = {
        sentinel,
        ...(activeRun ? { activeRun: toPublicUpdateRun(activeRun) } : {}),
        ...(lastRun ? { lastRun: toPublicUpdateRun(lastRun) } : {}),
        updateAvailable: getUpdateAvailable(),
        ...(effectiveChannel ? { effectiveChannel } : {}),
        ...(schedule ? { schedule: projectUpdateSchedule(schedule, client?.connect.caps) } : {}),
        ...(externalSupervisorGuidance ? { externalSupervisorGuidance } : {}),
      };
      respond(true, result);
    } finally {
      if (timing && startedAt !== undefined && areDiagnosticsEnabledForProcess()) {
        timing.mark(phase);
        const { totalMs, stages } = timing.snapshot();
        if (performance.now() - startedAt >= 1_000) {
          try {
            context?.logGateway?.warn("update.status: slow request", {
              operation: "update.status",
              elapsedMs: totalMs,
              phaseDurationsMs: Object.fromEntries(
                stages.map(({ name, durationMs }) => [name, durationMs]),
              ),
            });
          } catch {}
        }
      }
    }
  },
  "update.hold": ({ params, respond, client, context }) => {
    if (!assertValidParams(params, validateUpdateHoldParams, "update.hold", respond)) {
      return;
    }
    const actor = resolveControlPlaneActor(client);
    const campaign = currentUpdateCheckLifecycle().campaign;
    const campaignBeforeHold = campaign?.getState();
    const ok = campaign?.hold() ?? false;
    const schedule = getUpdateSchedule();
    if (ok) {
      const heldCampaign = campaign?.getState();
      context?.logGateway?.info(
        `update.hold granted ${formatControlPlaneActor(actor)} holdUntilMs=${heldCampaign?.holdUntilMs} forceAtMs=${heldCampaign?.forceAtMs}`,
      );
    } else {
      const reason = !campaignBeforeHold
        ? "no campaign"
        : campaignBeforeHold.state === "applying"
          ? "applying"
          : "already held";
      context?.logGateway?.info(`update.hold refused ${formatControlPlaneActor(actor)}`, {
        reason,
      });
    }
    const result: UpdateHoldResult = {
      ok,
      ...(schedule ? { schedule: projectUpdateSchedule(schedule, client?.connect.caps) } : {}),
    };
    respond(true, result);
  },
  "update.runs.get": async ({ params, respond, context }) => {
    if (!assertValidParams(params, validateUpdateRunsGetParams, "update.runs.get", respond)) {
      return;
    }
    const respondRun = (run: PublicUpdateRunRecord | null) =>
      respond(true, {
        run,
        ...(params.debugReport && run ? { debugReport: buildUpdateRunDebugReport(run) } : {}),
      });
    if (params.runId.startsWith("ocm:")) {
      const manager = await resolveOcmUpdateManager();
      if (!manager) {
        respond(false, undefined, {
          code: "UNAVAILABLE",
          message: "The OCM update manager is unavailable for this Gateway.",
        });
        return;
      }
      respondRun(await manager.status(params.runId));
      return;
    }
    const admission = tryBeginGatewayRootWorkAdmission("ws:update.runs.get");
    if (!admission) {
      if (
        !getGatewayRestartDrainSignal().aborted ||
        getGatewaySuspendAdmissionPhase() !== "accepting"
      ) {
        respond(false, undefined, {
          code: "UNAVAILABLE",
          message: "update.runs.get unavailable during gateway restart or suspension",
        });
        return;
      }
      const run = await getUpdateRunAsync(params.runId);
      respondRun(run ? toPublicUpdateRun(run) : null);
      return;
    }
    try {
      const { run, reconciliationError } = await admission.run(async () => {
        const recorded = await getUpdateRunAsync(params.runId);
        return recorded?.status === "running"
          ? await getUpdateRunWithReconciliationAsync(params.runId)
          : { run: recorded, reconciliationError: undefined };
      });
      if (reconciliationError) {
        context?.logGateway?.warn(`update.runs.get reconciliation failed: ${reconciliationError}`);
      }
      respondRun(run ? toPublicUpdateRun(run) : null);
    } finally {
      admission.release();
    }
  },
  "update.runs.list": async ({ params, respond }) => {
    if (!assertValidParams(params, validateUpdateRunsListParams, "update.runs.list", respond)) {
      return;
    }
    respond(true, { runs: (await listUpdateRunsAsync(params)).map(toPublicUpdateRun) });
  },
};
