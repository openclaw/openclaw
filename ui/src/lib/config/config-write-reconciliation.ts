import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ConfigSnapshot } from "../../api/types.ts";
import { t } from "../../i18n/index.ts";
import { registerSettingsSidebarEnglish } from "../../i18n/locales/en-settings-sidebar.ts";
import {
  adoptConfigWriteAck,
  applyConfigSnapshot,
  comparableSnapshotRaw,
  configFormForSubmit,
  rebaseConfigDraft,
  resetConfigPendingChanges,
  resetStaleAutoSaveStatus,
  serializeFormForSubmit,
} from "./config-draft-model.ts";
import { configContentConflicts, configIncludesDraftEdits } from "./config-draft-replay.ts";
import {
  teardownFlushConfigDraft,
  type ConfigSubmission,
  type ConfigWriteCoordinatorContext,
} from "./config-gateway-operations.ts";
import {
  currentConfigConnectionEpoch,
  isCurrentConfigConnection,
  resolveEditableSnapshotConfig,
  type LoadConfigOptions,
  type RuntimeConfigState,
} from "./config-state-model.ts";

registerSettingsSidebarEnglish();

type ConfigWriteReceipt = ConfigSubmission & {
  client: GatewayBrowserClient;
  gatewayUrl: string;
  recoveryScope: string;
};

export type ConfigWriteFlight = {
  promise: Promise<unknown>;
  submission: ConfigWriteReceipt | null;
  snapshotAtDispatch: ConfigSnapshot | null;
};

