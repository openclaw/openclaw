// Canonical confirmation gate for the Control UI's disruptive update action.
// Every affordance that can start an update routes its first click here, so no
// surface dispatches an unconfirmed update or drifts from the shared policy.
// The dialog itself loads lazily: startup pays nothing for a confirmation the
// operator has not opened.
import type { UpdateRunRecord } from "../../../src/infra/update-run-record.ts";
import type { UpdateAvailable, UpdateScheduleState } from "../api/types.ts";
import { UserFacingError } from "../lib/connection-error.ts";
import { t } from "../lib/reactive/i18n.ts";
import {
  isStaleChunkImportError,
  retryControlUiImport,
  scheduleStaleChunkReload,
} from "./stale-chunk-reload.ts";

/** The live server-owned run and request state shown by the update dialog. */
export type UpdateProgress = {
  run: UpdateRunRecord | null;
  /** An update request, run, or outcome reconciliation is still pending. */
  busy: boolean;
  connected: boolean;
  /** This connection first saw the run before its restart phase and has served since. */
  seenBeforeRestart: boolean;
  /** The current connection has read this run, so its timing is live. */
  live: boolean;
  /** Set once the update produced a definitive failure. */
  failure: string | null;
  /** Reading fresh progress failed; the retained run remains authoritative. */
  readError?: string | null;
};

// Keep the lazy confirmation entry independent of the application context.
export function createUpdateProgressWatcher(context: {
  gateway: {
    snapshot: { phase: string };
    subscribe: (listener: () => void) => () => void;
  };
  overlays: {
    snapshot: {
      updateRun: UpdateRunRecord | null;
      updateRunSeenBeforeRestart: boolean;
      updateRunLive: boolean;
      updateRunning: boolean;
      updateReconciliationPending: boolean;
      updateStatusBanner: { tone: string; text: string; source?: "read" } | null;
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
        run: update.updateRun,
        busy: update.updateRunning || update.updateReconciliationPending,
        connected: context.gateway.snapshot.phase === "connected",
        seenBeforeRestart: update.updateRunSeenBeforeRestart,
        live: update.updateRunLive,
        failure: banner && banner.tone !== "info" && banner.source !== "read" ? banner.text : null,
        readError:
          update.updateStatusCheckBanner?.text ?? (banner?.source === "read" ? banner.text : null),
      });
    };
    // Deliver ordered progress receipts, including subscribe-time state, to the dialog.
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
  /** Refreshes source-owned target details before retry confirmation. */
  prepareRetry?: () => Promise<{
    updateAvailable: UpdateAvailable | null;
    updateSchedule: UpdateScheduleState | null;
  } | null>;
  /** Required for native dispatch; reads current application-owned authority at the action. */
  canStartNativeUpdate?: () => boolean;
  /** Reconfirm a fresh Gateway target if the native bridge disappears. */
  prepareGatewayFallback?: ConfirmAndStartUpdateParams["prepareRetry"];
  onReviewUpdate?: () => void;
  onAcknowledge?: () => void;
  /**
   * True only where the surface can hand a confirmed update to the macOS app
   * and recover from its decline event. Surfaces without that listener stay on
   * the Gateway route so a declined handoff cannot end in silence.
   */
  viaNativeApp: boolean;
  /** Owner-held target captured before loading or showing confirmation. */
  isCurrentTarget: () => boolean;
  startGatewayUpdate: () => void;
  /**
   * Streams the update lifecycle so the dialog can stay open and report it.
   * A surface that cannot supply one closes on confirm instead of holding a
   * dialog it can never update; the ambient surfaces narrate from there.
   */
  watchUpdateProgress?: (listener: (progress: UpdateProgress) => void) => () => void;
};

export async function confirmAndStartUpdate(params: ConfirmAndStartUpdateParams): Promise<void> {
  const { confirmAndStartUpdateRuntime } = await retryControlUiImport(
    () => import("./update-confirmation.runtime.tsx"),
  ).catch((error: unknown) => {
    if (!isStaleChunkImportError(error)) {
      throw error;
    }
    // Failed styles cannot be retried in place; a fresh document loads the refreshed assets.
    void scheduleStaleChunkReload();
    throw new UserFacingError(t("lazyView.staleSubtitle"), { cause: error });
  });
  await confirmAndStartUpdateRuntime(params);
}
