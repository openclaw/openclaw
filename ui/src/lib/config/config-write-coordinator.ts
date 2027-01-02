import { sleepWithAbort } from "@openclaw/retry";
import { createDeferredCore, type Deferred } from "../../../../src/shared/deferred.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { pendingReconnectReply } from "../../app/connection-bootstrap.ts";
import { hasOperatorReadAccess } from "../../app/operator-access.ts";
import { t } from "../../i18n/index.ts";
import { registerSettingsSidebarEnglish } from "../../i18n/locales/en-settings-sidebar.ts";
import { formatUiError } from "../format-error.ts";
import { createConfigAutoSaveSchedule } from "./config-autosave-schedule.ts";
import { createConfigDraftDiscard } from "./config-draft-discard.ts";
import {
  removeConfigFormValue,
  stageDefaultAgentConfigEntry,
  updateConfigFormValue,
  updateConfigRawValue,
} from "./config-draft-model.ts";
import { configIncludesPatch } from "./config-draft-replay.ts";
import { createConfigExternalSaveStatus } from "./config-external-save-status.ts";
import { createConfigFieldDiscard } from "./config-field-discard.ts";
import {
  executeConfigExternalMutation,
  loadConfig,
  refreshDraft,
  refreshConfigAfterMutation,
  submitConfigDraft,
  type ConfigSubmissionObserver,
  type ConfigFieldFailureReporter,
  type ConfigWriteCoordinator,
  type ConfigMethod,
  type ConfigWriteCoordinatorContext,
  type RuntimeConfigExternalMutationOptions,
  type RuntimeConfigExternalMutationResult,
} from "./config-gateway-operations.ts";
import { createConfigPatchCoordinator } from "./config-patch-coordinator.ts";
import {
  currentConfigConnectionEpoch,
  currentConfigRead,
  invalidateConfigConnection,
  isCurrentConfigConnection,
  nextRequestVersion,
  resolveEditableSnapshotConfig,
} from "./config-state-model.ts";
import {
  createConfigWriteReconciliation,
  type ConfigWriteFlight,
} from "./config-write-reconciliation.ts";

registerSettingsSidebarEnglish();

const CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS = 800;

