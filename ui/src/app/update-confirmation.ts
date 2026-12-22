import type { UpdateRunRecord } from "../../../src/infra/update-run-record.ts";
import type {
  ExternalSupervisorGuidance,
  UpdateAvailable,
  UpdateScheduleState,
} from "../api/types.ts";
import { UserFacingError } from "../lib/connection-error.ts";
import { t } from "../lib/reactive/i18n.ts";
import {
  isStaleChunkImportError,
  retryControlUiImport,
  scheduleStaleChunkReload,
} from "./stale-chunk-reload.ts";

export type UpdateProgress = {
  reason?: string;
  externalSupervisorGuidance?: ExternalSupervisorGuidance | null;
  run: UpdateRunRecord | null;
  busy: boolean;
  connected: boolean;
  restartScheduled: boolean;
  live: boolean;
  failure: string | null;
  failureDetails?: string;
  readError?: string | null;
};

export function createUpdateProgressWatcher(context: {
  gateway: {
    snapshot: { phase: string };
    subscribe: (listener: () => void) => () => void;
  };
  overlays: {
    snapshot: {
      externalSupervisorGuidance?: ExternalSupervisorGuidance | null;
      updateRun: UpdateRunRecord | null;
      updateRunRestartScheduled: boolean;
      updateRunLive: boolean;
      updateRunning: boolean;
      updateReconciliationPending: boolean;
      updateStatusBanner: {
        tone: string;
        text: string;
        details?: string;
        source?: "read";
        reason?: string;
      } | null;
      updateStatusCheckBanner: { text: string } | null;
    };
    subscribe: (listener: () => void) => () => void;
  };
}): (listener: (progress: UpdateProgress) => void) => () => void {
  return (listener) => {
    const emit = () => {
      const update = context.overlays.snapshot;
      const banner = update.updateStatusBanner;
      listener({
        externalSupervisorGuidance: update.externalSupervisorGuidance,
        run: update.updateRun,
        reason: update.updateRun?.reason ?? banner?.reason,
        busy: update.updateRunning || update.updateReconciliationPending,
        connected: context.gateway.snapshot.phase === "connected",
        restartScheduled: update.updateRunRestartScheduled,
        live: update.updateRunLive,
        failure: banner && banner.tone !== "info" && banner.source !== "read" ? banner.text : null,
        failureDetails: banner?.details,
        readError:
          update.updateStatusCheckBanner?.text ?? (banner?.source === "read" ? banner.text : null),
      });
    };
    const stops = [context.overlays, context.gateway].map((source) => source.subscribe(emit));
    emit();
    return () => stops.forEach((stop) => stop());
  };
}

export type ConfirmAndStartUpdateParams = {
  updateAvailable: UpdateAvailable | null;
  updateSchedule: UpdateScheduleState | null;
  existingRun?: UpdateRunRecord;
  onCheckStatus?: () => Promise<boolean>;
  prepareRetry?: () => Promise<{
    updateAvailable: UpdateAvailable | null;
    updateSchedule: UpdateScheduleState | null;
  } | null>;
  canStartNativeUpdate?: () => boolean;
  prepareGatewayFallback?: ConfirmAndStartUpdateParams["prepareRetry"];
  onReviewUpdate?: () => void;
  onAcknowledge?: () => void;
  viaNativeApp: boolean;
  isCurrentTarget: () => boolean;
  startGatewayUpdate: () => void;
  watchUpdateProgress?: (listener: (progress: UpdateProgress) => void) => () => void;
};

export async function confirmAndStartUpdate(params: ConfirmAndStartUpdateParams): Promise<void> {
  const { confirmAndStartUpdateRuntime } = await retryControlUiImport(
    () => import("./update-confirmation.runtime.tsx"),
  ).catch((error: unknown) => {
    if (!isStaleChunkImportError(error)) {
      throw error;
    }
    void scheduleStaleChunkReload();
    throw new UserFacingError(t("lazyView.staleSubtitle"), { cause: error });
  });
  await confirmAndStartUpdateRuntime(params);
}
