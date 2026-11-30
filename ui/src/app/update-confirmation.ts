// Canonical confirmation gate for the Control UI's disruptive update action.
// Every affordance that can start an update routes its first click here, so no
// surface dispatches an unconfirmed update or drifts from the shared policy.
// The dialog itself loads lazily: startup pays nothing for a confirmation the
// operator has not opened.
import type { UpdateRunRecord } from "../../../src/infra/update-run-record.ts";
import type { UpdateAvailable, UpdateScheduleState } from "../api/types.ts";
import type { ApplicationUpdateOverlaySnapshot } from "./overlays-types.ts";

/** The live server-owned run and request state shown by the update dialog. */
export type UpdateProgress = {
  requestToken?: symbol | null;
  run: UpdateRunRecord | null;
  /** An update request, run, or outcome reconciliation is still pending. */
  busy: boolean;
  connected: boolean;
  /** Set once the update produced a definitive failure. */
  failure: string | null;
  retryable?: boolean;
  deliveryUnknown?: boolean;
  installOwner?: ApplicationUpdateOverlaySnapshot["updateInstallOwner"];
  admissionRefused?: boolean;
  /** Reading fresh progress failed; the retained run remains authoritative. */
  readError?: string | null;
};

export type WatchUpdateProgress = (
  listener: (progress: UpdateProgress) => void,
  target?: string | symbol,
) => () => void;

// Keep the lazy confirmation entry independent of the application context.
export function createUpdateProgressWatcher(context: {
  gateway: {
    snapshot: { phase: string };
    subscribe: (listener: () => void) => () => void;
  };
  overlays: {
    snapshot: Pick<
      ApplicationUpdateOverlaySnapshot,
      | "updateRequestToken"
      | "updateRequestOutcome"
      | "updateRun"
      | "updateAdmissionFailure"
      | "updateInstallOwner"
      | "updateStatusBanner"
      | "updateStatusCheckBanner"
    >;
    subscribe: (listener: () => void) => () => void;
  };
}): WatchUpdateProgress {
  return (listener, target) => {
    const emit = () => {
      const update = context.overlays.snapshot;
      const watchingRequest = typeof target === "symbol";
      const ownRequest = watchingRequest && update.updateRequestToken === target;
      const response = ownRequest ? update.updateRequestOutcome : null;
      const accepted = response && "runId" in response ? response : null;
      const runId = typeof target === "string" ? target : accepted?.runId;
      const shared = update.updateRun?.runId === runId ? update.updateRun : null;
      const run = accepted?.run ?? shared;
      const admission = ownRequest ? update.updateAdmissionFailure : null;
      const installOwner = ownRequest ? update.updateInstallOwner : null;
      const outcome = admission ?? (response && "banner" in response ? response.banner : null);
      const statusCheck = update.updateStatusCheckBanner;
      listener({
        ...(watchingRequest ? { requestToken: update.updateRequestToken ?? null } : {}),
        run,
        busy: run ? run.status === "running" : ownRequest && !outcome && !installOwner,
        connected: context.gateway.snapshot.phase === "connected",
        failure:
          outcome && outcome.tone !== "info" && outcome.source !== "read" ? outcome.text : null,
        ...(outcome?.retryable === false ? { retryable: false } : {}),
        ...(response && "deliveryUnknown" in response && response.deliveryUnknown
          ? { deliveryUnknown: true }
          : {}),
        ...(installOwner ? { installOwner } : {}),
        ...(admission ? { admissionRefused: true } : {}),
        readError:
          (shared || (statusCheck?.mode === "manual" && (run || outcome || installOwner))
            ? statusCheck?.text
            : null) ??
          accepted?.readError ??
          (shared && update.updateStatusBanner?.source === "read"
            ? update.updateStatusBanner.text
            : null),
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
  onAcknowledge?: (runId: string) => void;
  /**
   * True only where the surface can hand a confirmed update to the macOS app
   * and recover from its decline event. Surfaces without that listener stay on
   * the Gateway route so a declined handoff cannot end in silence.
   */
  viaNativeApp: boolean;
  /** Owner-held target captured before loading or showing confirmation. */
  isCurrentTarget: () => boolean;
  startGatewayUpdate: (requestToken?: symbol) => void;
  /**
   * Streams the update lifecycle so the dialog can stay open and report it.
   * A surface that cannot supply one closes on confirm instead of holding a
   * dialog it can never update; the ambient surfaces narrate from there.
   */
  watchUpdateProgress?: WatchUpdateProgress;
};

export async function confirmAndStartUpdate(params: ConfirmAndStartUpdateParams): Promise<void> {
  const { confirmAndStartUpdateRuntime } = await import("./update-confirmation.runtime.tsx");
  await confirmAndStartUpdateRuntime(params);
}