export function createConfigWriteCoordinator({
  state,
  gateway,
  publish,
  run,
  mutate,
  resetLoads,
  resetConfigLoad,
  refreshConnectionState,
  scheduleBackground,
  canCallConfigMethod,
  appliedRefresh,
  isDisposed,
}: ConfigWriteCoordinatorContext): ConfigWriteCoordinator {
  let inFlight: ConfigWriteFlight | null = null;
  const autoSave = createConfigAutoSaveSchedule(state, CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS, publish);
  let scheduledAutoSaveFeedback: ConfigFieldFailureReporter | undefined;
  let autoSaveDraftConnection: { client: GatewayBrowserClient; epoch: number } | null = null;
  let autoSaveRequiresExplicitSubmit = false;
  let suppressAutoSave = 0;
  let draftRevision = 0;
  let connectionWake = createDeferredCore();
  let writesSuspended = false;
  let refreshWriteAdmission: (() => Promise<void>) | undefined;
  let writesResumed: Deferred | null = null;
  const externalSaves = createConfigExternalSaveStatus(state, publish);
  const canDispatchConfigMutation = (method: ConfigMethod): boolean => {
    const allowed = canCallConfigMethod(method);
    if (!allowed && state.connected) {
      state.lastError = t("configView.adminRequired");
      if (state.configAutoSaveStatus === "rejected") {
        state.configAutoSaveStatus = "error";
      }
      publish();
    }
    if (allowed && method !== "config.patch" && !reconciliation.canWriteDraft()) {
      publish();
      return false;
    }
    return allowed;
  };
  const clearAutoSaveDraftConnection = () => {
    autoSaveDraftConnection = null;
    autoSaveRequiresExplicitSubmit = false;
    if (state.configAutoSaveStatus === "paused") {
      state.configAutoSaveStatus = "idle";
    }
  };
  const pauseAutoSaveDraftConnection = () => {
    autoSaveRequiresExplicitSubmit = true;
    if (state.configFormMode === "form" && state.configAutoSaveStatus !== "conflict") {
      state.configAutoSaveStatus = "paused";
    }
  };
  const captureAutoSaveDraftConnection = (explicit = false) => {
    if (!explicit && autoSaveRequiresExplicitSubmit) {
      pauseAutoSaveDraftConnection();
      return;
    }
    if (
      !state.client ||
      !state.connected ||
      state.configFormMode !== "form" ||
      (!explicit && (autoSaveDraftConnection || !state.configFormDirty))
    ) {
      return;
    }
    autoSaveDraftConnection = {
      client: state.client,
      epoch: currentConfigConnectionEpoch(state),
    };
    if (explicit) {
      autoSaveRequiresExplicitSubmit = false;
      if (state.configAutoSaveStatus === "paused") {
        state.configAutoSaveStatus = "idle";
      }
    }
  };
  const canAutoSaveDraft = () =>
    state.configAutoSaveStatus !== "conflict" &&
    state.configRecoveryError === null &&
    reconciliation.canWriteDraft() &&
    !autoSaveRequiresExplicitSubmit &&
    autoSaveDraftConnection !== null &&
    autoSaveDraftConnection.client === state.client &&
    autoSaveDraftConnection.epoch === currentConfigConnectionEpoch(state);
  const refreshSnapshot = () =>
    run(() => loadConfig(state, { background: true, draftWrites: writes }), "config");
  const reconciliation = createConfigWriteReconciliation({
    state,
    getFlight: () => inFlight,
    invalidateConfigLoad: () => invalidateConfigLoad(),
    refreshConnectionState,
    refreshSnapshot,
    isDisposed,
    canSave: () => canCallConfigMethod("config.set"),
    pauseAutoSaveDraftConnection,
    clearAutoSaveDraftConnection,
    resendDraft: () => {
      if (writesSuspended) {
        pauseAutoSaveDraftConnection();
        return;
      }
      captureAutoSaveDraftConnection(true);
      scheduleAutoSave();
    },
    publish,
    reconcileAppliedRefresh: appliedRefresh.reconcile,
  });
  const { applySnapshot, unacknowledgedDraftWrite, hasUnacknowledgedDraftWrite } = reconciliation;
  const reconcileAutoSaveDraftConnection = () => {
    if (state.configFormDirty) {
      captureAutoSaveDraftConnection();
    } else if (inFlight === null) {
      clearAutoSaveDraftConnection();
    }
  };
  const cancelScheduledAutoSave = () => {
    scheduledAutoSaveFeedback = undefined;
    autoSave.cancel();
  };
  const invalidateConfigLoad = () => {
    resetConfigLoad();
    nextRequestVersion(state);
    state.configLoading = false;
  };
  const trackWrite = <T>(
    task: (onSubmitted: ConfigSubmissionObserver) => Promise<T>,
    auto = false,
  ): Promise<T> => {
    const revisionAtStart = draftRevision;
    const { flight, onSubmitted } = reconciliation.createFlight();
    const submit = task(onSubmitted);
    flight.promise = submit
      .catch(() => false)
      .then((saved) => {
        if (inFlight !== flight) {
          return;
        }
        const uncertainDraftWrite = !saved && hasUnacknowledgedDraftWrite();
        if (uncertainDraftWrite) {
          cancelScheduledAutoSave();
        }
        inFlight = null;
        reconciliation.reconcileSettledFlight(
          flight,
          uncertainDraftWrite,
          auto ? reconcileAutoSaveDraftConnection : undefined,
        );
        const editedDuringSave =
          draftRevision !== revisionAtStart &&
          flight.submission?.operation === "save" &&
          flight.submission.form !== null;
        const wantsTrailing =
          autoSave.trailing ||
          ((auto || editedDuringSave) &&
            saved &&
            state.configFormDirty &&
            state.configFormMode === "form" &&
            !autoSave.timerPending);
        autoSave.setTrailing(false);
        if (wantsTrailing && !isDisposed()) {
          runAutoSave();
        } else {
          appliedRefresh.reconcile();
        }
      });
    inFlight = flight;
    return submit;
  };
  const runAutoSave = () => {
    if (
      isDisposed() ||
      suppressAutoSave ||
      writesSuspended ||
      !canAutoSaveDraft() ||
      !canCallConfigMethod("config.set")
    ) {
      scheduledAutoSaveFeedback = undefined;
      return;
    }
    if (inFlight) {
      autoSave.setTrailing(true);
      return;
    }
    const reportFailure = scheduledAutoSaveFeedback;
    scheduledAutoSaveFeedback = undefined;
    appliedRefresh.cancel();
    void trackWrite(
      (onSubmitted) =>
        run(() =>
          submitConfigDraft(
            state,
            "auto",
            onSubmitted,
            () => {
              if (!canDispatchConfigMutation("config.set")) {
                return false;
              }
              patches.clear();
              return true;
            },
            reportFailure,
          ),
        ),
      true,
    ).catch(() => undefined);
  };
  const flushScheduledAutoSave = (reportFailure?: ConfigFieldFailureReporter) => {
    if (autoSave.stopTimer()) {
      scheduledAutoSaveFeedback = reportFailure ?? scheduledAutoSaveFeedback;
      runAutoSave();
    }
  };
  const scheduleAutoSave = () => {
    if (
      isDisposed() ||
      writesSuspended ||
      !canAutoSaveDraft() ||
      !canCallConfigMethod("config.set") ||
      !state.configFormDirty ||
      state.configFormMode !== "form"
    ) {
      return;
    }
    appliedRefresh.cancel();
    autoSave.start(runAutoSave);
  };
  const drainPendingWrites = async (flushScheduledDraft = false): Promise<void> => {
    while (true) {
      if (flushScheduledDraft) {
        flushScheduledAutoSave();
      }
      const flight = inFlight;
      if (!flight) {
        return;
      }
      await Promise.race([flight.promise, connectionWake.promise]);
      if (isDisposed()) {
        return;
      }
      if (!flushScheduledDraft) {
        cancelScheduledAutoSave();
      }
    }
  };
  const holdAutoSave = () => {
    suppressAutoSave++;
    cancelScheduledAutoSave();
    return (resume: boolean) => {
      suppressAutoSave--;
      if (resume) {
        scheduleAutoSave();
      }
    };
  };
  let explicitOpQueue: Promise<unknown> | null = null;
  const afterPendingWritesSettled = <T>(
    task: (onSubmitted: ConfigSubmissionObserver) => Promise<T>,
    unavailable: (recoveryError?: string) => T,
    options: { flushScheduledDraft?: boolean; canDispatch?: () => boolean } = {},
  ): Promise<T> => {
    if (writesSuspended && !refreshWriteAdmission) {
      return Promise.resolve(unavailable());
    }
    const client = state.client;
    const connectionEpoch = currentConfigConnectionEpoch(state);
    const settleScheduledDraft = options.flushScheduledDraft
      ? flushScheduledAutoSave
      : cancelScheduledAutoSave;
    settleScheduledDraft();
    const start = () =>
      run(async () => {
        if (writesSuspended && refreshWriteAdmission && !isDisposed()) {
          await refreshWriteAdmission();
          if (!writesSuspended) {
            settleScheduledDraft();
          }
        }
        if (inFlight) {
          await drainPendingWrites(options.flushScheduledDraft);
        }
        const reconnectRead =
          reconciliation.interrupted && options.flushScheduledDraft
            ? currentConfigRead(state)
            : null;
        if (reconnectRead) {
          await reconnectRead.settled;
        }
        const connected = client && isCurrentConfigConnection(state, client, connectionEpoch);
        if (writesSuspended || isDisposed() || !connected) {
          return unavailable();
        }
        if (state.configRecoveryError !== null || options.canDispatch?.() === false) {
          return unavailable(state.configRecoveryError ?? undefined);
        }
        if (options.flushScheduledDraft && hasUnacknowledgedDraftWrite()) {
          state.lastError = t("configView.writeUnconfirmed");
          state.configAutoSaveStatus = "error";
          return unavailable(state.lastError);
        }
        return await trackWrite(task);
      });
    const queued = explicitOpQueue ? explicitOpQueue.then(start) : start();
    const tail: Promise<unknown> = queued
      .catch(() => false)
      .then(() => {
        if (explicitOpQueue === tail) {
          explicitOpQueue = null;
        }
      });
    explicitOpQueue = tail;
    return queued;
  };
  const fieldDiscard = createConfigFieldDiscard({
    state,
    serialize: (task) => afterPendingWritesSettled(task, () => false),
    readSnapshot: (onReadFailure) =>
      run(() => loadConfig(state, { draftWrites: writes, onReadFailure }), "config"),
    hasUnacknowledgedDraftWrite,
    holdAutoSave,
    isDisposed,
    publish,
    reconcileDraft: reconcileAutoSaveDraftConnection,
  });
  let pluginGeneration = gateway.snapshot.pluginCapabilities?.generation;
  let canRead = hasOperatorReadAccess(gateway.snapshot.hello?.auth ?? null);
  let queuedAutomaticRead: {
    client: GatewayBrowserClient;
    epoch: number;
    invalidated: boolean;
    promise: Promise<boolean>;
  } | null = null;
  const scheduleAutomaticRead = (options?: { background?: boolean }): Promise<boolean> => {
    const client = state.client;
    const epoch = currentConfigConnectionEpoch(state);
    if (!client) {
      return Promise.resolve(false);
    }
    if (queuedAutomaticRead?.client === client && queuedAutomaticRead.epoch === epoch) {
      queuedAutomaticRead.invalidated ||= options?.background === true;
      return queuedAutomaticRead.promise;
    }
    const initialRead = currentConfigRead(state);
    const initialSnapshot = state.configSnapshot;
    const completion = createDeferredCore<boolean>();
    const queued = {
      client,
      epoch,
      invalidated: options?.background === true,
      promise: completion.promise,
    };
    queuedAutomaticRead = queued;
    let loaded: boolean | Promise<boolean> = false;
    const isCurrent = () =>
      !isDisposed() &&
      isCurrentConfigConnection(state, client, epoch) &&
      canRead &&
      hasOperatorReadAccess(client.auth);
    const runRead = async () => {
      if (queuedAutomaticRead === queued) {
        queuedAutomaticRead = null;
      }
      if (!isCurrent()) {
        return;
      }
      const currentRead = currentConfigRead(state);
      if (queued.invalidated || currentRead !== initialRead) {
        const result = await currentRead?.settled;
        if (
          !isCurrent() ||
          currentConfigRead(state) !== currentRead ||
          (result && !result.ok && result.denied)
        ) {
          return;
        }
        if (!queued.invalidated && (!result || result.ok)) {
          loaded = result?.ok ?? false;
          return;
        }
        if (pendingReconnectReply(client)) {
          loaded = scheduleAutomaticRead(queued.invalidated ? { background: true } : options);
          return;
        }
      } else if (state.configSnapshot !== initialSnapshot) {
        return;
      }
      loaded = await refreshConnectionState(options);
    };
    const failed = (error: unknown) => {
      if (isCurrent()) {
        state.lastError = formatUiError(error);
        publish();
      }
      completion.resolve(false);
    };
    try {
      const scheduled = scheduleBackground?.(runRead) ?? runRead();
      void scheduled
        .then(() => completion.resolve(loaded), failed)
        .finally(() => {
          if (queuedAutomaticRead === queued) {
            queuedAutomaticRead = null;
          }
        });
    } catch (error) {
      if (queuedAutomaticRead === queued) {
        queuedAutomaticRead = null;
      }
      failed(error);
    }
    return completion.promise;
  };
  const connectionEnded = () =>
    ["offline", "stopped", "reload-required"].includes(gateway.snapshot.phase);
  const stopGateway = gateway.subscribe((snapshot) => {
    const clientChanged = state.client !== snapshot.client;
    const connectionChanged = state.connected !== (snapshot.phase === "connected");
    const nextCanRead = hasOperatorReadAccess(snapshot.hello?.auth ?? null);
    const accessLost = snapshot.phase === "connected" && canRead && !nextCanRead;
    if (snapshot.phase === "connected") {
      canRead = nextCanRead;
    }
    const nextPluginGeneration = snapshot.pluginCapabilities?.generation;
    const pluginsChanged =
      nextPluginGeneration !== undefined && nextPluginGeneration !== pluginGeneration;
    pluginGeneration = nextPluginGeneration;
    state.client = snapshot.client;
    state.connected = snapshot.phase === "connected";
    state.applySessionKey = snapshot.sessionKey;
    if (connectionEnded()) {
      connectionWake.resolve();
      connectionWake = createDeferredCore();
    }
    if (clientChanged || connectionChanged || accessLost) {
      const unacknowledged = unacknowledgedDraftWrite();
      fieldDiscard.invalidate();
      reconciliation.retireConnection();
      patches.clear();
      externalSaves.clear();
      if (clientChanged || inFlight !== null || unacknowledged !== null) {
        autoSaveDraftConnection = null;
      }
      resetLoads();
      explicitOpQueue = null;
      invalidateConfigConnection(state);
      cancelScheduledAutoSave();
      appliedRefresh.cancel();
      if (state.configFormDirty || unacknowledged !== null) {
        pauseAutoSaveDraftConnection();
      }
      if (inFlight !== null || unacknowledged !== null) {
        reconciliation.interrupt(inFlight?.submission ?? unacknowledged);
        inFlight = null;
        autoSave.setTrailing(false);
      }
      const wake = connectionWake;
      connectionWake = createDeferredCore();
      wake.resolve();
      state.configLoading = false;
      state.configSchemaLoading = false;
      state.configSaving = false;
      state.configApplying = false;
      if (state.configAutoSaveStatus === "saving") {
        state.configAutoSaveStatus = "idle";
      }
      if (state.connected && state.client && !accessLost) {
        if (reconciliation.interrupted) {
          reconciliation.refreshInterrupted();
        } else if (state.configSnapshot || state.configFormDirty || !state.bootstrapConfig) {
          const draftConnection = autoSaveDraftConnection;
          const draftBaseHash = state.configDraftBaseHash ?? state.configSnapshot?.hash ?? null;
          const client = state.client;
          const epoch = currentConfigConnectionEpoch(state);
          void refreshDraft(
            state,
            async () => {
              const loaded = await scheduleAutomaticRead();
              if (
                loaded &&
                isCurrentConfigConnection(state, client, epoch) &&
                draftConnection !== null &&
                autoSaveDraftConnection === draftConnection
              ) {
                if (
                  draftConnection.client === client &&
                  draftBaseHash !== null &&
                  draftBaseHash === state.configSnapshot?.hash
                ) {
                  captureAutoSaveDraftConnection(true);
                  scheduleAutoSave();
                  publish();
                } else {
                  autoSaveDraftConnection = null;
                }
              }
              return loaded;
            },
            publish,
            appliedRefresh.reconcile,
          );
        }
      }
    } else if (pluginsChanged && state.connected && state.configSnapshot) {
      void refreshDraft(
        state,
        () => scheduleAutomaticRead({ background: true }),
        publish,
        appliedRefresh.reconcile,
      );
    }
    publish();
  });

  const patches = createConfigPatchCoordinator({
    state,
    reconcileDraft: reconcileAutoSaveDraftConnection,
    confirmLost: async (client, patch) => {
      let current = false;
      for (let failures = 0; !current;) {
        await (state.connected ||
          connectionEnded() ||
          state.client !== client ||
          connectionWake.promise);
        if (isDisposed() || connectionEnded() || state.client !== client) {
          return false;
        }
        if (state.connected) {
          const read = failures === 0 && currentConfigRead(state);
          current =
            (read ? (await read.settled).ok : await refreshSnapshot()) &&
            state.configSnapshot?.valid !== false;
          if (!current) {
            await sleepWithAbort(Math.min(++failures * 500, 5_000));
          }
        }
      }
      const config = resolveEditableSnapshotConfig(state.configSnapshot);
      if (state.client !== client || !configIncludesPatch(config, patch)) {
        return false;
      }
      if (!state.configFormDirty && state.configAutoSaveStatus === "idle") {
        state.configAutoSaveStatus = "saved";
        state.configSaveReceipts += 1;
        publish();
      }
      return true;
    },
    dispatch: (task) =>
      afterPendingWritesSettled(task, () => false, {
        flushScheduledDraft: true,
        canDispatch: () => canDispatchConfigMutation("config.patch"),
      }),
    appliedRefresh,
    scheduleAutoSave: () => {
      if (!hasUnacknowledgedDraftWrite()) {
        scheduleAutoSave();
      }
    },
  });
  const mutateDraft = (mutation: () => void, path?: Array<string | number>) => {
    draftRevision++;
    fieldDiscard.invalidate(path);
    mutate(mutation);
    reconcileAutoSaveDraftConnection();
    scheduleAutoSave();
  };
  const submitExplicitDraft = (mode: "save" | "apply", canDispatch: () => boolean) =>
    !canDispatch()
      ? Promise.resolve(false)
      : afterPendingWritesSettled(
          async (onSubmitted) => {
            captureAutoSaveDraftConnection(true);
            appliedRefresh.cancel();
            try {
              if (mode === "apply" && state.configFormDirty && state.configFormMode === "raw") {
                state.configAutoSaveStatus = "error";
                state.lastError = t("configView.rawDraftBlocksApply");
                return false;
              }
              const saved = await submitConfigDraft(
                state,
                mode,
                (submission) => {
                  if (mode === "save" && submission.ack === null) {
                    patches.clear();
                  }
                  onSubmitted(submission);
                },
                () => {
                  if (!canDispatch()) {
                    return false;
                  }
                  if (mode === "apply") {
                    patches.clear();
                  }
                  return true;
                },
              );
              reconcileAutoSaveDraftConnection();
              return saved;
            } finally {
              appliedRefresh.reconcile();
            }
          },
          () => false,
          { canDispatch },
        );
  const writes: ConfigWriteCoordinator = {
    hasUnacknowledgedDraftWrite,
    applySnapshot,
    patchForm: (path, value) => mutateDraft(() => updateConfigFormValue(state, path, value), path),
    removeFormValue: (path) => mutateDraft(() => removeConfigFormValue(state, path), path),
    setRaw: (value) =>
      mutateDraft(() => updateConfigRawValue(state, value, hasUnacknowledgedDraftWrite())),
    discardFormValue: (path, reportFailure) => {
      draftRevision++;
      return fieldDiscard.discard(path, reportFailure);
    },
    discardDraft: createConfigDraftDiscard({
      state,
      currentDraftRevision: () => draftRevision,
      invalidateFieldDiscards: fieldDiscard.invalidate,
      hasInFlightWrite: () => inFlight !== null,
      holdAutoSave,
      drainPendingWrites,
      clearPatches: () => externalSaves.discard(patches.clear),
      run,
      mutate,
      clearDraftConnection: () => {
        reconciliation.clear();
        clearAutoSaveDraftConnection();
      },
      appliedRefresh,
    }),
    setWritesSuspended: (suspended, refreshAdmission) => {
      refreshWriteAdmission = refreshAdmission;
      if (writesSuspended === suspended) {
        return;
      }
      writesSuspended = suspended;
      if (suspended) {
        cancelScheduledAutoSave();
        writesResumed = createDeferredCore();
      } else {
        const resume = writesResumed;
        writesResumed = null;
        resume?.resolve();
        if (!hasUnacknowledgedDraftWrite()) {
          scheduleAutoSave();
        }
      }
    },
    waitForPendingWrites: () => drainPendingWrites(true),
    flushFormChanges: async (reportFailure) => {
      const client = state.client;
      const epoch = currentConfigConnectionEpoch(state);
      if (!client || !canCallConfigMethod("config.set") || state.configFormMode !== "form") {
        return false;
      }
      if (reportFailure) {
        flushScheduledAutoSave(reportFailure);
      }
      await drainPendingWrites(true);
      return (
        !isDisposed() &&
        isCurrentConfigConnection(state, client, epoch) &&
        !state.configFormDirty &&
        state.configRecoveryError === null &&
        (state.configAutoSaveStatus === "saved" || state.configAutoSaveStatus === "idle")
      );
    },
    save: (options = {}) =>
      submitExplicitDraft(
        "save",
        () => canDispatchConfigMutation("config.set") && (options.canDispatch?.() ?? true),
      ),
    get retryBlockedByGateway() {
      return (
        reconciliation.draftWriteTargetsDifferentGateway &&
        !externalSaves.hasRetry &&
        !patches.hasRetry
      );
    },
    retry: () =>
      externalSaves.retry() ??
      patches.retry(() =>
        reconciliation.latestSubmission?.operation === "apply" ? writes.apply() : writes.save(),
      ),
    apply: () => submitExplicitDraft("apply", () => canDispatchConfigMutation("config.apply")),
    stageDefaultAgent: (agentId) => {
      if (!canDispatchConfigMutation("config.set")) {
        return false;
      }
      fieldDiscard.invalidate(["agents"]);
      draftRevision++;
      const changed = stageDefaultAgentConfigEntry(state, agentId);
      publish();
      reconcileAutoSaveDraftConnection();
      scheduleAutoSave();
      return changed;
    },
    patch: (options, onFailureReported) =>
      canDispatchConfigMutation("config.patch") && (options.canDispatch?.() ?? true)
        ? patches.queue(() => ({ options }), onFailureReported)
        : Promise.resolve(false),
    patchFromSnapshot: (build) =>
      canDispatchConfigMutation("config.patch")
        ? patches.queue(() => {
            const config = resolveEditableSnapshotConfig(state.configSnapshot);
            return config
              ? build(config)
              : { error: "Configuration is unavailable; refresh and try again." };
          })
        : Promise.resolve(false),
    runExternalMutation: async <T>(
      task: (client: GatewayBrowserClient) => Promise<T>,
      options: RuntimeConfigExternalMutationOptions<T> = {},
    ): Promise<RuntimeConfigExternalMutationResult<T>> => {
      const mutationClient = state.client;
      const mutationConnectionEpoch = currentConfigConnectionEpoch(state);
      while (true) {
        if (options.waitForWritesResumed && writesSuspended && !isDisposed()) {
          await refreshWriteAdmission?.();
          if (writesSuspended && !isDisposed()) {
            await writesResumed?.promise;
          }
        }
        if (
          !mutationClient ||
          !isCurrentConfigConnection(state, mutationClient, mutationConnectionEpoch)
        ) {
          return {
            ok: false,
            reason: "unavailable",
            error: "Connection changed before the configuration update started.",
          };
        }
        let result = await afterPendingWritesSettled<RuntimeConfigExternalMutationResult<T>>(
          (onSubmitted) =>
            executeConfigExternalMutation(
              state,
              mutationClient,
              mutationConnectionEpoch,
              externalSaves.track(task, options),
              options,
              () => run(() => refreshConfigAfterMutation(state, { draftWrites: writes }), "config"),
              onSubmitted,
            ),
          (recoveryError) => ({
            ok: false,
            reason: writesSuspended ? "suspended" : "unavailable",
            error:
              recoveryError ??
              (writesSuspended
                ? "Configuration writes are temporarily suspended."
                : "Configuration is unavailable; reconnect and try again."),
          }),
          { flushScheduledDraft: true },
        );
        result = externalSaves.settle(result, options, mutationClient, mutationConnectionEpoch);
        if (
          !(
            options.waitForWritesResumed &&
            !isDisposed() &&
            !result.ok &&
            (result.reason === "suspended" || writesSuspended)
          )
        ) {
          return result;
        }
      }
    },
    dispose() {
      fieldDiscard.invalidate();
      patches.clear();
      writesResumed?.resolve();
      writesResumed = null;
      connectionWake.resolve();
      const client = state.client;
      const canFlush =
        state.connected && client !== null && !writesSuspended && canCallConfigMethod("config.set");
      const pendingFlight = inFlight;
      cancelScheduledAutoSave();
      appliedRefresh.dispose();
      if (client && pendingFlight) {
        reconciliation.flushDisposedFlight(
          client,
          pendingFlight,
          () => canFlush && !autoSaveRequiresExplicitSubmit && canCallConfigMethod("config.set"),
        );
      } else if (
        canFlush &&
        !hasUnacknowledgedDraftWrite() &&
        canAutoSaveDraft() &&
        state.configFormDirty &&
        state.configFormMode === "form"
      ) {
        void submitConfigDraft(state, "auto", undefined, () => canCallConfigMethod("config.set"));
      }
      invalidateConfigConnection(state);
      state.connected = false;
      state.configLoading = false;
      state.configSchemaLoading = false;
      state.configSaving = false;
      state.configApplying = false;
      stopGateway();
      reconciliation.clear();
    },
  };
  return writes;
}