export function createConfigWriteReconciliation({
  state,
  getFlight,
  invalidateConfigLoad,
  refreshConnectionState,
  refreshSnapshot,
  isDisposed,
  canSave,
  pauseAutoSaveDraftConnection,
  clearAutoSaveDraftConnection,
  resendDraft,
  publish,
  reconcileAppliedRefresh,
}: {
  state: RuntimeConfigState;
  getFlight: () => ConfigWriteFlight | null;
  invalidateConfigLoad: () => void;
  refreshConnectionState: ConfigWriteCoordinatorContext["refreshConnectionState"];
  refreshSnapshot: () => Promise<unknown>;
  isDisposed: () => boolean;
  canSave: () => boolean;
  pauseAutoSaveDraftConnection: () => void;
  clearAutoSaveDraftConnection: () => void;
  resendDraft: () => void;
  publish: () => void;
  reconcileAppliedRefresh: () => void;
}) {
  let lastSubmission: ConfigWriteReceipt | null = null;
  let hasInterruptedWrite = false;
  let interruptedSubmission: ConfigWriteReceipt | null = null;
  const clearInterruptedWrite = () => {
    hasInterruptedWrite = false;
    interruptedSubmission = null;
  };
  const unacknowledgedDraftWrite = () => {
    const submission = lastSubmission ?? interruptedSubmission;
    return submission &&
      !submission.ack &&
      !submission.rejected &&
      submission.operation !== "independent"
      ? submission
      : null;
  };
  const hasUnacknowledgedDraftWrite = () => unacknowledgedDraftWrite() !== null;
  const matchesGateway = (submission: ConfigWriteReceipt, client: GatewayBrowserClient | null) =>
    client !== null &&
    (submission.gatewayUrl === client.gatewayUrl ||
      gatewayCredentialScope(submission.gatewayUrl) === gatewayCredentialScope(client.gatewayUrl));
  const draftWriteMatchesCurrentGateway = () => {
    const submitted = unacknowledgedDraftWrite();
    return !submitted || matchesGateway(submitted, state.client);
  };
  const canWriteDraft = () => {
    if (draftWriteMatchesCurrentGateway()) {
      return true;
    }
    if (!state.client) {
      return false;
    }
    state.configAutoSaveStatus = "error";
    state.lastError = t("configView.writeGatewayChanged");
    return false;
  };
  const applySnapshot = (snapshot: ConfigSnapshot, options: LoadConfigOptions = {}) => {
    const submitted = unacknowledgedDraftWrite();
    applyConfigSnapshot(state, snapshot, {
      ...options,
      preservePendingChanges: submitted !== null || options.preservePendingChanges === true,
    });
    if (options.discardPendingChanges) {
      lastSubmission = null;
      clearInterruptedWrite();
      return;
    }
    const config = resolveEditableSnapshotConfig(snapshot);
    const revision = snapshot.configRevisionHash ?? snapshot.hash;
    const currentForm = submitted ? configFormForSubmit(state) : null;
    const snapshotRaw =
      submitted?.form && submitted.raw === state.configRawOriginal
        ? comparableSnapshotRaw(snapshot)
        : snapshot.raw;
    if (
      submitted &&
      matchesGateway(submitted, state.client) &&
      getFlight()?.submission !== submitted &&
      snapshot.hash &&
      config &&
      (snapshotRaw === submitted.raw ||
        (submitted.operation === "save" &&
          canSave() &&
          snapshot.valid !== false &&
          snapshot.hash !== state.configDraftBaseHash &&
          (serializeFormForSubmit(state) === submitted.raw ||
            (submitted.form &&
              currentForm &&
              !configContentConflicts(submitted.form, currentForm, config, "form"))) &&
          configIncludesDraftEdits(state.configFormOriginal, submitted.form, config)))
    ) {
      const ack = { config, hash: snapshot.hash };
      const confirmed =
        submitted.operation === "save" ||
        (Boolean(revision) && snapshot.appliedConfigHash === revision);
      const failureStatus = state.configAutoSaveStatus;
      const failureMessage = state.lastError;
      adoptConfigWriteAck(state, submitted, ack, { raw: snapshot.raw });
      if (confirmed) {
        lastSubmission = { ...submitted, ack };
        clearInterruptedWrite();
      }
      if ((!confirmed || state.configFormDirty) && state.configAutoSaveStatus !== "conflict") {
        state.configAutoSaveStatus = failureStatus === "conflict" ? "error" : failureStatus;
        state.lastError = failureMessage;
      } else if (confirmed && !state.configFormDirty) {
        state.lastError = null;
      }
    }
  };

  return {
    applySnapshot,
    canWriteDraft,
    get draftWriteTargetsDifferentGateway() {
      return state.client !== null && !draftWriteMatchesCurrentGateway();
    },
    unacknowledgedDraftWrite,
    hasUnacknowledgedDraftWrite,
    get latestSubmission() {
      return lastSubmission ?? interruptedSubmission;
    },
    get interrupted() {
      return hasInterruptedWrite;
    },
    createFlight() {
      const previousSubmission = unacknowledgedDraftWrite();
      const flight: ConfigWriteFlight = {
        promise: Promise.resolve(),
        submission: null,
        snapshotAtDispatch: state.configSnapshot,
      };
      const client = state.client;
      const epoch = currentConfigConnectionEpoch(state);
      const onSubmitted = (submission: ConfigSubmission) => {
        if (!client) {
          return;
        }
        const { gatewayUrl, recoveryScope } = client;
        const receipt = { ...submission, client, gatewayUrl, recoveryScope };
        if (!submission.ack && !submission.rejected) {
          flight.snapshotAtDispatch = state.configSnapshot;
        }
        flight.submission = receipt;
        if (!isDisposed() && isCurrentConfigConnection(state, client, epoch)) {
          lastSubmission = submission.rejected && previousSubmission ? previousSubmission : receipt;
          if (submission.ack) {
            clearInterruptedWrite();
          }
        }
        if (submission.ack && !isDisposed() && getFlight() === flight) {
          invalidateConfigLoad();
        }
      };
      return { flight, onSubmitted };
    },
    reconcileSettledFlight(
      flight: ConfigWriteFlight,
      uncertain: boolean,
      reconcileDraft?: () => void,
    ) {
      if (uncertain && state.configSnapshot && state.configSnapshot !== flight.snapshotAtDispatch) {
        applySnapshot(state.configSnapshot);
      }
      reconcileDraft?.();
      if (
        flight.submission?.rejected &&
        !hasUnacknowledgedDraftWrite() &&
        !state.configFormDirty &&
        state.configSnapshot
      ) {
        applyConfigSnapshot(state, state.configSnapshot);
        if (flight.submission.operation === "save") {
          resetStaleAutoSaveStatus(state);
          publish();
        }
      } else if (flight.submission?.rejected && hasUnacknowledgedDraftWrite()) {
        if (state.configAutoSaveStatus === "rejected") {
          state.configAutoSaveStatus = "error";
          state.lastError = t("configView.writeUnconfirmed");
        }
        void refreshSnapshot();
      }
    },
    flushDisposedFlight(
      client: GatewayBrowserClient,
      flight: ConfigWriteFlight,
      canDispatch: () => boolean,
    ) {
      void flight.promise.then(() => {
        const submitted = flight.submission;
        const ack = submitted?.ack ?? null;
        if (ack && submitted && matchesGateway(submitted, client)) {
          teardownFlushConfigDraft(state, client, submitted, ack, canDispatch);
        }
      });
    },
    retireConnection() {
      lastSubmission = null;
    },
    interrupt(submitted: ConfigWriteReceipt | null) {
      hasInterruptedWrite = true;
      interruptedSubmission = submitted?.ack ? null : submitted;
    },
    refreshInterrupted() {
      const interrupted = interruptedSubmission;
      const interruptedRaw = interrupted?.raw ?? null;
      if (interrupted && !interrupted.ack && !interrupted.rejected) {
        lastSubmission = interrupted;
      }
      const captureDraft = () => ({
        form: state.configForm ?? {},
        raw: state.configRaw,
        mode: state.configFormMode,
        originalRaw: state.configRawOriginal,
        dirty: state.configFormDirty,
        submittedRaw: state.configFormDirty ? serializeFormForSubmit(state) : state.configRaw,
      });
      let draftBefore: ReturnType<typeof captureDraft> | null = null;
      void refreshConnectionState({
        beforeApplySnapshot: () => {
          draftBefore = captureDraft();
        },
        preservePendingChanges: interruptedRaw !== null,
      }).then((loaded) => {
        if (isDisposed()) {
          return;
        }
        if (!loaded || !state.connected) {
          reconcileAppliedRefresh();
          return;
        }
        if (canWriteDraft()) {
          clearInterruptedWrite();
          const snapshotRaw = state.configSnapshot?.raw;
          const unchanged =
            draftBefore && comparableSnapshotRaw(state.configSnapshot) === draftBefore.originalRaw;
          if (interrupted && snapshotRaw !== interruptedRaw && lastSubmission?.ack) {
            if (state.configFormDirty) {
              pauseAutoSaveDraftConnection();
            } else {
              clearAutoSaveDraftConnection();
            }
          } else if (
            unchanged &&
            interrupted?.operation === "save" &&
            interrupted.form &&
            (interrupted.client === state.client ||
              (matchesGateway(interrupted, state.client) &&
                interrupted.recoveryScope &&
                interrupted.recoveryScope === state.client?.recoveryScope)) &&
            state.configFormDirty &&
            state.configFormMode === "form" &&
            state.configSnapshot?.hash === state.configDraftBaseHash
          ) {
            state.lastError = null;
            if (serializeFormForSubmit(state) === interruptedRaw) {
              state.configAutoSaveStatus = "idle";
              resendDraft();
            } else {
              pauseAutoSaveDraftConnection();
            }
          } else if (interruptedRaw !== null && snapshotRaw !== interruptedRaw) {
            if (draftBefore && unchanged && !draftBefore.dirty) {
              resetConfigPendingChanges(state);
            }
            const foreign = typeof snapshotRaw === "string" && !unchanged;
            if (foreign) {
              state.configFormDirty = true;
            }
            state.configAutoSaveStatus = foreign ? "conflict" : "error";
            state.lastError = foreign
              ? "config changed since last load; re-run config.get and retry"
              : t("configView.writeUnconfirmed");
          } else if (
            interrupted?.operation === "apply" &&
            unacknowledgedDraftWrite() === interrupted
          ) {
            state.configAutoSaveStatus = "error";
            state.lastError ??= t("configView.writeUnconfirmed");
          } else if (interruptedRaw !== null && state.configSnapshot?.raw === interruptedRaw) {
            if (state.configSnapshot.appliedConfigHash === undefined) {
              state.configNeedsApply = true;
            }
            const pendingDraft = state.configFormDirty ? captureDraft() : draftBefore;
            if (pendingDraft && pendingDraft.submittedRaw !== interruptedRaw) {
              rebaseConfigDraft(state);
              state.configForm = pendingDraft.form;
              state.configRaw = pendingDraft.raw;
              state.configFormMode = pendingDraft.mode;
              state.configFormDirty = true;
              pauseAutoSaveDraftConnection();
            } else {
              resetConfigPendingChanges(state);
              state.configAutoSaveStatus = "idle";
              clearAutoSaveDraftConnection();
            }
          }
        }
        publish();
        reconcileAppliedRefresh();
      });
    },
    clear() {
      lastSubmission = null;
      clearInterruptedWrite();
    },
  };
}
